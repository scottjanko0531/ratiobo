# Near-Term Inflation Signal Validation — Decisions Log

Tracks every **D-n** decision from `nearterm-inflation-signal-validation.md` §6, plus judgment calls made while building (**JC-n**). Newest entries at the bottom of each section.

## D-n decisions

| # | Decision | Status | Resolution |
|---|---|---|---|
| D-1 | Official scoring rule for the near-term inflation signal | **Resolved (2026-11-28)** | R2 (direction-only, \|Δ\| > 0.10pp) + R4 (rank IC, HAC) are the official scoring rules going forward. R1 is reported for continuity only, labeled "dead band built for structural crossover; not appropriate for 3-month horizon." Full Phase 0 numbers: `nearterm-inflation-signal-validation-report.md` §Phase 0. |
| D-2 | What to do with the live inflation half | Open (end of Phase 3) | Proposed: shadow lane (b) if a candidate is eligible; otherwise (c). |
| D-3 | Switch live after shadow | Open (end of Phase 4, only if D-2 = b) | Scott decides on the shadow evidence. |

## Judgment calls

### JC-1 (pre-registered before computing 0c-0f): scoring-rule definitions, data source, and a release-lag caveat

**Data source**: `nearterm-signal-backtest` extended (additive only — new `delta` field per row, new `phase0_nearTermInflationLongWindow` top-level export) to expose its own existing `inflResultsCurrent` array (318 monthly rows, 2000-01 to 2026-06, `NEARTERM_I`/PPIACO, the live composite) raw. Fixtured at `tests/fixtures/nearterm-infl-validation/phase0-nearterm-inflation-longwindow.json`. No signal definitions re-derived — same `Sig[]`, `scoreGroup`, `callFor`, `cpiFastByDate`/`cpiYoyMap` this tool already uses for every other reported number.

**R1-R4, exactly as specified**, computed from this one array, no re-fetching:
- R1: existing rule, `call != null && actualDirection != null`, hit = `call === actualDirection`.
- R2: `call != null && delta != null && |delta| > 0.10`, hit = `sign(call) === sign(delta)` (call is never "flat" — `callFor` only returns up/down/null).
- R3: R1's sample further restricted to `actualDirection != "flat"`.
- R4: Spearman rank correlation (rank-transform both `score` and `delta`, Pearson correlation of the ranks = rho) between the raw continuous pre-threshold `score` and `delta`, over every row where both are non-null (not gated by whether a call fired). Significance via a Newey-West HAC-corrected t-statistic on the slope of a simple OLS regression of rank(delta) on rank(score) — standard practice for testing a rank-IC's significance under autocorrelated (overlapping-window) data — Bartlett kernel, lag = horizon − 1 = 2 (3-month horizon).

