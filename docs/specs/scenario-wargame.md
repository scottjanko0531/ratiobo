# RatioBo — Scenario War-Game Engine

**Status:** v0.1 draft (Nov 25, 2026). Not started. Phases 0–4 are ready to build; Phases 5–8 are scoped and may be refined after Phase 4 review.
**Owner:** Scott
**Builder:** Claude Code
**Suggested location in repo:** `docs/specs/scenario-wargame.md`
**Decisions log:** create `docs/specs/scenario-wargame-decisions.md`. Log every decision marked **D-n** below there, plus any judgment call made while building.
**Attached fixtures (commit these with the spec):**
- `tests/fixtures/scenario-params-phase0.json` holds every parameter from the prototype sheet: shocks, scenarios, sensitivities, lags, thresholds, regime references and asset-model constants.
- `tests/fixtures/scenario-golden-phase0.json` holds the expected outputs for all 12 scenarios at +3/+6/+12 months, computed from the params with the fixture baselines. It is the parity target for Phase 1.

---

## 0. Why this exists

Scott built and tested a scenario war-game in a spreadsheet: the "Scenarios" tab of *Growth & Inflation Drivers — Leading & Lagging Indicators*. You pick an event (debt-ceiling standoff, oil shock, Fed hike, and so on) and the sheet does the following:

1. Applies the event's shocks to ten macro inputs, starting on a specific date.
2. Propagates them to 14 macro metrics using a sensitivity and lag matrix, then computes 6 derived metrics: unemployment, payrolls, output gap, real fed funds, Taylor-rule pressure, and the second-round GDP effect.
3. Flags threshold crossings, including RatioBo's 20.5% interest/revenue gate.
4. Classifies the Dalio regime at each horizon.
5. Projects total returns for the All Weather asset classes.
6. Carries a subjective 12-month probability and an expected-timing bucket for each event.

This spec moves that into RatioBo. The first goal is parity with the sheet. After that, the spec adds what the sheet can't do well:

- live baselines;
- per-portfolio impact;
- the Fed reaction feeding back into the paths;
- longer horizons;
- probability-weighted views;
- historical calibration.

### What already exists (don't duplicate it)

| Existing piece | Where | Relationship to this spec |
|---|---|---|
| Regime Simulator (quadrant returns, risk parity, leverage) | `app/simulator/page.jsx`, `components/RegimeSimulator.jsx` | It answers "given a regime, what allocation?" The war-game answers "given an event, what happens to macro, the regime and returns?" Different questions. Link the two pages; don't merge them (D-1). |
| Simulator asset keys (`eq, intl, em, nb, tip, com, gld, cash`, alts) and `holdingsToWeights`, `resolveSimulatorKey` | `lib/simulatorKeys.js` | Use these keys for portfolio impact (Phase 4). |
| `REGIME_RETURNS` (annual return per regime) | `lib/simulatorKeys.js` | Not used by the war-game. Its asset returns come from the shock model. Show `REGIME_RETURNS` alongside only as a cross-check (Phase 4). |
| Structural regime classifier (produces `structural_key`, currently `fg_ri`) | `macro_regime_history`, `dalio_regime_analysis`, `detectRegimeKey` and friends | The sheet uses a simplified rule. Phase 0 identifies the production rule; Phase 3 decides whether to switch (D-2). |
| Event detection (`debt_ceiling_action`, `major_fiscal_package`, …) | `detect-macro-events`, `apply-macro-event`, `big_cycle_events` | Optional Phase 8: detected events *suggest* probability changes, behind a human confirm, the same pattern as `apply-macro-event`. |
| Live macro values | `macro_indicators` (`current_value`, `metadata.data_as_of`) | The source for baselines (Phase 1). |

---

## 1. Goals / non-goals

**Goals**
- A **War Game page** where Scott can:
  - pick a preset or custom scenario;
  - see its probability, timing and start date;
  - see the projected path of 20 metrics with threshold flags, the regime at each horizon, and asset-class returns;
  - see the impact on each of his portfolios.
