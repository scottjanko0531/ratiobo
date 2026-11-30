# RatioBo — Regime Portfolio Backtest (live-faithful, with overlays)

**Status:** v1.0 (Nov 29, 2026). Not started.
**Owner:** Scott · **Builder:** Claude Code
**Repo location:** `docs/specs/regime-portfolio-backtest.md` · **Decisions log:** `docs/specs/regime-portfolio-backtest-decisions.md`
**Related:**
- `nearterm-signal-validation-scope.md` §4 (this spec builds the backtest it describes);
- `nearterm-inflation-signal-validation.md` (signal-level results);
- `all-weather-alpha-backtest` and `kiss-portfolio-backtest` (overlay replay code to reuse);
- `run-backtest` (current "Regime-Driven" lane).

---

## 0. Why this exists

The `/backtesting` "Regime-Driven" lane does **not** model the portfolios Scott actually runs:

| | Current backtest lane | Live regime-driven portfolios (Dalio All Weather, All Weather With Equity Tilting, All Weather Alpha) |
|---|---|---|
| Regime driver | Medium-term `forward_key` (failed validation; not used live) | **Structural** base key (carry rules) + **near-term** blend (λ up to 0.5) |
| Weight table | Regime weight sets | `LEGACY_WEIGHTS` (`regime_phase3_weights = false`) |
| Overlays | None | **Per-symbol resize overlay**: trend_ma on VTI / VXUS / VWO / PDBC, vol_regime on GLD / TLT / VTIP. **Market Conditions overlay** (equity exposure multiplier). **Bond Lens** (bond sleeve). **AI Capex overlay**: flag on, but `capex_model_config.shadow_mode = true`, so not applied. Freed weight → cash (USFR). |
| Rebalancing | Annual, proxies | 5% bands, `capTurnover` (15pt cap) |
| Risk-free rate | Flat 4% | — (should be real T-bill history) |
| Freshness | Last updated Sep 14, 2026 | — |

So the lane's results say nothing about the live strategy. This spec builds a backtest that replays **the live pipeline as configured**. It then splits that pipeline into layers, so each layer's contribution is measured separately:
- regime switching;
- the near-term tilt;
- each overlay.

This is also the near-term *portfolio* backtest that the λ decision has been waiting on.

## 1. Questions it must answer

1. How did the live configuration (structural + near-term blend + overlays, live rebalancing) actually perform, compared with static All Weather?
2. **Does regime switching add value** over static All Weather? (Structural-only vs static.)
3. **Does the near-term tilt add value** over structural-only? This is the λ question.
4. **Do the overlays add value**, each one separately and combined, on top of each regime layer?
5. How sensitive are those answers to λ (0 / 0.25 / 0.5), to real-time vs revised signal data, and to transaction costs?

## 2. Standing rules

1. **Report only.** No writes to `portfolios`, targets, tilts, overlay configs or signal tables. A new standalone function and report; `/backtesting` changes only in Phase 4, behind Scott's go-ahead.
2. **Reuse live code. Don't copy it.** Import the pure functions the live system uses:
   - `_shared/regimeShiftRules.ts`: `resolveBaseKey`, `computeLambda`, `blendWeights`, `capTurnover`, `canApplyKeyShift`;
   - `_shared/regimeWeights.ts` / `shadowLanes.ts`: `resolveLegacyWeightsFor` etc.;
   - the overlay combiner logic: `combineAllOverlays` / `combineWithCapexOverlay` / `marketOverlayMultipliersBySymbol` and bucket-average multipliers. These live in `lib/`. Port them to `_shared/` with a drift test, the same pattern as the regime constants.
   - the resize rule evaluators already used by `compute-asset-resize-signals` and `all-weather-alpha-backtest`.

   If any live step exists only inside a React page (e.g. the freed-weight block in `app/portfolios/page.jsx`), extract it into a shared pure function and point the page at it. Behavior must not change, proven by a test.
3. **Live parity first** (Phase 1). Run on today's inputs, the backtest engine must reproduce today's live state exactly:
   - today's target weights;
   - today's overlay-adjusted weights for each of the three portfolios.
