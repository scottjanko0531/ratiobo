# Scenario War-Game — Phase 7 Report (Historical Replay / Calibration)

**Status:** Complete. **No parameters changed** — per the spec, this report only recommends; any resulting change is a separate `v4-live` proposal for Scott to approve.
**Scoring criteria:** pre-registered in `docs/specs/scenario-wargame-decisions.md` §"Phase 7d" in commit `c40473f`, before `scripts/replay-run-and-score.mjs` was written or run.
**Inputs:** `tests/fixtures/replay-history.json` (7a), `tests/fixtures/replay-episodes.json` (7b), both built by one-time scripts in `scripts/`. **Results:** `tests/fixtures/replay-scores.json`.

---

## 1. Headline result

Both runs **fail all three pre-registered criteria**, overall:

| Run | Direction (need ≥70%) | Magnitude (need ≥50%) | Beats naive (need ≥60%) |
|---|---|---|---|
| **A** (realized Fed path, `fedFeedback:false`) | 69.7% — **fail** (one point under) | 27.9% — **fail** | 44.3% — **fail** |
| **B** (`fedFeedback:true`, no realized path) | 69.7% — **fail** | 24.2% — **fail** | 46.1% — **fail** |

This is the headline, not a footnote: the sensitivity/lag matrix inherited from Scott's prototype sheet, run against 7 real episodes it was never tested against before, does not hold up well. Direction is close to the bar (essentially a coin flip plus a little edge); magnitude and the beats-naive test are not close. Per the spec, nothing is changed here — the sections below diagnose *why*, for a future `v4-live` proposal to use.

## 2. Per-episode, per-criterion results

(Full per-cell detail — every one of the 7×2×10×4 = 560 cells — is in `tests/fixtures/replay-scores.json`. This table is the same data pre-registered to be reported "per run, per episode.")

| Episode | Run | Direction | Material cells | Magnitude | Beats naive |
|---|---|---|---|---|---|
| debt_ceiling_2011 | A | 63.0% | 27 | 33.3% | 45.0% |
| debt_ceiling_2011 | B | 70.4% | 27 | 29.6% | 50.0% |
| taper_tantrum_2013 | A | 47.1% | 17 | 5.9% | 50.0% |
| taper_tantrum_2013 | B | 47.1% | 17 | 5.9% | 50.0% |
| oil_collapse_2014 | A | 71.4% | 28 | 28.6% | 55.0% |
| oil_collapse_2014 | B | 78.6% | 28 | 28.6% | 60.0% |
| tariffs_2018 | A | 78.9% | 19 | 36.8% | 35.0% |
| tariffs_2018 | B | 63.2% | 19 | 36.8% | 35.0% |
| hikes_oil_2022 | A | **96.0%** | 25 | **52.0%** | 47.5% |
| hikes_oil_2022 | B | 92.0% | 25 | 28.0% | 50.0% |
| debt_ceiling_2023 | A | 80.0% | 25 | 28.0% | 50.0% |
| debt_ceiling_2023 | B | 80.0% | 25 | 28.0% | 50.0% |
| term_premium_2023 | A | **45.8%** | 24 | **4.2%** | 27.5% |
| term_premium_2023 | B | 45.8% | 24 | 8.3% | 27.5% |

**`hikes_oil_2022` is the model's best episode** (direction 92-96%, the only episode where the magnitude criterion is close to passing). This is the episode closest to the model's own design center: a combined Fed/oil/dollar shock with a clear growth-inflation story.

**`taper_tantrum_2013` and `term_premium_2023` are the worst** (direction at or below a coin flip, magnitude almost never within 2x). Both are "the 10Y moves for reasons that aren't primarily about growth or inflation" episodes — a pure rate-expectations shift (taper) and a pure term-premium/fiscal-supply story (2023), respectively, with no accompanying macro shock of similar size. See §3.3.

## 3. Per-cell diagnosis: which sensitivities are too strong, too weak, or wrong-signed

Pooling all material cells (both runs) by metric:

