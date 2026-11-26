// lib/scenarioEngine.js — Scenario War-Game engine (docs/specs/scenario-wargame.md, Appendix A).
//
// Pure, deterministic, no I/O. Reproduces the "Scenarios" tab of Scott's
// prototype sheet exactly in sheet-parity mode (Phase 1). Every number that
// could change with a new model version (sensitivities, lags, thresholds,
// regime references, asset constants) comes from `params`/`baselines`, never
// a literal here — per spec standing rule 3.
//
// Known model gaps carried forward from the prototype (sheet-parity mode
// keeps these on purpose; see the spec's Phase 1 §4 list):
//   - The Fed's implied reaction (taylor_extra_bp) isn't fed back into the
//     primary-metric paths. This mis-signs gold in the recession scenario
//     and long Treasuries in the Fed-hike scenario. Fixed in Phase 5
//     (endogenous Fed, time-stepped mode).
//   - The regime rule's inflation margin uses this params fixture's
//     `infl_ref_cpi3y` (3.95), which equals the fixture's own baseline CPI
//     reading — so the base case's inflation margin is exactly 0.00, a
//     knife-edge call (D-2/D-3). Phase 0 found that the LIVE corrected
//     reference (macro_regime_history.cpi_3y_avg = 3.32, not 3.95) removes
//     most of this knife-edge — but sheet-parity mode intentionally keeps
//     reproducing the fixture's own reference exactly, not the live one.
//   - cash_frn's bill-stress treatment is a crude haircut on the gate
//     window, not a real build/peak/normalize time path (D-6). Fixed in
//     Phase 5.
//
// options.mode: only "sheet_parity" is implemented. "time_stepped" is
// reserved for Phase 5 and intentionally not built here.
//
// Phase 2 (D-9, model-version parameterization): three things are now
// data-driven from params, not hardcoded, so different model versions can
// disagree on them without an engine code change:
//   - params.real_ff_deflator ("core_pce_yoy" | "cpi_yoy", default
//     "core_pce_yoy") -- which metric's deviation deflates real_ff in A.3.
//   - params.fed_funds_carry_base ({mode: "sheet_derived"} (default) |
//     {mode: "fedfunds_direct", fedfunds_value}) -- the carry base used by
//     cash_frn/commodities in A.5.
//   - params.regime_mode ("sheet" (default) | "production_lean") -- see
//     productionLeanRegime below for the latter.
// The golden-parity fixture has none of these fields, so sheet-parity mode
// is byte-for-byte unchanged from Phase 1 by construction (every new
// branch's default IS Phase 1's old, only behavior).
//
// Phase 4: assets.cash_frn_no_haircut is cash_frn's carry/ff/bill-stress
// terms without the haircut subtraction -- for mapping sweep money-market
// cash (no bill-stress haircut, D-6) separately from T-bill/FRN funds
// (USFR/TFLO/SGOV/BIL, which do get it) at the portfolio-impact layer.
// Not a real distinct asset class, so it's excluded from best/worst.

const PRIMARY_METRIC_KEYS = [
  "gdp_yoy", "ism_mfg", "housing_starts", "mortgage_30y", "y10", "hy_oas",
  "cpi_yoy", "core_pce_yoy", "ppi_yoy", "breakeven_10y", "umich_1y_exp",
  "umich_sentiment", "interest_pct_revenue", "deficit_pct_gdp",
];

const DERIVED_KEYS = [
  "unemployment", "payrolls_3m", "output_gap", "real_ff", "taylor_extra_bp", "second_round_gdp",
];

const REGIME_MAP = {
  "rg_ri": "rg_ri", "rg_fi": "rg_fi", "fg_ri": "fg_ri", "fg_fi": "fg_fi",
};

const REGIME_FAVORED_ASSETS = {
  rg_ri: ["equities", "commodities", "gold", "TIPS"],
  rg_fi: ["equities", "nominal bonds"],
  fg_ri: ["TIPS", "gold", "commodities", "cash"],
  fg_fi: ["long and intermediate Treasuries"],
};

