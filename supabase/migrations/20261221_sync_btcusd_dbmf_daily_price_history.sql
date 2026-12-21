-- BTC-USD (stopped 2026-09-08) and DBMF (stopped 2026-09-11) daily closes
-- were also only ever backfilled once; kiss-portfolio-backtest reads both
-- (BTC-USD as the pre-FBTC bitcoin proxy, DBMF for the managed-futures
-- split). Added to the benchmarks sync alongside USFR. BTC-USD is stored
-- under its own symbol, separate from the "BTC" rows the resize-rule sync
-- writes.
select cron.schedule(
  'sync-asset-price-history-benchmarks-daily',
  '22 5 * * *',
  $$
  SELECT net.http_post(
    url     := 'https://xuutmtfrpaxrzhwwokpk.supabase.co/functions/v1/sync-asset-price-history?symbols=QQQ,IWM,BIL,USFR,BTC-USD,DBMF',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body    := '{}'::jsonb
  );
  $$
);