- A **pure, tested engine** that reproduces the sheet exactly (Phase 1), then extends it: time-stepping, Fed feedback and longer horizons (Phase 5).
- **Scenarios, probabilities and model parameters live in the database**, versioned and editable without a deploy. Probability changes keep an audit trail.
- **Honest labeling:** every output says it is a scenario, not a forecast, and shows the model version and baseline as-of date.

**Non-goals**
- Not a forecasting model, and not a trading signal. **Nothing in this spec changes portfolio targets, tilts or trades**, including `update-regime-portfolio-targets` and the shadow targets.
- No new external data sources. Baselines come only from tables RatioBo already fills.
- No statistical re-estimation of the sensitivities. Phase 7 *reports* calibration results; changing the sensitivities is Scott's call, and estimating them properly is a separate future spec.

---

## 2. Standing rules

1. **Display and decision support only.** No writes to portfolio targets, holdings, transactions or regime tables from any war-game code path.
2. **Parity first.** Phase 1 must match `scenario-golden-phase0.json` to within 1e-9 before any engine changes. Later engine changes must keep a "sheet-parity mode" that still passes the golden test.
3. **No hard-coded model numbers in components.** Sensitivities, lags, thresholds, asset constants and regime references come from the active `scenario_model_versions` row. Changing them creates a new version; old versions are never edited in place.
4. **Live baselines, visible staleness.** Baselines come from `macro_indicators`, with `data_as_of` shown. If a baseline is older than its series' normal cadence, flag it in the UI. Fixture baselines are used only in tests.
5. **Probabilities are Scott's subjective inputs.** They are never changed automatically. Every change writes a row to `scenario_probability_history` (who, when, old → new, note).
6. **RLS per `CLAUDE.md`.** Every new table enables RLS with a `_read` policy in the same migration. Run `scripts/check-rls.sql` after each migration.
7. **Tests.** Vitest for the engine; all existing tests stay green. Report the test count at each phase.
8. **Stop for review at the end of every phase.** Post a short report of what was built, the test results, screenshots for UI phases, and the open decisions. Wait for Scott's go-ahead before starting the next phase.
9. **Decisions log.** Record every **D-n** and every judgment call in `scenario-wargame-decisions.md`.

---

## 3. Architecture

```
macro_indicators ─┐
macro_regime_history (3y refs) ─┤
scenario_model_versions (active) ─┼──► lib/scenarioEngine.js  (pure, deterministic, client-side)
scenarios (+ probabilities) ─┘            │
                                          ├──► /war-game page (projection table, regime row, asset returns)
holdings_valued + simulatorKeys ──────────┴──► portfolio impact panel
```

- **Engine:** `lib/scenarioEngine.js`. Pure functions, no I/O, plain JS so the Next app (and later an edge function, if needed) can import it. Signature:
  `runScenario({ params, baselines, scenario, options }) → { horizons, metrics, derived, flags, regime, assets, gates }`.
  `options` includes `mode: "sheet_parity" | "time_stepped"` (Phase 5), `fedFeedback` and `horizons`.
- **Why client-side:** it's a few hundred multiplications, so switching scenarios or editing a shock re-renders instantly. Nothing needs to be stored per run.
- **Data access:** `lib/data/scenarios.js`. It loads the active model version, the scenarios visible to the user, the baselines (mapped from `macro_indicators` by name, see Phase 0) and the regime references.

---

## 4. Phases

### Phase 0 — Baseline and inventory (no behavior changes)

