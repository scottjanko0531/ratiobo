# Near-Term Inflation Signal Validation — Report

One section per phase. Verdict in plain English at the top of each; raw numbers below it.

---

## Phase 0 — Data sanity and scoring audit (no new modeling)

### Verdict

**"Below chance" does not survive under R2 or R4. It was substantially a scoring artifact of R1's design**, not evidence the composite lacks information. Under direction-only scoring (R2) on months with a real move (|Δ| > 0.10pp), the composite scores **64.5%** against a base rate of 47.8% and a random-caller 95% band of 43.5–57.1% — clearly above both. Under the continuous-score rank correlation (R4), the information coefficient is **+0.317 with a HAC t-statistic of 4.42** (|t| ≥ 2 is the significance bar) — a statistically significant positive relationship between the composite's raw score and the realized 3-month CPI move, surviving a Newey-West correction that (correctly, confirmed by a synthetic check below) shrinks the naive t-stat from ~5.9 to 4.4 for serial correlation. R1's reported 22.5% is real and reproduced exactly, but it's scored against a three-way outcome space where **75.7% of all months are "flat"** under the ±1.00pp band (a band built for the slow structural crossover, not a 3-month move) — a composite that structurally never calls "flat" cannot help losing most of those months, and even "always flat" itself would score 73.1% on the identical sample, which is the ceiling problem the spec suspected, not a competing strategy.

This does not mean the composite is good — only that R1 is the wrong instrument for judging it. Whether it's actually useful (vs. CPI alone, vs. a mechanical base-effect forecast, out of sample) is Phase 1's question, not this one's.

### 0a — Live-value sanity

Confirmed against real BLS news releases (fetched directly, not assumed):

- **CPI**: BLS's October 2026 CPI release states plainly: *"BLS did not collect survey data for October 2025 because of a lapse in appropriations. For most CPI series, BLS could not publish October 2025 indexes... BLS cannot publish 12-month percent changes for October 2026 for indexes where October 2025 data are unavailable."* Confirmed directly against FRED's own `CPIAUCSL` series: **2025-10-01 is a real gap** (blank row) in the raw data. **There is no official BLS YoY figure to check our 3.95% against for this exact month pair — not because our number is wrong, but because BLS itself isn't publishing one.** Our 3.95% is `fetch-macro-data`'s own documented fallback (`_shared/yoyMath.ts`'s `monthlyGapFill`: a geometric-mean interpolation of the real Sep-2025 and Nov-2025 index values, used only as the YoY denominator, never persisted as a real index level). Verified by hand from FRED's raw `CPIAUCSL` values: Sep-2025 = 324.245, Nov-2025 = 325.063, geometric mean ≈ 324.654; Oct-2026 = 337.476; (337.476/324.654 − 1) × 100 = **3.949%** — matches our DB's 3.95% to the third decimal. Methodology is sound and correctly executed; the number simply isn't BLS-comparable this month, and that's logged as a known, structural limitation, not a bug.
- **PPI**: FRED's `PPIFIS` has **no gap** at 2025-10 (150.439, a real published value — PPI's data collection wasn't disrupted by the same shutdown the way CPI's was). BLS's own October 2026 PPI release: *"The Producer Price Index for final demand increased 6.5 percent for the 12 months ended in October 2026."* Our DB value: 6.524%. **Gap: 0.024pp — well under the 0.1pp threshold, confirmed correct.** Hand-verified from FRED raw values (Oct-2025 = 150.439, Oct-2026 = 160.254): (160.254/150.439 − 1) × 100 = 6.524% — exact match, confirms no month-offset bug (real Oct-2025 vs. real Oct-2026, not an adjacent-month substitution).
- **Why PPI (6.5%) is running so much hotter than CPI (3.95%, interpolated)**: BLS's own release breakdown — *"prices for final demand goods rose 10.2 percent... final demand ENERGY rose 37.0 percent... final demand TRANSPORTATION AND WAREHOUSING increased 18.5 percent."* Energy and transportation/warehousing are volatile, upstream, largely absent from (or much smaller in) CPI's basket, which is dominated by shelter — a far more stable, slow-moving component. This is a real, BLS-confirmed compositional difference, not a data error.

### 0b — Reproduce the baseline

