# RatioBo — Near-Term Inflation Signal Validation (CPI vs PPI)

**Status:** v1.0 (Nov 28, 2026). Not started.
**Owner:** Scott · **Builder:** Claude Code
**Repo location:** `docs/specs/nearterm-inflation-signal-validation.md`
**Decisions log:** create `docs/specs/nearterm-inflation-signal-validation-decisions.md` (D-n / JC-n)
**Related:**
- `nearterm-signal-validation-scope.md`: what this signal drives live;
- `growth-inflation-indicator-gaps-decisions.md`: the PPI series investigation, Steps 1–4;
- `supabase/functions/nearterm-signal-backtest`: today's scoring tool.

---

## 0. Why this exists

The near-term inflation composite (`NEARTERM_INFL_SIGNALS`: CPI momentum 0.20, PPI trend 0.20, WTI 3M 0.10, WTI shock 0.15, copper 0.10, dollar 0.10, UMich 1-year 0.10, tariff 0.05) is half of the signal that currently tilts all three regime-driven portfolios at maximum strength (λ = 0.5, toward Reflation). The PPI investigation reported its hit rate as **22.5%** (n = 227, CI 17.5–28.3%), "below chance", whichever PPI series feeds it.

**That number may say as much about the scoring as about the signal.** In `nearterm-signal-backtest/index.ts`, the setup is:
- **The outcome is three-way.** It's "up" / "down" / "flat", where "flat" means 3-month-ahead CPI YoY lands within **±1.00pp** (`CPI_MIN_GAP`) of today's 3-month average. That dead band was built for the slow *structural* crossover, and a 3-month move rarely clears it.
- **The composite never calls "flat".** `callFor` returns up, down or no call.
- **So every call made in a "flat" month counts as a miss.**

If most months are "flat", a hit rate near 20–30% is roughly what a *perfect* direction-caller would score, and "below chance" isn't established. Until that's untangled, we don't know:
- whether the composite is actually bad;
- whether CPI or PPI carries the useful information;
- whether the PPIACO-vs-PPIFIS choice matters.

This spec answers those questions in order: scoring first, then each input, then the composite, then any change, which goes through shadow first.

---

## 1. Questions this spec must answer

1. **Is the 22.5% a scoring artifact?** What is the right accuracy measure and the right "chance" baseline for this signal?
2. **CPI vs PPI:** which input, if either, predicts 3-month-ahead inflation direction, and does PPI add anything once you know CPI's own momentum?
3. **Which PPI** (PPIACO all-commodities, PPIFIS final demand, or WPSFD49207 finished goods) carries more signal, if any does?
4. **Base effects:** is CPI momentum's relationship to the future *mechanically* mean-reverting, because of the month dropping out of the YoY calculation, and would a base-effect-aware CPI forecast beat the vote-based composite?
5. **Composite:** with honest scoring, does the current composite beat simple benchmarks out of sample? Does any pre-registered candidate beat it?
6. **Recommendation** for the live inflation half of the near-term signal: keep / modify / replace / drop. Any change goes through a shadow lane before it can move portfolios.

## 2. Non-goals and standing rules

1. **No live changes.** No edits to:
   - `NEARTERM_INFL_SIGNALS` or its Deno mirrors;
   - `update-regime-portfolio-targets`, `update-regime-shadow-targets`;
   - portfolio rows, λ, or weight tables.

   Phase 4 may *propose* a change; activation is a separate decision by Scott.
2. **Pre-register.** Each phase's tests and pass criteria are committed to the decisions log *before* that phase's results are computed. Report results that miss; don't re-cut the analysis afterward.
3. **Real-time honesty:**
   - An input is usable on an issue date only if it had been *released* by that date. CPI and PPI release mid-month for the prior month. Use release calendars, or a conservative fixed lag of +15 days for CPI/PPI and +1 day for market series; log which.
   - Where FRED/ALFRED vintages exist, run the headline result once on first-release vintages as a robustness check. PPI revises more than CPI.
