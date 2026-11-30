# Regime Portfolio Backtest — Decisions Log

Tracks every **D-n** decision from `regime-portfolio-backtest.md` §6, plus judgment calls made while building (**JC-n**). Newest entries at the bottom of each section.

## D-n decisions

| # | Decision | Status | Resolution |
|---|---|---|---|
| D-1 | Instruments: target map vs. actual holdings mix | Open | Proposed: target map, confirmed correct (§3.5). Real holdings gap now measured for all three, not just Dalio (see Phase 0 §5 below) — all three sit overwhelmingly in cash+TIP, not target. |
| D-2 | Near-term clock approximation | Open | Proposed: monthly 3-month smoothing, 60% floor, 1-month hold, with a 2-month sensitivity. |
| D-3 | Backtest window | Open | Proposed: native instruments from ~2014-11 primary, proxy-extended from 2004 secondary. Phase 0 confirms PDBC's own first price row is 2014-11-07 — matches exactly. |
| D-4 | What to do with λ after the results | Open (end of Phase 3) | Scott decides, using the §5 verdicts. |
| D-5 | Whether to update `/backtesting` | Open (after Phase 3 review) | — |
| D-6 | `regime_signal_horizon` | **Fixed (display-side), field itself left in place** | Confirmed vestigial in the compute pipeline — read nowhere in `update-regime-portfolio-targets`. Fix B (2026-11-29): `/portfolios`' label and `confirmDays` no longer branch on this field at all — both are now hardcoded to the real, single mechanism (near-term, 7-day window) every regime-driven portfolio actually has. The DB column itself is untouched (not a write-side change) and marked deprecated with a code comment at its one remaining read site. |
| D-7 | AI Capex overlay ignoring `capex_model_config.shadow_mode` on `/portfolios` | **Fixed, held for push pending Scott's OK on the before/after** | Found while scoping Phase 1 parity: `app/portfolios/page.jsx`'s own `capexOverlayApplied` gate checked only the portfolio's `use_capex_overlay` flag, never `shadow_mode` — contradicting shadow mode's own documented meaning and `/ai-capex`'s own status line. Fixed by gating on BOTH, via a new shared `resolveCapexOverlayStatus` (`lib/capexOverlay.js`) reusing the already-shadow-aware `capexMultipliersBySymbol`. See Fix A write-up below for the before/after numbers and the confirmation that `update-regime-portfolio-targets`/`update-regime-shadow-targets` never had this bug (they apply no overlay at all). |

## Phase 0 — Inventory and live-pipeline map (2026-11-29, report only, no code touched)

All numbers below are from direct DB queries against the live `xuutmtfrpaxrzhwwokpk` project and from reading the cited files — nothing re-derived or assumed. Full suite after this phase: 1113/1113 (unchanged — no code edited). `check-rls.sql`: 0 rows. Forbidden-list diff: clean (`update-regime-portfolio-targets`, `update-regime-shadow-targets` untouched; only these two spec `.md` files exist as new/untracked).

### 1. The live pipeline, step by step, with corrections to spec §3

**1. Structural base key — spec §3.1 is WRONG about which table feeds the live pipeline.** The live `update-regime-portfolio-targets` does NOT read `macro_regime_history.structural_key`. It reads `dalio_regime_analysis.structural_key` / `.structural_key_source` (`supabase/functions/update-regime-portfolio-targets/index.ts:128`, `:131-136`) — a **daily** table written by `get-regime-analysis` (`supabase/functions/get-regime-analysis/index.ts:1520`, upserted by `analysis_date`), computed **live** every run, not the quarterly archive. `macro_regime_history` is a separate, parallel quarterly computation (same `detectRegimeKey` classifier concept, different cadence, written by `fetch-macro-data`) used for the Macro page's history chart and the OLD `run-backtest` "Regime-Driven" lane — it is not in the live target-setting path at all.

`structural_key_source` ("crossover" | "leaning" | "carry" | null) is computed at `get-regime-analysis/index.ts:1376-1382`:
```
crossover  — structuralKey is non-null (a genuine fresh GDP/CPI crossover reading)
carry      — both growth AND inflation axes are in their dead band (no fresh reading at all)
leaning    — exactly one axis is dead-banded (mixed state)
null       — neither persistent and no crossover (genuinely missing GDP/CPI data)
```
`resolveBaseKey(freshKey, source, currentBaseKey)` (`_shared/regimeShiftRules.ts:109-116`): `if (source === "carry") return currentBaseKey ?? freshKey; return freshKey ?? currentBaseKey;` — i.e. only "carry" protects the current base; "crossover" and "leaning" both count as fresh and can move it. Called at `update-regime-portfolio-targets/index.ts:328`.

**2/3. Near-term key/confidence and the λ blend — spec's formula is EXACTLY right**, confirmed against the real code:
- `computeLambda` (`_shared/regimeShiftRules.ts:25-29`): `λ = clamp((smoothedConf − 50)/50, 0, λ_max)`. Called at `update-regime-portfolio-targets/index.ts:389`: `computeLambda(smoothedConfidence, LAMBDA_MAX)`, only when a near-term key is active and differs from the base (`finalNearKey` set at `:347`).
- `blendWeights` (`_shared/regimeShiftRules.ts:35-46`): `W = W_struct + λ·(W_near − W_struct)`, rounded, remainder to cash. Invoked inside `resolveLegacyWeightsFor`/`resolveWeightsFor` (`_shared/shadowLanes.ts:178-184`, `:159-168`), not called directly in `update-regime-portfolio-targets`.
- `smoothedConfidence` is the 3-day trailing average of `nearterm_signal_history.confidence` for the currently-pending key (`update-regime-portfolio-targets/index.ts:186-200`), `CONFIDENCE_FLOOR = 60` (`:79`), `NEARTERM_CONFIRMATION_DAYS = 7` (`:74`).

**4. Turnover cap — confirmed exactly.** `capTurnover(wCurrent, wDesired, TURNOVER_CAP_POINTS)` at `update-regime-portfolio-targets/index.ts:398`, `TURNOVER_CAP_POINTS = 15` (`:59`). Implementation `_shared/regimeShiftRules.ts:53-103`.

**5. Bucket → instrument map — spec's target map is correct as the INTENDED instrument**, confirmed by the only nonzero real holdings across all three portfolios being exactly these symbols (VTIP for `tip`, USFR for `cash` — see §5 below). **But `run-backtest`'s existing "Regime-Driven" lane uses a DIFFERENT, non-matching set internally**: `tip→SCHP`, `com→DBC`, `cash→SHY` (`supabase/functions/run-backtest/index.ts`, `REGIME_TICKERS`/`REGIME_TICKER_WEIGHTS` constants, confirmed this session). The new backtest must NOT reuse that old lane's instrument choice — it needs its own PDBC/VTIP/USFR-keyed return engine. Proxy splice precedent (`run-backtest/index.ts:380-388`) only goes as far as `PCRIX → DBC` for commodities and stops — it does **not** splice through to PDBC at all, and has no `SHY → USFR` leg for cash. Both splices (`DBC → PDBC`, and a cash proxy ending in USFR) need to be newly built for Phase 1/2, they don't already exist anywhere in this repo.

**6. Overlays — order and combination formula confirmed exactly, but the "capex is off" assumption is WRONG — see the overlay-status table below (item 2).** `combineAllOverlays` (`lib/marketOverlayPortfolio.js:61-78`): `multipliers[sym] = resizeMult * topDownMult`, where `topDownMult = MIN(market, capex)` when capex applies (`combineWithCapexOverlay`, `:32-43`), else just `market`. Freed weight → cash: `applyOverlayToTargets` (`lib/marketOverlayPortfolio.js:110-129`) sums `Σ bucket_target_pct × (1 − avgMult)` across every non-cash bucket and adds it to the cash target — not equity-scoped, any bucket's cut grows cash.

**Bond Lens (6f): confirmed "no effective change on `nb`," but note why precisely.** Bond Lens v3 (`lib/bondLensPortfolio.js:4-13`) never moves weight BETWEEN `nb` and `tip`, or changes either bucket's TOTAL weight — it only redistributes WITHIN a bucket's own eligible holdings to shift that bucket's weighted duration. Since `nb`'s target is 0% for all three live portfolios today (current regime `fg_ri`, legacy weights), there is literally 0% to redistribute on the `nb` side. The `tip` side (18-20% target, nonzero) is a different question: Bond Lens COULD be actively redistributing between VTIP/SCHP there, but since it never changes `tip`'s bucket-level total, this is irrelevant to the backtest's bucket-level model either way.

