# Spec: Rule Breaker screen without the Motley Fool feed (rule-based candidate universe)

**Project:** RatioBo · Supabase `xuutmtfrpaxrzhwwokpk` · repo `scottjanko0531/ratiobo`
**Date:** 2026-11-23
**Why:** Scott is cancelling Motley Fool Epic Plus. Until now, the Rule Breaker screen's list of candidates came from Fool picks plus Scott's own additions. This spec replaces the Fool feed with a rule-based universe built from the EDGAR data already in the `scr_*` tables, plus a quarterly 13F feed of picks from growth fund managers.

**Ground rules (same as earlier specs):**
- Build phase by phase. Stop after each phase, report, and wait for Scott to confirm before starting the next.
- Keep the append-only and point-in-time rules. No look-ahead and no survivorship bias.
- Never change or deactivate rows with `source='our'`.
- Cost matters: the research platform was shut down because of cost. Each phase must say what it adds in storage and cron load.
- Don't delete any data without Scott's explicit OK.

---

## Phase 0: Already done in prod by Claude (chat), 2026-11-23. Bring the repo in line.

These changes were made directly in the production database. The repo needs matching migration files so it stays the source of truth.

1. **Migration `rb_rule_based_universe_v1`** (applied via `apply_migration`):
   - Created backup table `rb_companies_backup_20261123` (full copy of `rb_companies` before changes, RLS on).
   - `rb_companies_source_check` now allows `'fool','our','screen','13f'`.
   - New columns on `rb_companies`: `status_reason text`, `data_gap boolean not null default false`.
2. **Table `rb_candidate_universe`** (created via `execute_sql`, not `apply_migration`, so it is missing from the migration history; please add a migration for it):
   - PK `(as_of_date, symbol, rule_version)`; columns `company_id, market_cap, adv_63d, rev_ttm, rev_growth_yoy, gross_margin, sic_code, passes, created_at`. RLS on.
   - Seeded with `as_of_date = 2026-11-05` (the last date with prices), `rule_version = 'rbu_v1'`: 149 rows, 101 passing.
3. **Rule `rbu_v1`:**
   - TTM revenue ≥ $100M. The TTM is calculated directly from the last 4 vs. prior 4 calendar quarters in `scr_fundamentals` (latest-filed value per quarter, `filed_date <= as_of`).
   - TTM revenue growth ≥ 20%.
   - TTM gross margin between 50% and 98%. Margins above 98% are treated as bad tags.
   - Market cap $0.3B–$50B. Calculated as price × `shares_outstanding`, falling back to `shares_diluted`.
   - 63-day average dollar volume ≥ $5M (`scr_prices_daily`).
   - Excluded SIC codes: 1000–1399 (mining, oil and gas), 2911 (refining), 6000–6799 (financials).
   - Tickers containing `-` (preferreds) excluded.
4. **`rb_companies` changes:**
   - +74 rows with `source='screen'`, active.
   - 18 Fool names that pass stayed active. `LIF` counts as passing: it trades as `LIFX` in `scr_*`, so it was not duplicated.
   - 18 Fool names whose EDGAR data is incomplete were kept with `data_gap=true` (ALNY, CAVA, ANAB, MTZ, UPST, VKTX, BNTX, CPRT, CRWD, GRAB, LEGN, MNDY, ONON, RGEN, TBBB, VIK, NTDOY, TOITF).
   - 76 Fool names that fail were set `active=false` with a `status_reason`.
   - All 43 `our` names are untouched (`status_reason='own pick: always kept'`).
   - **Active total: 153.** That fits inside the 4 existing `rb-refresh` slices (offsets 0–150, 50 each).