**Baselines (0e)**, all computed from the same array: "always flat/up/down" (R1-style, same n=227 sample as the live composite's own R1 calls); base rate of up-moves (R2's own filtered sample); persistence (predict sign of the NEXT 3-month Δ = sign of the LAST realized 3-month Δ, i.e. `sign(rows[i].delta)` predicts `sign(rows[i+3].delta)` — same `delta` construction, just time-shifted, no new methodology); random (Monte Carlo, 10,000 draws, call-frequency-matched to the live composite's own empirical up/down/no-call split, scored under both R1's and R2's own frameworks separately, 95% band from the 2.5th/97.5th percentile of simulated hit rates).

**Release-lag caveat, logged per the standing rule, NOT fixed in Phase 0**: `nearterm-signal-backtest`'s existing methodology (and therefore every number in this phase, since it's built on the SAME `inflResultsCurrent` rows per 0b's "reproduce exactly" requirement) uses FRED's reference-month dating (e.g. "2000-01-01" = January 2000's CPI reading) directly as the issue date, with no explicit publication-lag offset — not the spec's own recommended +15-day CPI/PPI convention. In practice this is a look-ahead of several weeks (CPI/PPI for a given month aren't published until roughly the middle of the FOLLOWING month). This is a pre-existing property of the tool being audited, not something Phase 0 was asked to fix (0b explicitly asks to reproduce the existing number, and 0d asks to re-score the SAME historical calls) — flagged here rather than silently carried forward or silently corrected. Worth a real fix in Phase 1's own pre-registration if Scott wants the out-of-sample methodology (1g) to be genuinely real-time-honest; not attempted in this phase.

### JC-2 (pre-registered before computing Step 2/Step 3 results): real-time alignment method and growth-side audit scope

**Release-date source per signal, decided and logged per-series (not silently defaulted to the fixed lag everywhere):**

| Signal | Composite half | Method |
|---|---|---|
| CPI Momentum | Inflation | **Real calendar** — FRED/ALFRED `output_type=4` ("initial release only"), `CPIAUCSL`. Spot-checked against BLS's own public release schedule before trusting it: ALFRED says Oct-2026 CPI's `realtime_start` is 2026-11-10; BLS's own schedule page says "October 2026 → Nov. 10, 2026" — exact match. |
| PPI Trend | Inflation | **Real calendar** — ALFRED `output_type=4`, `PPIACO` (PPIACO publishes in the same monthly BLS PPI release PPIFIS does, so the same release calendar applies to both; confirmed PPIACO's own Oct-2026 `realtime_start` is 2026-11-13, 3 days after CPI, consistent with the real-world CPI-then-PPI release order). |
| WTI 3M, Copper 3M, Dollar 3M | Inflation | Fixed lag, **+1 day** (market-quoted series — no meaningful "release date," next-business-day availability is the real constraint, per Scott's own prescribed bucket). |
| Short-Run Infl Expectations (UMich 1yr) | Inflation | Fixed lag, **+15 days** — this signal is read from the DB-sourced `consumer_expectations` table (a scraped survey result), not a FRED series our pipeline fetches directly, so an ALFRED lookup isn't directly applicable; no other real calendar was pursued for it. Logged as the explicit fallback bucket Scott named, not a silent default. |
| GDPNow | Growth | **No added lag** — not one of the two prescribed buckets, decided on its own merits: `GDPNOW` is Atlanta Fed's continuously-updated nowcast, recalculated intraday as new inputs arrive, not a scheduled release with a publication lag of its own. Lagging it further would misrepresent what it is, not make the backtest more conservative. |
| Payrolls (3M Avg), Unemployment Trend, Retail Sales, Jobless Claims | Growth | **Real calendar** — ALFRED `output_type=4` for `PAYEMS`, `UNRATE`, `RSAFS`, `ICSA` respectively. Not named in either of Scott's two prescribed buckets; extended the same real-calendar-where-gettable discipline to them since all four are FRED series with normal ALFRED vintage coverage, same mechanism already validated for CPI/PPI. |
| HY Spread | Growth | Fixed lag, **+1 day** — daily market-derived credit-spread index, same treatment as the inflation half's market series. |
| Liquidity (US Total Liquidity Composite) | Growth | Fixed lag, **+7 days** — RatioBo's own derived metric built from the Fed's weekly H.4.1 balance-sheet release; no practical real calendar exists for an in-house composite, so a 7-day fixed lag approximates the Fed's own weekly release cadence. A genuine judgment call, logged as such rather than silently bucketed with the market series' +1 day.

**Mechanism**: a new `NEARTERM_I_REALTIME`/`NEARTERM_G_REALTIME` `Sig[]` pair in `nearterm-signal-backtest`, byte-identical in weight/vote to the live `NEARTERM_I`/`NEARTERM_G` — only each signal's `get` function is swapped for a real-time-honest version (`pp3mRealTime`/`yoyAtRealTime`/`payrolls3mAvgRealTime`/etc., all using `realTimeAsOf` against the series' own ALFRED release map; the two fixed-lag buckets just shift the query date back before calling the EXISTING unlagged function). The original `NEARTERM_I`/`NEARTERM_G` arrays feeding every Phase 0 number are untouched.

**Vintage-value scope, deliberately limited**: this only fixes the TIMING of when a value becomes usable — it still uses `fredSeries`'s current (most-revised) VALUES once that timing gate opens, not the specific first-published value. The spec treats "first-release vintage, as a robustness check" as a SEPARATE concern (§2 rule 3's second bullet) from real-time lag (its first bullet) — conflating the two here would make it impossible to tell whether a result difference came from timing or from revision-value differences. Vintage-value robustness, if wanted, is Phase 1's own check, not built here.

**Scope for Step 3 (growth-half audit)**: R2's move threshold is 0.10pp on GDP YoY (same numeric threshold as inflation's R2, applied to the growth target, per Scott's instruction), scored on `runGrowth`'s existing quarterly-issue/1-quarter-ahead design (unchanged — Scott's instruction confirms GDP stays quarterly, not re-gridded to monthly). The dead-band-share finding uses the real `GROWTH_MIN_GAP` constant already in this file (confirmed: `0.80`, not guessed or re-derived) as the growth-side equivalent of Phase 0's 75.7%-flat finding.

**Bootstrap baselines, as constructed** (block bootstrap, block size = 3 months, on the DIFFERENCE between lag-applied R2 accuracy and each named baseline): "base rate" is read as the majority-class constant guesser (whichever of up/down is more frequent in the R2-eligible sample) rather than the literal up-rate number, since a baseline needs a definite per-month prediction to pair against the composite's own per-month hit for a valid block-bootstrap difference — the up-rate itself is still reported as its own number, same as Phase 0. "Persistence" and "random" (held at the random model's per-month EXPECTED hit probability, not a fresh random draw per bootstrap iteration, to avoid compounding two independent sources of randomness) are both constructed the same paired, per-month way.

## Medium-term composite negative-IC diagnosis (Scott, 2026-11-29) — report only, no logic changes

Follow-up to the `/macro/grid` Scorecard review round, which surfaced a statistically-significant NEGATIVE IC for the medium-term composite (MEDTERM_I) in both the real-time and revised cuts. Pure diagnosis per Scott's explicit instruction — nothing in `mediumterm-signal-backtest`, `lib/gridScoring.js`, or `app/macro/grid/page.jsx` was touched this round. All numbers below are reproducible from the already-deployed `mediumterm-signal-backtest` endpoint plus FRED's own public data; the analysis script itself lived in the scratchpad only, not committed.

### JC-3: sign-sanity test construction

Built a 100-point synthetic series where `score = +1` whenever a hand-constructed `delta` series (`sin(i*0.3)*2` plus an occasional spike) is `> 0.3`, `-1` when `< -0.3`, `0` otherwise — i.e. a "perfect" composite that always calls the correct sign of its own target. Ran this through the real, unmodified `spearmanIC` from `lib/gridScoring.js` (same function the Scorecard calls). Result: `rho=+0.8975, t=41.05` — large and positive, as it must be. This rules out a sign-flip bug in the IC math itself (score/target swapped, rank direction reversed, etc.) as the explanation for the medium-term composite's negative reading.

**Target/horizon confirmed by reading the code, not assumed**: `mediumterm-signal-backtest` scores `MEDTERM_I` alone against 12-month-ahead CPI YoY (`HORIZON_MONTHS` default 12, `TARGET` default "headline" — both query-params, already a logged judgment call in that file's own header from when it was built). `MEDTERM_I` is explicitly the repo's MEDIUM-TERM INFLATION axis (`lib/simulatorKeys.js`'s `MEDTERM_INFL_SIGNALS`, `fetch-macro-data`'s `MEDTERM_I`) — there is a separate `MEDTERM_G` (growth axis) array that this backtest tool explicitly does NOT test (its own header: "MEDTERM_G (growth side) is NOT built here"). So inflation-composite-vs-CPI-YoY is the right axis/target pairing for what's actually being scored — wrong-target is ruled out for MEDTERM_I specifically.

**Important pre-existing scope gap surfaced by this check (not new, not a bug introduced by anything this session touched)**: in production, `MEDTERM_I` is never used alone — `fetch-macro-data`'s `computeEdgeForwardPanel(rows, MEDTERM_G, MEDTERM_I, MEDTERM_THRESH)` combines it with `MEDTERM_G` into one joint regime-quadrant `forward_key` (needs both axes' direction to agree on a quadrant). Only the inflation half has ever been backtested; the growth half and the joint quadrant signal have not. So `MEDTERM_I`'s own IC tells us about the inflation axis specifically, not about the accuracy of the combined `forward_key` that's actually stored and (per the consumer inventory below) replayed by `run-backtest`.

### JC-4: per-input and level-vs-change diagnostics use REVISED FRED data, not real ALFRED vintage

Per-input IC (2b) and the level-vs-change test (2d) need raw time series for all 5 `MEDTERM_I` inputs (T10Y­IE, EXPINF10YR, ULCNFB, M2SL, TCU). The deployed backtest's real-time cut uses actual ALFRED `output_type=4` vintage maps per series (needs `FRED_API_KEY`, a Supabase secret not available in this local environment, and pulling it or deploying a new function was out of scope for a report-only task). Pulled REVISED (latest-vintage) observations instead via FRED's public, keyless `fredgraph.csv` CSV download (no API key, no deploy) — same series IDs, same `asOf`/`yoyMap` logic as the real tool (ported read-only, not imported, to avoid any chance of touching the live file). This means the per-input numbers below are "no-lag" only, not real-time-lag-applied. Justified as an honest proxy, not a silent assumption: the already-deployed COMPOSITE-level real-time vs. revised cut differs only marginally (`rho -0.371` real-time vs. `-0.346` revised, both deployed, both reproduced below) — there's no evidence lag timing is what's driving this result at the aggregate level, so there's no strong reason to expect it would flip any individual input's sign either, though that's an inference, not something directly tested per-input here.

### JC-5: sub-sample partition key

Pre-2020 / 2020+ / ex-COVID (excl. 2021-01 through 2023-12) cuts partition on each row's own `issueDate` (when the call was made), not the resolved `targetDate` (12 months later) — matches how a real-time decision-maker would bucket "when was this signal read," not when its outcome happened to land.

### JC-6: "future level" target for the level-vs-change test

2d's "future LEVEL of the target" uses the backend's own `actual` field directly (realized CPI YoY 12 months after `issueDate`) — the same resolved value already used to build `delta`, just not differenced against the naive/persistence baseline first.

### Findings

**2b — per-input IC, revised/no-lag, all-time (n≈305-306, maxLag=11):**

| Input | Weight | rho | HAC t |
|---|---|---|---|
| 10Y Breakeven Inflation (level) | 0.26 | -0.350 | -3.17 |
| 10-Year Expected Inflation (level) | 0.16 | -0.255 | -1.79 |
| Unit Labor Costs (YoY, as voted) | 0.21 | -0.220 | -2.02 |
| Unit Labor Costs (level, not how it's voted) | — | -0.061 | -0.44 |
| M2 Growth (YoY, as voted) | 0.10 | +0.199 | 1.39 |
| M2 (level, not how it's voted) | — | -0.023 | -0.15 |
| Capacity Utilization (level) | 0.16 | -0.379 | -3.31 |

Three of the five inputs AS ACTUALLY VOTED (10Y Breakeven, ULC-YoY, Capacity Utilization — 63% of the composite's weight) are individually negative and statistically significant, in the SAME direction as the blended composite. **The negative IC is not a blending/aggregation artifact — it's inherited directly from the three largest-weighted individual inputs.** Only M2-YoY points the expected way, and not significantly (t=1.39).

**2c — sub-samples (composite-level, maxLag=11):**

| Cut | revised rho (t) | real-time rho (t) |
|---|---|---|
| Pre-2020 | -0.319 (-2.40) | -0.344 (-2.58) |
| 2020+ | -0.506 (-2.55) | -0.510 (-2.37) |
| Ex-COVID (excl. 2021-01→2023-12) | -0.340 (-2.87) | -0.377 (-3.08) |

Negative and significant in every cut, in both the real-time and revised versions. Excluding the COVID-inflation-shock window barely moves the number (-0.346 all-time → -0.340 ex-COVID, revised). **The COVID period is not what's driving this — ruled out.**

Per-input sub-samples surface one real nuance: M2-YoY's weak positive all-time IC is ENTIRELY a 2020+ phenomenon (rho=+0.65, t=4.06 in 2020+; rho=-0.05, ns pre-2020) and vanishes once 2021-2023 is excluded (rho=+0.06, ns) — i.e. M2's "right-direction" read is just the well-known 2020-22 QE/inflation episode, not a durable relationship. The three contrarian inputs (Breakeven, ULC, CapUtil), by contrast, stay negative in every sub-sample including ex-COVID — their contrarian behavior is NOT a COVID-era artifact.

**2d — level-vs-change (all-time, revised):**

| Input | IC vs. future Δ (what's actually scored) | IC vs. future LEVEL |
|---|---|---|
| 10Y Breakeven Inflation | rho=-0.350, t=-3.17 | rho=+0.260, t=1.99 |
| Unit Labor Costs (YoY) | rho=-0.220, t=-2.02 | rho=+0.259, t=2.42 |
| Capacity Utilization | rho=-0.379, t=-3.31 | rho=+0.060, t=0.44 |

For 10Y Breakeven and ULC specifically, the sign FLIPS to positive and becomes significant (ULC) or near-significant (Breakeven) once scored against the future LEVEL instead of the future CHANGE. Economically this is the expected "persistence" story — a high reading is genuinely informative that CPI YoY will SETTLE high, just not that it will rise FURTHER from an already-high base (which is closer to mean-reversion). Scoring these two inputs only against Δ, as the composite currently does, likely misdiagnoses them as actively contrarian when they're better read as "informative about the level, not the next move." Capacity Utilization does NOT show this pattern — its IC stays small/insignificant against the level too (rho=0.060, t=0.44), so its negative delta-IC looks like a genuinely contrarian (mean-reverting) relationship, not a framing artifact.

### Item 3 — full consumer inventory for `macro_regime_history.forward_key`/`forward_confidence` (the medium-term composite's combined output)

Grepped every reference repo-wide, not assumed:

- **`fetch-macro-data`** (writer): `computeEdgeForwardPanel(rows, MEDTERM_G, MEDTERM_I, MEDTERM_THRESH)` → `mediumTerm.forwardKey`/`.confidence`, written to `macro_regime_history.forward_key`/`forward_confidence` every run.
- **`get-regime-analysis`**: computes its OWN live copy of the same quadrant (`computeLiveRegimeKeys`, same quadruplicated-logic convention as the structural/market classifiers — manually kept in sync with `fetch-macro-data`, confirmed by comment, not a shared import) and returns it as `forward_key`/`forward_confidence` alongside `nearterm_forward_key`/`nearterm_forward_confidence`. This is what the Macro page's live Forward Signal tile and Clio's narrative read — display, not a write-path into any target/tilt table.
- **`app/macro/page.jsx`**: selects `forward_key`/`forward_confidence` from `macro_regime_history` for `regimeHistory` state — display only (a history table/chart).
- **`/macro/grid`**: the Scorecard section built this round reads `mediumterm-signal-backtest`'s raw panel directly — informational, explicitly commented "doesn't change what drives any live number elsewhere on this page or in the app."
- **`run-backtest`**: `fetchRegimeSegments()` reads `macro_regime_history.forward_key`/`forward_confidence` (confirmed by reading the query directly, line 208) and replays the SAME pending/confirm 60%-confidence-floor state machine shape as the live near-term mechanism, producing a `regime_driven` lane ("Regime-Driven (real Forward Signal history)") with its own CAGR/Sharpe/drawdown numbers. **This is a historical backtest/comparison display (presumably `/backtesting`), not a live money-moving path** — it answers "what would a medium-term-regime-driven portfolio have returned historically," not "what does a live portfolio hold today."
- **`analyze-portfolio-health`**: selects `forward_key`/`forward_confidence` into `macroCtx.mediumTermForwardKey`/`.mediumTermForwardConfidence`, which flow into `generatePortfolioAnalysis`'s prompt purely as narrative context (`"Medium-Term Forward Signal"` line in Clio's prompt) and into `portfolio_daily_analysis.forward_confidence` for audit — confirmed by reading `generatePortfolioAnalysis` in full: `mediumTermForwardKey`/`mediumTermForwardConfidence` are never used in any rebalance-band, drift, or trade-size computation, only interpolated into text. The function's OWN comment (line 398-400, 458-461) says Near-Term "actually informed this review's tactical tilt recommendations," Medium-Term is "kept only as context."
- **`daily-brief`**, **`financial-plan`**: both select `forward_key`/`forward_confidence` for display text only (a labeled line in a brief/report) — confirmed by reading both call sites, no computation downstream.

**The big question, answered plainly**: **No live code path that sets real portfolio weights or tilts reads `macro_regime_history.forward_key`/`forward_confidence` (the medium-term MEDTERM_I/MEDTERM_G composite's output) at all.** Grepped and read in full: `update-regime-portfolio-targets` and `update-regime-shadow-targets` — the only two functions that write real `target_allocations` for the three regime-driven portfolios — select `structural_key`/`structural_key_source` (from `dalio_regime_analysis`, a DIFFERENT table, computed by `detectRegimeKey`'s GDP/CPI fast/slow crossover classifier — NOT the MEDTERM_I/MEDTERM_G FwdSig composite) plus `nearterm_forward_key`/`nearterm_forward_confidence` (the near-term composite, already known to drive these three portfolios at λ≤0.5 via the confirmed confirmation-clock mechanism, per `update-regime-portfolio-targets`'s own header comment: "A regime-driven portfolio's allocation is driven by the active STRUCTURAL regime by default... The Near-Term (2-3mo) Forward Signal can OVERRIDE structural"). Neither function selects `forward_key`/`forward_confidence` from `macro_regime_history` anywhere — confirmed, not inferred, by reading both files' full query lists.

**Worth flagging on its own, found while tracing this**: `analyze-portfolio-health`'s `REGIME_DRIVEN_TEXT` prompt string (fed live to Clio for every regime-driven portfolio's daily narrative) currently describes the mechanism as "a daily job that tracks the Forward Signal (the app's 6-18 month leading-indicator composite, not the structural or market-implied regime)." That description does not match `update-regime-portfolio-targets`'s actual code, which is structural-regime-by-default with a near-term (2-3mo) override — the medium-term composite is not read there at all. This is a real, pre-existing documentation/code mismatch inside a live LLM prompt, not something today's work changed — flagged here, not fixed (report only, per the standing instruction).

## Growth-half structural finding (Scott, 2026-11-30, from the regime-portfolio-backtest Phase 2 diagnosis)

**Live near-term growth composite structurally cannot call falling growth (nominal-dollar thresholds on payrolls/retail sales); missed 2022.** Confirmed against the live thresholds in `lib/simulatorKeys.js`: Payrolls (3M avg) and Retail Sales vote on nominal-dollar changes with thresholds that rarely flip negative short of an outright contraction. This is why the reconstructed near-term growth key was never `fg_*` (falling growth) across ~12 years of history, including 2022 — a real growth scare under persistent inflation, where nominal dollar figures stayed positive even as real growth cooled. This is a property of production's own calibration, not a reconstruction artifact (see `regime-portfolio-backtest-decisions.md`'s Phase 2 item-2c write-up for the full per-input, per-month evidence).

**Added to `nearterm-inflation-signal-validation.md`'s Phase 2 candidate list** (pre-registered later, not built now):
- **G1**: Payrolls and Retail Sales in REAL terms (CPI-deflated) or measured against their own trailing trend, with symmetric ± thresholds (not nominal-dollar, not asymmetric).
- **G2**: G1 plus ISM PMI headline as the New Orders proxy (New Orders itself has no historical source before 2025-12, confirmed in the Phase 2 diagnosis).
- **B**: Persistence baseline, same convention as every other phase in this spec.
- **Pass test includes**: the reconstructed key must actually read `fg_*` during 2022 and 2020-Q2 — these are the two real growth-scare windows the current composite misses entirely, and a candidate that still can't see them doesn't pass regardless of its other statistics.
