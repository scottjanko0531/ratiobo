-- Materialization pipeline for scr_anchors_asof / scr_metric_ttm_asof /
-- scr_adjusted_prices -- confirmed via full-repo + full-pg_proc grep that
-- nothing has ever written to these three tables automatically (they sat
-- at Oct 31 / Nov 6 while monthly-data-refresh ran against Nov 30). The
-- gap was invisible until the workflow's other bugs were fixed, at which
-- point a_v1_hist_materialized.sql's own scores for 2026-11-30 came back
-- with sign1/sign2/sign6 all 0/190 populated (only sign3 survived, via
-- scr_adjusted_prices' <=-date lookups rather than an exact as_of_date
-- match).
--
-- Both functions are additive/idempotent (delete-then-insert or full
-- truncate-rebuild) and touch only these three tables plus temp tables --
-- no RLS implications (existing tables, not new ones).

-- ============================================================
-- scr_materialize_asof(p_as_of_date): scr_anchors_asof +
-- scr_metric_ttm_asof for one month-end, scoped to whatever companies are
-- in scr_universe_membership at that date (not a full historical rebuild
-- -- there's no need to recompute history, only new month-ends).
--
-- Every formula below is a direct, byte-for-byte port of the already-
-- proven correlated-subquery logic in scripts/scr_scoring/a_v1_hist.sql
-- and scripts/scr_scoring/b_v1.sql (see those files' own "committed
-- retroactively per the 2026-11-10 reproducibility audit" header
-- comments) -- this migration does not invent any new formula, it only
-- snapshots results that were previously recomputed inline on every
-- scoring run.
--
-- Two distinct point-in-time templates, matching what those two scripts
-- actually do (confirmed by reading both in full, not assumed):
--   - TTM-sum (revenue, gross_profit, operating_cash_flow, capex,
--     net_income, ebitda, operating_income): sum of the latest-filed
--     value for each of the last 4 distinct period_ends <= the anchor
--     (pe0 for "now", pe0_prior for "prior"). Both a_v1_hist.sql's
--     ttm_now/ttm_prior and b_v1.sql's ttm_sums/ttm_prior use this exact
--     shape for every one of these 7 metrics.
--   - total_assets: point-in-time latest filing, but STILL bounded by
--     period_end<=pe0 (now) / period_end<=pe0_prior (prior) -- confirmed
--     in a_v1_hist.sql's assets_now and b_v1.sql's assets CTEs.
--   - total_debt / cash_and_equivalents / stockholders_equity:
--     point-in-time latest filing bounded ONLY by filed_date<=as_of_date
--     -- NOT anchored to pe0 at all. Confirmed in a_v1_hist.sql's
--     debt_cash CTE and b_v1.sql's balance CTE, both built directly
--     "from peers", independent of the anchors/anchors2 CTEs. value_prior
--     is never read downstream for these three, so it's left null rather
--     than inventing an unused semantic.
--
-- Null-propagation note: period_end<=t.pe0_prior naturally evaluates to
-- null (row excluded) when pe0_prior is null, so value_prior comes back
-- null automatically without needing an explicit guard -- same behavior
-- the original scripts get from SQL's own null semantics.
create or replace function public.scr_materialize_asof(p_as_of_date date)
returns table(anchors_written bigint, ttm_rows_written bigint)
language plpgsql
as $function$
declare
  v_anchors bigint;
  v_ttm bigint;
begin
  create temp table tmp_companies on commit drop as
  select distinct company_id from scr_universe_membership where as_of_date = p_as_of_date;

  delete from scr_anchors_asof where as_of_date = p_as_of_date;
  delete from scr_metric_ttm_asof where as_of_date = p_as_of_date;

  -- pe0 / pe0_prior per company, scoped to this month's universe only.
  -- Mirrors a_v1_hist.sql's anchors -> anchors2 exactly: anchors2 (and
  -- therefore every downstream metric) only exists for companies with a
  -- non-null pe0 -- rows with no revenue filing at all simply get no
  -- anchors_asof row, same as the original's implicit drop.
  create temp table tmp_anchors on commit drop as
  with anchors as (
    select c.company_id,
      (select f.period_end from scr_fundamentals f where f.company_id=c.company_id and f.metric='revenue' and f.filed_date<=p_as_of_date order by f.period_end desc, f.filed_date desc limit 1) as pe0
    from tmp_companies c
  )
  select a.company_id, a.pe0,
    (select f.period_end from scr_fundamentals f where f.company_id=a.company_id and f.metric='revenue' and f.filed_date<=p_as_of_date and f.period_end <= a.pe0 - interval '320 days' order by f.period_end desc, f.filed_date desc limit 1) as pe0_prior
  from anchors a where a.pe0 is not null;

  insert into scr_anchors_asof (company_id, as_of_date, pe0, pe0_prior, span_now, span_prior, rev_q0, rev_q0_py, max_filed_date_used)
  select
    t.company_id, p_as_of_date, t.pe0, t.pe0_prior,
    (select max(pe)-min(pe) from (select distinct period_end as pe from scr_fundamentals f where f.company_id=t.company_id and f.metric='revenue' and f.filed_date<=p_as_of_date and f.period_end<=t.pe0 order by pe desc limit 4) x),
    (select max(pe)-min(pe) from (select distinct period_end as pe from scr_fundamentals f where f.company_id=t.company_id and f.metric='revenue' and f.filed_date<=p_as_of_date and f.period_end<=t.pe0_prior order by pe desc limit 4) x),
    (select f.value from scr_fundamentals f where f.company_id=t.company_id and f.metric='revenue' and f.period_end=t.pe0 and f.filed_date<=p_as_of_date order by f.filed_date desc limit 1),
    (select f.value from scr_fundamentals f where f.company_id=t.company_id and f.metric='revenue' and f.period_end=t.pe0 - interval '1 year' and f.filed_date<=p_as_of_date order by f.filed_date desc limit 1),
    (select max(f.filed_date) from scr_fundamentals f where f.company_id=t.company_id and f.filed_date<=p_as_of_date)
  from tmp_anchors t;
  get diagnostics v_anchors = row_count;

  -- TTM-sum metrics, scoped to companies with a pe0 (tmp_anchors).
  insert into scr_metric_ttm_asof (company_id, as_of_date, metric, value_now, value_prior, max_filed_date_used)
  select
    t.company_id, p_as_of_date, m.metric,
    (select sum(v) from (
       select distinct f.period_end, (select f2.value from scr_fundamentals f2 where f2.company_id=t.company_id and f2.metric=m.metric and f2.period_end=f.period_end and f2.filed_date<=p_as_of_date order by f2.filed_date desc limit 1) as v
       from scr_fundamentals f where f.company_id=t.company_id and f.metric=m.metric and f.filed_date<=p_as_of_date and f.period_end<=t.pe0
       order by f.period_end desc limit 4
    ) f),
    (select sum(v) from (
       select distinct f.period_end, (select f2.value from scr_fundamentals f2 where f2.company_id=t.company_id and f2.metric=m.metric and f2.period_end=f.period_end and f2.filed_date<=p_as_of_date order by f2.filed_date desc limit 1) as v
       from scr_fundamentals f where f.company_id=t.company_id and f.metric=m.metric and f.filed_date<=p_as_of_date and f.period_end<=t.pe0_prior
       order by f.period_end desc limit 4
    ) f),
    (select max(f.filed_date) from scr_fundamentals f where f.company_id=t.company_id and f.metric=m.metric and f.filed_date<=p_as_of_date and f.period_end<=t.pe0)
  from tmp_anchors t
  cross join (values ('revenue'),('gross_profit'),('operating_cash_flow'),('capex'),('net_income'),('ebitda'),('operating_income')) as m(metric);

  -- total_assets: point-in-time, but still pe0/pe0_prior-bounded.
  insert into scr_metric_ttm_asof (company_id, as_of_date, metric, value_now, value_prior, max_filed_date_used)
  select
    t.company_id, p_as_of_date, 'total_assets',
    (select f.value from scr_fundamentals f where f.company_id=t.company_id and f.metric='total_assets' and f.filed_date<=p_as_of_date and f.period_end<=t.pe0 order by f.period_end desc, f.filed_date desc limit 1),
    (select f.value from scr_fundamentals f where f.company_id=t.company_id and f.metric='total_assets' and f.filed_date<=p_as_of_date and f.period_end<=t.pe0_prior order by f.period_end desc, f.filed_date desc limit 1),
    (select max(f.filed_date) from scr_fundamentals f where f.company_id=t.company_id and f.metric='total_assets' and f.filed_date<=p_as_of_date)
  from tmp_anchors t;

  -- total_debt / cash_and_equivalents / stockholders_equity: as_of_date-
  -- bounded only, NOT pe0-anchored -- computed for every company in this
  -- month's universe, not just those with a revenue filing.
  insert into scr_metric_ttm_asof (company_id, as_of_date, metric, value_now, value_prior, max_filed_date_used)
  select
    c.company_id, p_as_of_date, m.metric,
    (select f.value from scr_fundamentals f where f.company_id=c.company_id and f.metric=m.metric and f.filed_date<=p_as_of_date order by f.period_end desc, f.filed_date desc limit 1),
    null,
    (select max(f.filed_date) from scr_fundamentals f where f.company_id=c.company_id and f.metric=m.metric and f.filed_date<=p_as_of_date)
  from tmp_companies c
  cross join (values ('total_debt'),('cash_and_equivalents'),('stockholders_equity')) as m(metric);
  get diagnostics v_ttm = row_count;

  return query select v_anchors, v_ttm;
