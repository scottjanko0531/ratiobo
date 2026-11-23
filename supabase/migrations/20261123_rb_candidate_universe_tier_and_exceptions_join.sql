-- Schema prep for the acquisition_driven two-tier rule (Scott's revisions
-- to Phase 2 step 4, docs/specs/rule-breaker-rule-based-universe.md).
-- Applied ahead of the actual threshold logic, which is held pending a
-- decision on an ambiguous case (CRDO) found during the required dry run
-- -- see the Phase 2 report. Both changes here are safe/additive on
-- their own and don't change rb_build_candidate_universe's behavior
-- until the function body itself is updated.

-- 'warn' or 'exclude'; null/none when the acquisition signal doesn't fire.
alter table public.rb_candidate_universe add column if not exists tier text;

-- Generalizes scr_verified_exceptions (company-level only until now) so
-- rb_build_candidate_universe can anti-join against the SPECIFIC bad
-- scr_fundamentals rows (the DDOG/DUOL/TOST stray shares_outstanding
-- rows from the Phase 1 tag-fallback experiment), not just skip a whole
-- company's data. An array, not a scalar column, because
-- scr_verified_exceptions has a one-row-per-company unique constraint
-- (discovered the hard way -- a first attempt to insert one row per bad
-- id violated it) and each of these 3 companies has 3 bad rows.
alter table public.scr_verified_exceptions add column if not exists fundamentals_row_ids bigint[];

update public.scr_verified_exceptions e
set fundamentals_row_ids = bad.ids
from (
  select v.company_id, array_agg(v.id order by v.id) as ids
  from scr_fundamentals v
  where v.id in (16077660,16077661,16077662,16075728,16075729,16075730,16076295,16076296,16076297)
  group by v.company_id
) bad
where e.company_id = bad.company_id;
