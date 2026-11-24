-- Phase 2 acquisition_driven tier logic, final version per Scott's three
-- rounds of revisions (docs/specs/rule-breaker-rule-based-universe.md):
--
-- 1. Two tiers: 'warn' at goodwill-added/TTM-revenue in [0.15, 0.50),
--    'exclude' at >=0.50. Only 'exclude' removes a name from passes.
-- 2. Frequency check (gates 'exclude' only): a "large jump" is any
--    quarter where goodwill rises >=0.10 x TTM-revenue-as-of-that-quarter.
--    For a name currently at 'exclude', count large jumps in the trailing
--    36 months anchored at the TRIGGERING quarter (the large jump that
--    falls inside the current 12-month exclude-evaluation window) --
--    anchoring at "now" instead would double-count unrelated later jumps
--    (confirmed empirically: anchoring LOAR's count at its latest
--    quarter gave 3, not the expected 2, because a later 2026-03-31
--    jump doesn't belong to the same deal being evaluated).
--    >=2 large jumps in that window -> stays 'exclude', pre-deal test
--    skipped entirely. Exactly 1 -> run the pre-deal test.
-- 3. Pre-deal test (only runs when frequency check = 1): recompute TTM
--    revenue growth and goodwill-added ratio over the 12 months ending
--    the quarter BEFORE the triggering quarter (i.e., the state right
--    before this deal). If pre-deal growth >=20% AND pre-deal goodwill
--    ratio <15% -> downgrade to 'warn'. Both values stored for every
--    'exclude' candidate regardless of outcome.
-- 4. Backup signal (warn-only, can never exclude): cash+short-term-
--    investments-EXCLUDED total-assets growth, gap vs revenue growth
--    >=50 points AND the asset growth itself >=30%.
-- 5. scr_verified_exceptions anti-join: every scr_fundamentals read in
--    this function excludes rows listed in
--    scr_verified_exceptions.fundamentals_row_ids (the DDOG/DUOL/TOST
--    stray shares_outstanding rows), as a general join, not a
--    DUOL-specific special case.
--
-- Confirmed against live SEC data before wiring in (see the Phase 2
-- report): CRDO -> 1 large jump -> pre-deal test -> warn (205.7% pre-deal
-- growth, 6.95% pre-deal goodwill ratio). LOAR -> 2 large jumps (Sep 2024
-- and Dec 2025, both >=10% of that quarter's TTM revenue) -> stays
-- exclude, pre-deal test skipped. Both match Scott's expectation exactly.

alter table public.rb_candidate_universe add column if not exists large_goodwill_jumps_36m integer;
alter table public.rb_candidate_universe add column if not exists pre_deal_growth numeric;
alter table public.rb_candidate_universe add column if not exists pre_deal_goodwill_ratio numeric;

-- Supports rb_build_candidate_universe's per-metric materialized CTEs
-- (rev_q/gp_q/gw_q/assets_q/cash_q/sti_q): each filters by metric first,
-- then needs company_id/period_end/filed_date ordering for its
-- distinct-on. The existing scr_fundamentals_company_metric_idx has
-- company_id leading, not metric, so it doesn't serve this access
-- pattern as an index-only scan.
create index if not exists scr_fundamentals_metric_company_period_filed_idx
  on public.scr_fundamentals (metric, company_id, period_end, filed_date desc);

create or replace function public.rb_build_candidate_universe(p_as_of date, p_rule_version text default 'rbu_v1')
 returns table(symbol text, passes boolean)
 language plpgsql
 set search_path = public, pg_temp
as $function$
begin
  delete from public.rb_candidate_universe where as_of_date = p_as_of and rule_version = p_rule_version;

  return query
  with excluded_rows as materialized (
    select unnest(fundamentals_row_ids) as row_id
    from scr_verified_exceptions
    where fundamentals_row_ids is not null
  ),
  sym as (
    select
      s.id as company_id,
      s.sic_code,
      coalesce(
        (select t->>'ticker' from jsonb_array_elements(s.tickers) t where t->>'valid_to' is null limit 1),
        (select t.elem->>'ticker' from jsonb_array_elements(s.tickers) with ordinality as t(elem, idx) order by t.idx desc limit 1)
      ) as symbol
    from scr_securities s
    where s.status = 'active'
  ),
  -- MATERIALIZED on every "distinct on" CTE below: without it, Postgres
  -- inlines these into each of the ~11 lateral joins in `base` that
  -- reference them, re-running the full distinct-on-and-sort over
  -- scr_fundamentals once per lateral call PER COMPANY instead of once,
  -- total, for the whole function. Confirmed as the root cause of a
  -- real production failure -- the un-materialized version ran for the
  -- full 600s statement_timeout via a real pg_cron job and was killed,
  -- not just slow in an interactive tool.
  rev_q as materialized (
    select distinct on (f.company_id, f.period_end) f.company_id, f.period_end, f.value
    from scr_fundamentals f
    where f.metric = 'revenue' and f.filed_date <= p_as_of
      and f.id not in (select row_id from excluded_rows)
    order by f.company_id, f.period_end, f.filed_date desc
  ),
  gp_q as materialized (
    select distinct on (f.company_id, f.period_end) f.company_id, f.period_end, f.value
    from scr_fundamentals f
    where f.metric = 'gross_profit' and f.filed_date <= p_as_of
      and f.id not in (select row_id from excluded_rows)
    order by f.company_id, f.period_end, f.filed_date desc
  ),
  gw_q as materialized (
    select distinct on (f.company_id, f.period_end) f.company_id, f.period_end, f.value
    from scr_fundamentals f
    where f.metric = 'goodwill' and f.filed_date <= p_as_of
      and f.id not in (select row_id from excluded_rows)
    order by f.company_id, f.period_end, f.filed_date desc
  ),
  assets_q as materialized (
    select distinct on (f.company_id, f.period_end) f.company_id, f.period_end, f.value
    from scr_fundamentals f
    where f.metric = 'total_assets' and f.filed_date <= p_as_of
      and f.id not in (select row_id from excluded_rows)
    order by f.company_id, f.period_end, f.filed_date desc
  ),
  cash_q as materialized (
    select distinct on (f.company_id, f.period_end) f.company_id, f.period_end, f.value
    from scr_fundamentals f
    where f.metric = 'cash_and_equivalents' and f.filed_date <= p_as_of
      and f.id not in (select row_id from excluded_rows)
    order by f.company_id, f.period_end, f.filed_date desc
  ),
  sti_q as materialized (
    select distinct on (f.company_id, f.period_end) f.company_id, f.period_end, f.value
    from scr_fundamentals f
    where f.metric = 'short_term_investments' and f.filed_date <= p_as_of
      and f.id not in (select row_id from excluded_rows)
    order by f.company_id, f.period_end, f.filed_date desc
  ),
  -- One global window-function pass over goodwill quarters, not a
  -- per-company correlated subquery -- goodwill_q is tiny (most
  -- companies have zero rows) relative to scr_fundamentals as a whole.
  gw_deltas as materialized (
    select company_id, period_end,
      value - lag(value) over (partition by company_id order by period_end) as delta
    from gw_q
  ),
  gw_deltas_ttm as materialized (
    select d.company_id, d.period_end, d.delta,
      (select sum(r.value) from (
        select rq.value from rev_q rq
        where rq.company_id = d.company_id and rq.period_end <= d.period_end
        order by rq.period_end desc limit 4
      ) r) as ttm_rev_at_quarter
    from gw_deltas d
    where d.delta is not null
  ),
  gw_large_jumps as materialized (
    select *,
      (delta > 0 and ttm_rev_at_quarter is not null and ttm_rev_at_quarter <> 0
        and delta::numeric / ttm_rev_at_quarter >= 0.10) as is_large
    from gw_deltas_ttm
  ),
  base as (
    select
      sym.company_id, sym.symbol, sym.sic_code,
      price.close as price,
      coalesce(shares.value, diluted.value) as shares_outstanding,
      adv.adv_63d,
      rev_now.rev_ttm, rev_now.latest_period_end,
      rev_prior.rev_ttm as rev_ttm_prior,
      gp_now.gp_ttm,
      gw_now.value as goodwill_now,
      gw_prior.value as goodwill_prior,
      assets_now.value as assets_now,
      assets_prior.value as assets_prior,
      coalesce(cash_now.value, 0) as cash_now,
      coalesce(cash_prior.value, 0) as cash_prior,
      coalesce(sti_now.value, 0) as sti_now,
      coalesce(sti_prior.value, 0) as sti_prior
    from sym
    left join lateral (
      select p.close from scr_prices_daily p
      where p.company_id = sym.company_id and p.date <= p_as_of
      order by p.date desc limit 1
    ) price on true
    left join lateral (
      select f.value from scr_fundamentals f
      where f.company_id = sym.company_id and f.metric = 'shares_outstanding' and f.filed_date <= p_as_of
        and f.id not in (select row_id from excluded_rows)
      order by f.filed_date desc limit 1
    ) shares on true
    left join lateral (
      select f.value from scr_fundamentals f
      where f.company_id = sym.company_id and f.metric = 'shares_diluted' and f.filed_date <= p_as_of
        and f.id not in (select row_id from excluded_rows)
      order by f.filed_date desc limit 1
    ) diluted on true
    left join lateral (
      select avg(p.close * p.volume) as adv_63d from (
        select p.close, p.volume from scr_prices_daily p
        where p.company_id = sym.company_id and p.date <= p_as_of
        order by p.date desc limit 63
      ) p
    ) adv on true
    left join lateral (
      select sum(q4.value) as rev_ttm, max(q4.period_end) as latest_period_end
      from (
        select rq.period_end, rq.value from rev_q rq
        where rq.company_id = sym.company_id
        order by rq.period_end desc limit 4
      ) q4
    ) rev_now on true
    left join lateral (
      select sum(q4.value) as rev_ttm
      from (
        select rq.period_end, rq.value from rev_q rq
        where rq.company_id = sym.company_id
          and rq.period_end < coalesce(rev_now.latest_period_end, p_as_of) - interval '12 months' + interval '1 month'
        order by rq.period_end desc limit 4
      ) q4
    ) rev_prior on true
    left join lateral (
      select sum(q4.value) as gp_ttm
      from (
        select gq.period_end, gq.value from gp_q gq
        where gq.company_id = sym.company_id
          and gq.period_end > coalesce(rev_now.latest_period_end, p_as_of) - interval '12 months'
        order by gq.period_end desc limit 4
      ) q4
    ) gp_now on true
    left join lateral (
      select gw.value from gw_q gw
      where gw.company_id = sym.company_id and gw.period_end <= coalesce(rev_now.latest_period_end, p_as_of)
      order by gw.period_end desc limit 1
    ) gw_now on true
    left join lateral (
      select gw.value from gw_q gw
      where gw.company_id = sym.company_id
        and gw.period_end <= coalesce(rev_now.latest_period_end, p_as_of) - interval '12 months'
      order by gw.period_end desc limit 1
    ) gw_prior on true
    left join lateral (
      select a.value from assets_q a
      where a.company_id = sym.company_id and a.period_end <= coalesce(rev_now.latest_period_end, p_as_of)
      order by a.period_end desc limit 1
    ) assets_now on true
    left join lateral (
      select a.value from assets_q a
      where a.company_id = sym.company_id
        and a.period_end <= coalesce(rev_now.latest_period_end, p_as_of) - interval '12 months'
      order by a.period_end desc limit 1
    ) assets_prior on true
    left join lateral (
      select c.value from cash_q c
      where c.company_id = sym.company_id and c.period_end <= coalesce(rev_now.latest_period_end, p_as_of)
      order by c.period_end desc limit 1
    ) cash_now on true
    left join lateral (
      select c.value from cash_q c
      where c.company_id = sym.company_id
        and c.period_end <= coalesce(rev_now.latest_period_end, p_as_of) - interval '12 months'
      order by c.period_end desc limit 1
    ) cash_prior on true
    left join lateral (
      select st.value from sti_q st
      where st.company_id = sym.company_id and st.period_end <= coalesce(rev_now.latest_period_end, p_as_of)
      order by st.period_end desc limit 1
    ) sti_now on true
    left join lateral (
      select st.value from sti_q st
      where st.company_id = sym.company_id
        and st.period_end <= coalesce(rev_now.latest_period_end, p_as_of) - interval '12 months'
      order by st.period_end desc limit 1
    ) sti_prior on true
  ),
  scored as (
    select
      base.*,
      base.price * base.shares_outstanding as market_cap,
      case when base.rev_ttm_prior is not null and base.rev_ttm_prior <> 0
        then (base.rev_ttm - base.rev_ttm_prior) / abs(base.rev_ttm_prior) else null end as rev_growth_yoy,
      case when base.rev_ttm is not null and base.rev_ttm <> 0 and base.gp_ttm is not null
        then base.gp_ttm / base.rev_ttm else null end as gross_margin,
      case when base.goodwill_now is not null and base.rev_ttm is not null and base.rev_ttm <> 0
        then (base.goodwill_now - coalesce(base.goodwill_prior, 0)) / base.rev_ttm else null end as goodwill_ratio_12mo,
      case when base.assets_prior is not null and (base.assets_prior - base.cash_prior - base.sti_prior) <> 0
        then ((base.assets_now - base.cash_now - base.sti_now) - (base.assets_prior - base.cash_prior - base.sti_prior))
             / abs(base.assets_prior - base.cash_prior - base.sti_prior)
        else null end as assets_ex_cash_growth,
      not (
        base.symbol like '%-%'
        or (base.sic_code ~ '^[0-9]+$' and (
          base.sic_code::int between 1000 and 1399
          or base.sic_code = '2911'
          or base.sic_code::int between 6000 and 6799
        ))
        or exists (select 1 from rb_universe_exclusions ex where ex.symbol = base.symbol)
      ) as structurally_eligible
    from base
    where base.symbol is not null
  ),
  base_tier as (
    select
      scored.*,
      case when goodwill_ratio_12mo is not null and goodwill_ratio_12mo >= 0.50 then 'exclude'
           when goodwill_ratio_12mo is not null and goodwill_ratio_12mo >= 0.15 then 'warn'
           else null end as acq_tier_before_checks
    from scored
  ),
  triggers as (
    select bt.company_id, bt.latest_period_end,
      (select j.period_end from gw_large_jumps j
       where j.company_id = bt.company_id and j.is_large
         and j.period_end > bt.latest_period_end - interval '12 months'
         and j.period_end <= bt.latest_period_end
       order by j.period_end desc limit 1) as triggering_quarter
    from base_tier bt
    where bt.acq_tier_before_checks = 'exclude'
  ),
  freq as (
    select t.company_id,
      (select count(*) from gw_large_jumps j
       where j.company_id = t.company_id and j.is_large
         and j.period_end > coalesce(t.triggering_quarter, t.latest_period_end) - interval '36 months'
         and j.period_end <= coalesce(t.triggering_quarter, t.latest_period_end)
      ) as large_jumps_36m
    from triggers t
  ),
  freq_other as (
    select bt.company_id,
      (select count(*) from gw_large_jumps j
       where j.company_id = bt.company_id and j.is_large
         and j.period_end > bt.latest_period_end - interval '36 months'
         and j.period_end <= bt.latest_period_end
      ) as large_jumps_36m
    from base_tier bt
    where bt.acq_tier_before_checks is distinct from 'exclude' and bt.goodwill_now is not null
  ),
  pre_deal as (
    select
      t.company_id,
      case when pre_rev_prior.rev_ttm is not null and pre_rev_prior.rev_ttm <> 0
        then (pre_rev_now.rev_ttm - pre_rev_prior.rev_ttm) / abs(pre_rev_prior.rev_ttm) else null end as pre_deal_growth,
      case when pre_rev_now.rev_ttm is not null and pre_rev_now.rev_ttm <> 0
        then (coalesce(pre_gw_now.value, 0) - coalesce(pre_gw_prior.value, 0)) / pre_rev_now.rev_ttm else null end as pre_deal_goodwill_ratio
    from triggers t
    join freq f on f.company_id = t.company_id and f.large_jumps_36m = 1
    left join lateral (
      select rq.period_end from rev_q rq
      where rq.company_id = t.company_id and rq.period_end < t.triggering_quarter
      order by rq.period_end desc limit 1
    ) pre_quarter on true
    left join lateral (
      select sum(q4.value) as rev_ttm from (
        select rq.period_end, rq.value from rev_q rq
        where rq.company_id = t.company_id and rq.period_end <= pre_quarter.period_end
        order by rq.period_end desc limit 4
      ) q4
    ) pre_rev_now on true
    left join lateral (
      select sum(q4.value) as rev_ttm from (
        select rq.period_end, rq.value from rev_q rq
        where rq.company_id = t.company_id
          and rq.period_end < coalesce(pre_quarter.period_end, t.triggering_quarter) - interval '12 months' + interval '1 month'
        order by rq.period_end desc limit 4
      ) q4
    ) pre_rev_prior on true
    left join lateral (
      select gw.value from gw_q gw
      where gw.company_id = t.company_id and gw.period_end <= pre_quarter.period_end
      order by gw.period_end desc limit 1
    ) pre_gw_now on true
    left join lateral (
      select gw.value from gw_q gw
      where gw.company_id = t.company_id
        and gw.period_end <= coalesce(pre_quarter.period_end, t.triggering_quarter) - interval '12 months'
      order by gw.period_end desc limit 1
    ) pre_gw_prior on true
  ),
  final as (
    select
      bt.*,
      coalesce(fr.large_jumps_36m, fo.large_jumps_36m) as large_goodwill_jumps_36m,
      pd.pre_deal_growth, pd.pre_deal_goodwill_ratio,
      case
        when bt.acq_tier_before_checks = 'exclude' then
          case
            when coalesce(fr.large_jumps_36m, 0) >= 2 then 'exclude'
            when coalesce(fr.large_jumps_36m, 0) = 1
              and pd.pre_deal_growth is not null and pd.pre_deal_growth >= 0.20
              and pd.pre_deal_goodwill_ratio is not null and pd.pre_deal_goodwill_ratio < 0.15
              then 'warn'
            else 'exclude'
          end
        when bt.acq_tier_before_checks = 'warn' then 'warn'
        when bt.assets_ex_cash_growth is not null and bt.rev_growth_yoy is not null
          and (bt.assets_ex_cash_growth - bt.rev_growth_yoy) >= 0.50 and bt.assets_ex_cash_growth >= 0.30
          then 'warn'
        else null
      end as tier
    from base_tier bt
    left join freq fr on fr.company_id = bt.company_id
    left join freq_other fo on fo.company_id = bt.company_id
    left join pre_deal pd on pd.company_id = bt.company_id
  ),
  resolved as (
    select
      final.*,
      (
        structurally_eligible
        and market_cap is not null and market_cap >= 3e8 and market_cap <= 5e10
        and adv_63d is not null and adv_63d >= 5e6
        and rev_ttm is not null and rev_ttm >= 1e8
        and rev_growth_yoy is not null and rev_growth_yoy >= 0.20
        and gross_margin is not null and gross_margin >= 0.50 and gross_margin <= 0.98
        and tier is distinct from 'exclude'
      ) as rule_passes
    from final
  ),
  inserted as (
    insert into public.rb_candidate_universe
      (as_of_date, symbol, company_id, market_cap, adv_63d, rev_ttm, rev_growth_yoy, gross_margin, sic_code, passes, rule_version,
       tier, large_goodwill_jumps_36m, pre_deal_growth, pre_deal_goodwill_ratio)
    select p_as_of, resolved.symbol, resolved.company_id, resolved.market_cap, resolved.adv_63d, resolved.rev_ttm,
      resolved.rev_growth_yoy, resolved.gross_margin, resolved.sic_code, resolved.rule_passes, p_rule_version,
      resolved.tier, resolved.large_goodwill_jumps_36m, resolved.pre_deal_growth, resolved.pre_deal_goodwill_ratio
    from resolved
    returning rb_candidate_universe.symbol, rb_candidate_universe.passes
  )
  select inserted.symbol, inserted.passes from inserted;
end;
$function$;
