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
  for (let i = 0; i < horizons.length; i++) {
    const h = horizons[i];
    const gate = gates[i];
    const dGdp = delta("gdp_yoy", i);
    const dCorePce = delta("core_pce_yoy", i);

    const unemployment = derivedBaselines.unemployment - 0.5 * dGdp;
    const payrolls3m = derivedBaselines.payrolls_3m + 80 * dGdp;
    const outputGap = derivedBaselines.output_gap + dGdp * (h / 12);
    const realFf = derivedBaselines.real_ff + (ffBpRaw / 100) * gate - dCorePce;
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

  // A.4 — regime (sheet rule), baseline + per horizon.
  const regimeReference = params.regime_reference;
  const baselineRegime = sheetRegimeKey(baselines.gdp_yoy, baselines.cpi_yoy, regimeReference);
  const regimeAtH = horizons.map((h, i) => sheetRegimeKey(metrics.gdp_yoy[i], metrics.cpi_yoy[i], regimeReference));
  const regime = {
    baseline: baselineRegime.key,
    h: regimeAtH.map((r) => r.key),
    growth_margin: regimeAtH.map((r) => r.growthMargin),
    infl_margin: regimeAtH.map((r) => r.inflMargin),
    favored_assets: regimeAtH.map((r) => REGIME_FAVORED_ASSETS[r.key]),
  };

  // A.5 — asset returns.
  const c = params.asset_model_constants;
  const y10Base = baselines.y10;
  const beBase = baselines.breakeven_10y;
  const realFfBase = derivedBaselines.real_ff;
  const corePceBase = baselines.core_pce_yoy;
  const oilPctRaw = shocks.oil_pct ?? 0;
  const spxPctRaw = shocks.spx_pct ?? 0;
  const dxyPctRaw = shocks.dxy_pct ?? 0;
  const billStressBpRaw = shocks.bill_stress_bp ?? 0;

  const assets = { us_equities: [], long_treasuries: [], intermediate_treasuries: [], tips: [], gold: [], commodities: [], cash_frn: [] };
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
      (realFfBase + corePceBase) * hOver12 +
      (c.commod_oil_beta * oilPctRaw + c.commod_dollar_beta * dxyPctRaw) * g +
      c.commod_gdp_beta * dGdp
    );
    const elapsedSinceStart = Math.max(0, h - start);
    const haircut = (g === 1 && h - start < c.cash_haircut_window_months) ? c.cash_haircut_per_bp * billStressBpRaw : 0;
    assets.cash_frn.push(
      (realFfBase + corePceBase) * hOver12 +
      (ffBpRaw / 100) * (elapsedSinceStart / 12) +
      (billStressBpRaw / 100) * (Math.min(elapsedSinceStart, c.bill_stress_extra_yield_months) / 12) -
      haircut
    );
  }

  const assetKeys = Object.keys(assets);
  assets.best = horizons.map((_, i) => assetKeys.reduce((best, k) => (assets[k][i] > assets[best][i] ? k : best), assetKeys[0]));
  assets.worst = horizons.map((_, i) => assetKeys.reduce((worst, k) => (assets[k][i] < assets[worst][i] ? k : worst), assetKeys[0]));

  return { horizons, metrics, derived, flags, regime, assets, gates, start_month: start };
}
