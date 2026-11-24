-- Fixes a real production failure in rb_build_candidate_universe found
-- via two live pg_cron test runs (docs/specs/rule-breaker-rule-based-
-- universe.md Phase 2): the previous version materialized rev_q/gp_q/
-- gw_q/assets_q/cash_q/sti_q to stop them being inlined and re-run per
-- company, but a materialized CTE result has no index -- so the ~11
-- per-company LATERAL lookups against those materialized sets each
-- still had to sequentially scan the WHOLE set, once per company
-- (~6,000x). That traded one O(n-per-company) problem for another of
-- similar magnitude; both runs hit the full 600s statement_timeout.
--
-- Real fix: no per-company correlated lookups against these CTEs at
-- all. Rank each metric's rows once with a window function
-- (row_number() over (partition by company_id order by period_end
-- desc)), then get "latest" (rn=1), "latest 4 summed" (rn<=4 grouped),
-- or "value/sum as of some company-specific boundary" via a plain JOIN
-- against rev_now's per-company latest_period_end followed by its own
-- window rank -- a hash join + one sort per metric, not N scans.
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
  rev_ranked as materialized (
    select *, row_number() over (partition by company_id order by period_end desc) as rn
    from rev_q
  ),
  rev_now as materialized (
    select company_id, sum(value) as rev_ttm, max(period_end) as latest_period_end
    from rev_ranked where rn <= 4
    group by company_id
  ),
  rev_prior_ranked as materialized (
    select rr.company_id, rr.period_end, rr.value,
      row_number() over (partition by rr.company_id order by rr.period_end desc) as rn
    from rev_ranked rr
    join rev_now rn0 on rn0.company_id = rr.company_id
    where rr.period_end < rn0.latest_period_end - interval '12 months' + interval '1 month'
  ),
  rev_prior as materialized (
    select company_id, sum(value) as rev_ttm
    from rev_prior_ranked where rn <= 4
    group by company_id
  ),
  gp_windowed as materialized (
    select gq.company_id, gq.value,
      row_number() over (partition by gq.company_id order by gq.period_end desc) as rn
    from gp_q gq
    join rev_now rn0 on rn0.company_id = gq.company_id
    where gq.period_end > rn0.latest_period_end - interval '12 months'
  ),
  gp_now as materialized (
    select company_id, sum(value) as gp_ttm from gp_windowed where rn <= 4 group by company_id
  ),
  gw_now_windowed as materialized (
    select gq.company_id, gq.value,
      row_number() over (partition by gq.company_id order by gq.period_end desc) as rn
    from gw_q gq
    join rev_now rn0 on rn0.company_id = gq.company_id
    where gq.period_end <= rn0.latest_period_end
  ),
  gw_now as materialized (select company_id, value from gw_now_windowed where rn = 1),
  gw_prior_windowed as materialized (
    select gq.company_id, gq.value,
      row_number() over (partition by gq.company_id order by gq.period_end desc) as rn
    from gw_q gq
    join rev_now rn0 on rn0.company_id = gq.company_id
    where gq.period_end <= rn0.latest_period_end - interval '12 months'
  ),
  gw_prior as materialized (select company_id, value from gw_prior_windowed where rn = 1),
  assets_now_windowed as materialized (
    select aq.company_id, aq.value,
      row_number() over (partition by aq.company_id order by aq.period_end desc) as rn
    from assets_q aq join rev_now rn0 on rn0.company_id = aq.company_id
    where aq.period_end <= rn0.latest_period_end
  ),
  assets_now as materialized (select company_id, value from assets_now_windowed where rn = 1),
  assets_prior_windowed as materialized (
    select aq.company_id, aq.value,
      row_number() over (partition by aq.company_id order by aq.period_end desc) as rn
    from assets_q aq join rev_now rn0 on rn0.company_id = aq.company_id
    where aq.period_end <= rn0.latest_period_end - interval '12 months'
  ),
  assets_prior as materialized (select company_id, value from assets_prior_windowed where rn = 1),
  cash_now_windowed as materialized (
    select cq.company_id, cq.value,
      row_number() over (partition by cq.company_id order by cq.period_end desc) as rn
    from cash_q cq join rev_now rn0 on rn0.company_id = cq.company_id
    where cq.period_end <= rn0.latest_period_end
  ),
  cash_now as materialized (select company_id, value from cash_now_windowed where rn = 1),
  cash_prior_windowed as materialized (
    select cq.company_id, cq.value,
      row_number() over (partition by cq.company_id order by cq.period_end desc) as rn
    from cash_q cq join rev_now rn0 on rn0.company_id = cq.company_id
    where cq.period_end <= rn0.latest_period_end - interval '12 months'
  ),
  cash_prior as materialized (select company_id, value from cash_prior_windowed where rn = 1),
  sti_now_windowed as materialized (
    select sq.company_id, sq.value,
      row_number() over (partition by sq.company_id order by sq.period_end desc) as rn
    from sti_q sq join rev_now rn0 on rn0.company_id = sq.company_id
    where sq.period_end <= rn0.latest_period_end
  ),
  sti_now as materialized (select company_id, value from sti_now_windowed where rn = 1),
  sti_prior_windowed as materialized (
    select sq.company_id, sq.value,
      row_number() over (partition by sq.company_id order by sq.period_end desc) as rn
    from sti_q sq join rev_now rn0 on rn0.company_id = sq.company_id
    where sq.period_end <= rn0.latest_period_end - interval '12 months'
  ),
  sti_prior as materialized (select company_id, value from sti_prior_windowed where rn = 1),
  -- shares_outstanding/shares_diluted still read scr_fundamentals directly
  -- (not through a materialized CTE), same as price/adv below -- these hit
  -- the real scr_fundamentals_company_metric_idx per company and were
  -- never part of the slow path.
  shares_now as materialized (
    select distinct on (f.company_id) f.company_id, f.value
    from scr_fundamentals f
    where f.metric = 'shares_outstanding' and f.filed_date <= p_as_of
      and f.id not in (select row_id from excluded_rows)
    order by f.company_id, f.filed_date desc
  ),
  diluted_now as materialized (
    select distinct on (f.company_id) f.company_id, f.value
    from scr_fundamentals f
    where f.metric = 'shares_diluted' and f.filed_date <= p_as_of
      and f.id not in (select row_id from excluded_rows)
    order by f.company_id, f.filed_date desc
  ),
  -- goodwill quarter-over-quarter deltas: gw_q is tiny (few companies have
  -- any goodwill history at all), so this per-row correlated TTM lookup
  -- is bounded by that small row count, not by the 6,000-company universe.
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
      coalesce(shares_now.value, diluted_now.value) as shares_outstanding,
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
      select avg(p.close * p.volume) as adv_63d from (
        select p.close, p.volume from scr_prices_daily p
        where p.company_id = sym.company_id and p.date <= p_as_of
        order by p.date desc limit 63
      ) p
    ) adv on true
    left join shares_now on shares_now.company_id = sym.company_id
    left join diluted_now on diluted_now.company_id = sym.company_id
    left join rev_now on rev_now.company_id = sym.company_id
    left join rev_prior on rev_prior.company_id = sym.company_id
    left join gp_now on gp_now.company_id = sym.company_id
    left join gw_now on gw_now.company_id = sym.company_id
    left join gw_prior on gw_prior.company_id = sym.company_id
    left join assets_now on assets_now.company_id = sym.company_id
    left join assets_prior on assets_prior.company_id = sym.company_id
    left join cash_now on cash_now.company_id = sym.company_id
    left join cash_prior on cash_prior.company_id = sym.company_id
    left join sti_now on sti_now.company_id = sym.company_id
    left join sti_prior on sti_prior.company_id = sym.company_id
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
