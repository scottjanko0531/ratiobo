-- Rule Breaker rule-based universe spec (docs/specs/rule-breaker-rule-based-
-- universe.md), Phase 0, item 2. rb_candidate_universe was originally
-- created live via execute_sql (not apply_migration), so it never got a
-- tracked migration at all. This file both backfills the repo's record and
-- is applied once via apply_migration so Supabase's own migration history
-- finally has an entry for it. Guarded so it is a safe no-op against the
-- live table, which already exists with this exact schema (independently
-- verified column-by-column against prod before writing this file).
--
-- rb_candidate_universe is shared, computed, read-only-to-clients data (the
-- monthly rbu_v1 screen output), not user-owned, so per CLAUDE.md's RLS
-- convention it gets a `_read` policy in this same migration. The live
-- table currently has RLS enabled but ZERO policies (service_role-only
-- access) -- this migration adds the missing read policy to bring it in
-- line with every other shared/computed table in this repo.
CREATE TABLE IF NOT EXISTS public.rb_candidate_universe (
  as_of_date      date NOT NULL,
  symbol          text NOT NULL,
  company_id      uuid,
  market_cap      numeric,
  adv_63d         numeric,
  rev_ttm         numeric,
  rev_growth_yoy  numeric,
  gross_margin    numeric,
  sic_code        text,
  passes          boolean NOT NULL,
  rule_version    text NOT NULL,
  created_at      timestamptz DEFAULT now(),
  PRIMARY KEY (as_of_date, symbol, rule_version)
);

ALTER TABLE public.rb_candidate_universe ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS rb_candidate_universe_read ON public.rb_candidate_universe;
CREATE POLICY rb_candidate_universe_read ON public.rb_candidate_universe
  FOR SELECT TO authenticated USING (true);
