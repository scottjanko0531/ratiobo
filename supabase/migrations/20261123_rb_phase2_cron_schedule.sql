-- Phase 2 of docs/specs/rule-breaker-rule-based-universe.md, item 5:
-- monthly ingest -> rb_build_candidate_universe. Stops there -- no sync
-- into rb_companies, that's being built separately against the artifact.
--
-- scr-fundamentals-monthly and scr-prices-monthly are self-resuming
-- (cursor kept in rb_job_runs, see each function's own header comment)
-- and cap themselves to ~20-60 companies per invocation after a first
-- live test hit Supabase's CPU-time limit at a larger batch size -- so
-- they need to fire repeatedly, not once. Every 15 minutes across days
-- 6-9 covers the full ~6,000-company active universe many times over
-- (6,036 companies / ~20 per run for fundamentals = ~302 runs needed;
-- 4/hour x 24h x 3 days = 288 slots minimum, with days 7-8 as buffer if
-- day 6 alone isn't enough -- once a monthly pass completes, later
-- firings in the window no-op cheaply, so overshooting the slot count
-- costs nothing).
--
-- rb_build_candidate_universe is a single long-running SQL call, not
-- chunked -- EXPLAIN ANALYZE at 50/1000-company samples showed
-- ~280ms/10.3s (slightly superlinear, not alarming), extrapolating to
-- roughly 60-120s for the full ~6,000-company universe. The database's
-- global statement_timeout is 120s (configuration file default), which
-- is uncomfortably close, so this job explicitly raises its own
-- statement_timeout for just this one call rather than relying on the
-- global default. Scheduled for day 10, a full day after the 6-9 ingest
-- window ends, so it never races a still-running ingest cron.
select cron.schedule(
  'scr-fundamentals-monthly',
  '*/15 * 6-9 * *',
  $$
  select net.http_post(
    url := 'https://xuutmtfrpaxrzhwwokpk.supabase.co/functions/v1/scr-fundamentals-monthly',
    headers := jsonb_build_object('Content-Type','application/json','Authorization','Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inh1dXRtdGZycGF4cnpod3dva3BrIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODExODM3MDIsImV4cCI6MjA5Njc1OTcwMn0.w4deHPp5wGMJ-xBkfvXARZweb9iZCZMhtxGL6dofOeI'),
    body := '{}'::jsonb,
    timeout_milliseconds := 90000
  );
  $$
);

select cron.schedule(
  'scr-prices-monthly',
  '5-59/15 * 6-9 * *',
  $$
  select net.http_post(
    url := 'https://xuutmtfrpaxrzhwwokpk.supabase.co/functions/v1/scr-prices-monthly',
    headers := jsonb_build_object('Content-Type','application/json','Authorization','Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inh1dXRtdGZycGF4cnpod3dva3BrIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODExODM3MDIsImV4cCI6MjA5Njc1OTcwMn0.w4deHPp5wGMJ-xBkfvXARZweb9iZCZMhtxGL6dofOeI'),
    body := '{}'::jsonb,
    timeout_milliseconds := 90000
  );
  $$
);

select cron.schedule(
  'rb-build-candidate-universe-monthly',
  '0 15 10 * *',
  $$
  set statement_timeout = '600000';
  select rb_build_candidate_universe(current_date, 'rbu_v1');
  $$
);