| Metric | Direction rate | Avg. predicted Δ | Avg. realized Δ | Diagnosis |
|---|---|---|---|---|
| `gdp_yoy` | 71% | **−2.1** | −0.1 | **Too strong.** The model predicts GDP deviations roughly 20x larger than what materialized, on average. The Phase 5 cumulative output-gap formula likely compounds this further downstream (see §4). |
| `housing_starts` | 83-87% | −47 | −37 | Best-calibrated primary metric — direction and magnitude both reasonably close. |
| `cpi_yoy` | 61-67% | −0.15 | **−1.46** | **Too weak**, by roughly 6-10x. |
| `core_pce_yoy` | 56% | −0.25 | **−0.87** | **Too weak**, by roughly 3-4x. |
| `ppi_yoy` | 85% | −0.17 | **−4.41** | **Severely too weak** — off by roughly 25x. Direction is right most of the time; the model just understates how much PPI actually moves. |
| `breakeven_10y` | 58-63% | −0.16 | −0.37 | Too weak, by roughly 2x. |
| `umich_1y_exp` | 65% | **≈0.00** | −0.35 | **Essentially no sensitivity captured at all** for these episodes' shock combinations — the model predicts almost no change in 1yr inflation expectations regardless of what actually happened. |
| `umich_sentiment` | 67-71% | **−0.46** | **+3.34** | **Wrong-signed on average.** The model predicts sentiment *worsening*; realized sentiment *improved*, on average, across these 7 episodes. Plausibly reflects a secular/cyclical sentiment recovery trend over a 24-month window that this shock-only model has no channel for — not necessarily that the shock sensitivity itself has the wrong sign, but that an un-modeled drift term dominates it in practice. |
| `unemployment` | 62% | −0.50 | −0.65 | Reasonably calibrated, slightly too weak. |
| `payrolls_3m` | 100%* | — | — | Only 1 material cell across all 7 episodes (payrolls' historical 12mo stdev is large, so few realized moves clear the 0.25x materiality bar) — not enough signal to diagnose. |

**Summary:** the model is **too strong on GDP**, **too weak on CPI/core PCE/PPI/breakeven/UMich expectations** (every inflation-adjacent metric understates realized moves), and **wrong-signed on UMich sentiment**. This is a coherent pattern, not noise: the sheet's sensitivity matrix was tuned (or guessed) to produce "reasonable-looking" single-scenario stories, not to match the actual historical relationship between shocks and inflation pass-through, which these 7 episodes show is considerably stronger than modeled.

## 4. Fed-rule fit (Run B vs. the realized Fed path) — directly addresses D-11

This is the sharpest finding in this report. Run B's endogenous `fed_response_bp` path is compared against the real realized Fed-funds path (both relative to each episode's own start):

| Episode | Model @ +12mo | Realized @ +12mo | Model @ +24mo | Realized @ +24mo | Sign match @24mo? |
|---|---|---|---|---|---|
| debt_ceiling_2011 | −50bp | +9bp | −125bp | +2bp | No |
| taper_tantrum_2013 | +25bp | −2bp | +50bp | +1bp | No |
| oil_collapse_2014 | +50bp | +4bp | +100bp | +30bp | **Yes** (only large-magnitude match) |
| tariffs_2018 | −150bp | +90bp | −350bp | −86bp | Yes, but model is ~4x too large |
| **hikes_oil_2022** | **−225bp** | **+445bp** | **−400bp** | **+513bp** | **No — the starkest miss** |
| debt_ceiling_2023 | −250bp | +27bp | −400bp | −73bp | Weak match, model far too large |
| term_premium_2023 | +325bp | 0bp | +400bp | −100bp | No |

**5 of 7 episodes are wrong-signed at +24mo; the other 2 are right-signed but overstated by 3-4x.**

`hikes_oil_2022` is the most important row: the real 2022-2023 Fed hiked **+513bp** over this window — the fastest tightening cycle in 40 years, driven by persistently high inflation. The model's Fed rule, given the same realized shocks (oil, dollar, no exogenous Fed shock), predicts the Fed should have **eased by 400bp** instead. This is the same failure mode flagged as an open finding in Phase 5 (D-11, the `oil_120` preset): a shock with both an inflation and a growth-drag component lets the Taylor-style rule's `coef_gap × Δoutput_gap` term dominate the `coef_inflation × Δcore_pce` term, especially once the Phase 5 cumulative output-gap formula compounds the growth-drag term over a long horizon — producing a confident, wrong-signed "ease" call exactly when the real-world Fed hiked hardest on inflation.

**Conclusion for D-11:** the Fed rule as built (`coef_inflation: 1.5, coef_gap: 0.5, ρ: 0.85, round: 25bp`) does not fit history. The output-gap term appears to be weighted too heavily relative to the inflation term, and/or the cumulative output-gap formula's long-horizon compounding needs reconsidering for how it feeds the Fed rule specifically (as opposed to how it's displayed as a derived metric). This is a recommendation for a future `v4-live` proposal, not a change made here.

## 5. Recommended per-shock uncertainty scales (σ) for Phase 6

Phase 6's spec says each shock gets "a lognormal factor with σ per shock from Phase 7 (default 0.35 where Phase 7 gives none)." Computed here as: for each episode, the average |predicted − realized| error normalized by that metric's own historical stdev (so errors are comparable across metrics of different units), then scaled proportionally against the across-all-episodes average (0.816σ) with the Phase 6 default (0.35) as the anchor. **This is a first-pass heuristic, not a rigorous single-shock isolation** — each episode's error reflects several shocks acting together, so the mapping below assigns each episode's error to the shock(s) its own "what it tests" label names as primary.

