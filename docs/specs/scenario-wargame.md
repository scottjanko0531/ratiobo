# RatioBo — Scenario War-Game Engine

**Status:** v0.2 (Nov 27, 2026). This version replaces v0.1.
- **Done:** Phases 0–4.
- **Remaining, in this build order:** **5 → 7 → 6 → 8**. v0.1 had 6 before 7; the reason for the swap is in §4.
- Phase 5 is ready to build. Phases 7, 6 and 8 are fully scoped, but each starts only on Scott's go-ahead after the previous phase's review.

**Owner:** Scott · **Builder:** Claude Code
**Repo location:** `docs/specs/scenario-wargame.md` (replace v0.1). **Decisions log:** `docs/specs/scenario-wargame-decisions.md`. Continue the D-n and JC-n numbering from there.
**Fixtures:** `tests/fixtures/scenario-params-phase0.json`, `tests/fixtures/scenario-golden-phase0.json` (unchanged; the golden test is permanent).

---

## 0. Purpose

The War Game page (`/war-game`) runs named events (debt-ceiling standoff, oil shock, Fed hike, and so on) through a shock → sensitivity → lag model. It shows:
- the effect on 20 macro metrics;
- the regime;
- All Weather asset-class returns;
- Scott's own portfolios.

All of it is decision support only.

v0.1 ported Scott's spreadsheet prototype. Phases 0–4 did that and found several problems in the prototype; the fixes are below. The remaining phases fix the model's known structural weaknesses:
- **Phase 5:** the Fed's reaction isn't fed back into the paths; horizons stop at 12 months; the regime rule is a proxy.
- **Phase 7:** the sensitivities have never been tested against history.
- **Phase 6:** adds a probability-weighted view built on a tested engine.

---

## 1. State of the build after Phases 0–4

| Phase | Commit(s) | What exists now |
|---|---|---|
| 0 | `524a9fb` | Baseline mapping, documentation of the production classifier, live snapshot. Findings in the decisions log. |
| 1 | `1bb7747` | `lib/scenarioEngine.js` (pure, `runScenario`, `mode: "sheet_parity"` only); `lib/data/scenarios.js` and `lib/data/scenarioBaselineLogic.js`; golden parity on all 12 presets. |
| 2 | `7bf9eae` | `scenario_model_versions`, `scenarios` and `scenario_probability_history` tables (RLS); `upsert-scenario` (admin allowlist via `SCENARIO_ADMIN_USER_IDS`); `production_lean` regime mode. |
| 3 | `965e95e` | `/war-game` page in the nav: header strip, shock panel, projection table, regime rows, asset rows, custom scenarios. |
| 4 | `354480c` | `lib/portfolioImpact.js`, `lib/data/portfolios.js`, portfolio-impact panels; model version `v2-live-2026-11` (active). |

**Model versions:**
- `phase0-sheet-2026-11-21`: inactive, permanent parity target.
- `v1-live-2026-11`: deprecated.
- `v2-live-2026-11`: active.

**Tests:** 61 files, 974 passing. The test glob is `tests/**/*.test.{js,ts}` (JC-7); `lib/__tests__/` doesn't run.

### Facts established in Phases 0–4 that later phases depend on

1. **Baselines aren't uniform:**
   - `deficit_pct_gdp` lives in `big_cycle_metrics` (JC-4).
   - `umich_1y_exp` = `Consumer Inflation Expectations`.`metadata.umich_1yr`, dated by `metadata.umich_date`.
   - The real as-of date sits in a different metadata key per series (`reference_period`, …), or nowhere. `last_fetched_at` is *not* an as-of date (JC-3).
