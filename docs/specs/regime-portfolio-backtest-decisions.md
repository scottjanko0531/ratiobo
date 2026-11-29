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

## Judgment calls

- **JC-1 (this spec's own numbering, pre-registered before computing anything live-faithful was needed):** the regime-phase3-weights=true path (`getWeightSet`/`resolveWeightsFor`/`applyNbInterimTreatment`) is NOT exercised by this phase's live-parity check — all three real portfolios have `regime_phase3_weights=false` today, so there is no live state to parity-check that path against. It's already covered independently by `tests/shadowLanes.test.ts`. Logged so this isn't mistaken for an oversight later.
- **JC-2:** the return-engine check's resize-overlay lane deliberately does NOT reproduce `all-weather-alpha-backtest`'s published number (see above) — kept as a genuine, diagnosed discrepancy rather than silently matched by copying that function's bug. If Scott wants byte-parity with the existing (buggy) tool specifically, that's a one-line revert (drop the `sumVol += v; countVol++;` accumulation) — not done here, since matching a known bug isn't what "live-faithful" means.
