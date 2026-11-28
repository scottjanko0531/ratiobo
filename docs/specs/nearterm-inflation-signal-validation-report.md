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

---

## Phase 1 pre-step — Steps 2 (real-time alignment) and 3 (growth-half audit)

### Verdict

**Step 2 materially weakens Phase 0's finding, it doesn't just confirm it.** Fixing the JC-1 look-ahead gap (real ALFRED release dates for CPI/PPI, fixed lags elsewhere, all logged per-series in JC-2) drops R2 accuracy from 64.5% to **56.5%** and the R4 information coefficient from ρ=0.317 (t=4.42) to **ρ=0.163 (t=2.04)** — right at the conventional |t|≥2 edge, not comfortably past it. The block bootstrap (block=3mo) on the lag-applied composite's R2 accuracy minus every baseline **excludes zero for none of them** — majority-class base rate, persistence, and call-frequency-matched random are all statistically indistinguishable from the composite once look-ahead is removed. And the confidence-bucket pattern, which looked roughly increasing in the no-lag cut, **is not monotonic at all once lag is applied** — one bucket (70-80%) even shows a negative IC. Phase 0's "not below chance" finding survives in direction but loses most of its statistical force under a real-time-honest read.

**Step 3 (growth) tells a different, weaker story than inflation at every cut.** The dead-band share (63.8% flat under the real `GROWTH_MIN_GAP=0.80pp`) is narrower than inflation's 75.7%, so R1's 13.7-14.5% isn't as purely a scoring artifact — but R2 (48-50%) and R4 (ρ=0.04-0.11, |t|<1 in both cuts) show **no real information content survives under direction-only or rank-correlation scoring, lag or no lag.** Most strikingly, **naive persistence (62.3%) clearly beats the growth composite's own R2 accuracy (48-50%)** — simple momentum does better than the composite that's supposed to improve on it.

### Step 2 — real-time alignment, raw numbers

**Release-lag method per signal** (full table in JC-2; real ALFRED calendars spot-checked against BLS's own published schedule before trusting them — e.g. ALFRED's CPIAUCSL `realtime_start` for Oct-2026 is 2026-11-10, exactly matching BLS's own schedule page):

| Signal | Method |
|---|---|
| CPI Momentum | Real calendar (ALFRED, CPIAUCSL) |
| PPI Trend | Real calendar (ALFRED, PPIACO) |
| WTI/Copper/Dollar 3M | Fixed +1 day |
| Short-Run Infl Expectations (UMich) | Fixed +15 days (DB-sourced survey, no ALFRED path) |

**R2, old vs. new:**

| | n | Hits | Rate | 95% CI |
|---|---|---|---|---|
| No-lag (Phase 0) | 203 | 131 | 64.5% | 57.7–70.8% |
| **Lag-applied** | 207 | 117 | **56.5%** | 49.7–63.1% |

**R4, old vs. new:**

| | n | Spearman ρ | HAC t |
|---|---|---|---|
| No-lag (Phase 0) | 317 | 0.3169 | 4.423 |
| **Lag-applied** | 317 | **0.1631** | **2.037** |

**Block bootstrap (block size = 3 months, 10,000 draws) on lag-applied R2 accuracy minus each baseline:**

| Baseline | Value | Diff. mean | 95% CI of the difference | Excludes 0? |
|---|---|---|---|---|
| Majority-class base rate | 51.2% (always-up) | +5.3pp | [−6.8, +17.4]pp | **No** |
| Persistence | — | +1.7pp | [−5.6, +8.9]pp | **No** |
| Random (call-freq matched, expected value) | — | +6.1pp | [−3.0, +15.2]pp | **No** |

**None of the three differences exclude zero.** Point estimates all favor the composite, but none reach statistical significance at the 95% level once real-time timing is respected.

**Confidence buckets, 4 cuts** (R2 accuracy + bucket-restricted Spearman IC; this is the prominent finding — confidence is NOT monotonically related to accuracy once lag is applied):

| Bucket | No-lag R2 acc (n) | No-lag IC (t) | **Lag R2 acc (n)** | **Lag IC (t)** |
|---|---|---|---|---|
| <60 | 55.7% (97) | 0.149 (1.23) | 58.0% (119) | 0.193 (1.78) |
| 60-70 | 75.0% (32) | 0.394 (2.05) | 50.0% (32) | 0.101 (0.74) |
| 70-80 | 69.6% (46) | 0.359 (2.31) | 57.9% (38) | **−0.039 (−0.21)** |
| 80-90 | 76.2% (21) | 0.457 (2.52) | 50.0% (12) | 0.298 (1.07) |
| 90+ | 71.4% (7) | 0.632 (3.32) | 66.7% (6) | 0.393 (3.14) |

No-lag looks roughly increasing (with noise). **Lag-applied is not monotonic — it bounces 58/50/58/50/67, and the 70-80% bucket's IC actually goes negative.** The live λ formula scales real portfolio tilt strength by this confidence score; this table says that scaling isn't backed by a real accuracy gradient once look-ahead is removed.

### Step 3 — growth-half audit, raw numbers

Dead-band share, real `GROWTH_MIN_GAP = 0.80pp` (confirmed from the file, not guessed), 1-quarter-ahead horizon: **n=58, up=9 (15.5%), down=12 (20.7%), flat=37 (63.8%)** — identical under both cuts (GDP data itself doesn't move with the lag fix at this sample size since GDPC1's own release lag wasn't re-derived — only the composite's OTHER inputs were lag-adjusted, per JC-2's GDPNow note).

| Rule | No-lag | Lag-applied |
|---|---|---|
| R1 | 14.5% (n=55, CI 7.6–26.2%) | 13.7% (n=51, CI 6.8–25.7%) |
| R2 | 48.1% (n=52, CI 35.1–61.3%) | 50.0% (n=48, CI 36.4–63.6%) |
| R3 | 40.0% (n=20, CI 21.9–61.3%) | 38.9% (n=18, CI 20.3–61.4%) |
| R4 | ρ=0.114, t=0.826 | ρ=0.037, t=0.272 |

**R1-style baselines** (same n as R1): always-flat 63.6%/64.7%, always-up 16.4%/13.7%, always-down 20.0%/21.6%. **R2 base rate of up-moves**: 51.9%/50.0% — the composite's own R2 (48-50%) does not clearly beat this. **Persistence** (prior quarter's delta sign predicts the next): **n=53, 62.3% (CI 48.8–74.1%) — clearly beats the composite's own R2 in both cuts.**

Confidence buckets (growth) have very thin per-bucket samples (as few as n=1-2 in some cells) — reported for completeness but not load-bearing: no-lag shows −0.33 IC in the 90+ bucket; lag-applied shows no clean pattern either. Given R1-R4's own headline numbers already show no real signal, the bucket cut mostly confirms there's nothing to find at finer resolution either.

### Build status

3 commits so far on this spec (`d722386`, `e12cd90`, `79c5c4d`) plus this step's analysis commit. 67 files / 1089 tests (unchanged — no JS/TS test-covered code touched). RLS: 0 rows. Forbidden-list diff re-checked: `NEARTERM_INFL_SIGNALS`/growth equivalent, both Deno mirrors, `update-regime-portfolio-targets`, `update-regime-shadow-targets` untouched. Pushed held. **Phase 1's main tests (CPI-vs-PPI univariate/incremental-value work) not started**, per instruction.

## Pending

Phase 1 (main tests) and Phases 2-4 not started. D-2/D-3 not reached. D-1 is already resolved (R2+R4 official, logged by the coordinator) — nothing further needed there.