// A.2: share(lag, t) = 1 if lag <= t, else t / lag.
function share(lag, t) {
  if (lag <= t) return 1;
  if (t <= 0) return 0;
  return t / lag;
}

// Spreadsheet ROUND(x, 0): round half away from zero, not banker's rounding.
// Math.round already rounds half-up for positive numbers; for negatives
// Math.round(-2.5) === -2 (half toward positive infinity), which disagrees
// with Excel's ROUND(-2.5,0) === -3 (half away from zero). Mirror Excel.
function roundHalfAwayFromZero(x) {
  return x < 0 ? -Math.round(-x) : Math.round(x);
}

function resolveStartMonth(scenario, params) {
  if (scenario.start_month_override != null) return scenario.start_month_override;
  const byBucket = params.timing_bucket_start_month ?? {};
  return byBucket[scenario.timing_bucket] ?? 0;
}

// A.2: value_m,h = baseline_m + gate_h * sum_j(shock_j * sens_m,j * share(lag_m,j, t))
function computePrimaryMetric(metricDef, baselineValue, shocks, gate, t) {
  let delta = 0;
  for (const shockKey of Object.keys(metricDef.sensitivity ?? {})) {
    const shockValue = shocks[shockKey] ?? 0;
    const sens = metricDef.sensitivity[shockKey] ?? 0;
    const lag = metricDef.lag_months?.[shockKey] ?? 0;
    delta += shockValue * sens * share(lag, t);
  }
  return baselineValue + gate * delta;
}

function evalThreshold(threshold, value) {
  if (!threshold) return null;
  return threshold.op === "lt" ? value < threshold.value : value >= threshold.value;
}

// A.4: sheet rule. growth_margin = gdp - growth_ref; infl_margin = cpi - infl_ref.
function sheetRegimeKey(gdp, cpi, regimeReference) {
  const growthMargin = gdp - regimeReference.growth_ref_gdp3y;
  const inflMargin = cpi - regimeReference.infl_ref_cpi3y;
  const growing = growthMargin >= 0;
  const rising = inflMargin >= 0;
  const key = growing && rising ? "rg_ri" : growing && !rising ? "rg_fi" : !growing && rising ? "fg_ri" : "fg_fi";
  return { key: REGIME_MAP[key], growthMargin, inflMargin };
}

// production_lean mode (Phase 2): the production structural classifier's
// real mechanics (dead band, persistence, labor veto), applied to the
// engine's own gdp_yoy/cpi_yoy margins against whatever regime_reference
// the active model version carries -- for v1-live, the live corrected
// macro_regime_history slow lines (2.24/3.32), not the sheet's 2.24/3.95.
// This is the same proxy built for the Phase 0 disagreement analysis,
// promoted to a real, reusable engine mode (decisions log D-2/D-3).
//
// Dead-band state for one axis: "up"/"down" once the gap clears minGap,
// else "persistence" (no real signal -- `near` is which side a break would
// land on, used for the leaning read only, never for `confirmed`).
function axisState(gap, minGap) {
  if (gap > minGap) return { state: "up", near: null };
  if (gap < -minGap) return { state: "down", near: null };
  return { state: "persistence", near: gap >= 0 ? "up" : "down" };
}

// Mirrors isLaborDeteriorating in _shared/regimeShiftRules.ts / lib/simulatorKeys.js:
// a 2-of-remaining-votes majority (payrolls_3m < 0, unemployment trend > 0.1) can veto
// an otherwise-"growing" read. Jobless-claims trend isn't modeled by this engine, so
// only 2 votes are ever available here -- both must agree to veto (fewer than 2
// available votes skips the veto entirely, same as the production code).
function laborVeto(payrolls3m, unemploymentTrend) {
  const votes = [];
  if (payrolls3m != null) votes.push(payrolls3m < 0);
  if (unemploymentTrend != null) votes.push(unemploymentTrend > 0.1);
  if (votes.length < 2) return false;
  return votes.filter(Boolean).length >= 2;
}

