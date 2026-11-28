# Near-Term Signal Validation — Scope

**Status:** Report only. No code changes in this document's own task (PPI series investigation follow-up, `docs/specs/growth-inflation-indicator-gaps-decisions.md`).
**Why this exists:** Step 4 of the PPI series investigation found the near-term inflation composite's hit rate is below-chance (~22.5%) regardless of which PPI series feeds it — consistent with [[project_nearterm_signal_confidence_backtest]]'s existing finding. That composite is not a hypothetical — it is actively driving real portfolio tilts today (see below). This document maps exactly what it drives, why nothing in this repo can currently measure its portfolio-dollar impact, what building that measurement would take, and the options available once it exists.

---

## 1. What the near-term composite actually drives live today

**Three portfolios, not two.** `update-regime-portfolio-targets`'s own code comment says "both current regime-driven portfolios (All Weather Alpha, All Weather With Equity Tilting)" — confirmed stale by direct query. As of this writing, `portfolios` has **three** rows with `strategy_framework = 'regime_driven'`: **Dalio All Weather**, **All Weather With Equity Tilting**, and **All Weather Alpha**. All three currently share identical regime state (traced directly, not assumed):

| Field | Value |
|---|---|
| `current_regime_key` (structural base) | `fg_ri` (Stagflation), source `carry` |
| `pending_regime_key` | `rg_ri` (Reflation), pending since 2026-10-23 |
| `regime_confirmed_since` | 2026-11-11 |
| Near-term active key | `rg_ri`, confidence **84%** |
| λ (blend fraction) | **0.5 — the hard cap** |
| `regime_phase3_weights` | `false` on all three (using the frozen legacy weight table, not the current Phase 3 table) |

**The blend mechanism, traced exactly** (`update-regime-portfolio-targets/index.ts` + `_shared/regimeShiftRules.ts`):

1. `get-regime-analysis` computes `nearTerm.forwardKey`/`.confidence` (`NEARTERM_G`/`NEARTERM_I`, PPI at weight 0.20 inside `NEARTERM_I`) and persists it to `dalio_regime_analysis.nearterm_forward_key`/`.nearterm_forward_confidence` once per day.
2. `update-regime-portfolio-targets` reads that, writes a permanent daily snapshot to `nearterm_signal_history`, and computes a **3-day trailing average confidence** (`SMOOTHING_WINDOW_DAYS`) restricted to days whose key matches today's.
3. The smoothed confidence must clear `CONFIDENCE_FLOOR = 60` to even start a streak (`nearterm_signal_state`: `pending_key`/`pending_since`).
4. The streak must hold **`NEARTERM_CONFIRMATION_DAYS = 7` consecutive days** before it's "confirmed" and becomes `active`.
5. Once active, it only matters for a given portfolio if it **differs from that portfolio's structural base key** (`nearActiveKey !== proposedBaseKey`) — agreeing with the base is a no-op.
6. The blend itself (`_shared/regimeShiftRules.ts`): **λ = clamp((smoothedConfidence − 50) / 50, 0, 0.5)** — at the 60% floor, λ = 0.20; it caps at 0.5 regardless of how high confidence goes (`LAMBDA_MAX`). **W = W_struct + λ·(W_near − W_struct)**, rounded to whole percentages per bucket, remainder pushed into cash.