end;
$function$;

-- ============================================================
-- scr_materialize_adjusted_prices(): full rebuild of scr_adjusted_prices
-- from scr_prices_daily (raw, unadjusted -- confirmed in load_prices.mjs,
-- it stores Alpaca's raw bar close directly) + scr_corporate_actions.
--
-- Standard backward-adjustment: a cumulative multiplicative factor per
-- company, built from every split/cash_dividend event with ex_date after
-- the price being adjusted (the most recent price is always unadjusted --
-- factor=1 -- which is the correct anchor). 'other'/'spinoff' action
-- types are explicitly OUT OF SCOPE for this version -- there's no
-- reliable, generic ratio/cash-equivalent convention for either in this
-- data, unlike split (ratio=new_rate/old_rate, confirmed against raw
-- split payloads) and cash_dividend (flat cash_amount).
--
-- Data-quality note found while building this: scr_corporate_actions has
-- ~900 exact-duplicate rows (same company_id/ex_date/action_type/ratio/
-- cash_amount, different ids -- a re-ingestion artifact, not a real
-- second event). Deduplicated via `distinct` before computing factors --
-- without this, a triple-duplicated dividend would be applied three
-- times, compounding the adjustment error.
create or replace function public.scr_materialize_adjusted_prices()
returns table(rows_written bigint)
language plpgsql
as $function$
declare
  v_rows bigint;
begin
  create temp table tmp_events on commit drop as
  with events as (
    select distinct company_id, ex_date, action_type, ratio, cash_amount
    from scr_corporate_actions
    where action_type in ('split','cash_dividend')
  ),
  pre_close as (
    select e.company_id, e.ex_date, e.action_type, e.ratio, e.cash_amount,
      (select p.close from scr_prices_daily p where p.company_id=e.company_id and p.date < e.ex_date order by p.date desc limit 1) as c_pre
    from events e
  )
  select company_id, ex_date,
    case
      when action_type='split' and ratio is not null and ratio<>0 then 1.0/ratio
      when action_type='cash_dividend' and cash_amount is not null and c_pre is not null and c_pre<>0 then (c_pre - cash_amount) / c_pre
      else 1.0
    end as local_factor
  from pre_close;

  -- Log-sum trick for a product aggregate: cum_factor_from_here at a
  -- given ex_date already includes every LATER action for that company
  -- (window ordered ex_date desc). Guards local_factor<=0 (e.g. a
  -- dividend >= the pre-ex-date close -- bad data or an extreme special
  -- dividend) out of the product rather than crashing ln() or poisoning
  -- every earlier factor with a negative/zero multiplier; treated as a
  -- no-op (factor 1) for that single event only.
  create temp table tmp_cumfactor on commit drop as
  select company_id, ex_date,
    exp(sum(ln(local_factor)) over (partition by company_id order by ex_date desc)) as cum_factor_from_here
  from tmp_events
  where local_factor > 0;

  create index tmp_cumfactor_idx on tmp_cumfactor (company_id, ex_date);

  truncate table scr_adjusted_prices;

  insert into scr_adjusted_prices (company_id, date, adj_close, cumulative_factor)
  select p.company_id, p.date, p.close * coalesce(f.cum_factor_from_here, 1.0), coalesce(f.cum_factor_from_here, 1.0)
  from scr_prices_daily p
  left join lateral (
    select cf.cum_factor_from_here
    from tmp_cumfactor cf
    where cf.company_id = p.company_id and cf.ex_date > p.date
    order by cf.ex_date asc
    limit 1
  ) f on true;

  get diagnostics v_rows = row_count;
  return query select v_rows;
end;
$function$;