1. **Baseline mapping.** For each of the 18 baselines (14 metrics plus 4 derived bases), find the `macro_indicators.name` and log the mapping. Names already confirmed live on 2026-11-20:

   | Engine key | `macro_indicators` name |
   |---|---|
   | `gdp_yoy` | Real GDP Growth |
   | `ism_mfg` | ISM Manufacturing PMI |
   | `housing_starts` | Housing Starts |
   | `mortgage_30y` | 30Y Mortgage Rate |
   | `y10` | 10Y Treasury Yield |
   | `hy_oas` | HY Credit Spread (OAS) |
   | `cpi_yoy` | CPI (YoY) |
   | `core_pce_yoy` | Core PCE (YoY) |
   | `ppi_yoy` | PPI (YoY) |
   | `breakeven_10y` | 10Y Breakeven Inflation |
   | `umich_sentiment` | UMich Consumer Sentiment |
   | `interest_pct_revenue` | Interest Expense % of Federal Revenue |
   | `unemployment` | Unemployment Rate |
   | `payrolls_3m` | Payrolls (3M Avg) |
   | `output_gap` | Output Gap |
   | `real_ff` | Real Fed Funds Rate |

   **Still to locate:**
   - `umich_1y_exp` (the sheet used 4.7%);
   - `deficit_pct_gdp` (6.6%; possibly in the Big Cycle tables rather than `macro_indicators`);
   - the 30Y Treasury yield (5.303), used for long-Treasury carry in place of the sheet's hard-coded 5.3;
   - the nominal fed funds level (the sheet derives it as real fed funds + core PCE ≈ 3.05).

   If a series doesn't exist, log it and propose a fallback. Don't add a data source.

2. **Regime references.** Confirm that `macro_regime_history.gdp_3y_avg` / `cpi_3y_avg` (latest: 2.24 / 3.95) are the right live references.

3. **Production structural classifier.** Find the code that writes `structural_key`. Document its exact rule:
   - its inputs;
   - its dead bands (e.g. `GROWTH_MIN_GAP` 0.80, `CPI_MIN_GAP` 1.00, `POTENTIAL_FLOOR_FRACTION`);
   - any hysteresis.

   Then run both rules on the golden-fixture paths for all 12 scenarios and list every horizon where the production rule and the sheet rule (§A.4) disagree. This is the input for D-2.

4. **Portfolio mapping.** Confirm how a portfolio's holdings become simulator-key weights (`holdingsToWeights`, `resolveSimulatorKey`). Confirm whether Bond Lens exposes a holding-level duration that Phase 4 can use for `nb`.

5. **Snapshot.** Save the live baselines and the current structural key to `tests/fixtures/scenario-baselines-<date>.json`.

**Acceptance:** mapping table complete, with gaps and proposed fallbacks; classifier rule documented, with the disagreement list; portfolio mapping confirmed. No code changes beyond fixtures and docs.

---

### Phase 1 — Engine core with sheet parity

1. Implement `lib/scenarioEngine.js` exactly as specified in **Appendix A** (sheet-parity mode).
2. Implement `lib/data/scenarios.js` baseline loading, using the Phase 0 mapping. Return `{ value, data_as_of, stale }` per baseline.
3. **Tests (`lib/__tests__/scenarioEngine.test.js`):**
   - **Golden parity.** For all 12 scenarios × 3 horizons, every metric, derived value, regime key, gate and asset return matches `scenario-golden-phase0.json` within 1e-9, using the params fixture and fixture baselines.
   - **Gating.** Nothing moves before `start_month`. At `start_month`, zero-lag effects are fully on.
   - **Linearity.** Doubling the shocks doubles every metric's deviation from baseline. The Taylor row is the exception because it rounds; test it with a tolerance.
   - **Override.** `start_month_override` beats the bucket default.
4. **Known model gaps from the prototype.** Keep them in parity mode, but list them in the code header comment:
   - the Fed's implied reaction isn't fed back into the paths, which mis-signs gold in the recession scenario and long Treasuries in the Fed-hike scenario (fixed in Phase 5);
   - the baseline inflation-regime margin is 0.00, so the regime call is knife-edge (D-2 / D-3);
   - the cash/USFR bill-stress treatment is a crude haircut (D-6).

**Acceptance:** golden test passes; engine has no I/O; existing test count unchanged plus the new tests.

---

### Phase 2 — Data model and seed

Migration (one file), all tables with RLS plus `_read` policies:

