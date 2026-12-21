-- Known ex-dividend dates per symbol, for the asset resize rules.
--
-- Two jobs (2026-12-21, after VTIP's vol_regime rule tripped on dividends,
-- not volatility):
--   1. sync-asset-price-history upserts every dividend event Yahoo reports
--      (source = 'yahoo_finance') and re-pulls a symbol's FULL adjusted
--      history when a new one appears, so asset_price_history stays on one
--      dividend-adjusted basis instead of splicing old- and new-basis rows.
--   2. compute-asset-resize-signals' vol_regime rule ignores the one-day
--      return on any ex_date listed here.
-- source = 'manual' rows cover distributions Yahoo hasn't posted yet (it can
-- lag several days); a later Yahoo row for the same date overwrites it.
create table if not exists asset_dividend_events (
  symbol text not null,
  ex_date date not null,
  amount numeric,
  source text not null default 'yahoo_finance',
  note text,
  created_at timestamptz not null default now(),
  primary key (symbol, ex_date)
);

alter table asset_dividend_events enable row level security;

create policy asset_dividend_events_read on asset_dividend_events
  for select to authenticated using (true);

-- VTIP's December 2026 distribution: raw close fell $0.78 (48.71 -> 47.93)
-- on 12/17 with no market move, and still had no Yahoo dividend event on
-- 12/21. Per-share amount derived from the booked 12/21 payment: $3,951.33
-- over 5,514 VTIP shares held across the three Wells portfolios.
insert into asset_dividend_events (symbol, ex_date, amount, source, note)
values ('VTIP', '2026-12-17', 0.7166, 'manual',
        'Yahoo had not posted this event as of 2026-12-21; amount derived from the booked 12/21 dividend ($3,951.33 / 5,514 sh).')
on conflict (symbol, ex_date) do nothing;