4. **Overlapping windows.** All inference uses Newey-West HAC standard errors (Bartlett kernel, lag = horizon − 1) or block bootstrap. Wilson CIs alone are not enough.
5. **Reuse the existing tooling.** Extend `nearterm-signal-backtest` (or a sibling script in `scripts/`). Load the signal definitions from the shared modules; don't copy them. Output is report files plus committed result fixtures.
6. **Stop at the end of every phase** with a report. Run `check-rls.sql` (must be 0); the test suite stays green.

---

## 3. Data

| Series | Source | Notes |
|---|---|---|
| CPI-U headline (CPIAUCSL), core CPI (CPILFESL) | FRED | Monthly, SA. YoY and 3-month Δ computed exactly as `fetch-macro-data` does. |
| Core PCE (PCEPILFE) | FRED | Secondary target. |
| PPIACO | FRED | Current live composite input (NSA). |
| PPIFIS | FRED | Headline final demand (SA), from Nov 2009. |
| WPSFD49207 | FRED | Finished goods (SA), from 1947. Pre-2010 splice partner (`ppi_final_demand_spliced_history`). |
| WTI, copper, broad dollar (DTWEXBGS), UMich 1-year | Same sources `nearterm-signal-backtest` already uses | Context inputs. |

**Window:** 2000-01 to the latest resolvable month. Additional cuts:
- 2010-11 onward (native PPIFIS);
- pre-2020 vs 2020+ (post-pandemic regime).

---

## 4. Phases

### Phase 0 — Data sanity and scoring audit (no new modeling)

**0a. Live-value sanity.**
- Confirm the live CPI YoY (3.95%) and PPI Final Demand YoY (6.52%) against the latest BLS releases (CPI and PPI news release tables).
- Confirm PPIFIS YoY is computed on the SA index from matching months.
- Explain any gap over 0.1pp. If 6.52% is right, note which components drive it.

**0b. Reproduce the baseline.** Re-run today's scoring and reproduce 22.5% / n = 227 exactly.

**0c. Decompose the outcome distribution.** For the 3-month horizon, report the share of months whose outcome was up / down / flat under the 1.00pp band.

**0d. Score the same calls under four rules** and report all of them:

| Rule | Definition |
|---|---|
| R1 | Current rule (three-way outcome, ±1.00pp band). |
| R2 | Direction only: a hit when sign(call) = sign(actual Δ), on months where \|actual Δ\| > 0.10pp. |
| R3 | Conditional on a non-flat outcome: R1 restricted to months where the outcome cleared the band. |
| R4 | Rank correlation (Spearman) between the composite *score* (continuous, before the threshold) and the realized Δ, with a HAC t-statistic. This is the information coefficient (IC). |

**0e. Proper baselines** for each rule:
- **R1:** the hit rates of "always flat" (not achievable by this composite, but it shows the ceiling problem), "always up" and "always down".
- **R2:** the base rate of up moves.
- **Persistence:** predict that the next 3-month Δ has the same sign as the last 3-month Δ.
- **Random:** a random up/down caller matched to the composite's own call frequencies, 10,000 draws, giving the 95% band.

**0f. Report** the composite's score under R1–R4 against each baseline. Conclude explicitly whether "below chance" survives under R2 and R4.

**Acceptance:** 0a resolved; 0b reproduced exactly; full table for R1–R4 against all baselines.

**Decision D-1** (Scott): which rule(s) become the official scoring for this signal going forward. Proposed: **R2 + R4 as primary, R1 reported for continuity.**

---

### Phase 1 — Input-level tests: CPI vs PPI (and the rest, for context)

**Pre-register first.** Commit the 1a–1e definitions and the 1f criteria to the decisions log before computing anything.

Signals, each as the **continuous value** the vote is built from:
- `cpi_mom3` (CPI YoY 3-month Δ, the live input);
- `core_cpi_mom3`;
- `ppiaco_mom3` (live), `ppifis_mom3`, `wpsfd_mom3`, `ppi_spliced_mom3`;
- WTI 3M %, WTI shock, copper 3M %, dollar 3M %, UMich 1-year level.