```sql
-- versioned model parameters (sensitivities, lags, thresholds, asset constants, regime refs)
create table scenario_model_versions (
  id uuid primary key default gen_random_uuid(),
  version text unique not null,            -- e.g. 'phase0-sheet-2026-11-21'
  params jsonb not null,                   -- shape = scenario-params-phase0.json minus .scenarios
  notes text,
  is_active boolean not null default false,
  created_at timestamptz not null default now()
);
create unique index on scenario_model_versions (is_active) where is_active;

-- scenario library: presets (owner_id null) + user custom scenarios
create table scenarios (
  id uuid primary key default gen_random_uuid(),
  key text unique not null,
  name text not null,
  description text,
  shocks jsonb not null,                   -- {y10_bp, oil_pct, ff_bp, tariff_pp, dxy_pct, spx_pct,
                                           --  deficit_pp_gdp, hy_bp, demand_pp_gdp, bill_stress_bp}
  probability_12m numeric check (probability_12m between 0 and 1),
  timing_bucket text check (timing_bucket in ('1-3','3-6','6-12','13+')),
  start_month_override int check (start_month_override >= 0),
  exclusive_group text,                    -- Phase 6: overlapping events (e.g. 'tariffs')
  is_preset boolean not null default false,
  owner_id uuid references auth.users,     -- null for presets
  sort_order int,
  is_archived boolean not null default false,
  updated_at timestamptz not null default now(),
  updated_by uuid
);

-- audit trail for subjective probabilities (also the raw material for a future Brier-score review)
create table scenario_probability_history (
  id bigint generated always as identity primary key,
  scenario_id uuid not null references scenarios on delete cascade,
  old_probability numeric, new_probability numeric,
  old_timing_bucket text, new_timing_bucket text,
  note text,
  changed_by uuid, changed_at timestamptz not null default now()
);
```

- **Read policies:**
  - `scenario_model_versions`: any authenticated user.
  - `scenarios`: `is_preset OR owner_id = auth.uid()`.
  - `scenario_probability_history`: rows for scenarios the user can read.
- **Writes** go through a new edge function, `upsert-scenario` (service role):
  - It validates the shock keys and ranges.
  - It writes the history row whenever probability or timing changes.
  - Only an admin can edit presets (D-4); anyone can edit their own custom scenarios.
  - Archiving replaces deleting.
- **Seed:**
  - one model version, `phase0-sheet-2026-11-21`, marked active, from the params fixture;
  - the 12 preset scenarios from the fixture, each with its probability and timing bucket;
  - a "Custom" template, handled in the UI as "New scenario" rather than seeded as a row.
- **Seed `exclusive_group`:** `tariffs` for `tariff_10pp` and `veto_gridlock_tariffs`. Leave the rest null; Scott reviews these in Phase 6.

**Acceptance:** migration applied; `check-rls.sql` clean; seed counts correct; `upsert-scenario` tested for preset protection, validation and history writes.

---

### Phase 3 — War Game page

New route `/war-game` (name: D-1), added to `Nav.jsx`, with links to and from `/simulator` and `/macro`. Use the existing `Shell` and design tokens.