**The real, current numbers** (legacy weight table, since `regime_phase3_weights=false`): structural `fg_ri` base is `{eq:5, intl:5, em:0, nb:0, tip:20, com:30, gld:30, cash:10}`; near-term `rg_ri` is `{eq:20, intl:10, em:20, nb:0, tip:15, com:20, gld:10, cash:5}`. At today's λ=0.5 (the cap), the written blend is `{eq:13, intl:8, em:10, nb:0, tip:18, com:25, gld:20, cash:6}` — verified this is an exact arithmetic match to `blendWeights`'s formula, not approximate. **In plain terms: gold is being held at 20% instead of its structural 30% (−10pts), commodities at 25% instead of 30% (−5pts), while equities are at 13% instead of 5% (+8pts) and EM at 10% instead of 0% (+10pts) — a real, currently-live, maximum-strength tilt, not a marginal one.** PPI is one of ~7 weighted votes inside the inflation half of what produced that `rg_ri` near-term key and its 84% confidence (the near-term composite also has an independent growth half; the reported confidence is the average of both halves' internal consensus).

**`regime_phase3_weights=false` on all three portfolios** means this tilt is currently computed against the **frozen pre-Phase-3 weight table** (`LEGACY_WEIGHTS`), not the live-updated `REGIME_WEIGHT_SETS` table other parts of the codebase (Phase 3 variants, `nb` interim treatment) now use for anything with the flag on. Worth knowing when interpreting these numbers — they're real and currently active, but on an older weight table by deliberate per-portfolio configuration, not an oversight.

## 2. Hit-rate evidence (from Step 4)

Both PPI candidate cuts tested in Step 4 (series-swap only, and series-swap + recalibrated threshold) produced hit rates of 22.3–25.7% against 3-month-ahead CPI direction, with confidence intervals overlapping the current PPIACO-based baseline's own 22.5% (n=227, CI 17.5–28.3%). **Swapping which PPI series feeds the composite does not move its accuracy meaningfully in either direction — the composite is below-chance with either input.** This is the same conclusion [[project_nearterm_signal_confidence_backtest]] already reached from a different angle (confidence-floor analysis): accuracy does not rise with the composite's own reported confidence, at any threshold tested. The 84%-confidence `rg_ri` call driving today's live ~max-strength tilt carries no empirical evidence, from any angle tested so far, that 84% confidence corresponds to a materially-better-than-coin-flip outcome.

## 3. Why `run-backtest` can't measure this

`run-backtest` (this repo's one portfolio-performance backtest — CAGR/Sharpe/max-drawdown/Calmar) reads `macro_regime_history.forward_key`/`.forward_confidence` directly (confirmed by reading its own query, `fetchRegimeSegments()`). Those two columns are written by `fetch-macro-data`'s **live `computeEdgeFwdSignals`**, specifically its **medium-term** result (`mediumTerm.forwardKey`), using `MEDTERM_G`/`MEDTERM_I` — a fixed-weight long-leading-indicator composite (yield curve, SLOOS, LEI-style signals on the growth side; CPI/breakeven/5y5y-style signals on the inflation side) that **has no PPI entry at all** (confirmed by grep — `MEDTERM_INFL_SIGNALS` in `lib/simulatorKeys.js` contains no PPI line).

A precision correction on how this is sometimes described: **`mediumterm-signal-backtest`** is a separate, standalone, read-only verification TOOL (same role/shape as `nearterm-signal-backtest`) — it does not write to `macro_regime_history` and is not in `run-backtest`'s read path at all. The actual thing `run-backtest` depends on is `fetch-macro-data`'s **live** medium-term calculation, not that backtest tool's output. Worth being precise about since the two are easy to conflate (same confusion this investigation already flagged once, for PPIACO vs. PPIFIS vs. WPSFD49207 naming).

**Net: switching PPI's series has zero effect on anything `run-backtest` reports, because `run-backtest` never reads the composite PPI actually lives in.** The near-term composite's real live effect (the blend described in §1) flows through `nearterm_signal_state` → `update-regime-portfolio-targets`, a path with **no historical replay or backtest of any kind** in this repo today.

## 4. What an actual near-term-composite portfolio backtest would need

Concretely, in order of what already exists vs. what's genuinely new:

**Already built, pure, tested, directly reusable:**
- `_shared/regimeShiftRules.ts`: `computeLambda`, `blendWeights`, `resolveBaseKey`, `canApplyKeyShift`, `deriveVariant` — already split out specifically to be testable without mocking Supabase (its own header comment says so). This is the carry/blend/hold logic, ready to replay historically as-is.
- `_shared/regimeWeights.ts` / `_shared/shadowLanes.ts`: `getWeightSet`, `getLegacyWeightSet`, `resolveWeightsFor`, `resolveLegacyWeightsFor`, `capTurnover` — the weight-set lookup and turnover-cap logic, also pure and reusable.
- `run-backtest`'s own asset-return fetching (Yahoo Finance monthly, proxy-splicing for pre-ETF history) — the exact same 13-bucket asset universe (`SIMULATOR_KEYS`) the regime-driven portfolios use; this machinery doesn't care which key-sequence drives the weights, so it can be pointed at a new sequence.

**Genuinely new work:**
- A historical reconstruction of `nearterm_signal_state`'s **day-level** confirmation clock (3-day smoothing, 60% floor, 7-day hold) — the live job runs on real calendar days with a `nearterm_signal_history` table recording one snapshot per day. Neither existing backtest tool (`nearterm-signal-backtest`, `mediumterm-signal-backtest`) operates at daily resolution — both are monthly-issue-date tools, because most of their FRED inputs (CPI, PPI, consumer expectations) only release monthly anyway. A faithful day-level replay needs the handful of genuinely-daily inputs (WTI, Copper, DXY/DTWEXBGS, VIX/MOVE) at daily resolution and the monthly ones held constant between releases — doable, since all of those are already fetched as full history by the existing tools, just not assembled into a day-by-day calendar.
- A historical `structural_key`/`structural_key_source` (carry/crossover/leaning) series to combine with the near-term sequence via the real carry rule (`resolveBaseKey`) — `macro_regime_history.structural_key` already has this going back to 2004 (confirmed via `run-backtest`'s own existing read of it), so this piece is mostly a read, not new computation.
- A new backtest lane (most naturally added to `run-backtest` itself, alongside its existing "Regime-Driven" lane) that replays the actual blend formula against this reconstructed near-term+structural sequence instead of `macro_regime_history.forward_key`.

**Rough shape of the effort**: the decision rules, weight tables, and asset-return infrastructure already exist and are already tested — the one genuinely new, nontrivial piece is the day-level confirmation-clock replay. A simplified first pass (treat each FRED-release month as a constant reading, replay the clock at monthly granularity as an approximation of the 7-day floor, since most of the real signal resolution is monthly anyway) would be a materially smaller lift than a true daily replay, at the cost of only approximating the clock's real whipsaw behavior. Scott's call whether that approximation is good enough or whether the true daily version is worth building.

## 5. Options (not recommending any)

- **Fix the signal itself** — investigate why the near-term composite is below-chance (wrong signals, wrong weights, wrong thresholds, or a more fundamental issue with trying to call 2-3-month-ahead direction from this input set at all) before trusting it to size real tilts.
- **Shrink the tilt size** — lower `LAMBDA_MAX` (currently 0.5) so even a maximally-confident near-term signal can't move a portfolio as far from its structural base as it does today.
- **Switch tilting to the medium-term or structural regime instead of near-term** — the structural regime already drives the base allocation with no confidence floor (by design — "a real, current-conditions read... no forecast"); the medium-term composite has its own backtest (`mediumterm-signal-backtest`) and already feeds `run-backtest`'s portfolio metrics, so its real-world track record is at least measurable today, unlike near-term's.
- **Disable near-term tilting entirely** — `regime_auto_shift`/structural-only, until (if ever) a real backtest of the near-term path proves it adds value over the structural base alone.

Each has a different cost/benefit and none is implied here as preferred — this section exists so Scott can choose with the actual mechanics (§1), the actual accuracy evidence (§2), and the actual measurement gap (§3-4) in view at once, rather than any one of them in isolation.
