# Scenario War-Game — Decisions Log

Tracks every **D-n** decision from `scenario-wargame.md` §5, plus judgment calls made while building. Newest entries at the bottom of each section.

## D-n decisions

| # | Decision | Status | Resolution |
|---|---|---|---|
| D-1 | New `/war-game` page, or a tab inside `/simulator`? | Open | — |
| D-2 | Regime label: sheet rule or production structural classifier? | Open | Phase 0 disagreement list produced — see "Phase 0 findings" below. Important caveat: a literal run of the production classifier isn't possible from the engine's own outputs (see JC-1) — the numbers below are a reasoned proxy, not the real function. |
| D-3 | Dead band on the inflation axis? | Open | Depends on D-2 |
| D-4 | Who can edit preset probabilities and shocks? | Open | — |
| D-5 | Which portfolios get the impact panel? | Open | — |
| D-6 | Cash/USFR bill-stress treatment | Open | — |
| D-7 | How to handle overlapping events in the probability-weighted view | Open | — |
| D-8 | Baseline staleness rule | Open | — |

## Phase 0 findings (2026-11-25)

### 1. Baseline mapping

All 16 previously-confirmed `macro_indicators.name` mappings are still live and correct (values have drifted slightly from the 2026-11-21 fixture snapshot — e.g. `10Y Treasury Yield` 5.04 → 4.92, `HY Credit Spread (OAS)` 3.52 → 3.76 — that's just the market moving, not a mapping problem).

The 4 "still to locate" items, resolved:

| Engine key | Resolution | Live value | Notes |
|---|---|---|---|
| `umich_1y_exp` | `macro_indicators.name = 'Consumer Inflation Expectations'`. Read `current_value` directly (it already equals the UMich 1yr reading, not the NY Fed one) or `metadata.umich_1yr` explicitly. | 4.7 | Confirmed by code: `get-regime-analysis`'s `getMetaNum` reads this row's `metadata.umich_1yr` by name already. `data_as_of` must come from `metadata.umich_date`, not `metadata.data_as_of` (see JC-3). |
| `deficit_pct_gdp` | **Not in `macro_indicators`.** Lives in `big_cycle_metrics`, `key = 'deficit_pct_gdp'`, `value_numeric` column (FRED `FYFSGDA188S`). | 6.5525... (displayed "6.6%") | Different table, different column names (`value_numeric`/`last_updated`, not `current_value`/`metadata.data_as_of`) — the Phase 1 baseline loader needs a special case for this one key, not a uniform `macro_indicators` query. |
| 30Y Treasury yield | `macro_indicators.name = '30Y Treasury Yield'`. Exists and live. | 5.292 | No `data_as_of` of any kind on this row (metadata only has `zscore`/`change3m_pct`) — staleness for this one has to fall back to `last_fetched_at`. |
| Nominal fed funds | **No direct series.** Must derive — but not the way the sheet did. See JC-2: the sheet's `real_ff + core_pce ≈ 3.05` is inconsistent with how this codebase actually computes `real_ff` (`FEDFUNDS − CPI YoY`, not `− core PCE` — confirmed in `fetch-macro-data/index.ts:340`). The self-consistent derivation is `real_ff + cpi_yoy ≈ 3.88`. Appendix A's formulas don't appear to consume a nominal-ff baseline directly (only `real_ff` and `ff_bp` shocks appear in A.3), so this may only matter for Phase 5's endogenous Fed model — but the two candidate numbers are far enough apart (3.05 vs 3.88) that Scott should pick one, not have Phase 1 silently inherit the sheet's figure. |

### 2. Regime references

`macro_regime_history.gdp_3y_avg` (latest, period 2026-07-01) = **2.24** — matches the fixture, still a good reference.

`macro_regime_history.cpi_3y_avg` (same row) = **3.32**, **not 3.95** as the fixture's `infl_ref_cpi3y` assumes. 3.95 is actually today's live `CPI (YoY)` reading itself, not a 3-year-average anything. See JC-5/JC-6 — this is likely the direct cause of the "baseline inflation-regime margin is 0.00" knife-edge gap Phase 1's known-gaps list already calls out: using 3.95 as both the current CPI reading and the reference makes the base case's margin exactly 0 by construction. Using the real live 3.32 instead gives a base-case margin of +0.63pp — not knife-edge at all.

Also worth flagging: despite the column names, `gdp_3y_avg`/`cpi_3y_avg` no longer hold literal 3-year averages in the live schema — `fetch-macro-data/index.ts:2972-2975` repurposed them to hold the **slow line of a fast/slow momentum crossover** (`GDP Growth (4Q Avg)`, `CPI Growth (9M Avg)`), explicitly commented as such. The numeric values Scott's sheet used (2.24 for growth) happen to still line up, but the semantic meaning has quietly changed underneath the column name.

### 3. Production structural classifier

`structural_key` is written nightly by `fetch-macro-data/index.ts` (`updateCurrentRegimeHistory`, ~line 2968) and recomputed live (bypassing that nightly cache) by `get-regime-analysis/index.ts`'s `detectRegimeKeyLive`, both kept in sync by hand. Its real inputs are:

- **Growth axis:** `GDP Growth (2Q Avg)` (fast) minus `GDP Growth (4Q Avg)` (slow) — a momentum crossover of the growth rate itself, **not** GDP YoY level vs. a 3-year average.
- **Inflation axis:** `CPI Growth (3M Avg)` (fast) minus `CPI Growth (9M Avg)` (slow) — same idea, **not** CPI YoY vs. a 3-year average.
- **Dead bands:** `GROWTH_MIN_GAP = 0.80`pp, `CPI_MIN_GAP = 1.00`pp (confirmed in code, both spec guesses were exactly right).
- **Hysteresis:** when `|gap| < dead band` on either axis, that axis returns a `Persistence` state (not up/down) — and if **either** axis is in Persistence, `structuralKey` is `null`, meaning "carry the last confirmed regime forward," not "force a quadrant." There's a separate fallback (`detectRegimeKeyRaw`) that names a "last confirmed" anchor in that case, using *yet another* pair of series (raw GDP YoY vs. a floor on potential GDP, CPI YoY vs. the 10Y breakeven) — three different regime-detection mechanisms live in this codebase, not one.
- **Labor veto:** a 2-of-3 majority of `payrolls_3m < 0`, `unemployment trend > 0.1`, `jobless claims trend > 0` can veto an otherwise-"growing" read, on the growth leg only.

**This matters a lot for D-2:** the production classifier's real inputs (fast/slow moving averages of the growth *rate*) are not series the war-game engine computes at all — the engine only produces `gdp_yoy`/`cpi_yoy` *levels* per Appendix A. A literal "run the production function against the golden fixture" isn't possible without first building GDP-2Q/4Q-avg and CPI-3M/9M-avg paths the engine doesn't have (see JC-1).

**Disagreement list (proxy, not the literal function — see JC-1):** applying the production rule's actual mechanics (dead bands, persistence-returns-null, labor veto) to the engine's own `gdp_yoy`/`cpi_yoy` margins against the *corrected* live references (growth ref 2.24, infl ref 3.32 per §2 above), across all 12 scenarios × 3 horizons (36 cells):

- **33 of 36 cells** land inside the dead band on at least one axis → the production-style rule reports **no confirmed signal** ("hold the current regime") where the sheet rule always forces one of the four quadrant labels. This is the headline finding: most of these scenarios' shocks simply aren't large enough to clear 0.80pp/1.00pp dead bands within 3–12 months, so a production-classifier-driven War Game page would show "no regime change" for the large majority of scenario/horizon combinations.
- Only **3 cells have a confirmed production-style signal** matching the sheet exactly: `oil_120` at +6mo and +12mo, `tariff_10pp` at +12mo (all `fg_ri`, same as the sheet).
- Where a "leaning" quadrant can still be read off a Persistent axis's near side (the same nearSide logic the production code itself uses for display), 5 cells land on a genuinely **different quadrant word** than the sheet: `fed_hike_q1` (all 3 horizons: sheet says `fg_fi`, leaning says `fg_ri`), `affordability_deal` +12mo (sheet `rg_fi`, leaning `rg_ri`), `shutdown_4_6wk` +6mo and +12mo (sheet `fg_fi`, leaning `fg_ri`). These are driven by the corrected inflation reference (3.32 vs. the sheet's 3.95) pulling the inflation read toward "rising" in cases where the sheet's higher reference read it as "falling."
- Full per-scenario/horizon table (sheet label vs. production: confirmed-or-null, and the leaning label a Persistent axis's near side would still display):

  | Scenario | +3mo sheet / prod | +6mo sheet / prod | +12mo sheet / prod |
  |---|---|---|---|
  | base | fg_ri / ∅(fg_ri) | fg_ri / ∅(fg_ri) | fg_ri / ∅(fg_ri) |
  | weak_refunding | fg_ri / ∅(fg_ri) | fg_ri / ∅(fg_ri) | fg_ri / ∅(fg_ri) |
  | oil_120 | fg_ri / ∅(fg_ri) | fg_ri / **fg_ri** | fg_ri / **fg_ri** |
  | fed_hike_q1 | fg_fi / ∅(fg_ri) | fg_fi / ∅(fg_ri) | fg_fi / ∅(fg_ri) |
  | tariff_10pp | fg_ri / ∅(fg_ri) | fg_ri / ∅(fg_ri) | fg_ri / **fg_ri** |
  | recession_9pct_deficit | fg_ri / ∅(fg_ri) | fg_ri / ∅(fg_ri) | fg_fi / ∅(fg_fi) |
  | dollar_slide | fg_ri / ∅(fg_ri) | fg_ri / ∅(fg_ri) | fg_ri / ∅(fg_ri) |
  | debt_ceiling_2027 | fg_ri / ∅(fg_ri) | fg_ri / ∅(fg_ri) | fg_ri / ∅(fg_ri) |
  | affordability_deal | fg_ri / ∅(fg_ri) | fg_ri / ∅(fg_ri) | rg_fi / ∅(rg_ri) |
  | veto_gridlock_tariffs | fg_ri / ∅(fg_ri) | fg_ri / ∅(fg_ri) | fg_ri / ∅(fg_ri) |
  | shutdown_4_6wk | fg_ri / ∅(fg_ri) | fg_fi / ∅(fg_ri) | fg_fi / ∅(fg_ri) |
  | iran_wind_down | fg_ri / ∅(fg_ri) | fg_fi / ∅(fg_fi) | rg_fi / ∅(rg_fi) |

  `∅(x)` = production reports no confirmed signal (Persistence on ≥1 axis); `x` in parentheses is the leaning/near-side label it would still display. **Bold** = a confirmed production signal, matching the sheet in all 3 cases where one exists. Computed by a short script against the golden fixture (methodology in JC-1); not committed as repo code per Phase 0's "no code changes beyond fixtures and docs," but fully reproducible from the formulas documented above plus the corrected references in §2.

### 4. Portfolio mapping

`holdingsToWeights` (`lib/simulatorKeys.js:557`) groups each holding's `current_value` by `resolveSimulatorKey(holding)` = `holding.simulator_key` override ?? `ASSET_TYPE_DEFAULT[holding.asset_type]`, then converts to integer percentages via largest-remainder rounding. Confirmed working as Phase 4 assumes.

Today there is only **one** bond simulator key, `nb` — no existing `long_treasuries`/`intermediate_treasuries` split. Phase 4's planned duration-weighted `nb` split is new work, not something already there.

Bond Lens **does** expose holding-level duration: `bond_instrument_meta.effective_duration` (keyed by `holding_id`, with `duration_as_of` for staleness and `bond_type` including `'treasury_nominal'`). Confirmed live: 34 holdings classified, 13 with `effective_duration` populated and `in_scope = true`. Phase 4 can join on this for duration-weighting and fall back to the configured long-duration ticker list for anything not covered.

## Judgment calls

- **JC-1 (proxy classifier methodology).** Logged above: the production structural classifier can't literally run against the engine's `gdp_yoy`/`cpi_yoy` outputs (different underlying series — fast/slow moving averages of the growth *rate*, not YoY levels vs. a long-run reference). The Phase 0 disagreement list instead applies the production rule's dead-band/persistence/labor-veto *mechanics* to the engine's own margins, against the corrected live references. Flagged clearly as a proxy, not a literal run, in both places it's reported. If Scott wants a true apples-to-apples comparison, the engine would need to additionally model GDP-2Q/4Q-avg and CPI-3M/9M-avg paths — a real scope addition, not done here.
- **JC-2 (nominal fed funds derivation).** The sheet's `nominal_ff ≈ real_ff + core_pce` (≈3.05) doesn't match how `real_ff` is actually computed in this codebase (`FEDFUNDS − CPI YoY`, confirmed in `fetch-macro-data/index.ts:340`). The self-consistent derivation is `real_ff + cpi_yoy` (≈3.88). Not changed anywhere — flagged for Scott to pick, since Appendix A doesn't currently consume this baseline in any visible formula.
- **JC-3 (`data_as_of` doesn't exist as a uniform field).** Every `macro_indicators` row checked has `metadata.data_as_of = null`. The spec's Phase 1 baseline-loader contract (`{ value, data_as_of, stale }`) assumed this field exists uniformly; it doesn't. The real "as of" signal, where present, lives under a per-series metadata key instead (`reference_period` for most FRED-sourced series, `umich_date`/`nyfed_date` for Consumer Inflation Expectations) — and several rows (e.g. `Housing Starts`) have no metadata at all. `last_fetched_at` (a top-level column) tells you when RatioBo's nightly job last ran, which is almost always "yesterday" regardless of how stale the underlying economic data is (e.g. GDP's `reference_period` was 2026-07-01 while `last_fetched_at` was 2026-11-25) — using it alone for D-8 staleness would under-flag badly. Phase 1's baseline loader will need a per-series lookup table for which metadata key (if any) holds the real as-of date, not one uniform path.
- **JC-4 (`deficit_pct_gdp` schema).** Lives in `big_cycle_metrics`, not `macro_indicators`, with different column names entirely. Noted in the mapping table above; the Phase 1 loader needs a special case.
- **JC-5 / JC-6 (regime reference semantics).** See §2 above — `cpi_3y_avg`'s live value (3.32) doesn't match the fixture's assumed 3.95, and neither `gdp_3y_avg` nor `cpi_3y_avg` are literal 3-year averages anymore (they're the slow line of a fast/slow crossover, repurposed under the old column name). Flagged for Scott; not changed, since Phase 0 makes no behavior changes.

## Phase 1 findings (2026-11-25)

Implemented `lib/scenarioEngine.js` and `lib/data/scenarios.js` per spec §4 Phase 1. Golden parity passes exactly (12 scenarios × 3 horizons × every metric/derived/regime/asset/gate, within 1e-9). Full suite: 920 tests passing (903 pre-existing + 17 new), `npx vitest run`.

- **JC-7 (test file location: `tests/`, not `lib/__tests__/`).** The spec names `lib/__tests__/scenarioEngine.test.js`, but `vitest.config.mjs`'s `include` is `tests/**/*.test.{js,ts}` only — it does not pick up `lib/__tests__/`. Confirmed this is a pre-existing gap, not something introduced here: `lib/__tests__/riskParity.test.js` already sits there, unexecuted by `npm test`/`npx vitest run` (verified: it does not appear in a verbose run's output). Rather than add a second silently-orphaned test file, the new tests live at `tests/scenarioEngine.test.js`, matching where all 58 (now 59) real, currently-running test files actually live. Did not touch `vitest.config.mjs` to also include `lib/__tests__/` — that would change test discovery for every existing test, including the already-orphaned `riskParity.test.js`, which is outside this task's scope. Flagging for Scott: worth a deliberate cleanup pass at some point (either delete the dead `lib/__tests__/` convention or fix the config to include it), independent of this spec.
- **JC-8 (derived baselines can come from `baselines` or `params.derived_baselines`).** `unemployment`/`payrolls_3m`/`output_gap`/`real_ff` are themselves live `macro_indicators` series (Phase 0's confirmed-16 mapping), not sheet-only constants — so the engine prefers `baselines.<key>` when a caller supplies it (as `lib/data/scenarios.js` does, since it loads all of these from the same table) and falls back to `params.derived_baselines.<key>` only when absent. The golden-parity test deliberately omits these 4 keys from its `baselines` map so the fallback path is what gets exercised against the fixture.
- **JC-9 (nominal fed funds: both candidates exposed, no default picked).** Per the coordinator's explicit instruction, `loadBaselines()` returns `nominal_fed_funds: { sheet_style, self_consistent, todo }` rather than a single value — `sheet_style` (~3.05, matching the prototype's `real_ff + core_pce`) and `self_consistent` (~3.88, matching how `real_ff` is actually computed elsewhere in this codebase, `real_ff + cpi_yoy`). `scenarioEngine.js` never reads `nominal_fed_funds` at all in sheet-parity mode — Appendix A's formulas don't consume it. Left as an open TODO referencing JC-2 rather than silently defaulting to one.
- **JC-10 (baseline staleness: placeholder threshold, not D-8's rule).** D-8 ("baseline staleness rule") is still open. `lib/data/scenarios.js` implements a simple placeholder (`stale` = true if the as-of date can't be resolved at all, or is more than 45 days old) rather than D-8's proposed "cadence + 50%" rule, since no per-series cadence table exists yet to compute that against. Clearly commented as a placeholder pending D-8 in the source; revisit once Scott decides D-8.
- **Known model gaps** (per spec §4 Phase 1 item 4) are documented verbatim in `scenarioEngine.js`'s header comment: Fed reaction not fed back (mis-signs gold in recession, long Treasuries in Fed-hike — Phase 5); baseline inflation-regime margin is knife-edge in the fixture (D-2/D-3; sheet-parity mode intentionally still uses the fixture's 3.95, not Phase 0's corrected live 3.32); cash/USFR haircut is crude (D-6, Phase 5).
