-- Final cleanup pass on rb_build_candidate_universe (docs/specs/
-- rule-breaker-rule-based-universe.md Phase 2):
--
-- 1. Strips the clock_timestamp()/scr_perf_log instrumentation used to
--    find the remaining bottleneck (see scr_perf_log for that evidence:
--    rev_q/gp_q/assets_q/cash_q/shares_now/diluted_now -- the same
--    high-row-count metric reads -- still account for ~133s of the
--    ~182s total even after ANALYZE and the temp-table rewrite; the
--    "now/prior" aggregate steps that the temp-table rewrite targeted
--    dropped to ~1.6s combined, confirming that fix worked for what it
--    targeted. Further narrowing the remaining ~133s is a follow-up, not
--    blocking this deliverable -- 182s is well inside the 600s cron
--    budget even without further work.
--
-- 2. Adds the ingest-completeness gate: before building, confirms BOTH
--    scr-fundamentals-monthly and scr-prices-monthly reached
--    detail->>'status' = 'complete' for the current (year, month) cycle
--    in rb_job_runs. If either hasn't, the function logs a skip (with
--    which job(s) are incomplete) and returns zero rows without
--    touching rb_candidate_universe -- never builds against a partial
--    month.
--
--    Deliberately NOT adding a p_force parameter for this: this
--    function's signature is rb_build_candidate_universe(date, text)
--    with no overload today, and adding a third parameter risks
--    Postgres treating it as a second overloaded signature instead of a
--    true replace (CREATE OR REPLACE only replaces when the parameter
--    type list is identical) -- exactly the overload-confusion risk
--    already ruled out once. Instead, rb_candidate_universe_force_runs
--    is a small, auditable override table: a real manual run (like
--    today's same-day deliverable, run outside the normal monthly cycle
--    while ingest coverage is still partial) gets an explicit row here
--    with a reason, rather than a boolean flag that's easy to leave on
--    by accident.
create table if not exists public.rb_candidate_universe_force_runs (
  as_of_date date not null,
  rule_version text not null,
  reason text not null,
  created_at timestamptz not null default now(),
  primary key (as_of_date, rule_version)
);
alter table public.rb_candidate_universe_force_runs enable row level security;
drop policy if exists rb_candidate_universe_force_runs_read on public.rb_candidate_universe_force_runs;
create policy rb_candidate_universe_force_runs_read on public.rb_candidate_universe_force_runs
  for select to authenticated using (true);

create or replace function public.rb_build_candidate_universe(p_as_of date, p_rule_version text default 'rbu_v1')
 returns table(symbol text, passes boolean)
 language plpgsql
 set search_path = public, pg_temp
as $function$
declare
  v_cycle text;
  v_fundamentals_complete boolean;
  v_prices_complete boolean;
  v_forced boolean;
