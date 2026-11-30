-- holdings_valued: expose lifetime capital deployed (total_buy_cost) so
-- callers can compute a sane "Total Return %" instead of dividing by the
-- CURRENTLY-HELD-LOT-ONLY cost_basis column.
--
-- Bug: three UI call sites (app/holdings/page.jsx, app/accounts/page.jsx,
-- app/portfolios/page.jsx) compute a "Total Return %" / "Return %" stat as
-- lifetime total gain (net_gain, which already folds in realized gains from
-- any fully-closed-and-reopened lots per the 20261005 migration) divided by
-- `cost_basis` -- but `cost_basis` is explicitly documented (same migration)
-- as "the average-cost basis of the CURRENTLY HELD quantity only". When a
-- position fully closes and later reopens a smaller lot, the denominator
-- collapses to the new lot's tiny cost while the numerator still carries
-- the full historical realized P&L, producing a wildly exaggerated percent.
--
-- Verified against VT in the KISS portfolio: bought 907sh lifetime
-- ($143,134.34), sold all the way to 0 (realized a $4,658.79 loss), then
-- rebought a fresh 155sh lot ($24,460.66 cost_basis, today's open position).
-- net_gain = -$5,726.85 (realized -$4,658.79 + unrealized -$1,068.06).
-- Old "Total Return %" (net_gain + dividends) / cost_basis:
--   (-5726.85 + 307.12) / 24460.66 * 100 = -22.16%
-- New "Total Return %" (net_gain + dividends) / total_buy_cost:
--   (-5726.85 + 307.12) / 143134.34 * 100 = -3.79%
-- -3.79% matches the view's own net_gain_pct (net_gain / total_buy_cost =
-- -5726.85 / 143134.34 = -4.00%, which excludes dividends) -- the sane,
-- lifetime-capital-deployed denominator this view already uses internally
-- but never exposed as its own column.
--
-- Fix: expose total_buy_cost (already computed in the txn_agg/calcs CTEs,
-- unchanged) as a new final column. Additive only -- no other column
-- changes, so every existing caller is unaffected until it opts in.

create or replace view public.holdings_valued as
with txn_agg as (
  select
    t.holding_id,
    sum(case when tt.affects_quantity = 1
      then coalesce(t.amount, t.quantity * t.price_per_unit, 0) + coalesce(t.fees, 0)
      else 0 end) as total_buy_cost,
    sum(case when tt.affects_quantity = 1
      then coalesce(t.quantity, 0)
      else 0 end) as total_units_bought,
    sum(case when tt.affects_quantity = -1
      then coalesce(t.amount, t.quantity * t.price_per_unit, 0) - coalesce(t.fees, 0)
      else 0 end) as total_sell_proceeds,
    sum(case when tt.affects_quantity = -1
      then coalesce(t.quantity, 0)
      else 0 end) as total_units_sold,
    sum(case when tt.code = 'dividend' then coalesce(t.amount, 0) else 0 end) as total_dividends,
    sum(case when tt.code = 'interest' then coalesce(t.amount, 0) else 0 end) as total_interest,
    sum(case when tt.code = 'fee' then coalesce(t.amount, 0) else 0 end) as total_fees
  from transactions t
  join transaction_types tt on tt.code = t.txn_type
  group by t.holding_id
),
calcs as (
  select
    h.id,
    h.user_id,
    h.account_id,
    h.symbol,
    h.asset_type,
    h.name,
    h.quantity,
    h.notes,
    h.created_at,
    h.updated_at,
    h.price_override,
    h.simulator_key,
    h.interest_rate,
    h.maturity_date,
    md.dividend_yield,
    coalesce(h.price_override, md.price) as effective_price,
    md.fetched_at as last_price_sync,
    ta.total_buy_cost,
    ta.total_units_bought,
    ta.total_sell_proceeds,
    ta.total_units_sold,
    ta.total_dividends,
    ta.total_interest,
    ta.total_fees,
    case
      when h.asset_type = 'cash' then h.quantity
      when coalesce(ta.total_units_bought, 0) > 0 then ta.total_buy_cost / ta.total_units_bought * h.quantity
      else 0
    end as cost_basis_raw,
    case
      when h.asset_type <> 'cash' and coalesce(ta.total_units_bought, 0) > 0
        then coalesce(ta.total_sell_proceeds, 0) - (ta.total_buy_cost / ta.total_units_bought) * coalesce(ta.total_units_sold, 0)
      else 0
    end as realized_gain_raw
  from holdings h
  left join market_data md on md.symbol = h.symbol and md.asset_type = h.asset_type
  left join txn_agg ta on ta.holding_id = h.id
)
select
  id,
  user_id,
  account_id,
  symbol,
  asset_type,
  name,
  quantity,
  price_override,
  round(cost_basis_raw, 2) as cost_basis,
  round(coalesce(quantity * effective_price, cost_basis_raw, 0), 2) as current_value,
  round(coalesce(quantity * effective_price, cost_basis_raw, 0) - cost_basis_raw + realized_gain_raw, 2) as net_gain,
  case
    when asset_type <> 'cash' and coalesce(total_buy_cost, 0) <> 0
      then round((coalesce(quantity * effective_price, cost_basis_raw, 0) - cost_basis_raw + realized_gain_raw) / total_buy_cost * 100, 2)
    when asset_type = 'cash' and cost_basis_raw <> 0
      then round((coalesce(quantity * effective_price, cost_basis_raw, 0) - cost_basis_raw + realized_gain_raw) / cost_basis_raw * 100, 2)
    else null
  end as net_gain_pct,
  coalesce(total_dividends, 0) as total_dividends,
  coalesce(total_interest, 0) as total_interest,
  coalesce(total_fees, 0) as total_fees,
  effective_price as market_price,
  last_price_sync,
  simulator_key,
  interest_rate,
  maturity_date,
  dividend_yield,
  round(realized_gain_raw, 2) as realized_gain,
  round(coalesce(quantity * effective_price, cost_basis_raw, 0) - cost_basis_raw, 2) as unrealized_gain,
  round(coalesce(total_buy_cost, 0), 2) as total_buy_cost
from calcs;
