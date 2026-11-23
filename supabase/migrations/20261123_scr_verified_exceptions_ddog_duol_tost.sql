-- scr_fundamentals is append-only, so the stray shares_outstanding rows
-- left behind by a reverted tag-fallback experiment during the Rule
-- Breaker Phase 1 investigation (docs/specs/rule-breaker-rule-based-
-- universe.md) cannot be deleted. scr_verified_exceptions already exists
-- (company-level: company_id, cik, reason, evidence, verified_by,
-- verified_at -- see its Altaba/YHOO row from 2026-11-07) for exactly this
-- purpose, so this records one row per affected company here rather than
-- creating a new table.
insert into public.scr_verified_exceptions (company_id, cik, reason, evidence, verified_by)
select v.company_id, v.cik, v.reason, v.evidence, 'claude_phase1_rule_breaker_investigation'
from (values
  ('a88bc529-1d5f-4c36-af6c-96e0efa32de2'::uuid, '0001561550',
   'DDOG (Datadog) has 3 shares_outstanding rows under xbrl_tag=CommonStockSharesOutstanding (period_end 2018-12-31/2019-09-30/2019-12-31, ids 16075728-16075730) inserted while testing a us-gaap fallback for the dei:EntityCommonStockSharesOutstanding gap. The fallback was reverted in code (scripts/backfill/lib/fundamentalsCore.mjs) because this tag is dead pre-IPO/pre-dual-class-conversion data for DDOG (two of the three values are literally 0), not a live combined share count.',
   'Verified via live SEC companyfacts data: us-gaap:CommonStockSharesOutstanding has only 4 raw entries for DDOG ever, all 2018-2019, two with val=0. Verified harmless: the stale value fails every scr_universe_membership market-cap threshold for any 2020+ as_of_date, so no downstream membership output is affected by these rows remaining.'),
  ('caf73f1c-4358-4e43-9259-57b719b20a69'::uuid, '0001562088',
   'DUOL (Duolingo) has 3 shares_outstanding rows under xbrl_tag=CommonStockSharesOutstanding (period_end 2020-06-30/2020-12-31/2021-12-31, ids 16076295-16076297) inserted while testing a us-gaap fallback for the dei:EntityCommonStockSharesOutstanding gap. The fallback was reverted in code (scripts/backfill/lib/fundamentalsCore.mjs) because this tag stops being filed after 2021-12-31 for DUOL and is frozen at a stale share count for any later as_of_date, not a live combined share count.',
   'Verified via live SEC companyfacts data: us-gaap:CommonStockSharesOutstanding has only 5 raw entries for DUOL, none after fiscal 2021. Not individually confirmed harmless the way DDOG/TOST were (the frozen 16,645,000-share value happens to still pass some market-cap thresholds in later months) -- flagged here specifically so any future query joining on this metric is aware the value is stale, not current.'),
  ('6a82bac4-eb39-40de-9a4e-4b8179450956'::uuid, '0001650164',
   'TOST (Toast) has 3 shares_outstanding rows under xbrl_tag=CommonStockSharesOutstanding (period_end 2020-12-31/2021-09-30/2021-12-31, ids 16077660-16077662) inserted while testing a us-gaap fallback for the dei:EntityCommonStockSharesOutstanding gap. The fallback was reverted in code (scripts/backfill/lib/fundamentalsCore.mjs) because this tag is dead pre-restructuring data for TOST (two of the three values are literally 0), not a live combined share count.',
   'Verified via live SEC companyfacts data: us-gaap:CommonStockSharesOutstanding has only 4 raw entries for TOST ever, all 2020-2021, two with val=0. Verified harmless: the stale value fails every scr_universe_membership market-cap threshold for any 2022+ as_of_date, so no downstream membership output is affected by these rows remaining.')
) as v(company_id, cik, reason, evidence)
where not exists (
  select 1 from public.scr_verified_exceptions e
  where e.company_id = v.company_id and e.verified_by = 'claude_phase1_rule_breaker_investigation'
);