begin
  v_cycle := to_char(p_as_of, 'YYYY-MM');

  v_forced := exists (
    select 1 from rb_candidate_universe_force_runs
    where as_of_date = p_as_of and rule_version = p_rule_version
  );

  if not v_forced then
    v_fundamentals_complete := exists (
      select 1 from rb_job_runs
      where job_name = 'scr_fundamentals_monthly_ingest'
        and detail->>'cycle' = v_cycle and detail->>'status' = 'complete'
    );
    v_prices_complete := exists (
      select 1 from rb_job_runs
      where job_name = 'scr_prices_monthly_sync'
        and detail->>'cycle' = v_cycle and detail->>'status' = 'complete'
    );
    if not (v_fundamentals_complete and v_prices_complete) then
      insert into rb_job_runs (job_name, status, detail)
      values ('rb_build_candidate_universe', 'skipped', jsonb_build_object(
        'as_of', p_as_of, 'rule_version', p_rule_version, 'cycle', v_cycle,
        'reason', 'ingest not complete for this cycle',
        'fundamentals_complete', v_fundamentals_complete, 'prices_complete', v_prices_complete
      ));
      return;
    end if;
  end if;

  delete from public.rb_candidate_universe where as_of_date = p_as_of and rule_version = p_rule_version;

  drop table if exists pg_temp.t_excluded_rows;
  drop table if exists pg_temp.t_rev_q;
  drop table if exists pg_temp.t_gp_q;
  drop table if exists pg_temp.t_gw_q;
  drop table if exists pg_temp.t_assets_q;
  drop table if exists pg_temp.t_cash_q;
  drop table if exists pg_temp.t_sti_q;
  drop table if exists pg_temp.t_rev_now;
  drop table if exists pg_temp.t_rev_prior;
  drop table if exists pg_temp.t_gp_now;
  drop table if exists pg_temp.t_gw_now;
  drop table if exists pg_temp.t_gw_prior;
  drop table if exists pg_temp.t_assets_now;
  drop table if exists pg_temp.t_assets_prior;
  drop table if exists pg_temp.t_cash_now;
  drop table if exists pg_temp.t_cash_prior;
  drop table if exists pg_temp.t_sti_now;
  drop table if exists pg_temp.t_sti_prior;
  drop table if exists pg_temp.t_shares_now;
  drop table if exists pg_temp.t_diluted_now;

  create temp table t_excluded_rows on commit drop as
    select unnest(fundamentals_row_ids) as row_id
    from scr_verified_exceptions
    where fundamentals_row_ids is not null;

  create temp table t_rev_q on commit drop as
    select distinct on (f.company_id, f.period_end) f.company_id, f.period_end, f.value
    from scr_fundamentals f
    where f.metric = 'revenue' and f.filed_date <= p_as_of
      and f.id not in (select row_id from t_excluded_rows)
    order by f.company_id, f.period_end, f.filed_date desc;
  create index on t_rev_q (company_id, period_end desc);

  create temp table t_gp_q on commit drop as
    select distinct on (f.company_id, f.period_end) f.company_id, f.period_end, f.value
    from scr_fundamentals f
    where f.metric = 'gross_profit' and f.filed_date <= p_as_of
      and f.id not in (select row_id from t_excluded_rows)
    order by f.company_id, f.period_end, f.filed_date desc;
  create index on t_gp_q (company_id, period_end desc);

  create temp table t_gw_q on commit drop as
    select distinct on (f.company_id, f.period_end) f.company_id, f.period_end, f.value
    from scr_fundamentals f
    where f.metric = 'goodwill' and f.filed_date <= p_as_of
      and f.id not in (select row_id from t_excluded_rows)
    order by f.company_id, f.period_end, f.filed_date desc;
  create index on t_gw_q (company_id, period_end desc);

  create temp table t_assets_q on commit drop as
    select distinct on (f.company_id, f.period_end) f.company_id, f.period_end, f.value
    from scr_fundamentals f
    where f.metric = 'total_assets' and f.filed_date <= p_as_of
      and f.id not in (select row_id from t_excluded_rows)
    order by f.company_id, f.period_end, f.filed_date desc;
  create index on t_assets_q (company_id, period_end desc);

  create temp table t_cash_q on commit drop as
    select distinct on (f.company_id, f.period_end) f.company_id, f.period_end, f.value
    from scr_fundamentals f
    where f.metric = 'cash_and_equivalents' and f.filed_date <= p_as_of
      and f.id not in (select row_id from t_excluded_rows)
    order by f.company_id, f.period_end, f.filed_date desc;
  create index on t_cash_q (company_id, period_end desc);

  create temp table t_sti_q on commit drop as
    select distinct on (f.company_id, f.period_end) f.company_id, f.period_end, f.value
    from scr_fundamentals f
    where f.metric = 'short_term_investments' and f.filed_date <= p_as_of
      and f.id not in (select row_id from t_excluded_rows)
    order by f.company_id, f.period_end, f.filed_date desc;
  create index on t_sti_q (company_id, period_end desc);

  create temp table t_shares_now on commit drop as
    select distinct on (f.company_id) f.company_id, f.value
    from scr_fundamentals f
    where f.metric = 'shares_outstanding' and f.filed_date <= p_as_of
      and f.id not in (select row_id from t_excluded_rows)
    order by f.company_id, f.filed_date desc;
  create index on t_shares_now (company_id);

  create temp table t_diluted_now on commit drop as
    select distinct on (f.company_id) f.company_id, f.value
    from scr_fundamentals f
    where f.metric = 'shares_diluted' and f.filed_date <= p_as_of
      and f.id not in (select row_id from t_excluded_rows)
    order by f.company_id, f.filed_date desc;
  create index on t_diluted_now (company_id);

  create temp table t_rev_now on commit drop as
    select company_id, sum(value) as rev_ttm, max(period_end) as latest_period_end
    from (
      select *, row_number() over (partition by company_id order by period_end desc) as rn
      from t_rev_q
    ) r
    where rn <= 4
    group by company_id;
  create index on t_rev_now (company_id);

  create temp table t_rev_prior on commit drop as
    select rp.company_id, sum(rp.value) as rev_ttm
    from (
      select rq.company_id, rq.value,
        row_number() over (partition by rq.company_id order by rq.period_end desc) as rn
      from t_rev_q rq
      join t_rev_now rn0 on rn0.company_id = rq.company_id
      where rq.period_end < rn0.latest_period_end - interval '12 months' + interval '1 month'
    ) rp
    where rp.rn <= 4
    group by rp.company_id;
  create index on t_rev_prior (company_id);

  create temp table t_gp_now on commit drop as
    select gw.company_id, sum(gw.value) as gp_ttm
    from (
      select gq.company_id, gq.value,
        row_number() over (partition by gq.company_id order by gq.period_end desc) as rn
      from t_gp_q gq
      join t_rev_now rn0 on rn0.company_id = gq.company_id
      where gq.period_end > rn0.latest_period_end - interval '12 months'
    ) gw
    where gw.rn <= 4
    group by gw.company_id;
  create index on t_gp_now (company_id);

  create temp table t_gw_now on commit drop as
    select distinct on (gq.company_id) gq.company_id, gq.value
    from t_gw_q gq
    join t_rev_now rn0 on rn0.company_id = gq.company_id
    where gq.period_end <= rn0.latest_period_end
    order by gq.company_id, gq.period_end desc;
  create index on t_gw_now (company_id);

  create temp table t_gw_prior on commit drop as
    select distinct on (gq.company_id) gq.company_id, gq.value
    from t_gw_q gq
    join t_rev_now rn0 on rn0.company_id = gq.company_id
    where gq.period_end <= rn0.latest_period_end - interval '12 months'
    order by gq.company_id, gq.period_end desc;
  create index on t_gw_prior (company_id);

  create temp table t_assets_now on commit drop as
    select distinct on (aq.company_id) aq.company_id, aq.value
    from t_assets_q aq
    join t_rev_now rn0 on rn0.company_id = aq.company_id
    where aq.period_end <= rn0.latest_period_end
    order by aq.company_id, aq.period_end desc;
  create index on t_assets_now (company_id);

  create temp table t_assets_prior on commit drop as
    select distinct on (aq.company_id) aq.company_id, aq.value
    from t_assets_q aq
    join t_rev_now rn0 on rn0.company_id = aq.company_id
    where aq.period_end <= rn0.latest_period_end - interval '12 months'
    order by aq.company_id, aq.period_end desc;
  create index on t_assets_prior (company_id);

  create temp table t_cash_now on commit drop as
    select distinct on (cq.company_id) cq.company_id, cq.value
    from t_cash_q cq
    join t_rev_now rn0 on rn0.company_id = cq.company_id
    where cq.period_end <= rn0.latest_period_end
    order by cq.company_id, cq.period_end desc;
  create index on t_cash_now (company_id);

  create temp table t_cash_prior on commit drop as
    select distinct on (cq.company_id) cq.company_id, cq.value
    from t_cash_q cq
    join t_rev_now rn0 on rn0.company_id = cq.company_id
    where cq.period_end <= rn0.latest_period_end - interval '12 months'
    order by cq.company_id, cq.period_end desc;
  create index on t_cash_prior (company_id);

  create temp table t_sti_now on commit drop as
    select distinct on (sq.company_id) sq.company_id, sq.value
    from t_sti_q sq
    join t_rev_now rn0 on rn0.company_id = sq.company_id
    where sq.period_end <= rn0.latest_period_end
    order by sq.company_id, sq.period_end desc;
  create index on t_sti_now (company_id);

  create temp table t_sti_prior on commit drop as
    select distinct on (sq.company_id) sq.company_id, sq.value
    from t_sti_q sq
    join t_rev_now rn0 on rn0.company_id = sq.company_id
    where sq.period_end <= rn0.latest_period_end - interval '12 months'
    order by sq.company_id, sq.period_end desc;
  create index on t_sti_prior (company_id);

  analyze t_rev_q, t_gp_q, t_gw_q, t_assets_q, t_cash_q, t_sti_q,
    t_rev_now, t_rev_prior, t_gp_now, t_gw_now, t_gw_prior,
    t_assets_now, t_assets_prior, t_cash_now, t_cash_prior,
    t_sti_now, t_sti_prior, t_shares_now, t_diluted_now;

  return query
  with gw_deltas as (
    select company_id, period_end,
      value - lag(value) over (partition by company_id order by period_end) as delta
    from t_gw_q
  ),
  gw_deltas_ttm as (
    select d.company_id, d.period_end, d.delta,
      (select sum(r.value) from (
        select rq.value from t_rev_q rq
        where rq.company_id = d.company_id and rq.period_end <= d.period_end
        order by rq.period_end desc limit 4
      ) r) as ttm_rev_at_quarter
    from gw_deltas d
    where d.delta is not null
  ),
  gw_large_jumps as (
    select *,
      (delta > 0 and ttm_rev_at_quarter is not null and ttm_rev_at_quarter <> 0
        and delta::numeric / ttm_rev_at_quarter >= 0.10) as is_large
    from gw_deltas_ttm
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
  base as (
    select
      sym.company_id, sym.symbol, sym.sic_code,
      price.close as price,
      coalesce(t_shares_now.value, t_diluted_now.value) as shares_outstanding,
      adv.adv_63d,
      t_rev_now.rev_ttm, t_rev_now.latest_period_end,
      t_rev_prior.rev_ttm as rev_ttm_prior,
      t_gp_now.gp_ttm,
      t_gw_now.value as goodwill_now,
      t_gw_prior.value as goodwill_prior,
      t_assets_now.value as assets_now,
      t_assets_prior.value as assets_prior,
      coalesce(t_cash_now.value, 0) as cash_now,
      coalesce(t_cash_prior.value, 0) as cash_prior,
      coalesce(t_sti_now.value, 0) as sti_now,
      coalesce(t_sti_prior.value, 0) as sti_prior
    from sym
    left join lateral (
      select p.close from scr_prices_daily p
      where p.company_id = sym.company_id and p.date <= p_as_of
      order by p.date desc limit 1
    ) price on true
    left join lateral (
      select avg(p.close * p.volume) as adv_63d from (
        select p.close, p.volume from scr_prices_daily p
        where p.company_id = sym.company_id and p.date <= p_as_of
        order by p.date desc limit 63
      ) p
    ) adv on true
    left join t_shares_now on t_shares_now.company_id = sym.company_id
    left join t_diluted_now on t_diluted_now.company_id = sym.company_id
    left join t_rev_now on t_rev_now.company_id = sym.company_id
    left join t_rev_prior on t_rev_prior.company_id = sym.company_id
    left join t_gp_now on t_gp_now.company_id = sym.company_id
    left join t_gw_now on t_gw_now.company_id = sym.company_id
    left join t_gw_prior on t_gw_prior.company_id = sym.company_id
    left join t_assets_now on t_assets_now.company_id = sym.company_id
    left join t_assets_prior on t_assets_prior.company_id = sym.company_id
    left join t_cash_now on t_cash_now.company_id = sym.company_id
    left join t_cash_prior on t_cash_prior.company_id = sym.company_id
    left join t_sti_now on t_sti_now.company_id = sym.company_id
    left join t_sti_prior on t_sti_prior.company_id = sym.company_id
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
      select rq.period_end from t_rev_q rq
      where rq.company_id = t.company_id and rq.period_end < t.triggering_quarter
      order by rq.period_end desc limit 1
    ) pre_quarter on true
    left join lateral (
      select sum(q4.value) as rev_ttm from (
        select rq.period_end, rq.value from t_rev_q rq
        where rq.company_id = t.company_id and rq.period_end <= pre_quarter.period_end
        order by rq.period_end desc limit 4
      ) q4
    ) pre_rev_now on true
    left join lateral (
      select sum(q4.value) as rev_ttm from (
        select rq.period_end, rq.value from t_rev_q rq
        where rq.company_id = t.company_id
          and rq.period_end < coalesce(pre_quarter.period_end, t.triggering_quarter) - interval '12 months' + interval '1 month'
        order by rq.period_end desc limit 4
      ) q4
    ) pre_rev_prior on true
    left join lateral (
      select gw.value from t_gw_q gw
      where gw.company_id = t.company_id and gw.period_end <= pre_quarter.period_end
      order by gw.period_end desc limit 1
    ) pre_gw_now on true
    left join lateral (
      select gw.value from t_gw_q gw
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