| Shock | Episode(s) used | Normalized error | Recommended σ |
|---|---|---|---|
| `oil_pct` / `dxy_pct` (oil-and-dollar-only) | `oil_collapse_2014`, `tariffs_2018` | ~0.63σ | **0.27** |
| `bill_stress_bp` | `debt_ceiling_2011`, `debt_ceiling_2023` | ~0.70σ | **0.30** |
| `y10_bp` (clean rate-expectations shock) | `taper_tantrum_2013` | ~0.71σ | **0.31** |
| `ff_bp` / combined (Fed+oil+dollar) | `hikes_oil_2022` | ~1.04σ | **0.45** |
| `y10_bp` (term-premium-only, no Fed move) | `term_premium_2023` | ~1.30σ | **0.56** |
| *(all others not covered by an episode)* | — | — | **0.35** (Phase 6's stated default) |

The clearest signal: episodes where the 10Y or Fed path moves **without** a clean accompanying growth/inflation story (`term_premium_2023`, and to a lesser extent `taper_tantrum_2013`) are the hardest for this model to get right and deserve the widest uncertainty bands in Phase 6's Monte Carlo. `hikes_oil_2022`'s combined shock is also wide, consistent with §4's Fed-rule finding — a meaningfully wrong-signed Fed response doesn't just miss on its own row, it has to be dragging error into every metric with an `ff_bp` sensitivity too.

## 6. Methodology notes and limitations (read before trusting §1-5 too literally)

- **`ism_mfg` is unscored for every episode** (one of the spec's 11 named scored metrics): FRED discontinued free ISM Manufacturing PMI history in 2016 after a licensing change; no continuous substitute exists. 10 of the 11 named metrics were actually scorable.
- **Two substitute series, used consistently across all 7 episodes** (not a per-episode patchwork, documented in `tests/fixtures/replay-history.json`):
  - `hy_oas`/`hy_bp` use **Baa-Treasury spread (BAA10Y)**, not the engine's intended ICE BofA HY OAS — FRED only distributes that index for a rolling ~3-year window (a licensing restriction, confirmed live). Baa10Y is investment-grade, not high-yield, and will generally understate true HY-specific stress.
  - `spx_pct` uses **NASDAQ Composite**, not the S&P 500 — FRED restricts both SP500 and DJIA to a rolling ~10-year window too (separate S&P Dow Jones Indices licensing restriction). NASDAQ is more tech-concentrated than the S&P 500.
- **`tariff_pp`, `deficit_pp_gdp`, `demand_pp_gdp` are constructed proxies** (customs-duties/imports ratio; monthly-deficit-annualized/GDP; a PCE+private-fixed-investment composite), not official named series — see `replay-history.json` for the exact formulas. `deficit_pp_gdp`'s measurement is noticeably noisy (large swings between adjacent episodes) likely reflecting known fiscal-calendar seasonality (April tax receipts, etc.) in the underlying monthly Treasury data — a real limitation of a monthly-resolution proxy for something usually read at lower frequency.
- **`bill_stress_bp` is measured at monthly resolution**, which likely understates the true magnitude of the acute, day-level stress around each debt-ceiling X-date (both debt-ceiling episodes show a smaller 1-month shock than the historical narrative would suggest) — a real, disclosed limitation of this replay's data resolution, not evidence the real stress didn't happen.
- **Criterion 3 (beats naive) is evaluated per metric×horizon cell** (as the spec requires), not from a single pooled MAE — a pooled-MAE framing would have been dominated by whichever metric has the largest absolute units (`housing_starts`, `payrolls_3m`) and would have been a misleading summary; the per-cell rate reported above avoids that.
- **2008 and 2020 are excluded**, as the spec directs, as nonlinear episodes outside this model's design (both involve systemic financial-crisis / emergency-policy dynamics the shock→sensitivity→lag framework isn't built to capture) — noted here explicitly, not silently omitted.
- **Regime scoring was out of scope**: every replay run used `regime_mode: "production_lean"` rather than Phase 5's `production_crossover`, since regime isn't one of the Phase 7d scored metrics and running the real crossover would need historical CPI/GDP pre-episode history beyond what was already fetched for the 10 scored metrics. Not a limitation that affects §1-5's findings.
- **FOMC months for Run B** use the Fed's real historical meeting calendar for each episode's own window (2011-2025), compiled from the Fed's posted historical press releases — a settled historical record, unlike the uncertain 2027-2028 forward calendar from Phase 5 (no guessing was needed or done here).

## 7. What this means for Phase 6 (expected path / Monte Carlo)

Per the spec, Phase 6 "starts after Scott reviews the Phase 7 report" and uses the active model version as-is. This report doesn't block that — but §1 and §4 both suggest that building a probability-weighted expected path and Monte Carlo bands on top of an unmodified, non-passing sensitivity matrix and Fed rule will make the uncertainty look more precise than it is. §5's σ recommendations are one mitigation already built into Phase 6's own design (wider bands for less-well-fit shock types); whether Scott also wants a `v4-live` recalibration pass before or alongside Phase 6 is his call, not something resolved here.
