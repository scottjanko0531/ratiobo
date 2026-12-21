-- USFR daily closes in asset_price_history had stopped at 2026-09-08 (its
-- one-time backfill). The daily sync only covers asset_resize_rule_config
-- symbols plus this benchmarks job, and USFR was in neither -- while the
-- KISS, All Weather Alpha and regime-portfolio backtests all use USFR as the
-- cash leg (KISS carries the last close forward, so its cash earned 0%
-- after 9/08). The live spot price (market_data, sync-market-data) was
-- unaffected.
--
-- This job was originally scheduled by hand with no migration; recorded here
-- with USFR added. cron.schedule upserts by job name.
select cron.schedule(
  'sync-asset-price-history-benchmarks-daily',
  '22 5 * * *',
  $$
  SELECT net.http_post(
    url     := 'https://xuutmtfrpaxrzhwwokpk.supabase.co/functions/v1/sync-asset-price-history?symbols=QQQ,IWM,BIL,USFR',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body    := '{}'::jsonb
  );
  $$
);