Targets: Δ in **headline CPI YoY** over the next 3 months (primary); also 6 and 12 months, Δ core CPI YoY over 3 months, and Δ core PCE YoY over 3 months.

**1a. Univariate IC.** Spearman and Pearson against each target, with HAC t-statistics. Report on the full sample and on each sub-sample.

**1b. Vote hit rates.** Each input's own −1/0/+1 vote at its current threshold, scored under the D-1 rule, against the baselines from 0e.

**1c. Sign stability.** Flag any input whose IC is *negative* (contrarian) on the full sample or in both sub-samples. A consistently negative IC means the vote's sign is backwards for this target.

**1d. Incremental value: does PPI add to CPI?** HAC regression:
`ΔCPI(t→t+3) = a + b₁·cpi_mom3 + b₂·ppi_mom3 + b₃·base_effect + e`
for each PPI variant. Report b₂'s sign and t-statistic, and the out-of-sample R² gain (expanding window, see 1g) from adding PPI.

**1e. Base-effect control.** Define `base_effect(t)` = the sum of the CPI month-over-month % changes that *drop out* of the YoY window over the next 3 months (months t−11 to t−9), minus their trailing 12-month average. Run it as its own predictor and as a control in 1d.

The hypothesis to test: much of CPI momentum's apparent predictive relationship, positive or negative, is this mechanical base effect.

**1f. Pre-registered criteria for a "useful input":**
- IC same sign in both sub-samples;
- full-sample |HAC t| ≥ 2;
- out-of-sample (1g) directional accuracy under R2 ≥ the base rate + 5pp, with the bootstrap 95% CI excluding the base rate.

A **PPI variant beats CPI** only if (a) it meets the useful-input criteria and (b) its b₂ in 1d is significant with CPI momentum *and* the base effect included.

**1g. Out-of-sample method** (used throughout):
- an expanding window, first training window 2000–2009;
- refit monthly;
- predict 3 months ahead;
- no future data in any fitted coefficient or threshold.

**Acceptance:** a table per input × target × metric; the 1d regression table for each PPI variant; the 1e base-effect results; a plain-English verdict on CPI vs PPI and on which PPI.

---

### Phase 2 — Composite candidates (out of sample, pre-registered)

**Pre-register** the candidate list and the selection rule before running.

| Candidate | Definition |
|---|---|
| C0 | Live composite as-is (PPIACO, current weights and thresholds). |
| C1 | C0 with PPIFIS (spliced) in place of PPIACO, current threshold. |
| C2 | C0 with PPIFIS spliced and the percentile-recalibrated threshold from PPI Step 2. |
| C3 | C0 with contrarian-signed inputs (Phase 1c) sign-flipped, and inputs that failed the useful-input criteria dropped. Remaining weights rescaled proportionally. No weight fitting. |
| C4 | **Mechanical base-effect forecast**, no votes: projected 3-month-ahead CPI YoY = current YoY + (assumed MoM over the next 3 months − MoM dropping out), with the assumed MoM = trailing 6-month average MoM. Call up/down from the sign of the projected Δ. |
| C5 | C4 plus a single regression overlay with the inputs that passed Phase 1 (fitted on an expanding window, coefficients shrunk toward 0 with ridge, λ chosen on training data only). |
| B | Persistence baseline (0e). |

**Scoring:**
- under the D-1 rule(s), out of sample (1g);
- for each candidate: R2 accuracy with bootstrap CI, IC with HAC t, Brier score of the implied probability where the candidate yields one (C5), and call frequency.
- **Sub-samples:** pre-2020, 2020+, and 2010-11+ (native PPIFIS).

