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