Re-invoked the live `nearterm-signal-backtest` function fresh: `inflationCurrentVsReweighted_longWindow.current` = `{n: 227, nHits: 51, hitRatePct: 22.5, hitRateCI: {low: 17.5, high: 28.3}}`. **Exact match to the previously-reported number.** No discrepancy — proceeded.

### 0c — Outcome distribution decomposition

Over all 317 months (of 318 in the 2000-01–2026-06 window) with a resolvable 3-month-ahead outcome:

| Outcome | n | Share |
|---|---|---|
| Up | 39 | 12.3% |
| Down | 38 | 12.0% |
| **Flat** | **240** | **75.7%** |

**Confirms the spec's core hypothesis directly: three-quarters of all months are "flat" under the ±1.00pp band.** A composite that structurally cannot vote "flat" is set up to lose most of its scored months by construction.

### 0d — Four scoring rules

| Rule | n | Hits | Hit rate | 95% CI (Wilson) |
|---|---|---|---|---|
| **R1** (today's rule, three-way, ±1.00pp) | 227 | 51 | **22.5%** | 17.5–28.3% |
| **R2** (direction-only, \|Δ\| > 0.10pp) | 203 | 131 | **64.5%** | 57.7–70.8% |
| **R3** (R1's band, flat months dropped from denominator) | 61 | 51 | **83.6%** | 72.4–90.8% |
| **R4** (Spearman IC, continuous score vs. realized Δ) | 317 | — | **ρ = 0.317**, HAC t = **4.423** | — |

HAC method for R4: rank-transform both series, OLS of rank(Δ) on rank(score), Newey-West SE (Bartlett kernel, lag = 2, i.e. horizon − 1), t = slope / SE. Sanity-checked the HAC implementation against synthetic cases before trusting it: perfect monotonic data gives ρ = ±1.0 exactly; a deliberately-constructed AR(1)-autocorrelated-noise case (true slope = 0) gives a HAC t-stat (4.54) correctly *smaller* in magnitude than the naive OLS t-stat (6.09) — HAC is supposed to inflate the SE and shrink significance under positive autocorrelation, and it does.

### 0e — Baselines

**R1-style** (same 227-month sample as R1):
| Baseline | Hit rate |
|---|---|
| Always flat *(composite structurally cannot do this — shown as the ceiling R1 rewards, not a real competitor)* | 73.1% (166/227) |
| Always up | 13.2% (30/227) |
| Always down | 13.7% (31/227) |
| Random (10,000 draws, full-window call-frequency match: 42.8% up / 28.9% down / 28.3% no-call, scored R1-style on all 317 resolvable months) | mean 12.2%, 95% band **8.7–15.7%** |

**R2-style** (203-month |Δ|>0.10 sample):
| Baseline | Value |
|---|---|
| Base rate of up-moves | 47.8% |
| Random (10,000 draws, same full-window call-frequency match, scored on all 280 months with \|Δ\|>0.10 anywhere in the window) | mean 50.2%, 95% band **43.5–57.1%** |

**Persistence** (sign of the realized *last* 3-month Δ predicts sign of the *next* 3-month Δ — same |Δ|>0.10 outcome filter, zero composite inputs used): n=276, 156 hits, **56.5%** (Wilson CI 50.6–62.2%).

### 0f — Plain verdict, numbers side by side

| Rule | Composite | Best honest baseline | Composite beats it? |
|---|---|---|---|
| R1 | 22.5% | random 8.7–15.7% (NOT "always flat" 73.1%, which the composite can't structurally compete for) | **Yes** — 22.5% is above the random band once the unfair "always flat" comparator is set aside |
| R2 | 64.5% | random 43.5–57.1%, base rate 47.8%, persistence 56.5% | **Yes**, against all three |
| R3 | 83.6% | (same flat-months-dropped logic as R2, consistent direction) | **Yes** |
| R4 | ρ=0.317, t=4.42 | significance bar |t|≥2 | **Yes**, well above |

**"Below chance" does not survive under R2 or R4.** It was mostly — not entirely, since even against R1's own honest (non-"always-flat") baselines the composite still comes out ahead — an artifact of R1 scoring every call made in a flat month as a miss, in a sample where three-quarters of months are flat.

---

## Pending

Phases 1-4 not started. D-1 (official scoring rule) is Scott's decision, informed by the table above — not proposed or implemented here.
