-- Backtest-only ETFs in asset_price_history (regime-portfolio-backtest and
-- friends) were backfilled once and went stale in late Sept 2026. Re-pulled
-- in full on 2026-12-21; this job keeps them current.
--
-- Separate job from sync-asset-price-history-benchmarks-daily so a failure
-- here can't take the benchmark/cash-leg symbols down with it. Several of
-- these pay monthly, so early in the month the sync's dividend check makes
-- many of them full re-pulls on the same run: measured 16s for 9 forced full
-- re-pulls, so ~35s worst case for all 18 -- well inside the edge timeout.
select cron.schedule(
  'sync-asset-price-history-backtest-etfs-daily',
  '23 5 * * *',
  $$
  SELECT net.http_post(
    url     := 'https://xuutmtfrpaxrzhwwokpk.supabase.co/functions/v1/sync-asset-price-history?symbols=BKLN,HYG,IEF,EFA,EEM,SHY,TIP,EDV,SCHP,XLB,XLE,XLF,XLI,XLK,XLP,XLU,XLV,XLY',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body    := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
  $$
);