4. **Real-time honesty.** Every signal is used only after its release date, using the same lag conventions as the validation spec. Where a historical signal series was built from revised data, say so in the results table. Don't present revised-data results as real-time.
5. **Pre-register** the lanes, metrics and decision criteria (§5) in the decisions log *before* any results are computed.
6. **Stop at the end of every phase** and report: test count, `check-rls.sql` = 0, and the forbidden-list diff (portfolio-target writers unchanged).

---

## 3. What gets replayed (the live pipeline, step by step)

Phase 0 must confirm or correct this list from the code; it's the specification of "live-faithful".

1. **Structural base key:** ~~`macro_regime_history.structural_key` (quarterly, 2004+)~~ **corrected per Phase 0 (2026-11-29): the live pipeline actually reads `dalio_regime_analysis.structural_key`/`.structural_key_source`, a DAILY table computed live every run by `get-regime-analysis` (`index.ts:1364-1382`, upserted `index.ts:1520`), not the quarterly archive.** `macro_regime_history` is a separate, parallel quarterly computation (same `detectRegimeKey` classifier, different cadence) used only for display and the old `/backtesting` lane. `dalio_regime_analysis` only has real daily history back to 2026-07-17 (136 rows) — see §4 Phase 0's availability table and Phase 2's reconstruction plan. Live carry/crossover/leaning resolution via `resolveBaseKey` and its confirmation rules (`canApplyKeyShift`, 21-day min hold) are otherwise confirmed exactly as written.
2. **Near-term key and confidence:** reconstructed historically, real-time-aligned. See §4 Phase 2 for the clock.
3. **Blend:** `λ = clamp((smoothedConf − 50)/50, 0, LAMBDA_MAX)`, applied only when near ≠ structural. `W = W_struct + λ·(W_near − W_struct)` on `LEGACY_WEIGHTS`, rounded as live, remainder → cash.
4. **Turnover cap:** `capTurnover` at 15 points per change, as live.
5. **Bucket → instruments.** The instrument each bucket holds:

   | Bucket | Instrument |
   |---|---|
   | eq | VTI |
   | intl | VXUS |
   | em | VWO |
   | nb | TLT |
   | tip | VTIP |
   | com | PDBC |
   | gld | GLD |
   | cash | USFR |

   Before ETF inception, use the same proxy splices as `run-backtest` (PCRIX → DBC → PDBC, etc.). Phase 0 confirms this map against the instruments the three portfolios are meant to hold. D-1 covers whether to use the target instruments or the actual holdings mix.
6. **Overlays, in the live order:**
   - a. per-symbol resize multipliers (`asset_resize_rule_config` params, replayed from price history);
   - b. Market Conditions exposure multiplier on equity-classified symbols (historical `market-conditions` readings, or replayed through `market-conditions-compute` logic);
   - c. AI Capex overlay: **off**, matching live shadow mode, with a variant lane where it's on (walk-forward history from 2012);
   - d. combination exactly as live: resize × (market MIN capex) for equities;
   - e. freed weight → USFR;
   - f. Bond Lens: apply its sleeve logic to the `nb` and `tip` holdings as live. If live currently has no effective change (`nb` = 0), confirm that and note it.
7. **Rebalancing:** monthly evaluation with 5% bands, as live. Phase 0 confirms whether live rebalancing is band-triggered or calendar-based. Transaction cost: 5bp per side (parameter), with a 0bp and a 15bp sensitivity.
8. **Risk-free rate:** realized 3-month T-bill history (FRED DTB3), not a flat 4%.

---

## 4. Phases

### Phase 0 — Inventory and live-pipeline map (no code changes)

