-- Rule Breaker daily pipeline retired. The rb-refresh slice jobs and
-- rb-compute (scheduled in 20261020_schedule_rule_breaker_pipeline.sql)
-- were removed from cron.job by hand around 2026-11-20 (last rb_job_runs
-- row is 2026-11-20) with no migration recording it. This makes the repo
-- match prod. It is guarded so it does nothing where the jobs are already
-- gone (prod), and removes them anywhere they were re-created from the
-- 20261020 migration (e.g. a fresh local/branch database).
--
-- The Rule Breaker UI is the claude.ai artifact; nothing reads rb_scores,
-- rb_fundamentals or rb_weekly_bars. The edge functions (rb-refresh,
-- rb-compute) stay deployed and the tables and their data stay in place as
-- a historical record.
--
-- Deliberately untouched: rb-build-candidate-universe-monthly,
-- scr-fundamentals-monthly, scr-prices-monthly, fwd-test-daily.
do $$
declare
  j text;
begin
  foreach j in array array[
    'rb-refresh-slice-0-daily',
    'rb-refresh-slice-1-daily',
    'rb-refresh-slice-2-daily',
    'rb-refresh-slice-3-daily',
    'rb-compute-daily'
  ] loop
    if exists (select 1 from cron.job where jobname = j) then
      perform cron.unschedule(j);
    end if;
  end loop;
end $$;