**Selection rule (pre-registered):** a candidate is **eligible to replace C0** only if all four hold:
- it beats C0 **and** persistence on R2, with the bootstrap CI of the difference excluding 0;
- its IC is positive in both sub-samples;
- its calls aren't mostly "no call" (call frequency ≥ 40% of months);
- the result holds on first-release vintages, as far as vintages exist.

Among the eligible candidates, prefer the simplest: C4 over C5, and fewer inputs over more.

**Acceptance:** the full candidate table, which candidates are eligible, and the reason for each one that isn't.

---

### Phase 2c — Near-term GROWTH composite candidates (added 2026-11-30, from the regime-portfolio-backtest Phase 2 growth diagnosis)

**Finding this responds to:** the live near-term growth composite structurally cannot call falling growth — Payrolls (3M avg) and Retail Sales vote on nominal-dollar thresholds that rarely flip negative short of an outright contraction, so the reconstructed key was never `fg_*` across ~12 years, including 2022 (a real growth scare under persistent inflation) and 2020-Q2. Confirmed as a property of production's own calibration (`lib/simulatorKeys.js`), not a reconstruction artifact — full evidence in `docs/specs/regime-portfolio-backtest-decisions.md`'s Phase 2 item-2c write-up.

**Pre-register before running** (same discipline as Phase 2's inflation candidates).

| Candidate | Definition |
|---|---|
| G1 | Payrolls and Retail Sales re-expressed in REAL terms (CPI-deflated), or measured against their own trailing trend, with symmetric ± thresholds — not nominal-dollar, not asymmetric. |
| G2 | G1 plus ISM PMI headline as the New Orders proxy (New Orders itself has no historical source before 2025-12). |
| B | Persistence baseline, same convention as every other phase in this spec. |

**Pass test includes**: the reconstructed key must actually read `fg_*` during 2022 and 2020-Q2 — these are the two real growth-scare windows the current composite misses entirely. A candidate that still can't see them doesn't pass, regardless of its other statistics. Otherwise, score and select per the same out-of-sample / bootstrap-CI discipline as Phase 2.

---

### Phase 2b — Medium-term composite follow-up (added 2026-11-29, from the negative-IC diagnosis)

**Pre-register before running.** This phase exists because `/macro/grid`'s Scorecard surfaced a statistically significant NEGATIVE information coefficient for the medium-term inflation composite (`MEDTERM_I`), diagnosed in `nearterm-inflation-signal-validation-decisions.md`'s "Medium-term composite negative-IC diagnosis" section. That diagnosis found: the IC math itself is sound (sign-sanity test passes); three of five inputs, 63% of the composite's weight (10Y Breakeven, Unit Labor Costs YoY, Capacity Utilization), are each individually negative and significant; the result holds pre-2020, post-2020, and ex-COVID; and Breakeven/ULC both flip to *positive* when scored against the future CPI *level* rather than its *change*, suggesting a mean-reversion relationship that direction-of-change scoring miscasts as contrarian. Confirmed separately: no live portfolio-target code path reads the medium-term composite's `forward_key`/`forward_confidence` today — this phase is pure signal validation, not an urgent live-risk fix.

**2b-i. Medium-term inflation inputs, scored against the future LEVEL.** For each of the 5 `MEDTERM_I` inputs (10Y Breakeven, 10-Year Expected Inflation, Unit Labor Costs, M2, Capacity Utilization): test against the future CPI YoY *level* (not its change), with a **no-change level forecast** (today's CPI YoY, carried forward) as the baseline. Report **skill = MAE(no-change baseline) − MAE(model)** — positive skill means the input beats the honest zero-information level forecast. Real-time where possible: pull real ALFRED vintages via an actual **edge-function run using the `FRED_API_KEY` Supabase secret** (not a local keyless `fredgraph.csv` proxy, which is what the prior diagnosis had to fall back to for lack of local secret access — this phase should do it properly).

**2b-ii. Candidates**, same eligibility rules as Phase 2:
| Candidate | Definition |
|---|---|
| M0 | Current medium-term composite, as-is. |
| M1 | M0 with Capacity Utilization's sign flipped (per the diagnosis's finding that it's genuinely contrarian on direction-of-change, not just mean-reverting). |
| M2 | Level-target reframing: only the inputs that individually beat the no-change level baseline (2b-i), recombined for a level target instead of a change target. |
| B | Persistence / no-change level forecast (2b-i's own baseline). |

**2b-iii. MEDTERM_G (growth axis) audit.** The growth half of the medium-term composite has never been backtested at all (confirmed in the diagnosis). Run a Phase-0-style audit: R1-R4 scoring, real-time (release-lag applied, same JC-2 convention), against proper baselines (base rate, persistence, call-frequency-matched random). This is the first time this axis has been looked at — treat it with the same "don't assume it's fine" rigor Phase 0 applied to the near-term composite.

**No changes to live targets, tilts, or the medium-term composite itself** — same standing rule as everywhere else in this spec. This phase runs in the normal phase sequence (after Phase 1/2's near-term work, unless Scott reprioritizes it).

---

### Phase 3 — What the result means for the live signal (report only)

1. **Today's reading** under C0 and each eligible candidate: score, call and confidence.
2. **Would today's live tilt still trigger?** Combine the eligible candidate with the *unchanged* growth half, using the exact live pipeline logic: 3-day smoothing, 60% floor, 7-day hold, λ formula. Reuse `_shared/regimeShiftRules.ts`.
3. **Historical churn:** months where the near-term key would differ (C0 vs candidate) over 2010+, and the implied λ-weighted bucket changes for the three regime-driven portfolios, using the legacy weight table they're configured with.
4. **Hand-off:** state what the separate near-term *portfolio* backtest (`nearterm-signal-validation-scope.md` §4) must test before any candidate drives money. This spec validates the inflation *signal*; whether tilting on it *earns* anything is that backtest's job.

**Decision D-2** (Scott), chosen from:
- (a) keep C0;
- (b) move a candidate into a shadow lane (`update-regime-shadow-targets`) for **at least 8 weeks** before any live switch;
- (c) remove the inflation half's influence on tilting until the portfolio backtest exists;
- (d) other.

No option is implemented in this spec.

---

### Phase 4 (only if D-2 = b) — Shadow lane

- Add the chosen candidate as a shadow inflation input. It is computed daily and written only to the shadow tables, next to C0.
- Show a side-by-side panel on the Macro page's regime section: C0 vs the candidate, the live key vs the shadow key, and the date each changed.
- After 8 weeks, report: agreement rate, the shadow key's would-be tilts, and any realized CPI outcomes in the window. Switching live is decision **D-3** (Scott), behind its own commit and a regression test proving nothing else changed.

---

## 5. Deliverables

- `docs/specs/nearterm-inflation-signal-validation-report.md`: one section per phase, with verdicts in plain English at the top of each.
- `tests/fixtures/nearterm-infl-validation/*.json`: monthly panel (signals, targets, vintage flags) and per-phase results.
- Extended `nearterm-signal-backtest`, or `scripts/nearterm-infl-validation.(js|ts)`: reproducible, reading the shared signal definitions.
- Unit tests:
  - the R1–R4 scorers on synthetic data with known answers;
  - the base-effect calculation against a hand-computed month;
  - the out-of-sample harness can't see the future (a test that a planted future spike doesn't change past predictions);
  - HAC standard error against a reference value.

## 6. Decisions summary

| # | Decision | When | Proposed default |
|---|---|---|---|
| D-1 | Official scoring rule | End of Phase 0 | R2 + R4 primary; R1 for continuity |
| D-2 | What to do with the live inflation half | End of Phase 3 | Shadow lane (b) if a candidate is eligible; otherwise (c) is worth considering |
| D-3 | Switch live after shadow | End of Phase 4 | Scott decides on the shadow evidence |

**Interim note (not part of this spec's scope):** λ on the three regime-driven portfolios is a separate, open decision for Scott. This spec doesn't change it and doesn't need to wait on it.