2. **Real fed funds in RatioBo = FEDFUNDS − CPI YoY** (`fetch-macro-data` ~l.340). The active model uses that definition (`real_ff_deflator: cpi_yoy`) and a direct FEDFUNDS carry base (~3.88) (D-9).
3. **The regime "references" are crossover slow lines, not 3-year averages,** despite the column names `gdp_3y_avg` / `cpi_3y_avg`:

   | Axis | Fast line | Slow line | Dead band |
   |---|---|---|---|
   | Growth | 2-quarter average of real GDP YoY | 4-quarter average | `GROWTH_MIN_GAP` 0.80, plus the potential-GDP floor (`isGrowthExpanding`) |
   | Inflation | 3-month average of CPI YoY | 9-month average | `CPI_MIN_GAP` 1.00 |

   Inside a dead band the axis is in **Persistence**: no confirmed change, and the previous state holds (`resolveAxisState`).
4. **`production_lean`** (Phase 2) compares projected YoY *levels* against today's *fixed* slow lines. It's a proxy. On the presets, 33 of 36 cells are "not confirmed", 3 confirm, and 6 lean differently from the sheet rule.
5. **RatioBo has three regime-detection code paths** (nightly, live recompute, raw fallback). The war-game must call shared functions from `lib/simulatorKeys.js`, never copy the logic.
6. **Portfolio impact:**
   - `nb` blends linearly between the engine's 7.5- and 17-year duration returns, using Bond Lens `effective_duration` where it's available (13 of 34 holdings) (JC-13).
   - FRN/bill tickers (`USFR`, `TFLO`, `SGOV`, `BIL`) get `cash_frn`; sweep cash gets `cash_frn_no_haircut` (D-6).
   - `alt_*` buckets are shown as "not modeled".

---

## 2. Goals / non-goals for the remaining phases

**Goals**
- **Phase 5:** a monthly, time-stepped engine to month 24 with an endogenous Fed. The regime is computed with RatioBo's real fast/slow crossover on simulated monthly paths. Bill stress follows a realistic time path. Adds +18 and +24 month columns and a monthly chart.
- **Phase 7:** an honest test of the sensitivities against historical episodes, using pass/fail criteria registered before the runs.
- **Phase 6:** a probability-weighted expected path, Monte Carlo bands, and a way to score Scott's probabilities once events resolve.

**Non-goals (unchanged)**
- No writes to portfolio targets, tilts, holdings, trades or regime tables.
- No new external data feeds in production code. Phase 7 may use a one-time, committed history fixture (§4, Phase 7a).
- No automatic changes to sensitivities or probabilities.

---

## 3. Standing rules (tightened)

1. **Decision support only.** Nothing in war-game code writes outside the three `scenario_*` tables.
2. **The golden test is permanent.** `phase0-sheet-2026-11-21` in `sheet_parity` mode must match `scenario-golden-phase0.json` within 1e-9 forever.
3. **Model versions are immutable.** Any change to parameters or formulas that alters any output creates a new version. Old versions are never edited. The page always states which version it ran.
4. **Regression gates between modes.** `time_stepped` with `fedFeedback: false`, step shock profiles and `bill_stress_profile: "legacy"` must reproduce `sheet_parity` for the same params at months 3, 6 and 12, within 1e-9. This must hold for **both** `phase0-sheet` and `v2-live`.
5. **Reuse, don't re-derive.** Regime logic calls the shared functions (`resolveAxisState`, `isGrowthExpanding`, `isInflationAccelerating`, `isLaborDeteriorating`) and the shared constants. Add a drift test if a constant is mirrored into params (already done for dead bands).
6. **Live inputs on load, with visible fallbacks.** `loadRegimeReferences()` and `applyLiveOverrides()` run before every engine call. Any value that falls back to a seed snapshot gets a "fallback" badge.
7. **Performance budget.** One 24-month `time_stepped` run takes ≤ 2 ms in Node on the dev machine. A benchmark test enforces it, because Phase 6 needs about 2,000 runs.
8. **Stop for review at the end of every phase.** Report: test count; screenshots for UI changes; open decisions; judgment calls, logged as JC-n.
9. **RLS per `CLAUDE.md`.** Scratch or diagnostic tables made while building get RLS in the same session, or get dropped before the phase closes. Run `scripts/check-rls.sql` before every report; it must return 0 rows (it does today).