**Header strip**
- scenario picker (presets, then the user's custom scenarios);
- probability (12 months), timing bucket and computed start date;
- model version and the oldest baseline `data_as_of`;
- the badge "Scenario — not a forecast".

**Shock panel**
- the ten shock values, read-only for presets and editable for custom scenarios;
- start month (editable as an override);
- "Save as custom scenario", which copies a preset into an editable custom scenario.

**Projection table**
- rows: the 14 metrics, then the 6 derived values;
- columns: Baseline · +3 mo · +6 mo · +12 mo, with calendar month labels as in the sheet, e.g. "+3 mo (Feb 2027)" · Change @12m · Threshold · Flag;
- a "Shock in effect?" Yes/No row above the table;
- flag logic per Appendix A.3, with flags highlighted;
- metric names link to their existing `macro_indicators` card or drawer where one exists.

**Regime rows**
- growth margin and inflation margin, each against its reference (show the numbers, because a near-zero margin is knife-edge);
- the regime label at each horizon;
- the assets that regime favors;
- the production structural key for today, for comparison.
- **D-2:** which rule drives the label, decided after Phase 0's disagreement list.

**Asset returns**
- the seven asset rows from Appendix A.5, plus a best/worst row;
- each row has a tooltip showing its formula, drawn from the model constants.

**Probability editing** (admin only for presets): an inline edit that requires a note and calls `upsert-scenario`. A small "history" popover lists past changes.

**Acceptance:** for every preset, the page shows the same numbers as the Phase 1 engine. Screenshot check against the prototype sheet for the debt-ceiling, recession and Fed-hike scenarios. Custom-scenario create/edit/archive works. Non-admins can't edit presets.

---

### Phase 4 — Portfolio impact

For each of the user's portfolios (start with the All Weather and regime-driven ones; D-5), add a panel showing:

1. **Weights.** Current weights by simulator key, via `holdingsToWeights`.

2. **Mapping engine assets to simulator keys:**

   | Simulator key | Engine asset |
   |---|---|
   | `eq` | `us_equities` |
   | `intl` | `us_equities` × 0.9 − 0.5 × dollar shock (gated) |
   | `em` | `us_equities` × 1.2 − 0.8 × dollar shock (gated) |
   | `nb` | Duration-weighted. Use the holding-level duration from Bond Lens when available. Otherwise use `intermediate_treasuries`, and use `long_treasuries` for tickers in a configurable long-duration list (TLT, EDV, ZROZ, VGLT, …). |
   | `tip` | `tips` |
   | `com` | `commodities` |
   | `gld` | `gold` |
   | `cash` | `cash_frn`. For T-bill/FRN funds (USFR, TFLO, SGOV, BIL), apply the bill-stress treatment; for money-market sweep cash, skip the haircut (D-6). |

   Put the `intl`/`em` betas and the long-duration ticker list into the model params (new version `phase4-…`), not into code.

3. **Alternative assets.** `alt_*` buckets are **not modeled**. Show them as "not modeled: X% of portfolio" and leave them out of the return math. Don't silently treat them as zero return.

4. **Output per portfolio:**
   - scenario return at each horizon;
   - the difference versus the base case;
   - each simulator key's contribution;
   - the biggest single drag.

5. **Cross-check column:** what `REGIME_RETURNS` implies for the regime the engine assigns at each horizon (annual figure, pro-rated). Label it "regime-table view" so the two approaches can be compared side by side.

6. **No action buttons.** No "rebalance" links, and nothing that writes.

**Acceptance:**
- An All Weather portfolio check: at about 81% USFR / 18% VTIP, the debt-ceiling scenario shows the bill-stress drag inside the 6-month window after the start date, and none before it.
- Every portfolio's "not modeled" share is correct.
- Contributions add up to the total.

---

### Phase 5 — Time-stepped engine, Fed feedback, longer horizons

1. **Time-stepped mode.** Compute a monthly path from month 0 to 24. Shocks may vary over time. Each shock change at month *s* contributes `Δshock × sensitivity × min(1, (t−s)/lag)` from *s* onward (zero lag: a step at *s*). With constant shocks from `start_month`, this must reproduce sheet-parity mode exactly at months 3, 6 and 12 (regression test).
2. **Endogenous Fed (toggle, default on in time-stepped mode).** Each month:
   - target `Δff* = 1.5·Δcore_pce + 0.5·Δoutput_gap` (relative to baseline);
   - smoothing `Δff_t = ρ·Δff_{t−1} + (1−ρ)·Δff*`, with ρ = 0.85 monthly (params);
   - moves rounded to 25bp at FOMC months (params list of 2027 FOMC dates).

   The resulting `ff_bp` path feeds back through the existing `ff_bp` sensitivities and lags, including into the 10Y. Show the Fed path as its own row. The prototype's "Taylor extra" and "2nd-round GDP" rows go away in this mode.
3. **Horizons** +18 and +24 months, plus a small monthly line chart for any metric the user selects (use the repo's existing chart component).
4. **Fiscal-dominance flag.** In any month where all three of these hold, show a "fiscal-dominance squeeze" banner:
   - the endogenous Fed path is easing;
   - the 10Y deviation is above 0;
   - interest/revenue is at or above its gate.
5. **Bill-stress fix.** Replace the fixed haircut with a time path: bill stress builds over the 2 months before the start date, peaks at the start date, and normalizes over 2 months after resolution. Resolution month goes in the params (default start + 2). This is D-6.

**Acceptance:**
- the parity regression passes;
- with Fed feedback on, the recession scenario's gold return at 12 months turns positive and the Fed-hike scenario shows easing pressure reversing part of the 10Y rise (the sign checks noted in the session);
- monthly chart renders.

---

### Phase 6 — Probability-weighted view and uncertainty bands

1. **Expected path.** `base + Σ pᵢ · (pathᵢ − base)` over the active presets. Within an `exclusive_group`, use only the highest-probability member (or normalize, D-7). Label it "probability-weighted, assumes events add linearly".
2. **Monte Carlo** (client-side, N = 2,000, seeded so results are reproducible):
   - each scenario occurs as a Bernoulli draw with its probability;
   - its start month is drawn uniformly within its timing bucket;
   - each sensitivity is scaled by a lognormal factor (σ = 0.35, params);
   - output P10/P50/P90 for the key metrics, the regime frequencies at each horizon, and each portfolio's return.
3. **Tail table.** For each portfolio, the worst-case scenario and the probability-weighted drawdown.

**Acceptance:** results are reproducible under a fixed seed; with all probabilities set to 0, P50 equals the base case.

---

### Phase 7 — Historical replay (calibration report, no auto-tuning)

1. **Episodes.** Encode historical episodes as shock vectors with start months:
   - 2011 debt ceiling;
   - 2013 taper tantrum;
   - 2018 tariffs;
   - 2022 Fed hikes plus oil;
   - the Aug–Oct 2023 term-premium spike;
   - 2023 debt ceiling.
2. **Run.** Run each episode from that date's actual baselines (from history tables where they exist; log any gaps). Compare to the realized change at +3/+6/+12 months.
3. **Pre-registered pass criteria** (write them into the decisions log *before* running):
   - direction correct in at least 70% of metric × horizon cells;
   - magnitude within a factor of 2 in at least 50% of cells with a non-trivial realized move.
4. **Report.** Write `docs/specs/scenario-wargame-phase7-report.md` with a per-sensitivity diagnosis: which cells are consistently too strong, too weak or wrong-signed. **Do not change any sensitivities.** Scott decides on any new model version.

---

### Phase 8 (optional) — Event-linked probability suggestions

- **Mapping:** map `detect-macro-events` event types to scenarios, e.g. `debt_ceiling_action` → `debt_ceiling_2027` and `major_fiscal_package` → `affordability_deal`.
- **Suggestions:** when an event lands, create a *pending* suggestion: scenario, proposed probability or timing change, and the source link.
- **Confirm flow:** Scott confirms or dismisses it on the War Game page, the same pattern as `apply-macro-event`. Only a confirmed suggestion writes to `scenarios` and `scenario_probability_history`.

---

## 5. Decisions for Scott (log answers as D-n)

| # | Decision | Proposed default |
|---|---|---|
| D-1 | New `/war-game` page, or a tab inside `/simulator`? | New page, cross-linked. The questions it answers are different, and the simulator page is already dense. |
| D-2 | Regime label: the sheet's simple rule (GDP vs 3-yr average, CPI vs 3-yr average) or the production structural classifier? | Production classifier, decided after the Phase 0 disagreement list. Keep the sheet rule's margins visible either way. |
| D-3 | Add a dead band to the inflation axis so a 0.00 margin isn't a coin flip? | Inherit whatever the production classifier does (`CPI_MIN_GAP`). If D-2 keeps the sheet rule, use ±0.10pp and hold the prior state inside the band. |
| D-4 | Who can edit preset probabilities and shocks? | Admin only (Scott). Other users can copy a preset into a custom scenario. |
| D-5 | Which portfolios get the impact panel? | All the user's portfolios, with All Weather and regime-driven ones listed first. |
| D-6 | Cash/USFR bill-stress treatment | Phase 3–4: keep the sheet's haircut for T-bill/FRN funds only. Phase 5: replace it with the time path. |
| D-7 | How to handle overlapping events in the probability-weighted view | Exclusive groups, using the highest-probability member. |
| D-8 | Baseline staleness rule | Flag a baseline if it's older than its normal release cadence plus 50%, using whatever cadence metadata already exists. |

---

## Appendix A — Engine math (sheet-parity mode)

Inputs:
- `params` (fixture shape);
- `baselines` (14 metrics plus derived bases `unemployment` 4.1, `payrolls_3m` 137, `output_gap` 1.15, `real_ff` −0.07);
- `scenario` (`shocks` and `start_month`, where `start_month = start_month_override ?? timing_bucket_start_month[timing_bucket]`, with 1-3 → 2, 3-6 → 4, 6-12 → 8, 13+ → 15, and 0 for the base case);
- horizons H = [3, 6, 12].

**A.1 Gate and elapsed time.** `gate_h = h ≥ start ? 1 : 0`; `t = h − start`.

**A.2 Primary metrics** (14). For metric *m*:
`value_m,h = baseline_m + gate_h · Σ_j shock_j · sens_m,j · share(lag_m,j, t)`,
where `share(lag, t) = 1 if lag ≤ t, else t / lag`. With lag 0 and t = 0, share = 1.

**A.3 Derived** (Δ means deviation from baseline at the same horizon):
- `unemployment = 4.1 − 0.5 · Δgdp`; threshold ≥ 4.6, "Sahm-type rise"
- `payrolls_3m = 137 + 80 · Δgdp`; threshold < 0, "Job losses"
- `output_gap = 1.15 + Δgdp · h/12`
- `real_ff = −0.07 + (ff_bp/100) · gate − Δcore_pce`
- `taylor_extra_bp = round(100 · (1.5 · Δcore_pce + 0.5 · Δoutput_gap) − ff_bp · gate)`, rounding to the nearest integer as spreadsheet `ROUND(x, 0)` does
- `second_round_gdp = −0.005 · taylor_extra_bp` (informational only; not fed back in parity mode)

Flags are evaluated on the +12-month value against each metric's `threshold` (`op` is `lt` or `ge`).

**A.4 Regime (sheet rule).**
- `growth_margin = gdp − growth_ref_gdp3y` (2.24); `infl_margin = cpi − infl_ref_cpi3y` (3.95).
- Rising growth if `growth_margin ≥ 0`; rising inflation if `infl_margin ≥ 0`.
- Mapping: `rg_ri` = Reflation, `rg_fi` = Goldilocks, `fg_ri` = Stagflation, `fg_fi` = Deflationary slowdown.
- Regime-favored assets:
  - `rg_ri`: equities, commodities, gold, TIPS
  - `rg_fi`: equities, nominal bonds
  - `fg_ri`: TIPS, gold, commodities, cash
  - `fg_fi`: long and intermediate Treasuries

**A.5 Asset returns** (total return % over the horizon, not annualized). Δ is a deviation at horizon h; `g` is the gate; constants come from `asset_model_constants`.
- `us_equities = 6·h/12 + spx_pct·g + 3·Δgdp`
- `long_treasuries = 5.3·h/12 − 17·Δy10`
- `intermediate_treasuries = y10_base·h/12 − 7.5·Δy10`
- `tips = (y10_base − be_base + cpi_h)·h/12 − 7·(Δy10 − Δbreakeven)`
- `gold = −dxy_pct·g − 8·Δreal_ff + 2·Δcpi`
- `commodities = (real_ff_base + core_pce_base)·h/12 + (0.6·oil_pct − 0.5·dxy_pct)·g + 4·Δgdp`
- `cash_frn = (real_ff_base + core_pce_base)·h/12 + (ff_bp/100)·max(0, h−start)/12 + (bill_stress_bp/100)·min(max(0, h−start), 3)/12 − (g = 1 and h−start < 6 ? 0.005·bill_stress_bp : 0)`
- Best/worst = the argmax and argmin across the seven assets.

**A.6 Parity check values** (debt-ceiling standoff, start month 8): GDP 2.07 / 2.07 / 1.275; ISM 55.5 / 55.5 / 50.725; deficit 6.6 / 6.6 / 6.752944…; US equities +1.5 / +3.0 / −6.385; cash +0.7625 / +1.525 / +2.8625; gold 0 / 0 / +2.9; Taylor extra 0 / 0 / −42; regime `fg_ri` at all horizons. These match the prototype sheet as of revision 51.