**7. Rebalancing — band-triggered, confirmed, but there is NO automatic execution at all.** `rebalance_band_pct = 5` for all three portfolios (DB-confirmed). The 5% band only drives a client-side "out of band" recommendation (`app/portfolios/page.jsx`) — nothing in the live pipeline ever moves `holdings`/`portfolio_holdings` quantities; `update-regime-portfolio-targets` only ever writes `target_allocations`. This is corroborated starkly by real holdings (§5 below): all three portfolios sit 75-82% in cash/TIP against a 6%/18% target — a drift far beyond the 5% band, left unexecuted. The backtest should model band-triggered rebalancing with full compliance (the strategy's own merit), not replicate this real execution gap.

**8. Risk-free rate — confirmed flat 4%.** `const RF_ANN = 0.04;` (`supabase/functions/run-backtest/index.ts:15`).

### 2. Overlay-status table (item 2) — applied-to-targets vs. display-only, and WHERE computed

| Overlay | Applied to stored `target_allocations`? | Applied to the portfolios-page EFFECTIVE weights today? | Computed where |
|---|---|---|---|
| Resize (per-symbol) | No | **Yes**, for all 3 (`strategy_framework === "regime_driven"` is one of the two gates, `app/portfolios/page.jsx:512`) | Client-side React, `app/portfolios/page.jsx` (`resizeExposureMultipliers`, `:526-529`), reading `asset_resize_rule_config`/`asset_resize_signals` |
| Market Conditions | No | Only if `use_market_overlay = true` (all 3 have it true — DB-confirmed) | Client-side, `app/portfolios/page.jsx:1614-1652`, reading `market_conditions_scores` |
| AI Capex | No | **Yes — surprising finding, contradicts the spec's own §0/§3.6c assumption.** `capex_model_config.shadow_mode = true` (DB-confirmed, `capex_model_config` row says "readings are computed and logged but NOT applied"), but `app/portfolios/page.jsx:554`'s gate — `capexOverlayApplied = Boolean(viewingPortfolio?.use_capex_overlay) && Object.keys(capexOverlay.bySymbol).length > 0` — **never checks shadow_mode at all**, only the portfolio's own `use_capex_overlay` flag. All 3 regime-driven portfolios have `use_capex_overlay = true` (DB-confirmed), and `capex_overlay_symbol_multipliers` has real, non-1.0 rows today (VTI/VXUS/VWO all at 0.8399, 2026-11-29). So the capex overlay **is currently cutting these portfolios' effective equity exposure ~16%, live, today** — despite shadow mode being on. `/ai-capex`'s own status line ("Shadow — not applied to portfolios", `app/ai-capex/page.jsx:360-361`) is accordingly **misleading** for any portfolio that has opted in. Not fixed here (report only) — flagging for Scott since it's a real, current, user-facing inconsistency, separate from this spec's own scope. | Client-side, same file, `capexMultipliersBySymbol` from `lib/capexOverlay.js:44-54` |
| Bond Lens | No | Only if `use_bond_lens_overlay = true` (all 3 have it true) — but has zero bucket-level effect today (see §1.6f above) | Client-side, `app/portfolios/page.jsx` (`computeBondLensSectorTargets`, `lib/bondLensPortfolio.js`) |

**Bottom line for Phase 1's parity test**: the DB's `target_allocations` column is NEVER overlay-adjusted — it is always the raw structural+near-term blend. ALL overlay math (resize, market, capex, bond lens) happens exclusively client-side in `app/portfolios/page.jsx`, recomputed on every page load from live tables, never written back anywhere. The live parity test's part (b) — "the overlay-adjusted weights the portfolios page shows today" — must therefore replicate the ACTUAL current state (capex genuinely applied, ~16% equity cut included), not the shadow-mode-off assumption in spec §0/§3.6c.

### 3. `regime_signal_horizon` finding (item 3 / D-6)

Confirmed by grep: the literal string `regime_signal_horizon` appears in exactly ONE application file in the whole repo — `app/portfolios/page.jsx:1266`. It is never read by `update-regime-portfolio-targets`, `update-regime-shadow-targets`, `get-regime-analysis`, or any `_shared/` module (confirmed — none of those files reference it at all). DB-confirmed: Dalio All Weather's `regime_blend` is `{lambda: 0.5, near_key: "rg_ri", near_conf: 84, struct_key: "fg_ri", struct_source: "carry"}` — **byte-identical** to the other two portfolios' `regime_blend`, proving it is in fact getting the exact same near-term blend despite `regime_signal_horizon = 'medium_term'`.

It is not, however, fully inert: `app/portfolios/page.jsx:1266-1268` uses it to pick a display label ("Near-Term Forward Signal (2-3mo)" vs. "Medium-Term Forward Signal (6-18mo)") and a `confirmDays` value (7 vs. 30), the latter actually rendered at `:1306` ("confirms after {confirmDays} days"). Since the REAL backend confirmation window is always `NEARTERM_CONFIRMATION_DAYS = 7` regardless of this field, Dalio All Weather's page currently tells the user it confirms in 30 days when the true answer is 7 — a real, currently-live display inconsistency, not hypothetical. D-6 (wire in vs. remove) is Scott's call; the finding itself is settled.

### 4. Historical availability table (item 4)

| Series | Earliest | Latest | n | Source / evidence |
|---|---|---|---|---|
| `macro_regime_history.structural_key` (quarterly archive, NOT the live feed) | 2004-04-01 | 2026-04-01 | 89 | DB query |
| `dalio_regime_analysis` (the ACTUAL live daily structural_key/source feed) | **2026-07-17** | 2026-11-29 | 136 | DB query — only ~4.5 months of real daily history exist |
| `nearterm_signal_history` (stored daily near-term key/confidence) | **2026-10-18** | 2026-11-29 | 43 | DB query — ~6 weeks; Phase 2 already plans to reconstruct this from `nearterm-signal-backtest`'s own composite logic rather than rely on this table, using it only as a spot-check (spec §4 Phase 2, item 1 acceptance) |
| Near-term inputs (`nearterm-signal-backtest`'s own composite history) | 2000-01-01 | ~2026-06/09 | ~306-318 | Already-reconstructed, this session's own prior work |
| `market_conditions_scores` | 1993-10-29 | 2026-11-27 | 8,326 | DB query — deep, no constraint |
| `capex_cycle_readings` | 2012-01-31 | 2026-11-29 | 241 | DB query — matches spec's "2012+" expectation exactly |
| `asset_resize_signals` (stored) | 2026-09-08 | 2026-11-29 | 887 | DB query — short (~3 months); must be replayed from `asset_price_history` + `asset_resize_rule_config`'s rule definitions instead, same as `all-weather-alpha-backtest` already does |
| `bond_lens_signal` | 1965-01-13 | 2026-11-25 | 15,455 | DB query — deep, no constraint (moot anyway given §1.6f) |
| `PDBC` price history | **2014-11-07** | 2026-11-27 | 3,031 | DB query — matches spec's "~2014-11" expectation exactly |
| `VTIP` | 2012-10-16 | 2026-11-27 | 3,549 | DB query |
| `VXUS` | 2011-01-28 | 2026-11-27 | 3,982 | DB query |
| `USFR` | 2014-02-04 | 2026-09-08 | 3,167 | DB query |
| `VTI` / `TLT` / `GLD` | 2001-06 / 2002-07 / 2004-11 | current | 6,401 / 6,123 / 5,541 | DB query — all well before 2014 |
| Proxy chain (run-backtest's existing splices) | VTSMX/VISVX/GC=F/VUSTX/VFISX/PCRIX/VGTSX/VEIEX/VIPSX, from `run-backtest/index.ts:350,380-388` | — | — | Only spliced as far as DBC/SCHP/SHY, NOT PDBC/VTIP/USFR — new splice legs needed (see §1.5 above) |

**Proposed common window, confirmed (not just asserted):** native instruments, **2014-11** primary (gated by PDBC — VXUS/VTIP are both earlier, so PDBC is the true binding constraint, exactly as spec D-3 assumed), proxy-extended from **2004** secondary (gated by `macro_regime_history`'s own structural_key start, since that's the earliest a structural regime read exists at all, native or proxied — GLD's own history goes back to 2004-11 too, a close match). The much shorter `dalio_regime_analysis`/`nearterm_signal_history` windows (2026) are NOT backtest-window constraints — Phase 2 reconstructs both historically from other sources; they only serve as recent spot-checks.

### 5. Implementation map (item 5) — target vs. actual holdings, all three portfolios

Target (identical across all three today, DB-confirmed): `{eq:13, intl:8, em:10, nb:0, tip:18, com:25, gld:20, cash:6}` (plus zero alt_* keys) — matches spec Phase 1's expected parity value exactly.

| Portfolio | Actual holdings (DB-confirmed, 2026-11-29) |
|---|---|
| Dalio All Weather | USFR (cash) 81.9%, VTIP (tip) 18.1%, everything else (VXUS/intl, SCHP/tip, PDBC/com, GLD/gld, TLT/nb, VWO/em, VTI/eq) literally 0% |
| All Weather Alpha | USFR (cash) 81.9%, VTIP (tip) 18.1%, everything else (VWO, VXUS, PDBC, TLT, VTI, GLD) 0% |
| All Weather With Equity Tilting | USFR (cash) 74.6%, VTIP (tip) 20.2%, a small real equity-sector sleeve (XLE/XLV/XLB/XLI/XLC/XLF/XLY/XLK, ~4.6% combined, classified under `eq`), everything else (VWO, GLD, PDBC, TLT, VXUS) 0% |

All three are overwhelmingly parked in cash+TIPS against a 6%/18% target — not just Dalio (spec's own D-1 note only mentioned Dalio). The Equity Tilting portfolio's small sector sleeve is a real, live position, even though `regime_phase4_sectors = false` for it (the sector-table mechanism that's SUPPOSED to drive that sleeve is currently dormant for all three — these holdings predate or sit outside that mechanism). This drift from target is a separate, much larger finding than anything the spec currently anticipates, and should be reported to Scott plainly before Phase 1: the live portfolios are not, in practice, invested anywhere close to what `target_allocations` says.

## CORRECTION to Fix A's before/after table (found during Phase 1, 2026-11-29)

**The before/after table originally below was wrong — reported to Scott in error before Phase 1's own engine caught it.** It computed resize × capex only, omitting the Market Conditions overlay, which all three portfolios ALSO have on (`use_market_overlay = true`) and which was at **0.4× (DEFENSIVE tier)** on 2026-11-29 — more restrictive than capex's 0.8399× cut. Since `combineAllOverlays` combines market and capex via `MIN` wherever both apply to the same equity symbol (VTI, for Dalio/Alpha's `eq` bucket), market conditions was ALREADY the binding constraint before Fix A — `MIN(0.4, 0.8399) = 0.4` whether or not capex is applied at all. **The real, engine-verified answer is that Fix A changes NOTHING in any of the three portfolios' displayed effective weights today** (`changedByFixA: false` for all three, confirmed by running both the pre-fix and post-fix gates through the actual `combineAllOverlays`/`applyOverlayToTargets` functions against live DB rows — see Phase 1 below). This is not a permanent "the fix doesn't matter" conclusion — it's specific to today's DEFENSIVE market-conditions tier; on a day market conditions is closer to 1.0× than capex's own cut, Fix A will matter again. The original (wrong) table is struck through, not deleted, so the mistake and its correction are both visible.

~~| Portfolio | Bucket | TODAY (capex applied) | POST-FIX (capex shadow) | Δ |~~
~~|---|---|---|---|---|~~
~~| Dalio All Weather / All Weather Alpha | eq | 10.92% | 13.00% | +2.08pt |~~
~~| Dalio All Weather / All Weather Alpha | cash | 71.08% | 69.00% | −2.08pt |~~
~~| All Weather With Equity Tilting | all buckets | unchanged | unchanged | 0 |~~

**Corrected (2026-11-29, via the deployed `regime-portfolio-backtest` function, real DB rows, not hand-arithmetic):**

| Portfolio | TODAY (pre-Fix-A) | POST-FIX-A | Changed? |
|---|---|---|---|
| Dalio All Weather | `{eq:5.2, intl:0, em:0, nb:0, tip:18, com:0, gld:0, cash:76.8}` | **identical** | **No** |
| All Weather Alpha | `{eq:5.2, intl:0, em:0, nb:0, tip:18, com:0, gld:0, cash:76.8}` | **identical** | **No** |
| All Weather With Equity Tilting | `{eq:5.2, intl:0, em:0, nb:0, tip:18, com:0, gld:0, cash:76.8}` | **identical** | **No** |

All three now show the SAME weights, byte for byte (re-verified via the live engine, replacing Phase 0's partial holdings read): all three currently carry real (zero-value) stub holdings across every bucket, so `intl`/`em`/`com`/`gld` are all resize-zeroed to 0% identically, `eq` is cut to 5.2% by market conditions (0.4×, binding over capex either way), and `tip`/`cash` are untouched by any overlay. The Equity Tilting portfolio's earlier Phase 0 read (which only showed a subset of symbols with holdings) undercounted its actual holding rows — corrected here against the live engine's own query, not Phase 0's manual one.

## Fix A — capex overlay respects `shadow_mode` (2026-11-29, code + tests committed, PUSH HELD pending Scott's OK)

**Does `update-regime-portfolio-targets`/`update-regime-shadow-targets` have the same bug? No — confirmed by grep, zero hits for "capex" in either file.** Neither function applies ANY overlay (resize, market, capex, Bond Lens) to `target_allocations` at all — they only ever write the raw structural+near-term blend. There is no capex code path there for this bug to exist in, so this is a display-only fix with no effect on what gets written to `target_allocations`.

**Other consumers of this gate pattern:** grepped the whole repo for `capexOverlayApplied`/`use_capex_overlay`/similar — the buggy gate (`Boolean(use_capex_overlay) && bySymbol.length > 0`, ignoring `shadow_mode`) existed in exactly one place, `app/portfolios/page.jsx:554` (pre-fix). The underlying `capexMultipliersBySymbol` (`lib/capexOverlay.js`) was already shadow-mode-aware and already correctly tested (`tests/capexOverlay.test.ts`, pre-existing) — the bug was purely in this page re-deriving its own, non-shadow-aware boolean instead of reading `.applied`.

**Fix:** extracted the gating decision into a new exported, unit-tested pure function, `resolveCapexOverlayStatus(useCapexOverlay, capexOverlay)` (`lib/capexOverlay.js`), returning `{ applied, shadowBlocked }`. `app/portfolios/page.jsx` now calls this instead of re-deriving the boolean inline. When shadow-blocked, the AI Capex status line now reads "Shadow — not applied" (matching `/ai-capex`'s own wording) instead of being indistinguishable from "off for this portfolio" (the portfolio's own choice not to opt in) — these are now two distinct, correctly-labeled states. The would-be multipliers are still fetched and still shown (cuts list, CCSI, regime label) in both states — only the `applied`/cutting language changes.

**Before/after comparison (computed via the real pure functions, DB-confirmed inputs, 2026-11-29 — not simulated/guessed):**

Capex multipliers today (`capex_overlay_symbol_multipliers`, all `shadow_mode=true`): VTI/VXUS/VWO all 0.8399 (a real cut); GLD 1.0848, TLT 1.03, VTIP/USFR(cash bucket) 1.2735 — all clamped to 1.0 by `capexMultipliersBySymbol`'s downside-only rule, so these four have **no** effect either way. PDBC and the Equity Tilting sector ETFs (XLE/XLV/XLB/XLI/XLC/XLF/XLY/XLK) have no capex row at all. Resize signals today: VXUS/VWO/GLD/PDBC all at 0 (fully reduced); VTI/TLT/VTIP at 1 (no cut).

Target allocation is identical for all three: `{eq:13, intl:8, em:10, nb:0, tip:18, com:25, gld:20, cash:6}`.

| Portfolio | Bucket | TODAY (capex applied — the real, current bug) | POST-FIX (capex shadow-respected) | Δ |
|---|---|---|---|---|
| Dalio All Weather | eq | 10.92% | 13.00% | **+2.08pt** |
| Dalio All Weather | cash | 71.08% | 69.00% | **−2.08pt** |
| Dalio All Weather | intl/em/com/gld/nb/tip | 0/0/0/0/0/18% | 0/0/0/0/0/18% | 0 |
| All Weather Alpha | eq | 10.92% | 13.00% | **+2.08pt** |
| All Weather Alpha | cash | 71.08% | 69.00% | **−2.08pt** |
| All Weather Alpha | intl/em/com/gld/nb/tip | 0/0/0/0/0/18% | 0/0/0/0/0/18% | 0 |
| All Weather With Equity Tilting | **every bucket** | eq13/intl8/em0/nb0/tip18/com25/gld20/cash16 | **byte-identical** | **0 — no change at all** |

Why Equity Tilting is unaffected: it holds no VTI at all (its `eq` bucket is 8 sector SPDR ETFs, none of which have a capex row), and the buckets it also has no holdings in at all (`intl`, `gld`, `com`, `nb`) get multiplier 1 regardless of any signal — `avgMultiplierForBucket` returns 1 for an empty holdings list, it never reads a bucket-level default. So this fix only moves Dalio All Weather's and All Weather Alpha's effective `eq` weight up ~2.08pt (and `cash` down the same), restoring it to the full 13% target now that the bogus capex cut no longer applies while shadow mode is on. **Reproduced via the actual `applyOverlayToTargets`/`resolveCapexOverlayStatus` functions against real holdings/resize/capex rows, not hand-arithmetic** (scratch test run and discarded, not committed).

**Tests added** (`tests/capexOverlay.test.ts`, new `describe("resolveCapexOverlayStatus...")` block, 4 cases): shadow_mode=true → multipliers computed, `applied=false`, `shadowBlocked=true`; shadow_mode=false + portfolio flag true → `applied=true`; portfolio flag false → neither applied nor shadow-blocked (never opted in, a third distinct state); no multiplier rows at all → neither, even if opted in.

## Fix B — `regime_signal_horizon` display fix (2026-11-29, bundled with Fix A's commit)

`/portfolios`' confirmation-window label and `confirmDays` (previously 7 vs. 30 keyed off `pf.regime_signal_horizon`) are now hardcoded to the real mechanism every regime-driven portfolio actually has: "Near-Term Forward Signal (2-3mo)", `confirmDays = 7` — confirmed against `NEARTERM_CONFIRMATION_DAYS = 7` at `update-regime-portfolio-targets/index.ts:74`, and against all three portfolios' byte-identical `regime_blend` objects (Phase 0). The `regime_signal_horizon` DB column is untouched (not a write-side change) — its one remaining code reference is now a deprecation comment explaining why it's no longer read.

## Phase 1 — Engine and live parity (2026-11-29, report only, no writes)

Built `supabase/functions/regime-portfolio-backtest/` (standalone diagnostic, deployed, not wired into production) plus `supabase/functions/_shared/overlayCombiner.ts` (new shared port of `lib/marketOverlayPortfolio.js`/`lib/capexOverlay.js`'s pure functions, drift-tested against the originals in `tests/overlayCombinerDrift.test.ts`, 8 passing cases). Scope: live parity + the return-engine check only — Phases 2/3 (historical signal reconstruction, lanes, bootstrap) not attempted.

**Spec corrections made** (`docs/specs/regime-portfolio-backtest.md` §3.1 and §4 Phase 2 item 2): both now say the live pipeline reads `dalio_regime_analysis.structural_key`/`.structural_key_source` (daily, 2026-07-17+), not `macro_regime_history` (quarterly archive, 2004+) — per Phase 0's finding. The quarterly table is kept as Phase 2's proposed historical proxy (same classifier, different cadence), flagged as such rather than silently substituted.

**Regime-layer parity: PASS, all three portfolios.** Recomputed today's `target_allocations` purely from `_shared/regimeShiftRules.ts`/`_shared/regimeWeights.ts`/`_shared/shadowLanes.ts` (`resolveBaseKey`, `computeLambda`, `resolveLegacyWeightsFor`, `capTurnover` — imported, never re-derived) against live `dalio_regime_analysis`/`nearterm_signal_state`/`nearterm_signal_history` rows, and it matches each portfolio's real stored `target_allocations` exactly: `{eq:13, intl:8, em:10, nb:0, tip:18, com:25, gld:20, cash:6}`. By hand, this is `blendWeights(LEGACY_WEIGHTS.fg_ri, LEGACY_WEIGHTS.rg_ri, 0.5)` — confirmed to produce this exact set, including the cash remainder-push (12.5/7.5/17.5/7.5 all round-half-up, then −2 pushed into cash) — before the live DB query confirmed it independently. (Caught and fixed one bug in this check's own comparison logic along the way: a naive `JSON.stringify` equality check is insertion-order-sensitive, and the DB's JSONB key order differs from this engine's own — false "no match" on semantically-identical objects. Replaced with a key-insensitive `weightSetsEqual`.)

**Overlay-layer parity: PASS, all three portfolios identical — and a correction to this file's own earlier (wrong) Fix A numbers.** See the CORRECTION section above (now ahead of the original Fix A write-up): the engine confirmed `changedByFixA: false` for all three portfolios today, because Market Conditions' own overlay (0.4×, DEFENSIVE tier) is already more restrictive than capex's cut (0.8399×) via the `MIN` combination rule, so fixing the capex gate doesn't change anything TODAY specifically (it will on a day market conditions is closer to 1.0×). All three portfolios' real holdings (re-verified directly, not assumed) include zero-value resize-tracked stubs across every bucket, so all three show byte-identical overlay-adjusted weights: `{eq:5.2, intl:0, em:0, nb:0, tip:18, com:0, gld:0, cash:76.8}`.

**Return-engine check: static lane PASS exactly; overlay lane intentionally diverges, and why is fully diagnosed.** The static-rebalanced-monthly lane (same weights/symbols/window as `all-weather-alpha-backtest`, formula duplicated verbatim per this repo's "exact port" convention) reproduces its CAGR/vol/maxDD/Sharpe (5.99%/7.75%/−16.26%/0.77) to the decimal. The resize-overlay lane does NOT match (computed 5.75% CAGR vs. its published 5.13%) — **found, verified, and isolated the root cause: `all-weather-alpha-backtest/index.ts`'s own `volRuleStates` function never accumulates `sumVol`/`countVol` (confirmed by reading the file directly — no such line exists in its loop), so `countVol` never reaches its own `warmup` threshold (250), and the vol_regime rule (GLD/TLT/VTIP) never fires as "reduced" anywhere in that function's reported history.** That function's own published overlay number is therefore really "trend_ma rules only (VTI/VXUS/VWO/PDBC)" — GLD/TLT/VTIP's rule is silently dead code there. Verified precisely, not just asserted: temporarily removing the accumulation in THIS engine's own copy reproduces `all-weather-alpha-backtest`'s exact published numbers (5.13%/6.17%/−12.19%/0.83, all four stats, to the decimal) — then reverted, since this engine's own `volRuleStates` deliberately keeps the correct (accumulating) version, matching live production's `compute-asset-resize-signals`'s `volRegimeLatest` exactly (confirmed GLD genuinely shows `reduced=true` in live `asset_resize_signals` today — the rule does fire for real). This is a found bug in an existing tool, not a defect introduced here, reported to Scott rather than silently worked around.

**Lane split (L5/L5')**: `docs/specs/regime-portfolio-backtest.md` §4 Phase 3 and §5 updated — L5 ("as actually run," capex applied) and L5' ("as intended," capex shadow-respected) now both listed, with the bootstrap pairing list updated to use L5' as the primary near-term-tilt/overlay comparator going forward (L5 kept alongside for the capex-bug-era record). Explicitly flagged in the spec as "to be finalized in Phase 3's own pre-registration, not retroactively" — this round only adds the split, doesn't lock the final pairing.

**Standing checks**: full suite 1125/1125 passing (69 files, +8 for `overlayCombinerDrift.test.ts` since the last Fix A/B round). `check-rls.sql`: 0 rows (no new tables — `regime-portfolio-backtest` is read-only). Forbidden-list diff (`update-regime-portfolio-targets`, `update-regime-shadow-targets`): clean.

## Phase 2 — Historical signal reconstruction (2026-11-29, report only, no writes)

Extended `supabase/functions/regime-portfolio-backtest/` with a `historicalReconstruction` section (same deployed function, no new one — matches the spec's single-function deliverable). Fixtures committed: `tests/fixtures/regime-portfolio-backtest/phase2-historical-reconstruction.json` (full monthly near-term series + macro_regime_history structural series + overlay histories) and `phase1-live-parity.json` (Phase 1's own results, kept for the record).

**Near-term clock.** Growth and inflation axes are fetched LIVE from the already-deployed, already-validated `nearterm-signal-backtest`'s own real-time-lag outputs (`step3_nearTermGrowthLongWindow.realTimeLagResults`, `step2_nearTermInflationRealTimeLongWindow.results`) via HTTP — not re-derived, not re-fetched from FRED. This is "import shared signal definitions, don't copy" taken to its most literal form: consuming that tool's own already-computed, already-tested output. Combined into a forward-key quadrant + confidence using the exact formula from `fetch-macro-data/index.ts:2742` (`dir`) and `:2750-2764` (`forwardKey`/`gConf`/`iConf`/`confidence`) — cited, not re-derived from scratch. Growth issues quarterly (GDPNow's real inception, 2012-01+); forward-filled across the intervening 2 months to combine with inflation's monthly cadence (JC-3, below).

Monthly-approximated clock (D-2): 3-month trailing confidence smoothing (live: 3-day), 60% floor (same as live), 1-month confirmation hold (live: 7 days).

| | 1-month hold (primary) | 2-month hold (sensitivity) |
|---|---|---|
| Months with no confirmed key | 145 (45.6%) | 146 (45.9%) |
| `rg_fi` (Disinflationary Boom) | 124 (39.0%) | 124 (39.0%) |
| `rg_ri` (Reflation) | 49 (15.4%) | 48 (15.1%) |
| `fg_ri` / `fg_fi` | 0 / 0 | 0 / 0 |
| Total months | 318 (2000-01 to 2026-06) | 318 |

The 1-vs-2-month hold barely moves the distribution (1 month reclassified) — the confirmation-hold length isn't where this reconstruction's sensitivity lives. `fg_ri`/`fg_fi` never appear in this window at all — near-term inflation has never, in this reconstruction, combined with a "down" growth read for long enough to confirm (worth noting, not something to force).

**λ distribution over time** (1-month hold, 318 months):

| λ | Months | % |
|---|---|---|
| 0 (inactive) | 235 | 73.9% |
| 0 < λ < 0.25 | 30 | 9.4% |
| 0.25 ≤ λ < 0.5 | 35 | 11.0% |
| λ = 0.5 (at cap) | 18 | 5.7% |

Matches Phase 0/1's finding that λ is at its 0.5 cap TODAY (smoothed confidence 84%, well past the 75% that saturates `clamp((c-50)/50, 0, 0.5)`) — but that's the exception historically, not the norm: λ is 0 (near-term inactive, pure structural) in roughly 3 of every 4 months reconstructed.

**Spot check vs. real `nearterm_signal_history`: inconclusive, not pass/fail — found and explained, not papered over.** `nearterm_signal_history` has real rows from 2026-10-18 (re-confirmed, still accurate), but EVERY result array `nearterm-signal-backtest` exposes (no-lag and real-time-lag alike) is gated by outcome-resolvability — a row only appears once its 3-month-ahead CPI outcome has actually resolved. CPI's real last resolved print is 2026-09, so the last issue date with a resolved outcome is 2026-06 (2026-06 + 3mo = 2026-09). The reconstruction therefore has no row at all for 2026-07 through 2026-11 — a real ~4-month gap between the reconstruction's reach and where real live history begins, inherent to reusing that tool's resolved-outcome-only outputs, not a bug in this reconstruction. Closing it needs an unresolved-outcome-friendly score export added to `nearterm-signal-backtest` itself — a real, scoped follow-up, not attempted here.

**Daily replay feasibility (reported, not built, per the spec):** feasible for the daily INPUTS (GDPNow, jobless claims, HY spread, WTI/copper/DXY, CPI/PPI momentum are all daily-or-better series with real ALFRED/market-data granularity) — the real constraint is the OUTCOME side: growth's own issue dates are quarterly by validation design (1-quarter-ahead GDP target), so a daily score could be computed but has no daily-resolution outcome to validate against without extending that tool's own methodology first.

**Structural key series.** `dalio_regime_analysis` re-confirmed: 136 rows, 2026-07-17 to 2026-11-29 — unchanged since Phase 0/1. Used `macro_regime_history` (89 rows, 2004-04-01 to 2026-04-01, same `detectRegimeKey` classifier, quarterly, REVISED not real-time) as the long-history proxy, committed to the fixture in full. **Real-time rebuild plan (not built — a known limitation, logged plainly):** `detectRegimeKey`'s own inputs are quarterly Real GDP (FRED `GDPC1`, YoY) and headline CPI (FRED `CPIAUCSL`, YoY), fast (1yr) vs. slow (3yr avg). A real-time rebuild needs ALFRED `output_type=4` vintage maps for both — same mechanism as the near-term validation spec's JC-2, extended here to two series JC-2 itself never covered (JC-4, below). `GDPC1`'s real lag is BEA's advance-estimate calendar (~1 month after quarter end); `CPIAUCSL`'s is BLS's mid-following-month calendar, already validated in JC-2.

**Overlay histories.**
- **Resize**: intentionally uses `all-weather-alpha-backtest`'s CURRENT, not-yet-fixed `volRuleStates` (no `sumVol`/`countVol` accumulation) — per Scott's explicit instruction that the vol-rule fix is a separate, deferred ticket. Window 2014-11-07 to 2026-11-27 (PDBC-bound, 3031 trading days). % of days "reduced": VTI 15.6%, VXUS 32.7%, VWO 36.5%, PDBC 42.0%, GLD 6.9% (likely understated given the known bug — GLD's vol_regime rule never actually fires in this unfixed replay), TLT 20.6%, VTIP 13.3%.
- **Market Conditions (Addition 2):** full availability window 1993-10-29 to 2026-11-27 (8,326 rows — a real bug caught and fixed while building this: the first version of this query was unpaginated and silently truncated to PostgREST's default 1000-row page, 1993-1997 only; re-ran paginated, matches the direct DB count exactly). Tier distribution over the FULL window: FULL (1.0×) 63.3%, NORMAL (0.8×) 13.1%, RISK_OFF (0.25×) 11.2%, DEFENSIVE (0.4×) 8.6%, CAUTIOUS (0.6×) 3.7%. Today's capex cut (0.8399×) would only be the binding constraint (via `MIN`) on FULL days (63.3% of history) — on the other 36.7%, market conditions already governs regardless of what capex reads that day. This is today's capex reading specifically, not a fixed split — capex's own multiplier moves too.
- **Capex walk-forward:** read directly from `capex_cycle_readings` (already a real, stored daily history since 2012-01-31, 241 rows — nothing recomputed). Regime distribution: boom 46.1%, blow-off 36.1%, correction 16.6%, turn 1.2%, bust/deployment 0%.

**Standing checks**: full suite 1125/1125 (unchanged — no test files added/removed this phase, only fixtures and the deployed function). `check-rls.sql`: 0 rows. Forbidden-list diff: clean.

## Item 2 — Near-term reconstruction fix (2026-11-29, gates Phase 3)

### 2a. Decoupled reconstruction from outcome resolution

**Root cause, found by reading the actual code, not assumed:** the reconstruction never depended on outcome resolution in the sense suspected — `nearterm-signal-backtest`'s `runInflation`/`runGrowth` already correctly leave `hit`/`actualDirection` null when a target hasn't resolved (that part was always right). The real bug: `runInflation`'s own loop had a **hardcoded** upper bound, `new Date("2026-06-01")`, baked directly into the function body (`nearterm-signal-backtest/index.ts`, now shifted ~11 lines by this fix's own comment) — not computed dynamically, not a parameter with a stale default, a literal frozen string. Every growth call site (`runGrowth(growthLongStart, "2026-07-01", ...)`) had the same pattern, one quarter ahead of inflation's bound, equally hardcoded.

**Fix, additive and risk-free to every already-published number:** `runInflation` gained an optional `toDate` parameter defaulting to the exact same `"2026-06-01"` string — every EXISTING call site is byte-identical, unchanged. One new call (`inflResultsRealTimeThroughToday`, exposed as new field `step2b_nearTermInflationRealTimeThroughToday`) passes today's real date. Same pattern for growth (`growthResultsRealTimeThroughToday` / `step3b_nearTermGrowthRealTimeThroughToday`) — `runGrowth` already took `toDate` as a real parameter, so only a new caller was needed, no signature change. Verified the existing `step2`/`step3` fields are **completely unchanged** (same row counts, same last dates) after this edit — confirmed directly, not assumed, since several already-published reports this session cite their exact hit-rate/confidence-bucket numbers. Those numbers are additionally safe because `summarizeHitRate`/`summarize`/confidence-bucket functions all filter to `hit !== null` already — extending the raw array only adds unresolved tail rows those aggregates were already excluding.

New fields now reach **2026-11-01** (inflation, monthly) and **2026-10-01** (growth, quarterly) — both with `hit: null` for the genuinely-unresolved tail months, exactly as intended. `regime-portfolio-backtest`'s `fetchNearTermAxes` now reads the new `step2b`/`step3b` fields.

### 2b. Spot check vs. real `nearterm_signal_history` — PASSES, numbers side by side

| Month | Reconstructed confirmedKey | Real key(s) seen | Match | Reconstructed smoothed confidence | Real confidence range (mean) |
|---|---|---|---|---|---|
| 2026-10 | `rg_ri` | `rg_ri` | ✅ | 65 | 52–65 (mean 60) |
| 2026-11 | `rg_ri` | `rg_ri` | ✅ | 72 | 62–86 (mean 73) |

Both months match exactly on key, and the reconstructed smoothed confidence lands inside (Oct) or almost exactly on (Nov: 72 vs. real mean 73) the real recorded range — a genuinely strong validation of the monthly approximation, not just a key match. (Reconstructed `forwardKey` for Oct shows `rg_fi` — the RAW, unsmoothed monthly reading that month, distinct from `confirmedKey`, which correctly stayed `rg_ri` since the floor/hold state machine hadn't flipped — this is the state machine working as designed, not a discrepancy.)

### 2c. Growth-half diagnosis — the determination Scott asked for, with evidence

**Per-input vote distribution, full window (60 quarters, 2012-2026):**

| Input | +1 | 0 | −1 | null | Weight |
|---|---|---|---|---|---|
| Payrolls (3M Avg) | 52 (86.7%) | 4 | 4 (6.7%) | 0 | 0.15 |
| Retail Sales | 48 (80.0%) | 10 | 2 (3.3%) | 0 | 0.10 |
| Unemployment Trend | 38 (63.3%) | 10 | 12 (20.0%) | 0 | 0.05 |
| Jobless Claims | 33 (55.0%) | 18 | 9 (15.0%) | 0 | 0.15 |
| GDPNow | 29 (48.3%) | 19 | 12 (20.0%) | 0 | 0.20 |
| Liquidity | 25 (71.4% of n) | 5 | 5 | 25 | 0.05 |
| HY Spread | 12 (100% of n) | 0 | 0 | 48 | 0.05 |

**Two confirmed, separate data gaps (not assumed — checked directly):**
- **ISM Mfg/Services New Orders (combined weight 0.25 in live production) are absent from the reconstruction's `NEARTERM_G` entirely** — confirmed by label (neither appears at all), and the reconstruction's own weight sum is 0.75, not 1.00. Root cause: the live DB's `ism_history`/`ism_services_history` tables (the only source for the `new_orders` metadata field) only start **2025-12-01** (confirmed by direct query) — there is no historical source to backtest against, full stop, not a reconstruction oversight.
- **HY Spread (`BAMLH0A0HYM2`) is null for 48 of 60 quarters (80%)** — confirmed directly against FRED (both the keyless CSV and an explicit `1996-01-01` to today request both return data only from **2023-11-28** onward): this FRED series currently has no public distribution before late 2023, a FRED/ICE-side constraint. This affects **live production's own history equally** (`fetch-macro-data/index.ts:515` uses the identical series ID) — not reconstruction-specific, and too small a weight (0.05) to matter much either way.

**ISM New Orders proxy sensitivity** (since real New Orders history doesn't exist, and ISM's own headline PMI has no free FRED source either — confirmed: the classic `NAPM`/`NAPMNOI` FRED tickers are both discontinued, return no data): used `AMTMNO` (Census Bureau's "Manufacturers' New Orders: Total Manufacturing," free, deep FRED history since 1992) as a documented hard-data proxy for the same underlying concept, YoY growth, +35-day fixed lag (JC-6), added at the real combined ISM weight (0.25), renormalized the same way `scoreGroup` already does everywhere else. Result, computed via the actual engine, not hand arithmetic: **adding the proxy flips exactly 3 quarters to a "down" call across the entire 2012-2026 window: 2016-01, 2020-01, and 2020-07. None in 2022** — every 2022 quarter stays "up" with the proxy added (AMTMNO's own YoY was +10% to +20% throughout 2022, consistent with nominal-dollar growth driven by inflation, not real volume growth).

**The determination, as asked for explicitly:**

**"Never calls falling growth" is primarily a genuine property of the live composite's own calibration — confirmed present in `lib/simulatorKeys.js`'s identical vote thresholds, not introduced by this reconstruction — with one real, reconstruction-specific gap that explains part of 2020 specifically, and does NOT explain 2022 at all:**

1. **The structural property (2022's real explanation):** the two highest-weighted "confirmation" inputs — Payrolls (3M Avg, 0.15) and Retail Sales (0.10) — vote `+1` 80-87% of the time because their thresholds require an outright contraction (negative 3-month payroll average) or outright negative YoY (retail sales) to vote `-1`. Both are rare in **nominal-dollar** terms, especially during an inflationary stretch, since inflation itself keeps nominal dollar figures growing even when real activity cools. This is exactly 2022's story: a Fed-hiking growth scare that played out mostly as a **real-growth** deceleration amid **high nominal inflation** — nominal payrolls and retail sales kept printing positive throughout 2022 (confirmed in the detail dump), so the composite's heavy reliance on nominal thresholds structurally cannot catch this specific kind of growth scare. This is the live composite's actual design, not a reconstruction artifact — nothing to fix here without Scott deciding to recalibrate production thresholds, which is out of scope for this diagnostic.
2. **The reconstruction-specific gap (part of 2020's explanation, not 2022's):** the missing ISM New Orders inputs would plausibly have flagged 2020-01 and 2020-07 as "down" (confirmed via the AMTMNO proxy sensitivity above) — a genuine, reconstruction-specific understatement of "down" calls around COVID specifically, traced to a real, unavoidable data-availability gap (no historical ISM New Orders source exists), not a bug to fix in this reconstruction's own logic.
3. **Not fixed, per the instruction:** no production thresholds were touched (that's not this diagnostic's call to make), and the ISM proxy sensitivity is reported as a documented "what if," not folded into the baseline reconstruction (which still uses the real, unmodified `NEARTERM_G`, 0.75 weight sum, exactly as `nearterm-signal-backtest` computes it).

**Standing checks**: full suite 1125/1125 (unchanged — this item touched two Deno functions, no vitest-covered code). `check-rls.sql`: 0 rows. Forbidden-list diff: clean (`nearterm-signal-backtest` and `regime-portfolio-backtest` are neither of the two forbidden files).

## Item 3 — vol-rule accumulation bug, fixed at the shared source (2026-11-30)

**Fix.** New `supabase/functions/_shared/resizeRules.ts` (`sma`, `stdev`, `trendRuleStates`, `volRuleStates`) — the one real difference from the two buggy originals is `volRuleStates` now actually runs `sumVol += v; countVol++;` inside its loop (confirmed absent in BOTH originals by reading them directly — neither had this line anywhere). `all-weather-alpha-backtest` and `kiss-portfolio-backtest` both had their own local copies deleted and replaced with an import from this one shared module — not two independent fixes. `regime-portfolio-backtest`'s own return-engine-check section ALSO switched to the same import (it already had the correct, accumulating logic locally, from when the bug was first diagnosed in Phase 1 — keeping a third copy around after fixing the other two at a shared source would itself have been "a second independent fix" by omission).

**Correction to Phase 2's own report, found while doing this:** Phase 2's resize-history section (`overlayHistories.resize`) was never actually running the buggy, non-accumulating formula, despite that section's own comment claiming otherwise ("INTENTIONALLY uses all-weather-alpha-backtest's CURRENT, not-yet-fixed volRuleStates"). In fact `regime-portfolio-backtest` never had a second, separately-buggy copy of `volRuleStates` — it only ever had the one (already-correct) copy written for Phase 1's return-engine check, and Phase 2's resize-history code called that exact same function by name. The comment was wrong about what the code did; the Phase 2 numbers themselves (VTI 15.6%, VXUS 32.7%, VWO 36.5%, PDBC 42.0%, GLD 6.9%, TLT 20.6%, VTIP 13.3% "% of days reduced") were always correct, not a deliberately-stale figure that needed recomputing now. Flagging this plainly rather than quietly fixing the comment and moving on.

**All Weather Alpha, old vs. new** (live-fetched both before and after today's deploy — not estimated):

| | Old (bug) | New (fixed) | Δ |
|---|---|---|---|
| CAGR | 5.13% | 5.75% | +0.62pp |
| Vol | 6.17% | 5.67% | −0.50pp |
| Sharpe | 0.83 | 1.01 | +0.18 |
| Max DD | −12.19% | −9.97% | +2.22pp (shallower) |
| Calmar | 0.42 | 0.58 | +0.16 |

`staticDrift`/`staticRebalancedMonthly` (no overlay) are byte-identical before and after, as they must be — the bug only ever lived inside `volRuleStates`, which only the overlay-on lane calls. Every metric improved, not just risk-adjusted ones: the vol-timing cut on GLD/TLT/VTIP now actually engages during real vol spikes, trimming enough drawdown to lift raw CAGR too, not only Sharpe.

**How often each `vol_regime` rule actually fired, old vs. new:** the bug's own structure makes "old" provable without re-running deleted code — `countVol` could never reach `warmup` (the accumulation line never executed), so `reduced` could never become `true`, ever, for any series scored by the buggy function. **Old: GLD/TLT/VTIP all 0.0% of days "reduced," by construction, for the entire 2014-11 to 2026-11 window.** New (live-computed, confirmed via `regime-portfolio-backtest`'s own resize-history reconstruction): **GLD 6.9%, TLT 20.6%, VTIP 13.3%.** `trendRuleStates` (VTI/VXUS/VWO/PDBC) was never buggy — unchanged at 15.6%/32.7%/36.5%/42.0% before and after.

**`kiss-portfolio-backtest`: confirmed the identical bug, fixed the same way.** GLDM's `vol_regime` rule had the identical missing-accumulation pattern (confirmed by reading the file directly — no `sumVol += v; countVol++;` there either). Fixed via the same shared import; `drawdownRuleStates` (VT's own rule) has no such bug and was left untouched. Post-fix output (live-fetched, no pre-fix baseline was captured for KISS specifically — not requested, only "check and fix if the pattern exists" was): `staticRebalancedMonthly` 16.42% CAGR / 16.06% vol / −27.53% maxDD / 1.02 Sharpe; `overlayRebalancedMonthly` 15.36% CAGR / 12.20% vol / −18.90% maxDD / 1.26 Sharpe. Runs cleanly; GLDM's own vol_regime rule is no longer structurally dead code either, by the same proof as above.

**`/backtesting` untouched**, per the explicit instruction — only updates after Scott reviews.

**Standing checks**: full suite 1132/1132 (+7 for the new `tests/resizeRules.test.ts`, proving the fix actually fires on a synthetic vol spike — the exact case the bug made impossible — plus a no-false-positive and a hysteresis-band case). `check-rls.sql`: 0 rows. Forbidden-list diff: clean.

## Item 4 — flagged now for Phase 3 (not acted on yet)

**Every lane in Phase 3's results that uses the structural key must carry the label "structural key: revised-data proxy (real-time rebuild not yet built)"** — Phase 2 documented the real-time rebuild plan (GDPC1/CPIAUCSL via ALFRED, JC-4) but did not build it; `macro_regime_history` (revised, quarterly) is the only structural-key series this work has actually produced. Logged here so Phase 3 doesn't silently present structural-key-dependent lanes as real-time when they aren't.

## Item 2 (RF/window reconciliation) and Phase 3 pre-registration (2026-11-30)

**RF/window reconciliation (report only — nothing in these two files was touched):**

| Tool | Risk-free rate | Window |
|---|---|---|
| `all-weather-alpha-backtest` | **None applied at all** — `sharpe = cagr / vol` directly (`index.ts`, `computeStats`), RF implicitly 0%. | 2014-11-07 (PDBC's real inception, the binding constraint) to today. |
| `kiss-portfolio-backtest` | **None applied at all** — identical `sharpe = cagr / vol` formula, RF implicitly 0%. | 2018-06-26 (GLDM's real inception, the binding constraint) to today. |
| `run-backtest` (`/backtesting`'s function) | **Flat 4% annual** (`RF_ANN = 0.04`, `index.ts:15`), converted to monthly for Sharpe (`rfM = (1+RF_ANN)^(1/12)-1`) and used directly (annual) for Sortino. | **2002-08-01 to 2026-11-01** (confirmed by direct invocation, `window_start`/`window_end` fields) — computed dynamically as the date-intersection of 8 proxy-spliced symbols (`VTI,IJS,GLD,TLT,SHY,DBC,DBMF,VXUS,VWO,SCHP`), a different mechanism from either of the above, and a materially wider window than either. |

**None of the three existing tools uses the realized 3-month T-bill (FRED `DTB3`)** — confirming this is a genuinely new requirement for Phase 3/4, not something already half-built somewhere. Phase 3 (below) is the first of these tools to use it.

**Phase 3 pre-registration**, per spec §5 (updated in `regime-portfolio-backtest.md` itself, this same commit): L5/L5′ split applied to every criterion (L5′ primary, L5 reported alongside for the record); structural-key revised-data-proxy label required on every structural-key-driven lane; new L4/L5′ tilt-direction-over-time diagnostic added. Committed before any lane was run, per the standing rule.

## Phase 3 — Lanes and results (2026-11-30)

**Full report: `docs/specs/regime-portfolio-backtest-report.md`** — verdicts at the top (near-term tilt first, per instruction), full lane table, sub-periods, bootstrap table, variant sensitivity, the L4/L5′ tilt-direction-over-time diagnostic, and Item 2's reconciliation. Not duplicated here — this entry is a pointer plus the judgment calls the report itself doesn't carry.

**Headline, for this log's own record:** near-term tilt "adds value" (criteria met, but by a thin margin — L4−L2's 90% CI touches zero exactly; 2022 is the one sub-period where it's a drag, −0.12 Sharpe, exactly where the signal-level diagnosis predicted). Regime switching alone: "not distinguishable from zero," though the point estimate (−0.41 Sharpe) leans notably negative. Overlays: "adds value," mostly via drawdown reduction (−6.29pp) rather than raw Sharpe. The whole stack (L5−L0, not a pre-registered row but the question Scott will actually ask): leans negative (−0.23 Sharpe), not significant.

**Engine**: extended `regime-portfolio-backtest`'s existing deployed function (query param `?phase=3`, split out from Phase 1/2's own response to avoid a combined timeout and to allow independent iteration) rather than a new standalone function — same single-tool deliverable the spec calls for. Structural key: classified from `macro_regime_history`'s raw `gdp_yoy`/`gdp_3y_avg`/`cpi_yoy`/`cpi_3y_avg` columns using the IDENTICAL carry/leaning/crossover logic `app/macro/grid/page.jsx`'s own `regimeRecon` already uses (duplicated, not imported — that file is a React page) — that table has no `structural_key_source` column of its own. Near-term axes: consumed live from `nearterm-signal-backtest`'s own real-time (`step2b`/`step3b`) and revised (`phase0`/`noLagResults`) outputs via HTTP, same convention Phase 2 established. Overlay math (resize × market) reused directly from `_shared/overlayCombiner.ts`'s semantics (hand-computed inline for the single-symbol-per-bucket case, not re-threaded through dummy holdings objects). Resize rules: `_shared/resizeRules.ts` (Item 3's fixed version). Risk-free: realized `DTB3`, fetched live.

**Verification, not just asserted:** L0's own numbers (CAGR 5.96%/vol 7.62%/Sharpe 0.53) land close to `all-weather-alpha-backtest`'s own static lane (5.99%/7.75%) — an independently-built engine landing within a few hundredths of an existing, already-validated one is a real cross-check, not a byte-match (different implementation, not expected to be identical). Cost sensitivity is monotonically decreasing in cost for every lane (0bp > 5bp > 15bp Sharpe), as it structurally must be — confirms no sign error in the cost-drag computation.

## Judgment calls

- **JC-1 (this spec's own numbering, pre-registered before computing anything live-faithful was needed):** the regime-phase3-weights=true path (`getWeightSet`/`resolveWeightsFor`/`applyNbInterimTreatment`) is NOT exercised by this phase's live-parity check — all three real portfolios have `regime_phase3_weights=false` today, so there is no live state to parity-check that path against. It's already covered independently by `tests/shadowLanes.test.ts`. Logged so this isn't mistaken for an oversight later.
- **JC-2:** the return-engine check's resize-overlay lane deliberately does NOT reproduce `all-weather-alpha-backtest`'s published number (see above) — kept as a genuine, diagnosed discrepancy rather than silently matched by copying that function's bug. If Scott wants byte-parity with the existing (buggy) tool specifically, that's a one-line revert (drop the `sumVol += v; countVol++;` accumulation) — not done here, since matching a known bug isn't what "live-faithful" means.
- **JC-3:** growth's quarterly reading is forward-filled across its own 2 intervening months to build one monthly cadence combined with inflation. An alternative (holding the PRIOR quarter's confidence flat without re-asserting it as "new" information) was considered and rejected — forward-filling the actual value, not a decayed/held version of it, mirrors how a real daily clock would see the same GDPNow-based score as still current until the next real print changes it.
- **JC-4:** the real-time structural-key rebuild (GDPC1/CPIAUCSL via ALFRED `output_type=4`) applies the JC-2 lag CONVENTION to two series JC-2 itself didn't cover — logged as a new, explicit judgment call extending that convention, not silently assumed to already be scoped by JC-2.
- **JC-5:** the near-term clock's monthly state machine replicates one real subtlety in the live daily code exactly rather than "fixing" it: `smoothedConfidence` is always computed for the CURRENT month's own raw reading, even in a month where a different key is still the currently-confirmed one (not re-smoothed for whichever key happens to be confirmed). Faithful replication of live behavior, not a design choice made fresh here.
- **JC-6:** the ISM New Orders proxy sensitivity (item 2c) uses a flat +35-day lag for AMTMNO, approximating Census's own M3 release calendar (~1 month after reference month) — not ALFRED-vintage precision. Logged since this is a documented simplification specific to a one-off sensitivity check, not a precedent for how real-time lag is handled elsewhere in this spec.
- **JC-7 (Phase 3):** the live system's 21-day min-hold (`canApplyKeyShift`) and 15pt/day turnover cap (`capTurnover`) are both sub-monthly constraints -- at this engine's monthly sampling resolution, a proposed key change is always already "old enough" by the next monthly checkpoint, so a month-granularity version of either check could never actually block or throttle anything. Not implemented as a no-op blocker that would just always pass; left out entirely and logged here, so the blended-weight lanes (L4/L5/L5a) apply a proposed change in full the month it's detected rather than faking a gradual phase-in. Turnover COSTS are still charged in the return engine (5/0/15bp sensitivity) -- only the CAP on how fast weights move is what's not meaningfully representable monthly.
- **JC-8 (Phase 3):** L5b (capex intentionally ON) and the L5/L5′ distinction are both historically moot -- `capex_overlay_symbol_multipliers` only ever holds today's live snapshot, confirmed by checking (no historical rows, no separate history table). Rather than fabricate a synthetic historical capex series to give these lanes their own numbers, they're reported as "not computable historically" with the real reason stated, pointing back to Phase 1's live-only snapshot where the distinction actually has content.
- **JC-9 (Phase 3):** Ref lanes (Golden Butterfly/KISS/the old medium-term `/backtesting` lane) are cited directly from their own already-deployed tools rather than recomputed on this engine's own window/RF -- those tools' own numbers are what Scott would actually see if he opened `/backtesting` today, so citing them as-is is the more honest "context" comparison than silently re-deriving a number on a different basis and presenting it as equivalent.
- **JC-10 (Phase 3):** variant sensitivity (cost/hold/signal-revision) is computed for the headline near-term-tilt lanes (L4, L5) only, not a full lane x variant matrix -- logged as a deliberate scoping choice for effort/value, not a silent omission. The bootstrap table and full lane metrics ARE computed for every pre-registered pair at the primary (real-time, 5bp, 1-month) configuration, which is what the pre-registered criteria table actually requires.
- **JC-11 (Phase 3):** the stationary block bootstrap uses a fixed linear-congruential PRNG seed (42) for reproducibility (re-running this exact code produces the exact same CIs) -- logged since this is a simpler generator than a cryptographic RNG, appropriate for a reproducible statistical resample, not for anything security-sensitive.

## Exploratory round — items 2a-2e (2026-11-30, report only, no writes, push held)

**Full report: `docs/specs/regime-portfolio-backtest-report.md`'s new "Exploratory round" section.** Requested by Scott after Phase 3 was already pushed and deployed — additional report-only analysis layered on top, not a revision of Phase 3's own verdicts. Only item 2a was in the original §5 pre-registration; 2b-2e are EXPLORATORY, labeled as such throughout per Scott's explicit instruction. `/backtesting` untouched; Phase 4 held pending Scott's D-4 (λ) decision, per instruction.

- **JC-12:** item 2c (2004+ proxy-extended window) hit the edge function platform's CPU-time budget when combined with `?phase=3`'s own computation (confirmed via `function_logs`: `"CPU Time exceeded"`, logged at the exact same wall-clock range — 11.5s/15.4s — as previously-successful `?phase=3` calls, ruling out a wall-clock timeout or memory/OOM as the cause). Fixed the same way Phase 3 itself was already split from Phase 1+2: a new `runPhase3c` function behind its own `?phase=3c` query param, re-fetching its own small set of inputs (DTB3, near-term axes, `macro_regime_history`, `market_conditions_scores`) rather than sharing `runPhase3`'s closures across the split. Bootstrap draws for this endpoint are 2,000, not 10,000 — still a real stationary block bootstrap (same mean-6-month block), just a smaller one, to leave headroom under the same CPU budget once 14 pairs × 2 windows (full + 2012-bounded) are run there. Logged as a deliberate, disclosed reduction, not a silent one — item 2c's own report section states the draw count explicitly.
- **JC-13:** the 2004+ extended window needed 5 proxy splices, not the 4 initially scoped (`GC=F`→GLD, `VGTSX`→VXUS, `VEIEX`→VWO, `PCRIX`→PDBC) — confirmed by direct query against `asset_price_history` (not assumed from the native window's own symbol list) that VTIP's own native coverage only starts 2012-10-16, after the 2004 target start, requiring a 5th splice (`VIPSX`→VTIP) for the TIPS bucket. GLD's own native coverage (2004-11-18) leaves an ~11-month gap at the very start of the window, filled by `GC=F` the same way. VTI/TLT need no splice (native coverage predates 2004); USFR's pre-2014-02-04 cash gap is filled by SHY, native-to-native, same precedent the primary window already uses, not a new Yahoo fetch.
- **JC-14:** item 2c's proxy splices are constructed in RETURN space (daily return maps spliced proxy-before/native-after, per `run-backtest`'s own established `splice` convention) and then rebuilt into a synthetic cumulative level series (`level[0]=1`, chained forward) rather than attempting to splice absolute price levels — a mutual fund's own NAV scale has no relationship to its target ETF's share price, so only relative price action (needed by the trend/vol resize rules and by period-return computation) is preserved; the synthetic level series carries no real-world unit and was never intended to.
- **JC-15:** item 2c's L4/L5 lanes on the 2004+ window are NOT a true 2004+ read of the near-term tilt's own value — confirmed by checking `nearterm-signal-backtest`'s own data source (`step3b_nearTermGrowthRealTimeThroughToday`), which has no growth-axis data before 2012-01. `buildRegimeBlendMonthly` already degrades gracefully to structural-only (lambda=0) for any month with no clock entry (existing behavior, not new code written for this), so L4/L5 are mechanically identical to L2/L3 for 2004-01 through 2011-12 on this window. Rather than silently report a diluted "2004+" number for the tilt-dependent pairs, a second, explicitly-labeled `bootstrap2012PlusBoundedForNearTermPairs` series bounds those specific pairs to 2012-01+ — the full-window number is still reported alongside it (not suppressed), with the caveat stated in the endpoint's own JSON `note`/`nearTermCaveat` fields, not just in this log.
- **JC-16:** item 2d's "too thin to bootstrap" guard (the general `p3Bootstrap` function's `n<12` check, built during item 2a/2b) was NOT tightened for item 2d's own shorter sub-period cuts, even though 2022 (exactly 12 months, two block-lengths at mean-block-6) is a genuinely borderline case. Decided to report 2022's CI with an explicit inline caveat (†) rather than either suppressing it or silently trusting it at full confidence — the request was to flag thin periods, not to redefine the general-purpose threshold mid-analysis for one specific cut; 2022 is flagged in the report's own text, not hidden behind a passing `tooThinToBootstrap:false`.
- **JC-17:** item 2e's "fighting months" count (101/145, 69.7%) is reported alongside the context that makes it interpretable rather than as a bare percentage — specifically, that `nearKey` is never `fg_*` anywhere in this window (already established by Phase 3's own tilt-direction-over-time diagnostic, not re-derived here), so the 69.7% figure is a near-mechanical consequence of that fact, not an independent new discovery about override behavior. Also reported the lambda>0-restricted average (+6.51pp, n=43) alongside the all-101-months average (+2.77pp, n=101) since the latter is diluted by months where the override was directionally "fighting" but never actually moved any weight (lambda=0, below the confidence floor) — the lambda>0 figure is the more honest answer to "how big is the effect when it actually fires."

## Growth-half structural finding, logged prominently (Scott, 2026-11-30)

**Live near-term growth composite structurally cannot call falling growth (nominal-dollar thresholds on payrolls/retail sales); missed 2022.** This is not a reconstruction artifact — confirmed against the live thresholds in `lib/simulatorKeys.js` (see Phase 2 item-2c above for the full per-input, per-month evidence). It directly affects this spec's own L4/L5 lanes (the near-term tilt layer): any period the backtest replays through 2022 will show the near-term signal failing to call falling growth, for the same structural reason, not a bug in this backtest's replay of it.

Candidate fixes (G1 real-terms/trend-relative thresholds, G2 adding an ISM-headline New Orders proxy, B persistence) are pre-registered in `nearterm-inflation-signal-validation.md`'s new Phase 2c — not built or run here. This spec (`regime-portfolio-backtest`) measures the live composite AS IT IS; any growth-composite fix is a separate, later decision for Scott, same relationship as the inflation-composite work (Phase 7f) had to this spec.