---

## 4. Remaining phases

**Why 7 now comes before 6.** A probability-weighted path built on untested sensitivities makes the guesswork look precise. Phase 7 shows which sensitivities are too strong, too weak or wrong-signed, and how wide the uncertainty bands should be. Phase 6 then uses those results.

### Phase 5 — Time-stepped engine, endogenous Fed, real regime crossover

**5a. Engine core (`mode: "time_stepped"`).** Implement Appendix B.1–B.3 in `lib/scenarioEngine.js`, alongside sheet-parity mode.
- Monthly grid from t = 0 to `params.max_month` (24).
- Each shock has a **profile**: `step` (the default, equal to today's behavior), `pulse {duration}`, `ramp {months}`, or an explicit monthly array.
- Profiles live in a new nullable `scenarios.shock_profiles jsonb` column. Add it in a migration with no RLS change; it's the same table.
- Output: monthly arrays for every metric and derived series, plus the existing horizon-sampled view at `params.horizons_months` = [3, 6, 12, 18, 24].
- Gate: standing rule 4 regression, both model versions, all 12 presets.

**5b. Endogenous Fed** (Appendix B.4). `options.fedFeedback` (boolean).
- Monthly target from deviations of core PCE and the output gap, smoothed by ρ.
- Moves only in FOMC months, rounded to 25bp, capped by `fed_rule.max_cumulative_bp`.
- Feeds back as an additional `ff_bp` shock path through the existing sensitivities and lags. It reaches every metric with an `ff_bp` sensitivity, including the 10Y, mortgage rates and interest/revenue.
- **FOMC calendar:** `params.fomc_dates` (ISO dates). Take the dates from the Fed's published 2027 calendar. If it can't be fetched at build time, ask Scott to paste it. Don't guess dates.
- New derived outputs: `fed_funds_level`, `fed_response_bp` (the endogenous part only), and `real_ff` per Appendix B.3. `taylor_extra_bp` and `second_round_gdp` are **not** produced in `time_stepped` mode; they're superseded.

**5c. Real regime crossover** (Appendix B.5).
- Build monthly CPI-YoY and quarterly GDP-YoY paths by appending the simulated deviations to **history**. That needs the last 8 monthly CPI YoY prints and the last 3 quarterly GDP YoY prints. Add both to the baseline loader, sourced from the same series `fetch-macro-data` uses for its crossover.
- Compute fast and slow lines exactly as production does. Run the shared axis functions each month, including the labor veto from the simulated unemployment and payrolls.
- Run it as a **state machine** starting from today's live `structural_key`. A Persistence result holds the previous state; a confirmed change switches it.
- Output per month: `{ key, confirmed_change: bool, growth: {fast, slow, gap, state}, inflation: {fast, slow, gap, state} }`.
- Base-case path: flat at the latest print (D-10). Under a flat base case, fast and slow lines drift toward each other and the base-case regime can change on its own; this is expected, and the page must show it.

**5d. Bill-stress time path** (D-6, phase 2). Replace the fixed haircut with `bill_stress_profile: "xdate"`:
- stress ramps linearly over `pre_months` (2) before the start month;
- peaks at the start month;
- holds for `hold_months` (1);
- decays linearly over `post_months` (2).

Cash/FRN return = carry on the fed funds path + accrued extra yield on the stress path − `haircut_per_bp × stress(h)`. The mark-to-market loss reverses as stress fades. Keep `"legacy"` for the regression gate.

**5e. Staleness rule** (D-8). Add a per-series cadence map to params: daily 5d, weekly 14d, monthly 45d, quarterly 120d. A baseline is **stale** if its as-of date is older than cadence × 1.5, or can't be resolved. This replaces the 45-day placeholder (JC-10). The map lives in params, not code.

**5f. New model version `v3-live-<date>`** = `v2-live` plus:
- `max_month`, `horizons_months` [3, 6, 12, 18, 24];
- `fed_rule {coef_inflation: 1.5, coef_gap: 0.5, rho_monthly: 0.85, round_bp: 25, max_cumulative_bp: 400}`;
- `fomc_dates`;
- `bill_stress_profile` params;
- `staleness_cadence`;
- `regime_mode: "production_crossover"`;
- `default_mode: "time_stepped"`, `default_fed_feedback: true`.

Activate it only after the 5g acceptance passes. `v2-live` stays selectable as "simple model".

**5g. UI** (`/war-game`).
- **Columns:** +3 / +6 / +12 / +18 / +24 months, each with its calendar month.
- **Toggles:** "Fed responds" (default on) and "Simple model (v2)" for comparison. The header shows the mode and model version.
- **New rows:** fed funds level, endogenous Fed response, and a regime row showing state plus "held (no confirmed change)" or "changed" for each column. Clicking the regime row opens the fast/slow detail.
- **Monthly chart:** month 0–24 for any metric the user selects, with the shock start date marked. Use the repo's existing chart component.
- **Fiscal-dominance banner:** in months where all three hold:
  - `fed_response_bp` < 0 (easing);
  - the 10Y deviation > 0;
  - interest/revenue ≥ 20.5%.

  Show the first month the condition holds.
- **Portfolio panel:** rename "Biggest drag" to **"Weakest contributor"** when every contribution is ≥ 0, and keep "Biggest drag" when one is negative (JC on Phase 4's uniform definition). Add +18 and +24 columns.

**Acceptance (Phase 5)**
1. The standing rule 4 regression passes, for both versions and all 12 presets.
2. **Fed-feedback direction checks.** These are relative to the same scenario with the Fed held fixed, at month 24; they aren't absolute signs.
   - `recession_9pct_deficit`: `fed_response_bp` < 0; the 10Y is lower and gold's return higher than with the Fed held.
   - `fed_hike_q1`: `fed_response_bp` < 0 by month 12 (partly reversing the hike); the 10Y at month 12 is below the Fed-held case.
   - `oil_120`: `fed_response_bp` > 0 at its peak.
3. **Regime state machine:**
   - At month 0, every scenario's regime equals the live `structural_key`.
   - A unit test with a synthetic CPI path, built to clear `CPI_MIN_GAP`, flips the inflation axis exactly in the month the gap first exceeds 1.00.
   - The labor-veto unit test passes.
4. Bill stress `xdate` for `debt_ceiling_2027`: there is a negative mark-to-market at the start month, and it has fully reversed by start + `hold_months` + `post_months`.
5. The performance benchmark (standing rule 7) passes.
6. Screenshots: debt ceiling (all 5 columns, chart of `cash_frn`), recession (Fed path chart) and Fed hike, each with the Fed toggle on and off.

---

### Phase 7 — Historical replay (calibration report, no tuning)

**7a. History fixture.**
- Write a one-time script in `scripts/` that pulls monthly history for every baseline and shock series, 2010-01 to today, from FRED and the series RatioBo already ingests.
- Write it to `tests/fixtures/replay-history.json` with each series' source ID.
- Log any series that can't be found historically, and treat it as unscored, not imputed.

**7b. Episodes.** Define each episode in `tests/fixtures/replay-episodes.json`:
- start month;
- shock vector;
- shock profiles;
- **realized Fed path** as an exogenous `ff_bp` profile.

Shocks must be **measured from the data** over the episode's first 1–2 months, and the measurement rule documented per shock. Episodes:

| Key | Start | What it tests |
|---|---|---|
| `debt_ceiling_2011` | Jul 2011 | Bill stress, equity shock, the downgrade |
| `taper_tantrum_2013` | May 2013 | 10Y shock with no growth shock |
| `oil_collapse_2014` | Jul 2014 | Oil −50%, dollar up |
| `tariffs_2018` | Mar 2018 | Tariff and dollar channels |
| `hikes_oil_2022` | Mar 2022 | Fed, oil and dollar together |
| `debt_ceiling_2023` | May 2023 | Bill stress, mild version |
| `term_premium_2023` | Aug 2023 | 10Y +100bp with no Fed move |

Excluded as nonlinear and outside the model's design: 2008 and 2020. Note that in the report.

**7c. Runs.**
- Each episode from its own historical baselines, `time_stepped`, `v3-live` params.
- **Run A:** realized Fed path, `fedFeedback: false`.
- **Run B:** `fedFeedback: true`, with no realized Fed path (this tests the Fed rule).

**7d. Scoring, pre-registered.** Commit the criteria to the decisions log **before** any run.
- **Scored metrics:** those that are *not* shock inputs: GDP, ISM, housing starts, CPI, core PCE, PPI, breakeven, UMich expectations, sentiment, unemployment, payrolls. Excluded: shock-input series, and mortgage rates (nearly identical to the 10Y).
- **Horizons:** +3, +6, +12, +24.
- **Pass criteria:**
  1. Direction correct in ≥ 70% of cells where the realized move is non-trivial (|move| > 0.25 × that series' historical 12-month standard deviation).
  2. Magnitude within a factor of 2 in ≥ 50% of those cells.
  3. The model beats a "no change" forecast on mean absolute error in ≥ 60% of metric × horizon pairs.
- Report every criterion per run (A and B) and per episode.

**7e. Report** in `docs/specs/scenario-wargame-phase7-report.md`:
- the pass/fail table;
- a per-cell diagnosis: each sensitivity that is too strong, too weak or wrong-signed, with the evidence;
- Fed-rule fit: Run B's Fed path against the realized path;
- **recommended uncertainty scales** for Phase 6 (per-shock σ implied by the errors).

**No parameter changes.** If Scott wants changes, they become a separate proposal, a `v4-live` candidate file, that he approves.

**Acceptance:** fixture and episodes committed; the criteria commit predates the run commit; report complete; existing tests green.

---

### Phase 6 — Probability-weighted view, Monte Carlo, probability scoring

Starts after Scott reviews the Phase 7 report. Uses `time_stepped` with Fed feedback and the active version.

**6a. Expected path.** `base + Σ pᵢ · (pathᵢ − base)` over active presets, using each scenario's own start month.
- **Overlapping events (D-7):** within an `exclusive_group`, include only the highest-probability member, and show which members were left out.
- Label: "Probability-weighted. Assumes events are independent and add linearly."

**6b. Monte Carlo.** Run in a Web Worker, N = 2,000, fixed seed shown in the UI.
- **Occurrence:** each scenario is a Bernoulli draw with its probability; at most one per `exclusive_group`.
- **Start month:** uniform within its bucket: 1–3 → {1..3}; 3–6 → {3..6}; 6–12 → {6..12}; 13+ → {13..24}.
- **Sensitivities:** each scaled by a lognormal factor with σ per shock from Phase 7 (default 0.35 where Phase 7 gives none).
- **Combining events:** occurring events add linearly. The endogenous Fed responds to the combined path, since that's one run.
- **Outputs:**
  - P10 / P50 / P90 for every metric at each horizon, and as monthly bands on the chart;
  - regime-state frequencies per horizon;
  - per-portfolio return P10 / P50 / P90;
  - a tail table (worst 5% average) per portfolio.
- **Budget:** under 2 seconds in the browser.

**6c. Scoring Scott's probabilities.**
- Add nullable `resolution` (`occurred` | `did_not_occur`), `resolved_at` and `resolution_note` to `scenarios`, set through `upsert-scenario` (admin).
- Once there are ≥ 5 resolved presets, show a small calibration panel: Brier score, and each resolved scenario's last probability before resolution, taken from `scenario_probability_history`.

**Acceptance:**
- the same seed gives identical results;
- with every p = 0, P10 = P50 = P90 = the base case;
- with a single scenario at p = 1 and σ = 0, P50 equals that scenario's deterministic run;
- the exclusive-group test passes;
- the performance budget is met.

---

### Phase 8 (optional) — Event-linked probability suggestions

- **Mapping:** map `detect-macro-events` event types to presets, e.g. `debt_ceiling_action` → `debt_ceiling_2027` and `major_fiscal_package` → `affordability_deal`, in params.
- **Suggestions:** a detected event creates a **pending suggestion**: scenario, proposed probability or timing, source link and rationale. It goes in a new `scenario_suggestions` table with RLS.
- **Confirm flow:** Scott confirms or dismisses it on `/war-game`, the same pattern as `apply-macro-event`. Only a confirmation writes to `scenarios` and the probability history, with the suggestion ID in the note.
- Nothing changes without a click.

---

## 5. Decisions

**Resolved:** D-2 and D-3 (production dead bands; `production_lean`, superseded by `production_crossover` in Phase 5); D-6 (FRN tickers get bill-stress treatment; the time path arrives in Phase 5d); D-9 (FEDFUNDS − CPI definitions).

**Open: Scott to confirm or decide**

| # | Decision | Proposed |
|---|---|---|
| D-1 | War Game as its own page | **Close as built:** `/war-game` is its own page, linked from the nav. |
| D-4 | Preset editing admin | Set `SCENARIO_ADMIN_USER_IDS` = `762e0909-bc14-4612-a241-90f7a55ec672` (the account that owns all 9 portfolios). Scott to confirm that's his account. |
| D-5 | Which portfolios get impact panels | All of Scott's portfolios, with All Weather and regime-driven ones first. Close if that's what Phase 4 built. |
| D-7 | Overlapping events | Highest-probability member of each `exclusive_group` (Phase 6a). |
| D-8 | Staleness | Cadence × 1.5 per the series map (Phase 5e). |
| D-10 | Base-case path in time-stepped mode | Flat at the latest print, to match the current behavior. Option for later: SPF consensus (`update-spf-forecasts`) as the base path, as a separate model version. |
| D-11 | Fed rule parameters | 1.5 / 0.5 coefficients, ρ 0.85 monthly, 25bp moves, ±400bp cap. Phase 7 Run B tests this rule. |
| D-12 | Default view after Phase 5 | `v3-live`, time-stepped, Fed on. The simple v2 model stays one toggle away. |
| D-13 | Phase 7 episode list and pass criteria | As listed in Phase 7b and 7d. Scott can add or drop episodes before 7d's criteria commit. |

---

## 6. Related cleanup (outside this spec, tracked separately)

- `lib/__tests__/riskParity.test.js` never runs (JC-7). Move it to `tests/` and fix it, or delete it.
- Columns `macro_regime_history.gdp_3y_avg` / `cpi_3y_avg` actually hold crossover slow lines. Rename them, or document them at the schema level.
- RatioBo has three regime-detection code paths. Consolidating them is a consistency risk for the regime-tilted portfolios, not just for War Game. It needs its own spec.

---

## Appendix A — Sheet-parity math (unchanged from v0.1)

Inputs:
- `params` (fixture shape);
- `baselines` (14 metrics plus derived bases `unemployment` 4.1, `payrolls_3m` 137, `output_gap` 1.15, `real_ff` −0.07);
- `scenario` (`shocks` and `start_month`, where `start_month = start_month_override ?? timing_bucket_start_month[timing_bucket]`, with 1-3 → 2, 3-6 → 4, 6-12 → 8, 13+ → 15, and 0 for the base case);
- horizons H = [3, 6, 12].

**A.1 Gate and elapsed time.** `gate_h = h ≥ start ? 1 : 0`; `t = h − start`.

**A.2 Primary metrics** (14). For metric *m*:
`value_m,h = baseline_m + gate_h · Σ_j shock_j · sens_m,j · share(lag_m,j, t)`,
where `share(lag, t) = 1 if lag ≤ t, else t / lag`. With lag 0 and t = 0, share = 1.

**A.3 Derived** (Δ means deviation from baseline at the same horizon):
- `unemployment = 4.1 − 0.5 · Δgdp`; threshold ≥ 4.6, "Sahm-type rise"
- `payrolls_3m = 137 + 80 · Δgdp`; threshold < 0, "Job losses"
- `output_gap = 1.15 + Δgdp · h/12`
- `real_ff = −0.07 + (ff_bp/100) · gate − Δcore_pce`
- `taylor_extra_bp = round(100 · (1.5 · Δcore_pce + 0.5 · Δoutput_gap) − ff_bp · gate)`, rounding to the nearest integer as spreadsheet `ROUND(x, 0)` does
- `second_round_gdp = −0.005 · taylor_extra_bp` (informational only; not fed back in parity mode)

Flags are evaluated on the +12-month value against each metric's `threshold` (`op` is `lt` or `ge`).

**A.4 Regime (sheet rule).**
- `growth_margin = gdp − growth_ref_gdp3y` (2.24); `infl_margin = cpi − infl_ref_cpi3y` (3.95).
- Rising growth if `growth_margin ≥ 0`; rising inflation if `infl_margin ≥ 0`.
- Mapping: `rg_ri` = Reflation, `rg_fi` = Goldilocks, `fg_ri` = Stagflation, `fg_fi` = Deflationary slowdown.
- Regime-favored assets:
  - `rg_ri`: equities, commodities, gold, TIPS
  - `rg_fi`: equities, nominal bonds
  - `fg_ri`: TIPS, gold, commodities, cash
  - `fg_fi`: long and intermediate Treasuries

**A.5 Asset returns** (total return % over the horizon, not annualized). Δ is a deviation at horizon h; `g` is the gate; constants come from `asset_model_constants`.
- `us_equities = 6·h/12 + spx_pct·g + 3·Δgdp`
- `long_treasuries = 5.3·h/12 − 17·Δy10`
- `intermediate_treasuries = y10_base·h/12 − 7.5·Δy10`
- `tips = (y10_base − be_base + cpi_h)·h/12 − 7·(Δy10 − Δbreakeven)`
- `gold = −dxy_pct·g − 8·Δreal_ff + 2·Δcpi`
- `commodities = (real_ff_base + core_pce_base)·h/12 + (0.6·oil_pct − 0.5·dxy_pct)·g + 4·Δgdp`
- `cash_frn = (real_ff_base + core_pce_base)·h/12 + (ff_bp/100)·max(0, h−start)/12 + (bill_stress_bp/100)·min(max(0, h−start), 3)/12 − (g = 1 and h−start < 6 ? 0.005·bill_stress_bp : 0)`
- Best/worst = the argmax and argmin across the seven assets.

**A.6 Parity check values** (debt-ceiling standoff, start month 8): GDP 2.07 / 2.07 / 1.275; ISM 55.5 / 55.5 / 50.725; deficit 6.6 / 6.6 / 6.752944…; US equities +1.5 / +3.0 / −6.385; cash +0.7625 / +1.525 / +2.8625; gold 0 / 0 / +2.9; Taylor extra 0 / 0 / −42; regime `fg_ri` at all horizons. These match the prototype sheet as of revision 51.

## Appendix B — Time-stepped math (Phase 5)

Notation:
- Months t = 0 … T (T = `max_month`).
- Shock j has a level path Sⱼ(t), defined by its profile; Sⱼ(−1) = 0.
- Increments ΔSⱼ(s) = Sⱼ(s) − Sⱼ(s−1).
- `share(lag, τ)` = 1 if lag ≤ τ, else τ/lag (τ ≥ 0). This is Appendix A's ramp.

**B.1 Profiles.**
- `step`: Sⱼ(t) = shockⱼ · 1[t ≥ start].
- `pulse {d}`: shockⱼ for start ≤ t < start + d, else 0.
- `ramp {m}`: rises linearly from 0 at start to shockⱼ at start + m, then holds.
- An explicit array overrides all three.
- Bill stress `xdate {pre, hold, post}`: rises linearly from start − pre to its peak at start, holds through start + hold, then decays linearly to 0 by start + hold + post.

**B.2 Primary metrics.**
Δmₘ(t) = Σⱼ Σ_{s=0..t} ΔSⱼ(s) · sensₘⱼ · share(lagₘⱼ, t − s); value = baseline + Δm.
With step profiles this equals Appendix A.2 at t = h. That's standing rule 4.

**B.3 Derived (monthly).**
- `unemployment(t)` = base − 0.5 · Δgdp(t)
- `payrolls_3m(t)` = base + 80 · Δgdp(t)
- `output_gap(t)` = base + Σ_{k=1..t} Δgdp(k) / 12

  This matches A.3's Δgdp · h/12 when Δgdp is constant from month 0. With a delayed start it accumulates only after the start; that's a deliberate fix to A.3, and only `time_stepped` mode has it. The regression gate compares A.3's form, so in parity-regression runs compute the gap as A.3 does, behind a `legacy_gap` flag.
- `fed_funds_level(t)` = base FEDFUNDS + (scenario ff_bp path(t) + F(t)) / 100
- `real_ff(t)` = base + (scenario ff_bp path(t) + F(t)) / 100 − Δcpi(t), using the active deflator (CPI in v2/v3).
- **Asset returns at h:** Appendix A.5 forms, with these replacements:
  - `dxy_pct·g`, `spx_pct·g` and `oil_pct·g` → that shock's path value at h;
  - in cash/FRN, `ff_bp·max(0, h−start)/12` → Σ_{k=0..h−1} (ff path(k) + F(k)) / 100 / 12;
  - under `xdate`, the bill-stress term → Σ_{k<h} B(k)/100/12 − haircut_per_bp · B(h).

**B.4 Endogenous Fed.**
- Target: T(t) = 100 · (coef_inflation · Δcore_pce(t) + coef_gap · Δoutput_gap(t)), in bp, relative to baseline.
- Smoothed: F*(t) = ρ · F*(t−1) + (1−ρ) · T(t−1), using the previous month's values so there's no simultaneity.
- Policy:
  - in an FOMC month, F(t) = round(F*(t) / round_bp) · round_bp;
  - otherwise F(t) = F(t−1);
  - clamp to ±`max_cumulative_bp`.
- F(t) enters B.2 as an extra `ff_bp` increment path.
- `fed_response_bp(t)` = F(t).

**B.5 Regime crossover.**
- Monthly CPI YoY series: the last 8 actual prints, then the latest print + Δcpi(t) for t ≥ 1.
  - fast(t) = mean of the last 3 months;
  - slow(t) = mean of the last 9 months.
- Quarterly GDP YoY: the last 3 actual quarterly prints, then the latest + Δgdp sampled at quarter-end months.
  - fast = mean of the last 2 quarters;
  - slow = mean of the last 4 quarters.
- Axis states each month via the shared `resolveAxisState(fast, slow, minGap)`:
  - the growth "up" condition also requires `isGrowthExpanding`;
  - the labor veto uses the simulated unemployment trend and payrolls.
- State machine: start at the live `structural_key`. On each axis, a Persistence result keeps the previous direction, and a confirmed direction replaces it. Key = (growth dir, inflation dir) → `rg_ri` / `rg_fi` / `fg_ri` / `fg_fi`.