1. **Document the exact live pipeline from code,** with file and line references for every step in §3. Correct the list wherever it's wrong.
2. **Confirm which overlays are applied to targets today and which are display-only or shadow.** Cover the market overlay, Bond Lens, resize and capex. Say where the overlay-adjusted weights are computed: the React page, or a server function.
3. **`regime_signal_horizon`:** Dalio All Weather is set to `medium_term`, yet it carries the same near-term blend as the other two. Determine whether the field is read anywhere in the target pipeline, and report.
4. **Historical availability**, with start dates, for each signal history:
   - structural_key;
   - near-term inputs (from `nearterm-signal-backtest`);
   - resize signals (replayable from `asset_price_history`);
   - market-conditions readings or replayability;
   - capex readings (2012+);
   - Bond Lens history;
   - instrument price history and proxies.

   Then state the common backtest window. Expect about 2014-11 (PDBC) for native instruments, and earlier with proxies.
5. **Implementation map:** the target instruments per bucket for each of the three portfolios, vs their actual holdings today.

**Acceptance:** the pipeline map, the overlay-status table, the `regime_signal_horizon` finding, the availability table, and a proposed window.

### Phase 1 — Engine and live parity

1. **Build** `supabase/functions/regime-portfolio-backtest/` (standalone diagnostic, like the other `*-backtest` functions) on shared pure modules:
   - regime layer;
   - overlay layer (ported from `lib/` with drift tests);
   - rebalancer;
   - return engine (monthly, dividends reinvested, from `asset_price_history`).
2. **Parity test.** Feed today's live inputs:
   - structural key;
   - near-term key and confidence;
   - latest resize, market and capex readings;
   - current targets.

   The engine must reproduce, exactly:
   - (a) today's `target_allocations` for all three portfolios: `{eq 13, intl 8, em 10, nb 0, tip 18, com 25, gld 20, cash 6}`;
   - (b) the overlay-adjusted weights the portfolios page shows today.
3. **Return-engine check.** The static All Weather lane, with the same instruments and rebalancing, reproduces `all-weather-alpha-backtest`'s static baseline within 0.1% CAGR over its window. The static + resize-overlay lane reproduces its overlay result within the same tolerance.

**Acceptance:** all parity tests pass; existing suite green; nothing live touched.

### Phase 2 — Historical signal reconstruction

1. **Near-term clock.** Reconstruct near-term key and confidence monthly, real-time-aligned, from `nearterm-signal-backtest`'s composite logic. That means importing the shared signal definitions, not copying them.
   - Approximate the live clock as: a 3-month smoothed confidence (in place of the 3-day window), the 60% floor, and a 1-month confirmation hold (in place of 7 days).
   - Log the approximation. Report a sensitivity with a 2-month hold.
   - If a daily replay is feasible for the daily inputs, report its feasibility but don't build it here.
2. **Structural key series:**
   - The live pipeline's real source, `dalio_regime_analysis.structural_key`/`.structural_key_source`, only has daily history back to 2026-07-17 (Phase 0) — too short to be a backtest series on its own. Use `macro_regime_history.structural_key` (quarterly, 2004+) as the historical proxy instead — same underlying classifier, different cadence — and say so plainly in the report, not silently.
   - Report whether it was computed from revised or real-time data.
   - If revised: also rebuild a real-time variant from release-lagged crossover inputs where feasible, and run both.
3. **Overlay histories:** resize multipliers from price history (as `all-weather-alpha-backtest` does); the market-conditions exposure multiplier; capex walk-forward. Each is aligned to what was knowable at each month-end.

**Acceptance:** the reconstructed series are committed as fixtures. Plots or tables show time in each key, and the λ distribution over time. A spot check that the reconstructed near-term key matches `nearterm_signal_history` wherever live history exists.

### Phase 3 — Lanes and results

**Pre-register (§5) before running.**