function productionLeanRegime(gdp, cpi, unemployment, payrolls3m, unemploymentBaseline, regimeReference, deadBands) {
  const growthMargin = gdp - regimeReference.growth_ref_gdp3y;
  const inflMargin = cpi - regimeReference.infl_ref_cpi3y;
  const g = axisState(growthMargin, deadBands.growth_min_gap);
  const infl = axisState(inflMargin, deadBands.cpi_min_gap);
  const confirmed = g.state !== "persistence" && infl.state !== "persistence";

  const unemploymentTrend = unemployment - unemploymentBaseline;
  const vetoed = laborVeto(payrolls3m, unemploymentTrend);
  let growingUp = g.state === "up" ? true : g.state === "down" ? false : g.near === "up";
  if (vetoed) growingUp = false;
  const risingUp = infl.state === "up" ? true : infl.state === "down" ? false : infl.near === "up";

  const lean = growingUp && risingUp ? "rg_ri" : growingUp && !risingUp ? "rg_fi" : !growingUp && risingUp ? "fg_ri" : "fg_fi";
  return { lean: REGIME_MAP[lean], confirmed, growth_margin: growthMargin, infl_margin: inflMargin };
}

export function runScenario({ params, baselines, scenario, options = {} }) {
  const mode = options.mode ?? "sheet_parity";
  if (mode !== "sheet_parity") {
    throw new Error(`scenarioEngine: mode "${mode}" is not implemented (only "sheet_parity" exists; "time_stepped" is Phase 5).`);
  }

  const horizons = params.horizons_months ?? [3, 6, 12];
  const start = resolveStartMonth(scenario, params);
  const shocks = scenario.shocks ?? {};
  const gates = horizons.map((h) => (h >= start ? 1 : 0));
  const ts = horizons.map((h) => h - start);

  // A.2 — 14 primary metrics, per horizon.
  const metrics = {};
  for (const key of PRIMARY_METRIC_KEYS) {
    const def = params.metrics.find((m) => m.key === key);
    if (!def) throw new Error(`scenarioEngine: missing metric definition for "${key}"`);
    const baseline = baselines[key];
    if (baseline == null) throw new Error(`scenarioEngine: missing baseline for "${key}"`);
    metrics[key] = horizons.map((h, i) => computePrimaryMetric(def, baseline, shocks, gates[i], ts[i]));
  }

  const delta = (key, i) => metrics[key][i] - baselines[key];

  // A.3 — derived. unemployment/payrolls_3m/output_gap/real_ff are
  // themselves live macro_indicators series (confirmed in Phase 0's mapping
  // table), so a caller's `baselines` map may carry them directly, same as
  // the 14 primary metrics. `params.derived_baselines` (the fixture's
  // static numbers) is the fallback, used when `baselines` doesn't carry
  // them -- which is how the golden-parity test exercises this.
  const derived = { unemployment: [], payrolls_3m: [], output_gap: [], real_ff: [], taylor_extra_bp: [], second_round_gdp: [] };
  const derivedBaselines = {
    unemployment: baselines.unemployment ?? params.derived_baselines?.unemployment,
    payrolls_3m: baselines.payrolls_3m ?? params.derived_baselines?.payrolls_3m,
    output_gap: baselines.output_gap ?? params.derived_baselines?.output_gap,
    real_ff: baselines.real_ff ?? params.derived_baselines?.real_ff,
  };
  const ffBpRaw = shocks.ff_bp ?? 0;
  // Item 2 (Phase 2, D-9): which metric's deviation deflates real_ff.
  // Sheet version (default) uses core_pce, matching the prototype. v1-live
  // uses cpi_yoy, matching how real_ff is actually computed elsewhere in
  // this codebase (FEDFUNDS - CPI YoY, confirmed in fetch-macro-data). Only
  // real_ff's own formula is reparameterized -- taylor_extra_bp below keeps
  // using core_pce unconditionally, since that's the Taylor rule's own
  // definition (A.3), not a stand-in for "the" real-rate deflator.
  const realFfDeflatorKey = params.real_ff_deflator ?? "core_pce_yoy";
  for (let i = 0; i < horizons.length; i++) {
    const h = horizons[i];
    const gate = gates[i];
    const dGdp = delta("gdp_yoy", i);
    const dCorePce = delta("core_pce_yoy", i);
    const dRealFfDeflator = delta(realFfDeflatorKey, i);

    const unemployment = derivedBaselines.unemployment - 0.5 * dGdp;
    const payrolls3m = derivedBaselines.payrolls_3m + 80 * dGdp;
    const outputGap = derivedBaselines.output_gap + dGdp * (h / 12);
    const realFf = derivedBaselines.real_ff + (ffBpRaw / 100) * gate - dRealFfDeflator;
    const dOutputGap = outputGap - derivedBaselines.output_gap;
    const taylorExtraBp = roundHalfAwayFromZero(100 * (1.5 * dCorePce + 0.5 * dOutputGap) - ffBpRaw * gate);
    const secondRoundGdp = -0.005 * taylorExtraBp;

    derived.unemployment.push(unemployment);
    derived.payrolls_3m.push(payrolls3m);
    derived.output_gap.push(outputGap);
    derived.real_ff.push(realFf);
    derived.taylor_extra_bp.push(taylorExtraBp);
    derived.second_round_gdp.push(secondRoundGdp);
  }

  // Flags — evaluated on the +12-month value only, per metric/derived threshold.
  const flags = {};
  const last = horizons.length - 1;
  for (const key of PRIMARY_METRIC_KEYS) {
    const def = params.metrics.find((m) => m.key === key);
    const f = evalThreshold(def.threshold, metrics[key][last]);
    if (f != null) flags[key] = f;
  }
  const derivedThresholds = params.derived_thresholds ?? {};
  for (const key of Object.keys(derivedThresholds)) {
    flags[key] = evalThreshold(derivedThresholds[key], derived[key][last]);
  }

  // A.4 — regime. Item 5 (Phase 2, D-2/D-3): mode is data-driven from
  // params.regime_mode (default "sheet", unchanged from Phase 1 -- the
  // golden-parity fixture has no such field, so this stays the same
  // branch it always was). v1-live sets regime_mode: "production_lean".
  const regimeReference = params.regime_reference;
  const regimeMode = params.regime_mode ?? "sheet";
  let regime;
  if (regimeMode === "production_lean") {
    const deadBands = params.regime_dead_bands;
    if (!deadBands) throw new Error('scenarioEngine: regime_mode "production_lean" requires params.regime_dead_bands');
    const computeLean = (gdp, cpi, unemployment, payrolls3m) =>
      productionLeanRegime(gdp, cpi, unemployment, payrolls3m, derivedBaselines.unemployment, regimeReference, deadBands);
    regime = {
      mode: "production_lean",
      baseline: computeLean(baselines.gdp_yoy, baselines.cpi_yoy, derivedBaselines.unemployment, derivedBaselines.payrolls_3m),
      h: horizons.map((h, i) => computeLean(metrics.gdp_yoy[i], metrics.cpi_yoy[i], derived.unemployment[i], derived.payrolls_3m[i])),
    };
  } else {
    const baselineRegime = sheetRegimeKey(baselines.gdp_yoy, baselines.cpi_yoy, regimeReference);
    const regimeAtH = horizons.map((h, i) => sheetRegimeKey(metrics.gdp_yoy[i], metrics.cpi_yoy[i], regimeReference));
    regime = {
      mode: "sheet",
      baseline: baselineRegime.key,
      h: regimeAtH.map((r) => r.key),
      growth_margin: regimeAtH.map((r) => r.growthMargin),
      infl_margin: regimeAtH.map((r) => r.inflMargin),
      favored_assets: regimeAtH.map((r) => REGIME_FAVORED_ASSETS[r.key]),
    };
  }

  // A.5 — asset returns.
  const c = params.asset_model_constants;
  const y10Base = baselines.y10;
  const beBase = baselines.breakeven_10y;
  const realFfBase = derivedBaselines.real_ff;
  const corePceBase = baselines.core_pce_yoy;
  // Item 1 (Phase 2, D-9): the carry base used by cash_frn/commodities.
  // Sheet version (default) derives it as real_ff_base + core_pce_base,
  // matching the prototype's approximation. v1-live uses FEDFUNDS directly
  // (fed_funds_carry_base.fedfunds_value, ~3.88 as of Phase 0) instead of
  // that approximation.
  const fedFundsCarryBase = params.fed_funds_carry_base;
  const carryBase = fedFundsCarryBase?.mode === "fedfunds_direct"
    ? fedFundsCarryBase.fedfunds_value
    : realFfBase + corePceBase;
  const oilPctRaw = shocks.oil_pct ?? 0;
  const spxPctRaw = shocks.spx_pct ?? 0;
  const dxyPctRaw = shocks.dxy_pct ?? 0;
  const billStressBpRaw = shocks.bill_stress_bp ?? 0;

  const assets = { us_equities: [], long_treasuries: [], intermediate_treasuries: [], tips: [], gold: [], commodities: [], cash_frn: [] };
  // Phase 4 (D-6): sweep money-market cash doesn't get the bill-stress
  // haircut the way a T-bill/FRN fund (USFR/TFLO/SGOV/BIL) does -- same
  // carry/ff/bill-stress terms as cash_frn, minus the haircut subtraction.
  // Kept as a parallel array (not folded into `assets`/best-worst) since
  // it isn't a real distinct asset class in Appendix A.5, just the
  // portfolio-mapping layer's other cash treatment.
  const cashFrnNoHaircut = [];
  for (let i = 0; i < horizons.length; i++) {
    const h = horizons[i];
    const g = gates[i];
    const dY10 = delta("y10", i);
    const dBreakeven = delta("breakeven_10y", i);
    const dGdp = delta("gdp_yoy", i);
    const dRealFf = derived.real_ff[i] - realFfBase;
    const dCpi = delta("cpi_yoy", i);
    const cpiH = metrics.cpi_yoy[i];
    const hOver12 = h / 12;

    assets.us_equities.push(c.equity_drift_pct_yr * hOver12 + spxPctRaw * g + c.equity_gdp_beta * dGdp);
    assets.long_treasuries.push(c.long_tsy_yield * hOver12 - c.long_tsy_duration * dY10);
    assets.intermediate_treasuries.push(y10Base * hOver12 - c.int_tsy_duration * dY10);
    assets.tips.push((y10Base - beBase + cpiH) * hOver12 - c.tips_duration * (dY10 - dBreakeven));
    assets.gold.push(c.gold_dollar_beta * dxyPctRaw * g + c.gold_real_rate_beta * dRealFf + c.gold_cpi_beta * dCpi);
    assets.commodities.push(
      carryBase * hOver12 +
      (c.commod_oil_beta * oilPctRaw + c.commod_dollar_beta * dxyPctRaw) * g +
      c.commod_gdp_beta * dGdp
    );
    const elapsedSinceStart = Math.max(0, h - start);
    const cashCarry = carryBase * hOver12 +
      (ffBpRaw / 100) * (elapsedSinceStart / 12) +
      (billStressBpRaw / 100) * (Math.min(elapsedSinceStart, c.bill_stress_extra_yield_months) / 12);
    const haircut = (g === 1 && h - start < c.cash_haircut_window_months) ? c.cash_haircut_per_bp * billStressBpRaw : 0;
    assets.cash_frn.push(cashCarry - haircut);
    cashFrnNoHaircut.push(cashCarry);
  }

  const assetKeys = Object.keys(assets);
  assets.best = horizons.map((_, i) => assetKeys.reduce((best, k) => (assets[k][i] > assets[best][i] ? k : best), assetKeys[0]));
  assets.worst = horizons.map((_, i) => assetKeys.reduce((worst, k) => (assets[k][i] < assets[worst][i] ? k : worst), assetKeys[0]));
  assets.cash_frn_no_haircut = cashFrnNoHaircut;

  return { horizons, metrics, derived, flags, regime, assets, gates, start_month: start };
}
