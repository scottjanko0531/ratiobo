# Scenario War-Game — v4-Live Recalibration Report (Phase 7f, Proposal Only)

**Status: PROPOSAL, not activated.** No migration was written. No `scenario_model_versions` row was inserted or changed. `v3-live-2026-11` remains the sole active model version, untouched. Every output here is a file: `tests/fixtures/v4-candidate-params.json`, `scripts/recalibrate-v4.mjs`, this report. D-14 (activate?) and D-15 (Fed rule anchor) are open in the decisions log — this report informs those decisions, it doesn't make them.

**Method pre-registered:** `docs/specs/scenario-wargame-decisions.md` §"Phase 7f pre-registration," commit `317f8c2`, before `scripts/recalibrate-v4.mjs` existed.

## Outcome: **FAIL**

Per the pre-registered labels: `FAIL` means held-out performance does not clearly beat `v3-live` on all 3 criteria (it's worse on 2 of 3). Naive per-metric row scaling, honestly validated out-of-sample, **does not generalize** — see §1.

## 0. Step 0 — PPI series check (done first)

`PPIACO` is confirmed the SAME series behind both the live `macro_indicators` "PPI (YoY)" row and `replay-history.json`'s `ppi_yoy` — no live/replay mismatch. It is, however, BLS's legacy, not-seasonally-adjusted, commodity-weighted PPI methodology, not "PPI Final Demand" (`WPSFD49207`/`PPIFIS`), which BLS adopted as its headline measure in 2014 and which financial media typically mean by "the PPI." Recomputing `WPSFD49207`'s own YoY at the same reference date (2026-10-01) gives **9.28%**, vs. `PPIACO`'s 12.79% — still elevated relative to CPI's 3.95%, but a meaningfully smaller, less extreme gap. **Kept `PPIACO`** for this task (switching here would create a new live/candidate mismatch, and changing the live ingest series is explicitly Scott's call, not made here) — flagged as a live-pipeline question worth his separate review.

## 1. Held-out vs. in-sample vs. v3-live

| | Direction (≥70%) | Magnitude (≥50%) | Beats naive (≥60%) |
|---|---|---|---|
| **v3-live** (Phase 7d, Run A pooled) | 69.7% | 27.9% | 44.3% |
| **In-sample** (all-7-episode fit, Run A pooled — reference only, does not count) | 69.7% | 30.9% | 51.1% |
| **Held-out** (leave-one-episode-out, pooled, Run A+B — **this is what determines the outcome**) | **65.8%** (worse) | **26.1%** (worse) | **48.0%** (better) |

Held-out beats `v3-live` on exactly 1 of 3 criteria (beats-naive), and is *worse* than `v3-live` on direction and magnitude. That's not "IMPROVED" (which needs all 3 better) — it's `FAIL`.