| Lane | Regime layer | Overlays | Purpose |
|---|---|---|---|
| L0 | Static All Weather (Dalio static targets) | none | Baseline |
| L1 | Static | live overlays | Overlay value on static |
| L2 | Structural only (λ = 0) | none | Regime-switching value |
| L3 | Structural only | live overlays | |
| L4 | Structural + near-term (live λ rule, cap 0.5) | none | Near-term tilt value |
| **L5** | **Structural + near-term (live λ rule)** | **live overlays, capex AS ACTUALLY APPLIED (shadow_mode gating bug, pre-Fix-A)** | **= the live configuration, as it actually ran** |
| **L5'** | **Structural + near-term (live λ rule)** | **live overlays, capex SHADOW-RESPECTED (post-Fix-A)** | **= the live configuration, as intended** |
| L5a | L5 with λ cap 0.25 | live overlays (L5's capex treatment) | λ sensitivity |
| L5b | L5 with capex overlay ON (intentionally applied, not shadow) | live + capex | Capex value (shadow → live?) |

Split per Scott's correction (2026-11-29), after Fix A (`app/portfolios/page.jsx`'s capex `shadow_mode` gate, D-7) was found and fixed but not yet pushed: `app/portfolios/page.jsx`'s own capex gate ignored `capex_model_config.shadow_mode` entirely, so the live page — and therefore anything replaying "the live configuration" — has actually been running with capex APPLIED the whole time the bug existed, not shadowed as intended. L5 captures what really happened; L5' captures what the live job was supposed to do. They are NOT always distinguishable: Phase 1's live-parity snapshot (2026-11-29) found Market Conditions' own overlay (0.4x, DEFENSIVE tier that day) already more restrictive than capex's cut (0.8399x) for every symbol both touch, via the resize/capex/market `MIN` combination rule — so L5 and L5' happened to be identical THAT day. Over the full historical window they will diverge on every day the market-conditions multiplier is closer to 1 than capex's own cut is.
| L6 | Medium-term forward_key (current `/backtesting` lane logic) | none | Continuity with the old lane |
| Ref | Standard / Hedged Golden Butterfly, KISS | as on `/backtesting` | Context |

**Metrics per lane** (real T-bill RF):
- CAGR, volatility, Sharpe, Sortino, max drawdown and duration, Calmar, worst year;
- annual turnover, cost drag;
- % of time in each regime key; % of time λ > 0.

**Sub-periods:** the full window, the 2010s, 2020+, and 2022.

**Variants:**
- real-time vs revised signals;
- costs at 0 / 5 / 15bp;
- confirmation hold of 1 vs 2 months.

**Inference:** a stationary block bootstrap (mean block 6 months, 10,000 draws) on the **differences** in Sharpe and CAGR between paired lanes:
- L2 − L0 (regime switching);
- L4 − L2 and L5' − L3 (near-term tilt, using L5' — "as intended" — as the primary live-configuration comparator; also report L5 − L3 alongside it so the capex-bug era isn't silently dropped);
- L1 − L0, L3 − L2, L5' − L4 (overlays);
- L5b − L5' (capex, now unambiguous since L5' is capex-off by construction);
- L5' − L0 (the whole live stack, as intended) and L5 − L0 (as actually run, for the record).

Report the 90% and 95% CIs. **To be finalized in Phase 3's own pre-registration** (not retroactively, per Scott's instruction) — this is the proposed pairing given the L5/L5' split, not yet locked.

**Acceptance:** the full results tables; a bootstrap table of the paired differences; the report `docs/specs/regime-portfolio-backtest-report.md`, with plain-English verdicts against the §5 criteria at the top.

### Phase 4 — `/backtesting` update (only on Scott's go-ahead)

- Replace the medium-term "Regime-Driven" lane with **L5, labeled "Live configuration (replay)"**, plus L0 and L2 for comparison. Keep L6 behind a "legacy lane" toggle, carrying its validation-failure banner.
- Switch the page's risk-free rate to the realized T-bill rate. Show the real-time vs revised toggle.
- Fix the refresh: identify why the page last updated on Sep 14, 2026 and restore its schedule.
- Methodology text lists the known approximations: the monthly near-term clock, proxies, and revised-data caveats.

---

## 5. Pre-registered decision criteria (commit before Phase 3)