**Phase 0 tasks:**
- Add migration files that reproduce items 1–2 exactly. They must be no-ops against prod (`if not exists` / guarded).
- Frontend: the screen UI must show `source='screen'` and `'13f'` rows. Check every filter, tab or badge that assumes `source in ('fool','our')`. Show `status_reason` on hover, and a "data gap" badge where `data_gap=true`.
- Confirm that `rb-refresh` and `rb-compute` ran cleanly on the first weekday after the change: all 4 slices `ok`, `rb-compute` not skipped for "refresh incomplete", and no thrown errors. Report symbols in `failures` (likely new tickers Yahoo doesn't resolve). Set `yahoo_symbol` where needed.
- Note for Scott: scores are cross-sectional percentiles. Changing the universe moves everyone's scores, so a one-time jump in existing names' scores is expected and is not a bug.

---

## Phase 1: Fix the EDGAR TTM coverage gap (do before anything is automated)

**Finding:** `scr_metric_ttm_asof` has no 2026-10-31 TTM revenue for many large growth names that do have clean quarterly data in `scr_fundamentals`. Examples are DDOG, NET, DUOL, TOST and SHOP. DDOG has all quarters through 2026-09-30, including a derived Q4. So these names never entered the `a_growth` universe. CRWD has **zero** `revenue` rows, which is probably an unmapped XBRL revenue tag.

**Tasks:**
1. Find out why the TTM builder skipped these companies. Possible causes: a universe-membership prerequisite, anchor-set logic (`scr_vm_anchor_set` / `scr_anchors_asof`), or fiscal-quarter alignment. Fix it.
2. Find and fix the revenue-tag mapping gap. Start with CRWD, then count how many active, liquid companies have no revenue rows.
3. Report how many companies per month were wrongly excluded from `a_growth` / `broad_liquid` over 2016–2026.
4. **Flag for Scott, but do not rerun:** if the gap is material, the Phase 4 Rule Breaker backtest universe was missing some well-known growth names. Report its size. Scott will decide whether a rerun is worth the cost.

---

## Phase 2: Monthly universe refresh (Scott approved monthly EDGAR ingest only)

1. Turn the EDGAR fundamentals ingest (`scr-ingest`) back on as a **monthly** job: run on the 6th, after most 10-Q/10-K filing deadlines. Also re-enable the minimum daily price sync needed for market cap and ADV. If the cheaper option is a monthly snapshot of 63 trading days, use that instead. Do **not** re-enable `fwd-test-daily` or any backtest jobs.
2. Wrap the `rbu_v1` logic in a SQL function `rb_build_candidate_universe(p_as_of date, p_rule_version text default 'rbu_v1')`. It inserts into `rb_candidate_universe` and is idempotent per `(as_of_date, rule_version)`. Use the TTM fix from Phase 1. Keep the self-computed 4-quarter TTM as a cross-check and log mismatches.
3. Write a sync function `rb_sync_companies_from_universe(p_as_of date)`:
   - Insert new passing symbols as `source='screen'`, `active=true`.
   - Set `screen` names to `active=false` only after they **fail 2 consecutive monthly runs**, so names don't flip in and out.
   - Apply the same rules to remaining `fool` names. Re-evaluate `data_gap` names once their data is complete.
   - Never touch `source='our'`.
   - Write every change to a new append-only table `rb_companies_changes (changed_at, symbol, field, old, new, reason, as_of_date)`.
4. **Capacity:** if active names would exceed 200, either add a 5th `rb-refresh` slice cron or rank the new candidates by revenue growth and admit the top ones. Report which option you chose and its cost.
5. Cron: build, then sync, then (the next weekday) the normal daily `rb-refresh` / `rb-compute`.
6. **Cost review (report only, no deletes):** list the `scr_*` tables that are only used by the abandoned backtests, with their sizes (e.g. `scr_vm_*`, `scr_phase4c_*`, `scr_fwd_ret_mat*_backup`, `scr_metric_recheck*`). `scr_fundamentals` alone is ~1.6 GB. Recommend what could be archived or dropped. Scott decides.

---

## Phase 3: Ratings for new names (needed before any new name can be a "Rule Breaker")

`rb-compute` computes `c5` (customer appeal) **only** from `rb_ratings.appeal`. `td`, `moat` and `mgmt` blend into c1, c2 and c4 when present. New `screen` / `13f` names have no ratings, so `c5` is null and `met` can never reach 6.

**Tasks:**
1. Build a backlog view: active symbols with no `rb_ratings` row for the RB-strategy user.
2. Produce Claude ratings (td, moat, mgmt, appeal, on the existing 1–5 scale) for the backlog using the existing `rb-ingest-ratings` path and the same rubric as the current ratings. Remember that sign 5 is defined as customer appeal, including B2B supply-chain position. Do it in batches, with the rationale stored in `rb_ratings_history`.
3. UI: show "unrated" instead of a low sign-5 score for symbols that have no rating.
4. Going forward: any symbol newly added by the Phase 2 sync goes into the rating backlog automatically.

---

## Phase 4: Quarterly 13F feed (stand-in for the human judgment the Fool provided)

`rb_holders_13f` currently holds 27 hand-entered Q2 2026 rows, which only annotate existing symbols. Replace it with a real ingest.

1. **Fund list** (resolve the CIKs from EDGAR and store them in a new table `rb_13f_funds (cik, name, active)`): ARK Investment Management, Baillie Gifford, Coatue, D1 Capital, Durable Capital, Lone Pine, Sands Capital, Tiger Global, Whale Rock. Scott may add more.
2. **Edge function `rb-13f-ingest`:**
   - Pull each fund's latest 13F-HR information table from EDGAR. Send a proper `User-Agent` and stay under 10 requests per second.
   - Map CUSIPs to tickers via `scr_securities` / `scr_ticker_history`.
   - Store full positions point-in-time. Extend `rb_holders_13f` with `cik, cusip, shares, value_usd, prior_shares, period_of_report, filed_date`, or create `rb_13f_positions`.
   - Compute changes: `new`, `added` (+25% or more in shares), `trimmed`, `exited`.
3. **Candidate rule:** a symbol is a 13F candidate if **2 or more tracked funds** opened or added to it this quarter, or if any fund's new position is at least 1% of its portfolio. It must also pass the size, liquidity and sector parts of `rbu_v1` (not the growth or margin parts). Insert as `source='13f'`. A symbol that already exists keeps its source, and the 13F signal is shown alongside it.
4. **Cron:** quarterly, on Feb 20, May 20, Aug 20 and Nov 20 (after the 45-day filing deadline). Run it once now for Q3 2026 (filings due Nov 14, 2026).
5. UI: in the company detail view, a "Fund activity" line listing which funds opened or added to the stock last quarter.

---

## Phase 5: Forward log (the only way to learn whether this beats the old Fool feed)

1. Append-only table `rb_forward_log (log_date, symbol, source, score, met, screen, action, quality, price_close)`. Fill it with a weekly snapshot every Friday after `rb-compute`.
2. Quarterly report (SQL view plus a small dashboard card): equal-weight forward 3-, 6- and 12-month returns by cohort (`screen`, `13f`, legacy `fool`, `our`), and for the top-ranked names (score ≥ 60) vs. the rest, all compared with QQQ. Use `asset_price_history` for prices and QQQ, which is already synced daily.
3. No backfill. The log starts on the first Friday after Phase 0 is confirmed.

---

## Phase 6 (needs Scott's decision first; don't build without it)

The backtest found that the six signs as scored don't beat QQQ after costs. Options for Scott:
- Present the score as a **ranking for manual review**: hide the automated Buy / Half size labels, or relabel them as "Review".
- Down-weight or test-remove sign 3 (past price gains) and sign 6 (looks overvalued). The multibagger research points the other way: free cash flow and buying near lows.
- Make the quality overlay the main sort key.

Don't change scoring weights or action logic until Scott picks one.

---

## Acceptance checks (every phase)
- `rb-refresh` slices cover every active symbol, and `rb-compute` is not skipped.
- No new RLS-disabled tables.
- `rb_companies_changes` explains every activation and deactivation.
- Report the cost delta: rows and storage added, and new cron jobs with their schedules.