In-sample direction is identical to `v3-live`'s own (69.7%) by construction: every scored metric's correction is a positive scale factor except nowhere did a sign actually flip (see §2 — `umich_sentiment`'s fit came out positive, so the pre-registered sign-flip allowance went unused), and scaling a sensitivity row by a positive constant can't change which direction a prediction points. In-sample magnitude and beats-naive both improve modestly (30.9%/51.1% vs. 27.9%/44.3%) — exactly what you'd expect from fitting scale factors to minimize error on the same data you're scoring. The gap between those in-sample numbers and the held-out numbers (which get *worse*, not just less-improved) is the real finding: **the single scalar-per-metric correction is substantially overfit to the 7 episodes it was fit on.** With only 7 episodes and per-metric cell counts in the teens to twenties, that's not surprising in hindsight, but it's exactly why Step 4's leave-one-out discipline existed — Step 2's in-sample numbers alone would have looked like a real improvement.

## 2. k_m table (all-7-episode fit) and fold spread

| Metric | k_m (all-7 fit) | Fold min | Fold max | Range | Identified? |
|---|---|---|---|---|---|
| `gdp_yoy` | 0.220 | 0.183 | 0.255 | 0.072 | Yes |
| `housing_starts` | 1.084 | 0.988 | 1.369 | 0.380 | Yes |
| `cpi_yoy` | 0.438 | 0.079 | 1.104 | 1.025 | **No — spans 14.0x across folds** |
| `core_pce_yoy` | 0.297 | 0.084 | 0.759 | 0.675 | **No — spans 9.0x across folds** |
| `ppi_yoy` | 3.794 | 2.599 | 4.761 | 2.162 | Yes (spans 1.8x — under the 5x bar) |
| `breakeven_10y` | 0.482 | 0.257 | 0.630 | 0.374 | Yes |
| `umich_1y_exp` | 1.482 | 0.708 | 1.930 | 1.223 | Yes |
| `umich_sentiment` | 0.056 | **−0.384** | **2.242** | 2.626 | **No — changes sign across folds** |
| `unemployment` | — (Okun kept fixed, −0.5) | — | — | — | not fold-fit this pass |
| `payrolls_3m` | — (payroll coef kept fixed, 80) | — | — | — | not fold-fit this pass |

**3 of 8 fitted metrics are flagged "not identified from this data."** `cpi_yoy` and `core_pce_yoy` both swing by roughly an order of magnitude depending on which episode is held out — these 7 episodes don't contain enough independent, clean inflation-shock variation to pin either down. `umich_sentiment`'s fold spread is dominated almost entirely by one episode: holding out `hikes_oil_2022` gives a wildly different `k=2.242`, vs. every other fold clustering near the `K_MIN` floor (0.05) or slightly negative — meaning the sentiment "signal" in this correction is really just `hikes_oil_2022`'s own data point, not a generalizable relationship. Worth noting: the pre-registered sign-flip ALLOWANCE for `umich_sentiment` went unused — the all-7-episode least-squares fit itself came out small-positive (0.056), not negative, even though Phase 7's simpler pooled-average diagnosis had called it wrong-signed. The two diagnoses aren't contradictory: a least-squares fit (which weights toward whichever episodes had the largest model-predicted swings) can land on a different sign than a simple average-of-ratios, and `hikes_oil_2022` dominates the least-squares fit here too.

**Appendix note — Okun/payroll coefficients, NOT applied:** refitting the Okun coefficient (currently fixed at −0.5) the same least-squares way, using the 13 material `unemployment` cells across all 7 episodes, gives **+0.0196** — not just a different magnitude, a **wrong sign**, and barely different from zero. That's not credible as a real structural relationship; it's more evidence that these 7 episodes don't isolate GDP shocks cleanly enough to re-derive Okun's law from them. The existing −0.5 is more defensible than what this data alone implies, and was correctly left untouched. Refitting the payroll coefficient (currently fixed at 80) from a single material cell gives 125.13 — a single data point isn't a fit, it's reported only because the pre-registration asked for it.

## 3. Fed rule v2 ("level" anchor) — historical replay

Replayed with the v4 candidate's scaled sensitivities, each episode's own real historical FOMC calendar, and (critically) each episode's own actual starting Fed funds rate as the carry base — using today's 3.88% as the baseline for a 2011 replay would make every "level" target look like a huge, meaningless deviation regardless of how reasonable the target itself is.

| Episode | Realized @24mo | Deviation rule @24mo | Level rule @24mo | Sign match (deviation) | Sign match (level) | MAE (deviation) | MAE (level) |
|---|---|---|---|---|---|---|---|
| debt_ceiling_2011 | +2bp | −25bp | −157bp | No | No | 20.7 | 136.0 |
| taper_tantrum_2013 | +1bp | +25bp | −36bp | **Yes** | No | 9.7 | 34.7 |
| oil_collapse_2014 | +30bp | +25bp | +91bp | **Yes** | **Yes** | 3.7 | 70.7 |
| tariffs_2018 | −86bp | −100bp | −113bp | **Yes** | **Yes** | 66.0 | 74.7 |
| **hikes_oil_2022** | **+513bp** | **−150bp** | **+400bp** | **No** | **Yes** | 473.0 | 107.3 |
| debt_ceiling_2023 | −73bp | −150bp | +119bp | **Yes** | No | 77.0 | 142.0 |
| term_premium_2023 | −100bp | +225bp | +292bp | No | No | 141.7 | 233.7 |
| **Pooled MAE** | — | — | — | 4/7 episodes | 2/7 episodes | **113.1bp** | **114.1bp** |

**`hikes_oil_2022` specifically** (the episode D-11 flagged as the deviation rule's worst miss, both in Phase 5's synthetic `oil_120` test and Phase 7's historical replay): the level rule **fixes the sign error**. The real Fed hiked +513bp over this window; the deviation rule says −150bp (eased); the level rule says +400bp (hiked, capped at `max_cumulative_bp`) — directionally right, where the deviation rule was its most badly wrong. `oil_collapse_2014` is a second, smaller win in the same direction.

But this isn't a clean win overall: the level rule sign-matches only 2 of 7 episodes vs. the deviation rule's 4 of 7, and pooled MAE is a statistical tie (113.1bp vs. 114.1bp — the level rule's hikes_oil_2022 win is largely offset by worse misses on `debt_ceiling_2011`, `debt_ceiling_2023`, and `term_premium_2023`). The level rule's `r_star = 1.0` assumption in particular looks like it doesn't travel well across very different nominal-rate regimes (near-zero in 2011-2014 vs. ~5% in 2023) — it was specified as a single fixed constant per Scott's instruction, not fit from this data, so this isn't a fitting failure, it's a reminder that a single `r_star` is a simplification Phase 6 or a future pass might want to revisit.

## 3b. What "level" implies for the LIVE base case right now (informational only — no default shipped)

Inputs: core PCE 3.12%, unemployment 4.1%, live NAIRU 4.388% (CBO `NROU` at today's quarter — matches the live `macro_indicators` "Unemployment Gap (UNRATE − NAIRU)" row's implied ≈4.39% almost exactly), FEDFUNDS carry base 3.88% (`v3-live`'s own seeded value), no shocks applied (base case).

- **Level rule** implies the Fed funds rate **rising** over the base-case path: +12bp at month 1, climbing in steps to **+87bp above today's level by month 8**, then holding flat through month 24 (no further FOMC-month moves occur at that level once the smoothed target stabilizes). This is driven almost entirely by the unemployment-gap term: at 4.1% vs. a 4.388% NAIRU, the economy reads as *running hot* relative to its natural rate under this formula, calling for tightening even with core PCE already near target.
- **Deviation rule** implies **no change at all** (0bp throughout) — the base case has no shocks, so `Δcore_pce` and `Δoutput_gap` are both ~0 relative to baseline by construction, and the deviation rule only ever responds to deviations, not levels.

This is a real, substantive difference in what the two rules say about where policy "should" be *right now*, with no shock applied at all — which is exactly the kind of thing D-15 needs Scott to weigh in on, not something resolved here. No default is shipped either way.

## 4. The 12 presets, v3-live vs. v4 candidate, +12mo/+24mo (live baselines, no Fed feedback, `production_lean` regime for comparability)

| Scenario | GDP YoY (v3 → v4) | CPI YoY (v3 → v4) | Unemployment (v3 → v4) | Regime (v3 → v4) | Dalio AW return % (v3 → v4) |
|---|---|---|---|---|---|
| base | 2.07/2.07 → 2.07/2.07 | 3.95/3.95 → 3.95/3.95 | 4.10/4.10 → 4.10/4.10 | fg_ri/fg_ri → fg_ri/fg_ri | 4.42/8.83 → 4.42/8.83 |
| weak_refunding | 1.24/1.17 → 1.89/1.87 | 4.03/3.95 → 3.98/3.95 | 4.51/4.55 → 4.19/4.20 | fg_ri/fg_ri → fg_ri/fg_ri | 3.73/8.13 → 3.59/8.00 |
| oil_120 | 0.95/0.93 → 1.82/1.82 | 5.22/5.20 → 4.51/4.50 | 4.66/4.67 → 4.22/4.22 | fg_ri/fg_ri → fg_ri/fg_ri | 4.60/9.24 → 4.33/8.84 |
| fed_hike_q1 | 1.31/1.24 → 1.90/1.89 | 3.69/3.60 → 3.84/3.79 | 4.48/4.51 → 4.18/4.19 | fg_ri/fg_ri → fg_ri/fg_ri | 4.10/8.85 → 4.15/8.94 |
| tariff_10pp | 0.99/0.89 → 1.83/1.81 | 4.59/4.56 → 4.23/4.22 | 4.64/4.69 → 4.22/4.23 | fg_ri/fg_ri → fg_ri/fg_ri | 4.50/9.02 → 4.33/8.79 |
| recession_9pct_deficit | −1.17/−1.21 → 1.36/1.35 | 2.54/2.16 → 3.33/3.16 | 5.72/5.74 → 4.46/4.46 | fg_fi/fg_fi → **fg_ri**/fg_fi | 4.53/8.47 → 4.90/9.06 |
| dollar_slide | 2.07/1.87 → 2.07/2.03 | 3.95/4.61 → 3.95/4.24 | 4.10/4.20 → 4.10/4.12 | fg_ri/fg_ri → fg_ri/fg_ri | 4.42/8.82 → 4.42/8.54 |
| debt_ceiling_2027 | 1.27/1.00 → 1.90/1.84 | 3.96/3.88 → 3.95/3.92 | 4.50/4.63 → 4.19/4.22 | fg_ri/fg_ri → fg_ri/fg_ri | 4.13/8.52 → 4.08/8.49 |
| affordability_deal | 2.72/2.96 → 2.21/2.27 | 3.72/3.67 → 3.85/3.83 | 3.77/3.65 → 4.03/4.00 | rg_ri/rg_ri → **fg_ri**/rg_ri | 4.12/8.44 → 4.16/8.51 |
| veto_gridlock_tariffs | 1.43/1.37 → 1.93/1.92 | 4.22/4.20 → 4.07/4.06 | 4.42/4.45 → 4.17/4.18 | fg_ri/fg_ri → fg_ri/fg_ri | 4.39/8.85 → 4.31/8.74 |
| shutdown_4_6wk | 1.71/1.71 → 1.99/1.99 | 3.89/3.88 → 3.92/3.92 | 4.28/4.28 → 4.14/4.14 | fg_ri/fg_ri → fg_ri/fg_ri | 4.42/8.82 → 4.43/8.84 |
| iran_wind_down | 2.59/2.61 → 2.18/2.19 | 3.17/3.19 → 3.61/3.62 | 3.84/3.83 → 4.04/4.04 | **rg_fi**/rg_fi → **fg_ri**/fg_ri | 4.30/8.58 → 4.47/8.83 |

**Two things worth flagging from this table:**
1. **Regime labels change in 3 of 12 presets** (`recession_9pct_deficit` @+12mo, `affordability_deal` @+12mo, `iran_wind_down` @+12mo and +24mo) — the much-smaller GDP sensitivity (`k=0.22`) shrinks the growth margin enough to flip which side of the dead band a handful of marginal cells land on. Recalibrating sensitivities doesn't just change magnitudes shown on the page — it can change the regime call itself, for roughly a quarter of the presets at some horizon.
2. **The Dalio All Weather portfolio return barely moves** (differences mostly under half a point) — this portfolio is ~82% USFR (cash) / 18% VTIP (TIPS) today, and neither asset's formula is directly touched by the scored-metric sensitivity scaling (`cash_frn` and `tips` depend on `y10`/`breakeven_10y`/`cpi_yoy` deviations, and `cpi_yoy`'s own `k=0.438` plus `breakeven_10y`'s `k=0.482` are both "identified," moderate corrections — the portfolio-level effect of those two is small for this particular allocation). A more equity-heavy portfolio would likely show a bigger swing, given `gdp_yoy`'s large (0.22) correction feeds `us_equities` directly.

## 5. Recommendation (my actual view — Scott decides)

**Don't activate this v4 candidate as-is.** The held-out validation is the whole point of Step 4, and it says plainly that a single scale factor per metric, fit on 7 episodes, doesn't generalize — it's worse on 2 of the 3 criteria that matter once you honestly hold data out. Shipping it would trade "the sheet's original, admittedly-untested sensitivities" for "sensitivities quietly overfit to exactly the 7 episodes used to grade them," which is not an improvement, just a different kind of unearned confidence.

What I *would* do, in rough priority order:
1. **Separately pursue the Fed rule question** — `anchor: "level"` is a real, independently-interesting result (it fixes `hikes_oil_2022`'s sign error, the single worst and most economically consequential miss in this whole exercise, two Phases running). It's not a slam dunk (ties on pooled MAE, underperforms on 3 of 7 episodes), but it's evidence-based in a way the per-metric row scaling isn't, and D-15 deserves a real look independent of whether any sensitivity scaling ships.
2. **Don't re-attempt a per-metric scalar fit on 7 episodes.** The 3 "not identified" metrics (`cpi_yoy`, `core_pce_yoy`, `umich_sentiment`) need more data to pin down, not a different fitting trick on the same 7 data points — more episodes (a bigger `tests/fixtures/replay-episodes.json`, which is itself a real effort: finding more clean, well-isolated historical shocks) would do more for this than any smarter regression on today's sample.
3. **If anything from Step 2 is worth salvaging today**, it's the metrics that WERE well-identified across folds (`gdp_yoy`, `housing_starts`, `ppi_yoy`, `breakeven_10y`, `umich_1y_exp`) — but even those weren't tested in combination with each other out-of-sample in any way stronger than this report's own pooled held-out score, which still failed overall. I wouldn't cherry-pick a subset to ship without a dedicated, pre-registered test of that specific subset, which is scope beyond what's been pre-registered here.

In short: this task did its job — it's a real stress test, pre-registered honestly, and it came back negative for the straightforward fix. That's a useful result, not a wasted one.