**Updated 2026-11-30, before Phase 3 ran, per the L5/L5' split added after Phase 1** (Fix A found the live capex overlay was actually applying despite `shadow_mode=true`; Fix A has since shipped). L5 = structural + near-term + live overlays, capex treated exactly as it ACTUALLY ran historically; L5' = the same, capex shadow-respected ("as intended"). **L5' is the primary comparator for every criterion below** — it reflects the system now that Fix A is live, which is what any forward-looking conclusion should be judged against. L5 is still reported alongside everywhere, for the historical record of what the bug-era system actually did. Where the two don't differ (see Phase 3's own finding on whether a historical capex multiplier series exists to replay at all), this distinction is moot and both are identical by construction, not a result.

Each conclusion rests on the real-time variant at 5bp costs, over the full window:

| Conclusion | Supported only if |
|---|---|
| "Near-term tilt adds value" | The Sharpe difference L5′ − L3 **and** L4 − L2 is > 0, with the 90% bootstrap CI excluding 0 for at least one and the point estimate positive for both. Plus: no sub-period with Sharpe difference < −0.15. (L5 − L3 reported alongside, not substituted.) |
| "Near-term tilt hurts" | Sharpe difference L5′ − L3 < 0, with the 90% CI excluding 0. |
| "Regime switching adds value" | L2 − L0 Sharpe difference > 0, with the 90% CI excluding 0. |
| "Overlays add value" | L3 − L2 (or L1 − L0) Sharpe difference > 0, with the 90% CI excluding 0, **or** max drawdown improved by ≥ 3pp with Sharpe not worse by more than 0.05. |
| Anything else | "Not distinguishable from zero over this window." Say so plainly. |

**Structural-key labeling requirement (item 4, Phase 0/2):** every lane below that uses the structural key (L0 excluded — it's static; L2/L3/L4/L5/L5′/L5a/L5b all use it) must carry the label **"structural key: revised-data proxy (real-time rebuild not yet built)"** in the results table — Phase 2 documented but did not build the real-time rebuild (GDPC1/CPIAUCSL via ALFRED), so every structural-key-driven lane here uses `macro_regime_history`'s revised, quarterly series, not a real-time one.

**New diagnostic (this round's addition): L4/L5 tilt-direction-over-time.** A table showing which regime weights L4 and L5′ actually carried, and when, across the backtest window — so the signal-level finding that the near-term growth composite never calls falling growth (§ the near-term reconstruction's own decisions log) is visible directly in portfolio-level results, not just asserted from the signal diagnosis. Reported alongside the lane results, not as a disconnected appendix.

**Expected power, stated honestly:** about 12 years of monthly data (native instruments) gives wide intervals. A Sharpe difference under about 0.3 is unlikely to be distinguishable. A "not distinguishable" result is still useful: it means the evidence doesn't support taking the extra complexity and risk of the layer.

## 6. Decisions

| # | Decision | Proposed |
|---|---|---|
| D-1 | Instruments: target map (§3.5) or actual holdings mix | Target map. Report the gap to actual holdings separately (today the holdings are ~81% USFR / 18% VTIP). |
| D-2 | Near-term clock approximation | Monthly: 3-month smoothing, 60% floor, 1-month hold, with the 2-month sensitivity. |
| D-3 | Window | Native instruments from ~2014-11 as primary; proxy-extended from 2004 as secondary. |
| D-4 | What to do with λ after the results | Scott decides, using the §5 verdicts. |
| D-5 | Whether to update `/backtesting` (Phase 4) | After the Phase 3 review. |
| D-6 | `regime_signal_horizon` | Per the Phase 0 finding: either wire it in or remove it from the UI. |

## 7. Deliverables

- `supabase/functions/regime-portfolio-backtest/`, plus shared modules in `_shared/`, with drift tests against `lib/`.
- `tests/fixtures/regime-portfolio-backtest/`: reconstructed signal histories, lane results, bootstrap outputs.
- Tests:
  - live parity (§4 Phase 1);
  - overlay-combiner drift;
  - a synthetic check that lanes compose correctly (L5 with all overlays at 1.0 equals L4);
  - bootstrap reproducibility under a fixed seed.
- `docs/specs/regime-portfolio-backtest-report.md` and decisions-log entries.
