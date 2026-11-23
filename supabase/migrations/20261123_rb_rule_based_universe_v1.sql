-- Rule Breaker rule-based universe spec (docs/specs/rule-breaker-rule-based-
-- universe.md), Phase 0, item 1. This reproduces a migration that was
-- ALREADY applied directly to prod by a different Claude session (claude.ai
-- chat) on 2026-11-23, tracked in Supabase's own migration history as
-- "rb_rule_based_universe_v1" -- this file exists so the repo has a matching
-- record, per that spec's own Phase 0 task list. Every statement below is
-- independently verified against the live database (not assumed from the
-- spec's own narrative) before being written as a guarded no-op.

-- 1. Point-in-time backup of rb_companies before the Fool-feed replacement
-- changes below. CREATE TABLE ... AS has no native IF NOT EXISTS in
-- Postgres for the "AS SELECT" form, so this guards via a DO block instead
-- -- running this again must never silently re-snapshot a DIFFERENT (now
-- already-changed) rb_companies into a table whose name implies a specific
-- point in time.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'rb_companies_backup_20261123'
  ) THEN
    EXECUTE 'CREATE TABLE public.rb_companies_backup_20261123 AS SELECT * FROM public.rb_companies';
    EXECUTE 'ALTER TABLE public.rb_companies_backup_20261123 ENABLE ROW LEVEL SECURITY';
  END IF;
END $$;

-- 2. source check constraint widened: 'fool','our' (original two) plus the
-- new 'screen' (rule-based universe passes) and '13f' (Phase 4, quarterly
-- fund-13F feed) values.
ALTER TABLE public.rb_companies DROP CONSTRAINT IF EXISTS rb_companies_source_check;
ALTER TABLE public.rb_companies
  ADD CONSTRAINT rb_companies_source_check
  CHECK (source = ANY (ARRAY['fool'::text, 'our'::text, 'screen'::text, '13f'::text]));

-- 3. New columns: status_reason explains why a row is active/inactive
-- (e.g. "own pick: always kept", "kept: EDGAR data incomplete, rules not
-- applied", or a specific rbu_v1 pass/fail reason); data_gap flags a name
-- whose EDGAR data was too incomplete for the rbu_v1 rules to evaluate at
-- all, so it was deliberately left as-is rather than evaluated on partial
-- data.
ALTER TABLE public.rb_companies ADD COLUMN IF NOT EXISTS status_reason text;
ALTER TABLE public.rb_companies ADD COLUMN IF NOT EXISTS data_gap boolean NOT NULL DEFAULT false;
