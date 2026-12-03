-- scr_scoring_preflight() computes max(fetched_at) over scr_fundamentals
-- (5.4M rows) and scr_prices_daily (13.4M rows), neither of which had an
-- index on fetched_at -- every call did a full (parallel) sequential scan.
-- Confirmed directly: the scr_prices_daily half alone took 19.6s via
-- EXPLAIN ANALYZE, comfortably past the RPC role's statement_timeout --
-- this is what made monthly-data-refresh's "Gate on scr_scoring_preflight()"
-- step fail with "canceling statement due to statement timeout" right
-- after a real, successful data refresh.
--
-- Fix: a plain btree index on fetched_at lets Postgres satisfy max() via
-- an Index Only Scan Backward + LIMIT 1 instead of a scan. Verified after
-- creating these indexes directly: scr_scoring_preflight() end-to-end
-- dropped from timing out (>19.6s) to 83ms.

create index if not exists scr_prices_daily_fetched_at_idx on public.scr_prices_daily (fetched_at);
create index if not exists scr_fundamentals_fetched_at_idx on public.scr_fundamentals (fetched_at);
