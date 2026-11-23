-- Phase 2 of docs/specs/rule-breaker-rule-based-universe.md, item 2:
-- rb_build_candidate_universe(p_as_of, p_rule_version) implements the
-- rbu_v1 rule from raw quarterly scr_fundamentals data (NOT the
-- scr_anchors_asof/scr_metric_ttm_asof point-in-time backtest
-- materialization -- this is a live screen, not a backtest, so it uses
-- the latest-filed value per quarter, same convention Phase 0's original
-- rbu_v1 seed used). Idempotent per (as_of_date, rule_version): deletes
-- then reinserts just that slice, same pattern as
-- scr_rebuild_universe_membership.
--
-- Thresholds, unchanged from Phase 0/1: TTM revenue >= $100M; TTM revenue
-- growth >= 20% YoY; TTM gross margin 50-98%; market cap $0.3B-$50B
-- (price x shares_outstanding, diluted-shares fallback per Scott's
-- decision (a) on the multi-class XBRL gap -- no parser, just fall back);
-- 63-TRADING-day average dollar volume >= $5M (the 63 most recent
-- scr_prices_daily rows, not a 63-calendar-day window); SIC 1000-1399
-- (mining/oil/gas), 2911 (refining), 6000-6799 (financials) excluded;
-- tickers containing "-" (preferreds) excluded; anything in
-- rb_universe_exclusions skipped regardless of what it would otherwise
-- score.
create or replace function public.rb_build_candidate_universe(p_as_of date, p_rule_version text default 'rbu_v1')
 returns table(symbol text, passes boolean)
 language plpgsql
 set search_path = public, pg_temp
as $function$
begin
  delete from public.rb_candidate_universe where as_of_date = p_as_of and rule_version = p_rule_version;

  return query
  with sym as (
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
      coalesce(shares.value, diluted.value) as shares_outstanding,
      adv.adv_63d,
      rev_now.rev_ttm, rev_now.latest_period_end,
      rev_prior.rev_ttm as rev_ttm_prior,
      gp_now.gp_ttm
    from sym
    left join lateral (
      select p.close from scr_prices_daily p
      where p.company_id = sym.company_id and p.date <= p_as_of
      order by p.date desc limit 1
    ) price on true
    left join lateral (
      select f.value from scr_fundamentals f
      where f.company_id = sym.company_id and f.metric = 'shares_outstanding' and f.filed_date <= p_as_of
      order by f.filed_date desc limit 1
    ) shares on true
    left join lateral (
      select f.value from scr_fundamentals f
      where f.company_id = sym.company_id and f.metric = 'shares_diluted' and f.filed_date <= p_as_of
      order by f.filed_date desc limit 1
    ) diluted on true
    left join lateral (
      select avg(p.close * p.volume) as adv_63d from (
        select p.close, p.volume from scr_prices_daily p
        where p.company_id = sym.company_id and p.date <= p_as_of
        order by p.date desc limit 63
      ) p
    ) adv on true
    -- latest-filed value per distinct period_end, last 4 quarters as of p_as_of.
    -- The inner q4 subquery picks the top-4 periods FIRST; only then is sum()
    -- applied to just those 4 rows (an aggregate's own order by/limit would
    -- apply to the single aggregate row, not the rows being summed).
    left join lateral (
      select sum(q4.value) as rev_ttm, max(q4.period_end) as latest_period_end
      from (
        select q.period_end, q.value
        from (
          select distinct on (f.period_end) f.period_end, f.value
          from scr_fundamentals f
          where f.company_id = sym.company_id and f.metric = 'revenue' and f.filed_date <= p_as_of
          order by f.period_end, f.filed_date desc
        ) q
        order by q.period_end desc
        limit 4
      ) q4
    ) rev_now on true
    -- the 4 quarters immediately before rev_now's window (quarters 5-8 back), for YoY growth
    left join lateral (
      select sum(q4.value) as rev_ttm
      from (
        select q.period_end, q.value
        from (
          select distinct on (f.period_end) f.period_end, f.value
          from scr_fundamentals f
          where f.company_id = sym.company_id and f.metric = 'revenue' and f.filed_date <= p_as_of
            and f.period_end < coalesce(rev_now.latest_period_end, p_as_of) - interval '12 months' + interval '1 month'
          order by f.period_end, f.filed_date desc
        ) q
        order by q.period_end desc
        limit 4
      ) q4
    ) rev_prior on true
    left join lateral (
      select sum(q4.value) as gp_ttm
      from (
        select q.period_end, q.value
        from (
          select distinct on (f.period_end) f.period_end, f.value
          from scr_fundamentals f
          where f.company_id = sym.company_id and f.metric = 'gross_profit' and f.filed_date <= p_as_of
            and f.period_end > coalesce(rev_now.latest_period_end, p_as_of) - interval '12 months'
          order by f.period_end, f.filed_date desc
        ) q
        order by q.period_end desc
        limit 4
      ) q4
    ) gp_now on true
  ),
  scored as (
    select
      base.*,
      base.price * base.shares_outstanding as market_cap,
      case when base.rev_ttm_prior is not null and base.rev_ttm_prior <> 0
        then (base.rev_ttm - base.rev_ttm_prior) / abs(base.rev_ttm_prior) else null end as rev_growth_yoy,
      case when base.rev_ttm is not null and base.rev_ttm <> 0 and base.gp_ttm is not null
        then base.gp_ttm / base.rev_ttm else null end as gross_margin,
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
  final as (
    select
      scored.*,
      (
        structurally_eligible
        and market_cap is not null and market_cap >= 3e8 and market_cap <= 5e10
        and adv_63d is not null and adv_63d >= 5e6
        and rev_ttm is not null and rev_ttm >= 1e8
        and rev_growth_yoy is not null and rev_growth_yoy >= 0.20
        and gross_margin is not null and gross_margin >= 0.50 and gross_margin <= 0.98
      ) as rule_passes
    from scored
  ),
  inserted as (
    insert into public.rb_candidate_universe
      (as_of_date, symbol, company_id, market_cap, adv_63d, rev_ttm, rev_growth_yoy, gross_margin, sic_code, passes, rule_version)
    select p_as_of, final.symbol, final.company_id, final.market_cap, final.adv_63d, final.rev_ttm,
      final.rev_growth_yoy, final.gross_margin, final.sic_code, final.rule_passes, p_rule_version
    from final
    returning rb_candidate_universe.symbol, rb_candidate_universe.passes
  )
  select inserted.symbol, inserted.passes from inserted;
end;
$function$;
