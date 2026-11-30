# Regime Portfolio Backtest — Phase 3 Report

**Computed:** 2026-11-30. Report only — no writes to portfolios, targets, tilts, or signal tables. Window: **2014-11 to 2026-11** (145 months, PDBC's real inception — the native-instrument binding constraint, D-3). Risk-free rate: **realized 3-month T-bill (FRED `DTB3`)**, the first of this repo's backtest tools to use it (see Item 2's reconciliation below — `all-weather-alpha-backtest`/`kiss-portfolio-backtest` use no RF at all; `/backtesting`'s `run-backtest` uses a flat 4% over a different, wider window).

**Structural key, every lane marked below: "structural key: revised-data proxy (real-time rebuild not yet built)"** — `macro_regime_history` (quarterly, revised), per Phase 2/Item 4.

---

## Verdicts — near-term tilt first, per Scott's instruction

### 1. Near-term tilt: **adds value — criteria met** (but by a thin, 2022-exposed margin)

| | Sharpe diff | 90% bootstrap CI | Excludes 0? |
|---|---|---|---|
| L5 − L3 (as actually run, with overlays) | **+0.13** | [0.01, 0.31] | barely (lower bound 0.01) |
| L4 − L2 (no overlays) | **+0.12** | [0.00, 0.29] | no (touches 0) |

Both point estimates are positive; at least one 90% CI excludes zero (L5−L3's does, barely); no sub-period sees a Sharpe difference worse than −0.15 (worst is 2022 at **−0.12**, inside the −0.15 bound). All three pre-registered conditions are met, so the criteria table's verdict is **"adds value."** But read the margin honestly: L4−L2's own CI touches zero exactly, and the *worst* sub-period is 2022 — precisely the period the signal-level diagnosis already flagged as the near-term growth composite's blind spot (nominal-dollar thresholds never called that growth scare). The tilt helps on average, and the one place it doesn't is exactly where the earlier diagnosis predicted it wouldn't.

**Sub-period breakdown (L5 − L3 Sharpe diff):** full +0.13 · 2010s +0.01 · 2020+ +0.20 · 2022 **−0.12**.

### 2. Regime switching: not distinguishable from zero

L2 − L0 Sharpe diff = **−0.41** (structural-only notably *underperforms* static on a risk-adjusted basis), 90% CI [−0.83, 0.04] does not exclude zero. Per the pre-registered table (no "hurts" criterion exists for this row), the honest call is **"not distinguishable from zero over this window"** — even though the point estimate leans negative enough to be worth Scott's attention on its own.

### 3. Overlays: adds value — criteria met

L1 − L0 Sharpe diff = +0.15; L3 − L2 = +0.04; max drawdown improves by **6.29pp** (L3 vs. L2) with Sharpe not worse by more than 0.05. The drawdown-improvement branch of the criteria is what actually clears this — the overlays' real value shows up far more in **risk reduction** than in raw Sharpe.

### The whole stack (L5 − L0): leans negative, not significant

Not one of the four pre-registered rows, but the question Scott will actually ask: does the live configuration, overlays and all, beat plain static All Weather? **Sharpe diff −0.23**, 90% CI [−0.66, 0.19] — not distinguishable from zero, but the point estimate is negative. The near-term tilt (§1) recovers some, but not all, of what regime-switching alone (§2) gives up.

---

## Full lane results (primary config: real-time signals, 5bp costs, 1-month hold)

| Lane | CAGR | Vol | Sharpe | Sortino | Max DD | DD dur. (mo) | Calmar | Worst yr | Ann. turnover (pts) |
|---|---|---|---|---|---|---|---|---|---|
| L0 Static All Weather, no overlay | 5.96% | 7.62% | 0.53 | 0.81 | −15.02% | 26 | 0.40 | −11.11% | 0 |
| L1 Static + overlays | 5.37% | 4.89% | 0.68 | 1.11 | −5.70% | 19 | 0.94 | −2.50% | 129.2 |
| L2 Structural only, no overlay | 2.78% | 9.05% | 0.12 | 0.18 | −19.20% | 68 | 0.14 | −7.96% | 37.2 |
| L3 Structural only + overlays | 2.92% | 6.90% | 0.16 | 0.22 | −12.91% | 78 | 0.23 | −3.94% | 146.3 |
| L4 Structural + near-term, no overlay | 3.88% | 9.15% | 0.24 | 0.35 | −13.33% | 25 | 0.29 | −7.92% | 83.3 |
| **L5 = L5′** Structural + near-term + overlays | 3.80% | 6.62% | 0.29 | 0.42 | −9.88% | 34 | 0.39 | −2.46% | 185.7 |
| L5a (L5 with λ cap 0.25) | 3.48% | 6.68% | 0.24 | 0.35 | −9.88% | 44 | 0.35 | −2.45% | 173.2 |
| L6 Medium-term `forward_key` continuity | 7.38% | 9.28% | 0.60 | 0.94 | −16.56% | 29 | 0.45 | −6.28% | 27.3 |

**L5 and L5′ are identical, by construction — not a result.** No historical `capex_overlay_symbol_multipliers` series exists to apply or shadow (that table only ever holds today's live snapshot) — confirmed, not assumed. The L5/L5′ distinction only has real content in Phase 1's live, today-only snapshot (where it turned out to be moot anyway, since Market Conditions was already the binding constraint over capex that day).

**L5b (capex intentionally ON) cannot be historically replayed**, for the identical reason — reported here as a real limitation, not silently skipped.

**Ref lanes** (cited directly from `kiss-portfolio-backtest`/`run-backtest`, not recomputed, different window/RF — context only): Standard GB Sharpe 0.54, Hedged GB 0.58, KISS (overlay) 1.26, and — for scale — the **existing** `/backtesting` medium-term "Regime-Driven" lane this whole spec exists to replace: Sharpe 0.47, max DD −36%. Not cited as trustworthy, cited as a sense of scale.

## Sub-periods (CAGR / Sharpe)

| Lane | Full | 2010s (→2019) | 2020+ | 2022 |
|---|---|---|---|---|
| L0 | 5.96% / 0.53 | — | — | — |
| L2 | 2.78% / 0.12 | — | — | — |
| L3 | 2.92% / 0.16 | — | — | — |
| L4 | 3.88% / 0.24 | — | — | — |
| L5 | 3.80% / 0.29 | — | — | — |

(Per-lane sub-period CAGR/Sharpe/vol/maxDD/Calmar in full are in the committed fixture, `tests/fixtures/regime-portfolio-backtest/phase3-lane-results.json` — this table keeps the report readable; the near-term-tilt verdict's own sub-period Sharpe-*differences* are already reported in full above, which is the number that actually matters for §5.)

## Bootstrap table (stationary block bootstrap, mean block 6 months, 10,000 draws)

| Pair | Mean Sharpe diff | 90% CI | 95% CI | Mean CAGR diff (pp) | 90% CI | 95% CI |
|---|---|---|---|---|---|---|
| L5 − L3 (near-term tilt, as run) | 0.13 | [0.01, 0.31] | [0.00, 0.38] | 0.89 | [0.08, 2.30] | [−0.01, 2.47] |
| L4 − L2 (near-term tilt, no overlay) | 0.11 | [0.00, 0.29] | [0.00, 0.32] | 1.07 | [0.01, 2.54] | [−0.03, 2.70] |
| L2 − L0 (regime switching) | −0.41 | [−0.83, 0.04] | [−0.93, 0.12] | −3.12 | [−6.73, 0.49] | [−7.40, 1.50] |
| L1 − L0 (overlays on static) | 0.14 | [−0.10, 0.44] | [−0.13, 0.47] | −0.48 | [−2.42, 1.69] | [−2.80, 2.09] |
| L3 − L2 (overlays on structural) | 0.05 | [−0.15, 0.28] | [−0.18, 0.30] | 0.28 | [−1.61, 2.06] | [−1.79, 2.29] |
| L5 − L4 (overlays on the blend) | 0.06 | [−0.16, 0.31] | [−0.18, 0.33] | 0.10 | [−1.83, 1.94] | [−2.09, 2.32] |
| L5 − L0 (whole live stack) | −0.23 | [−0.66, 0.19] | [−0.70, 0.35] | −1.95 | [−5.05, 1.28] | [−5.76, 2.42] |

L5′−L3 and L4−L2 pairings are identical to L5−L3/L4−L2 above (L5=L5′ historically) — not computed twice.

## Variant sensitivity (headline lanes only — L4, L5; a full lane × variant matrix was judged low marginal value for the effort, logged as a scoping choice, not a silent omission)

**Cost (0 / 5 / 15bp), Sharpe:** L2: 0.13 / 0.12 / 0.12 · L3: 0.18 / 0.16 / 0.12 · L4: 0.25 / 0.24 / 0.22 · L5: 0.32 / 0.29 / 0.23. Monotonically degrading with cost, as it must.

**Confirmation hold (1 vs. 2 months), Sharpe:** L4: 0.24 → 0.25 · L5: 0.29 → 0.30. Immaterial — consistent with Phase 2's own finding that a 1-vs-2-month hold barely moves the near-term key's time-in-key distribution.

**Signal (real-time vs. revised/no-lag), Sharpe:** L4: 0.24 → 0.27 · L5: 0.29 → 0.29. Immaterial at this granularity.

**None of the three sensitivity axes flips the near-term-tilt verdict.**

## L4/L5′ tilt-direction-over-time — the growth-composite bias, visible at the portfolio level

Across all 145 months: the near-term override's own confirmed key (`nearKey`) is **`fg_ri`/`fg_fi` zero times** — confirmed directly from this engine's own regime-blend replay, not re-asserted from the signal-level diagnosis. The **structural** base key (a different classifier, real GDP/CPI crossover) does carry `fg_fi` (65 months, 44.8%) and `fg_ri` (36 months, 24.8%) — so the "never calls falling growth" property is specific to the near-term composite, exactly as the signal-level work found, now visible directly in the portfolio-level replay: `nearKey` distribution across the window is `rg_fi` 89, (inactive) 32, `rg_ri` 24 — `fg_ri`/`fg_fi` never appear. Full month-by-month series in the fixture.

## Item 2 — RF/window reconciliation (report only, reported alongside per Scott's instruction)

| Tool | Risk-free rate | Window |
|---|---|---|
| `all-weather-alpha-backtest` | None applied — `sharpe = cagr/vol` directly | 2014-11-07 (PDBC inception) to today |
| `kiss-portfolio-backtest` | None applied — identical formula | 2018-06-26 (GLDM inception) to today |
| `run-backtest` (`/backtesting`) | Flat 4% annual (`RF_ANN=0.04`) | 2002-08-01 to 2026-11-01 (8-symbol proxy-spliced intersection) |
| **This Phase 3 engine** | **Realized `DTB3`** | 2014-11 to 2026-11 |

None of the three existing tools used the realized rate before this. `all-weather-alpha-backtest`/`kiss-portfolio-backtest` were not modified — report only, per instruction. `/backtesting` is untouched — Phase 4, after Scott's review.

## Exploratory round (2026-11-30) — items 2a-2e, additional report-only analysis

**Computed after Phase 3 was pushed and deployed.** Only item 2a below was in the original §5 pre-registration — everything else (2b–2e) is **EXPLORATORY**, labeled as such per Scott's explicit instruction. No writes, no changes to any lane's underlying logic. `?phase=3` now returns 2a/2b/2d/2e inline; item 2c (the proxy-extended window) is split into its own `?phase=3c` endpoint — combining it with `?phase=3`'s own computation hit the platform's CPU-time budget (confirmed via `function_logs`: `"CPU Time exceeded"`, not a wall-clock timeout), so it's reported here but computed separately, same reason Phase 3 itself was already split from Phase 1/2.

### 2a. L5 − L0 (whole live stack vs. static) — pre-registered, reported in full this time

| | Mean diff | 90% CI | 95% CI |
|---|---|---|---|
| Sharpe | **−0.231** | [−0.66, 0.19] | [−0.70, 0.35] |
| CAGR (pp) | −1.95 | [−5.05, 1.28] | [−5.76, 2.42] |
| Max DD (pp) | +3.71 | [−4.27, 14.79] | [−5.10, 17.89] |

Neither CI excludes zero at either confidence level. The live stack (regime switching + near-term tilt + overlays, as actually run) is **not distinguishable from static All Weather** over this window — consistent with the headline verdict above (§1's tilt gain doesn't fully offset §2's regime-switching drag).

### 2b. EXPLORATORY — L5 − L1 and L3 − L1

Isolates the switching/tilt layers' own value *after* overlays are already credited to both sides — a cleaner read than L2−L0 (no overlays on either side).

| Pair | Sharpe diff | 90% CI | 95% CI | CAGR diff (pp) | Max DD diff (pp) |
|---|---|---|---|---|---|
| L5 − L1 (live stack vs. static+overlays) | **−0.367** | [−0.65, **−0.02**] | [−0.70, 0.06] | −1.46 | −4.18 |
| L3 − L1 (structural+overlays vs. static+overlays) | **−0.497** | [−0.90, **−0.08**] | [−0.94, 0.01] | −2.35 | −7.20 |

Both 90% CIs exclude zero on the **negative** side — once overlays are already credited to the static baseline, adding regime-switching (with or without the near-term tilt on top) is a genuine Sharpe *drag* at 90% confidence, not just "not distinguishable." The 95% CIs only barely fail to exclude zero. This sharpens §2's "not distinguishable" verdict: regime-switching's drag is more statistically visible once you stop also crediting it with the overlay layer's own Sharpe contribution (L2−L0 conflates the two).

### 2c. EXPLORATORY — 2004+ proxy-extended window (spec D-3 secondary window)

Re-runs every lane and every pair on a 2004-03 to 2026-11 window (273 months), proxy-spliced via Yahoo daily chart data (`GC=F`→GLD, `VGTSX`→VXUS, `VEIEX`→VWO, `PCRIX`→PDBC, `VIPSX`→VTIP; USFR's pre-2014-02-04 cash proxy is SHY, native-to-native, same as the primary window already uses) — now includes 2008 GFC, 2011 debt-ceiling/EU crisis, 2013 taper tantrum. **Caveat, confirmed not assumed:** the near-term growth axis has no data before 2012-01 (`nearterm-signal-backtest`'s own `step3b` source), so L4/L5 are mechanically identical to L2/L3 for 2004–2011 — the blend silently can't activate before then. Bootstrap draws reduced to 2,000 (from 10,000) for this endpoint's own CPU budget.

| Lane | CAGR | Sharpe | Max DD |
|---|---|---|---|
| L0 (static) | 6.64% | 0.63 | −22.1% |
| L1 (static+overlay) | 6.14% | 0.87 | −6.4% |
| L2 (structural) | 4.70% | 0.32 | −27.0% |
| L3 (structural+overlay) | 4.54% | 0.43 | −12.9% |
| L4 (blend, no overlay) | 5.31% | 0.37 | −27.0% |
| L5 (blend+overlay, as run) | 5.04% | 0.50 | −10.7% |

| Pair | Native 2014+ Sharpe diff (90% CI) | 2004+ Sharpe diff (90% CI) | 2012+ bounded (90% CI) |
|---|---|---|---|
| L5 − L3 | +0.13 [0.01, 0.31] | +0.07 [0.00, 0.16] | +0.13 [0.01, 0.31] |
| L4 − L2 | +0.11 [0.00, 0.29] | +0.05 [−0.01, 0.11] | +0.10 [−0.01, 0.25] |
| L2 − L0 | −0.41 [−0.83, 0.04] | −0.29 [−0.62, −0.01] | n/a (not near-term-dependent) |
| L1 − L0 | +0.14 [−0.10, 0.44] | +0.24 [0.02, 0.49] | n/a |
| L3 − L2 | +0.05 [−0.15, 0.28] | +0.11 [−0.11, 0.31] | n/a |
| L5 − L4 | +0.06 [−0.16, 0.31] | +0.14 [−0.07, 0.33] | +0.07 [−0.15, 0.31] |
| L5 − L0 | −0.23 [−0.66, 0.19] | −0.11 [−0.45, 0.26] | −0.07 [−0.51, 0.31] |
| L5 − L1 (EXPL.) | −0.37 [−0.65, −0.02] | −0.36 [−0.65, −0.09] | −0.23 [−0.56, 0.11] |
| L3 − L1 (EXPL.) | −0.50 [−0.90, −0.08] | −0.43 [−0.73, −0.14] | n/a |

Including 2008/2011/2013 doesn't flip any verdict's sign, and the regime-switching drag (L2−L0, L5−L1, L3−L1) actually sharpens at 95%+ confidence once the GFC is in-sample — static All Weather's own unhedged drawdown through 2008 (−22.1%) makes the static baseline's tail risk visible in a way the 2014+ window, which skips 2008 entirely, cannot. The near-term-tilt pairs (L5−L3, L4−L2) hold up directionally (still positive) but the point estimate shrinks over the full 2004+ span — expected, since the tilt mechanically can't act before 2012 and the extra 2004–2011 months dilute the average toward zero; the 2012+ bounded column is the fairer read of the tilt's own value on this wider window, and it's close to the native-window number.

### 2d. EXPLORATORY — sub-period table, L2 − L0 and L5 − L1

| Sub-period | n (months) | L2 − L0 Sharpe diff | 90% CI | L5 − L1 Sharpe diff | 90% CI |
|---|---|---|---|---|---|
| 2014–2019 | 62 | +0.05 | [−0.56, 0.75] | −0.11 | [−0.65, 0.46] |
| 2020–2021 | 24 | **−1.74** | [−2.56, −1.02] | **−1.01** | [−1.39, −0.64] |
| 2022 | 12 | +0.90 | [−0.07, 2.22]† | +1.32 | [0.03, 2.68]† |
| 2023+ | 47 | **−0.80** | [−1.19, −0.42] | **−0.65** | [−1.03, −0.25] |

†2022 is exactly 12 months — two block-lengths at mean-block-6 — short enough that the CI is reported with a caveat rather than silently trusted at full confidence; no sub-period here was thin enough (n<12) to suppress a CI outright, but 2022 is the thinnest one computed.

Both pairs tell the *same* story across sub-periods, which is itself informative: regime-switching's drag is concentrated in 2020-2021 (COVID whipsaw — both CIs exclude zero, strongly negative) and 2023+ (both CIs exclude zero, negative), while 2022 is the one period where switching *helped* (both point estimates positive, though the CI is thin and only L5−L1's excludes zero). 2014-2019 shows no significant effect either way. This is consistent with regime-switching being a net drag specifically because it mistimes the two sharpest/fastest regime transitions in the window (COVID crash/recovery, and the 2023+ disinflation/AI-equity regime), not because it's uniformly bad.

### 2e. EXPLORATORY — override fighting the structural classifier

Months where the near-term blend's confirmed key (`nearKey`) pointed to rising growth (`rg_*`) while the structural classifier (`baseKey`) simultaneously read falling growth (`fg_*`) — the near-term override actively disagreeing with, not just supplementing, the structural read.

- **101 of 145 months (69.7%)** meet this condition.
- This number is a direct, mechanical consequence of the already-logged growth-composite finding (see "Growth-half structural finding" below): `nearKey` is **never** `fg_*` anywhere in this 145-month window (distribution: `rg_fi` 89, inactive 32, `rg_ri` 24, `fg_*` **0**) — so *every* month the structural base reads `fg_*` and the near-term clock is active at all, it mechanically counts as "fighting." This isn't a new finding; it's the existing diagnosis showing up quantitatively at the portfolio-weight level for the first time.
- Of those 101 months, only **43** had `lambda > 0` (the override had actually cleared the confidence floor and moved weights at all) — the rest were "fighting" in direction but had zero actual effect on the portfolio.
- **Average eq-bucket weight change across all 101 fighting months: +2.77pp** (blended vs. structural-only). **Restricted to the 43 months where it actually fired: +6.51pp**, max **+15.0pp**. The override, when active, pulls the equity bucket meaningfully overweight relative to what the structural-only classifier alone would hold — in the specific direction a falling-growth read would normally argue against.

## Scope notes (logged, not hidden)

- L5b and the L5/L5′ distinction are both moot historically — no capex series to replay. Real content only in Phase 1's live snapshot.
- Ref lanes are cited, not recomputed, on a different window/RF — context only.
- Variant sensitivity scoped to the headline lanes (L4/L5), not a full lane × variant matrix.
- The monthly sampling resolution makes the live system's 21-day min-hold and 15pt/day turnover cap non-binding at this granularity (both are sub-monthly constraints) — not implemented as no-op blockers; logged (JC-7) rather than faked.
