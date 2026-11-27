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
// options.mode: "sheet_parity" (Phase 1, Appendix A) or "time_stepped"
// (Phase 5, Appendix B). sheet_parity's own code path below this header is
// byte-for-byte unchanged since Phase 1 -- the golden test is permanent
// (spec standing rule 2). time_stepped is a separate function, runTimeStepped,
// defined further down and dispatched to from runScenario.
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

import {
  resolveAxisState, isGrowthExpanding, isInflationAccelerating, isLaborDeteriorating,
  GROWTH_MIN_GAP, CPI_MIN_GAP, FED_INFLATION_TARGET,
} from "./simulatorKeys.js";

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

// ── Phase 5 (Appendix B): time-stepped engine ───────────────────────────────

// B.1 — shock level at month t, under one of 4 profiles. `profile` is a
// scenario.shock_profiles[key] entry (or undefined -> step, "equal to
// today's behavior" per the spec). Sⱼ(−1) = 0 is implicit: evalShockLevel
// returns 0 for any t < start under step/pulse/ramp.
function evalShockLevel(value, profile, start, t) {
  const kind = profile?.kind ?? "step";
  if (kind === "array") {
    const arr = profile.values ?? [];
    if (t < 0 || arr.length === 0) return 0;
    return arr[Math.min(t, arr.length - 1)] ?? 0;
  }
  if (t < start) return 0;
  if (kind === "pulse") return t < start + (profile.duration ?? 0) ? value : 0;
  if (kind === "ramp") {
    const m = Math.max(1, profile.months ?? 1);
    if (t >= start + m) return value;
    return value * (t - start) / m;
  }
  return value; // step (default)
}

// B.1 — bill-stress xdate envelope: 0 -> peak over `pre_months` before
// start, holds through `hold_months`, decays to 0 over `post_months`.
function billStressLevel(peakBp, start, t, profile) {
  const pre = profile?.pre_months ?? 0;
  const hold = profile?.hold_months ?? 0;
  const post = profile?.post_months ?? 0;
  if (t < start - pre) return 0;
  if (t < start) return peakBp * (t - (start - pre)) / Math.max(1, pre);
  if (t <= start + hold) return peakBp;
  if (t <= start + hold + post) return peakBp * (1 - (t - (start + hold)) / Math.max(1, post));
  return 0;
}

// Maps an ISO date to its month-offset from another ISO date (whole
// calendar months, e.g. 2026-11-27 -> 2026-12-09 is +1, not +0.4). Used to
// place params.fomc_dates on the engine's own t=0..T grid, and never reads
// Date.now() -- options.asOfDate is the caller-supplied "today" for this
// run, keeping the engine pure/deterministic.
function monthOffset(fromIso, toIso) {
  const from = new Date(`${fromIso}T00:00:00Z`);
  const to = new Date(`${toIso}T00:00:00Z`);
  return (to.getUTCFullYear() - from.getUTCFullYear()) * 12 + (to.getUTCMonth() - from.getUTCMonth());
}

function rollingMean(arr, n) {
  const slice = arr.slice(-n);
  return slice.reduce((a, b) => a + b, 0) / slice.length;
}

function decomposeRegimeKey(key) {
  if (key === "rg_ri") return { growthUp: true, inflUp: true };
  if (key === "rg_fi") return { growthUp: true, inflUp: false };
  if (key === "fg_ri") return { growthUp: false, inflUp: true };
  if (key === "fg_fi") return { growthUp: false, inflUp: false };
  throw new Error(`scenarioEngine: unrecognized structural key "${key}"`);
}

function combineRegimeKey(growthUp, inflUp) {
  return growthUp && inflUp ? "rg_ri" : growthUp && !inflUp ? "rg_fi" : !growthUp && inflUp ? "fg_ri" : "fg_fi";
}

// B.5 — real regime crossover, run as a state machine seeded from today's
// live structural_key (never null -- the real production carry-forward
// value, not the simplified lib/data/liveStructuralKey.js read which
// reports null on persistence; see decisions log JC on this). Reuses the
// shared axis functions per standing rule 5 -- never re-derives them.
//
// Month 0 of cpiPath/gdpPath/unemploymentPath/payrolls3mPath is the
// baseline (unshocked) reading by construction -- the history arrays are
// the real prior prints, and "the latest" (month 0) is simply today's
// known value, with simulated deviations only entering from t=1 onward
// (cpiPath[0]/gdpPath[0] are not read; cpiBaseline/gdpBaseline are used for
// month 0 instead, matching the spec's "last N actual prints, then the
// latest + delta for t>=1" wording exactly).
export function computeRegimeCrossover({
  cpiMonthlyHistory, cpiBaseline, cpiPath,
  gdpQuarterlyHistory, gdpBaseline, gdpPath,
  unemploymentPath, unemploymentBaseline, payrolls3mPath,
  liveStructuralKey, calendarMonth0, T,
}) {
  if (!liveStructuralKey) throw new Error("computeRegimeCrossover: liveStructuralKey is required");
  const cpiSeries = [...cpiMonthlyHistory, cpiBaseline];
  const gdpSeries = [...gdpQuarterlyHistory, gdpBaseline];
  let { growthUp, inflUp } = decomposeRegimeKey(liveStructuralKey);

  const months = [];
  for (let t = 0; t <= T; t++) {
    if (t >= 1) cpiSeries.push(cpiPath[t]);
    const calMonth = ((calendarMonth0 + t) % 12 + 12) % 12;
    const isQuarterEnd = calMonth === 2 || calMonth === 5 || calMonth === 8 || calMonth === 11; // Mar/Jun/Sep/Dec
    if (t >= 1 && isQuarterEnd) gdpSeries.push(gdpPath[t]);

    const cpiFast = rollingMean(cpiSeries, 3);
    const cpiSlow = rollingMean(cpiSeries, 9);
    const gdpFast = rollingMean(gdpSeries, 2);
    const gdpSlow = rollingMean(gdpSeries, 4);

    const growthAxis = resolveAxisState(gdpFast, gdpSlow, GROWTH_MIN_GAP);
    const inflAxis = resolveAxisState(cpiFast, cpiSlow, CPI_MIN_GAP);
    const unemploymentTrend = unemploymentPath[t] - unemploymentBaseline;
    const vetoed = isLaborDeteriorating(payrolls3mPath[t], unemploymentTrend, null);

    let confirmedChange = false;
    if (!growthAxis.persistence) {
      // The growth "up" condition also requires isGrowthExpanding's
      // potential-GDP floor test and the labor veto (spec 5c) -- a real,
      // non-dead-band-cleared "down" read never needs either check.
      const newGrowthUp = growthAxis.up === true ? (isGrowthExpanding(gdpFast, gdpSlow) && !vetoed) : false;
      if (newGrowthUp !== growthUp) confirmedChange = true;
      growthUp = newGrowthUp;
    }
    if (!inflAxis.persistence) {
      const newInflUp = isInflationAccelerating(cpiFast, cpiSlow);
      if (newInflUp !== inflUp) confirmedChange = true;
      inflUp = newInflUp;
    }

    months.push({
      key: combineRegimeKey(growthUp, inflUp),
      confirmed_change: confirmedChange,
      growth: { fast: gdpFast, slow: gdpSlow, gap: gdpFast - gdpSlow, state: growthAxis.persistence ? "persistence" : (growthAxis.up ? "up" : "down") },
      inflation: { fast: cpiFast, slow: cpiSlow, gap: cpiFast - cpiSlow, state: inflAxis.persistence ? "persistence" : (inflAxis.up ? "up" : "down") },
    });
  }
  return months;
}

function runTimeStepped({ params, baselines, scenario, options }) {
  const T = params.max_month;
  if (T == null) throw new Error('scenarioEngine: time_stepped mode requires params.max_month');
  const horizons = params.horizons_months ?? [3, 6, 12];
  const start = resolveStartMonth(scenario, params);
  const shocks = scenario.shocks ?? {};
  const profiles = scenario.shock_profiles ?? {};
  const fedFeedback = options.fedFeedback ?? false;
  const legacyGap = options.legacyGap ?? false;
  const asOfDate = options.asOfDate;
  if (fedFeedback && !asOfDate) throw new Error("scenarioEngine: time_stepped mode with fedFeedback requires options.asOfDate");

  // Exogenous shock LEVEL paths Sⱼ(t), t=0..T, one per shock key present on
  // the scenario. ff_bp is handled separately below (B.4 feeds an
  // additional endogenous increment into the same channel).
  const shockLevelPaths = {};
  for (const key of Object.keys(shocks)) {
    const value = shocks[key] ?? 0;
    const profile = profiles[key];
    const path = [];
    for (let t = 0; t <= T; t++) path.push(evalShockLevel(value, profile, start, t));
    shockLevelPaths[key] = path;
  }
  const exoIncrements = {};
  for (const key of Object.keys(shockLevelPaths)) {
    if (key === "ff_bp") continue;
    const path = shockLevelPaths[key];
    const inc = [];
    let prev = 0;
    for (let t = 0; t <= T; t++) { inc.push(path[t] - prev); prev = path[t]; }
    exoIncrements[key] = inc;
  }
  const exoFfLevelPath = shockLevelPaths.ff_bp ?? Array(T + 1).fill(0);
  const exoFfIncrements = [];
  { let prev = 0; for (let t = 0; t <= T; t++) { exoFfIncrements.push(exoFfLevelPath[t] - prev); prev = exoFfLevelPath[t]; } }

  // B.4 — FOMC calendar, mapped from params.fomc_dates (ISO) to month
  // offsets from asOfDate. Months beyond the last known FOMC date simply
  // never trigger a move (F(t) holds at its last level) -- a disclosed
  // degradation, not a guess (decisions log).
  const fedRule = params.fed_rule ?? {};
  const fomcMonthSet = new Set(
    fedFeedback ? (params.fomc_dates ?? []).map((d) => monthOffset(asOfDate, d)).filter((m) => m >= 0 && m <= T) : []
  );
  // Phase 7f (D-15, open): a second Fed-rule anchor, tested alongside the
  // original "deviation" rule (B.4), never replacing it. "deviation" is
  // byte-identical to Phase 5's original behavior -- every branch below
  // keyed off fedAnchor defaults to "deviation" when params.fed_rule.anchor
  // is absent, which is every existing model version.
  const fedAnchor = fedRule.anchor ?? "deviation";
  if (fedFeedback && fedAnchor === "level" && baselines.nairu == null) {
    throw new Error('scenarioEngine: fed_rule.anchor "level" requires baselines.nairu');
  }

  const realFfDeflatorKey = params.real_ff_deflator ?? "core_pce_yoy";
  const derivedBaselines = {
    unemployment: baselines.unemployment ?? params.derived_baselines?.unemployment,
    payrolls_3m: baselines.payrolls_3m ?? params.derived_baselines?.payrolls_3m,
    output_gap: baselines.output_gap ?? params.derived_baselines?.output_gap,
    real_ff: baselines.real_ff ?? params.derived_baselines?.real_ff,
  };
  const metricDefByKey = new Map(params.metrics.map((m) => [m.key, m]));

  const c = params.asset_model_constants;
  const y10Base = baselines.y10;
  const beBase = baselines.breakeven_10y;
  const realFfBase = derivedBaselines.real_ff;
  const corePceBase = baselines.core_pce_yoy;
  const fedFundsCarryBase = params.fed_funds_carry_base;
  const carryBase = fedFundsCarryBase?.mode === "fedfunds_direct" ? fedFundsCarryBase.fedfunds_value : realFfBase + corePceBase;
  const billStressBpRaw = shocks.bill_stress_bp ?? 0;
  const billMode = params.bill_stress_profile?.mode ?? "legacy";

  const monthlyMetrics = {};
  for (const k of PRIMARY_METRIC_KEYS) monthlyMetrics[k] = [];
  const monthlyDerived = { unemployment: [], payrolls_3m: [], output_gap: [], real_ff: [], fed_funds_level: [], fed_response_bp: [] };
  const monthlyAssets = { us_equities: [], long_treasuries: [], intermediate_treasuries: [], tips: [], gold: [], commodities: [], cash_frn: [], cash_frn_no_haircut: [] };
  const monthlyGates = [];

  const combinedFfIncrements = [];
  let fStarPrev = 0, fLevelPrev = 0, targetPrev = 0;
  // "level" anchor's own state -- a nominal RATE LEVEL, not a bp deviation,
  // so it seeds at the baseline level (carryBase), not 0, per fed_funds_level's
  // own baseline convention above.
  let iSmoothedPrev = carryBase, iPolicyPrev = carryBase, iTargetPrev = carryBase;
  let outputGapCumDelta = 0;
  let ffCumBeforeT = 0;
  let stressCumBeforeT = 0;

  for (let t = 0; t <= T; t++) {
    // 1. Fed decision for month t, using only data through t-1 (B.4) -- no
    // simultaneity: F(t) never reads anything computed at month t itself.
    let fLevel = 0;
    // Not used by any active model version (D-15 open). Exercised only by
    // Phase 7f replay and its unit tests.
    if (fedFeedback && fedAnchor === "level") {
      const rho = fedRule.rho_monthly ?? 0.85;
      const roundBp = fedRule.round_bp ?? 25;
      const maxCum = fedRule.max_cumulative_bp ?? 400;
      const iSmoothed = rho * iSmoothedPrev + (1 - rho) * iTargetPrev;
      let iPolicy;
      if (fomcMonthSet.has(t)) {
        const roundPct = roundBp / 100;
        iPolicy = Math.round(iSmoothed / roundPct) * roundPct;
      } else {
        iPolicy = iPolicyPrev;
      }
      iSmoothedPrev = iSmoothed;
      iPolicyPrev = iPolicy;
      const rawDevBp = (iPolicy - carryBase) * 100;
      fLevel = Math.max(-maxCum, Math.min(maxCum, rawDevBp));
    } else if (fedFeedback) {
      const rho = fedRule.rho_monthly ?? 0.85;
      const fStar = rho * fStarPrev + (1 - rho) * targetPrev;
      if (fomcMonthSet.has(t)) {
        const roundBp = fedRule.round_bp ?? 25;
        const maxCum = fedRule.max_cumulative_bp ?? 400;
        const rounded = Math.round(fStar / roundBp) * roundBp;
        fLevel = Math.max(-maxCum, Math.min(maxCum, rounded));
      } else {
        fLevel = fLevelPrev;
      }
      fStarPrev = fStar;
    }
    const ffIncrementThisMonth = fLevel - fLevelPrev;
    fLevelPrev = fLevel;
    combinedFfIncrements.push((exoFfIncrements[t] ?? 0) + ffIncrementThisMonth);
    monthlyDerived.fed_response_bp.push(fLevel);

    // 2. B.2 — 14 primary metrics at month t, via convolution over every
    // shock's increments through t. ff_bp's channel combines the exogenous
    // path with the endogenous response decided above.
    const incrementsByKey = { ...exoIncrements, ff_bp: combinedFfIncrements };
    const valuesAtT = {};
    for (const key of PRIMARY_METRIC_KEYS) {
      const def = metricDefByKey.get(key);
      if (!def) throw new Error(`scenarioEngine: missing metric definition for "${key}"`);
      const baseline = baselines[key];
      if (baseline == null) throw new Error(`scenarioEngine: missing baseline for "${key}"`);
      let delta = 0;
      for (const shockKey of Object.keys(def.sensitivity ?? {})) {
        const sens = def.sensitivity[shockKey] ?? 0;
        if (sens === 0) continue;
        const lag = def.lag_months?.[shockKey] ?? 0;
        const inc = incrementsByKey[shockKey];
        if (!inc) continue;
        for (let s = 0; s <= t; s++) {
          const iv = inc[s];
          if (!iv) continue;
          delta += iv * sens * share(lag, t - s);
        }
      }
      valuesAtT[key] = baseline + delta;
      monthlyMetrics[key].push(valuesAtT[key]);
    }

    // 3. B.3 — derived.
    const dGdp = valuesAtT.gdp_yoy - baselines.gdp_yoy;
    const dCorePce = valuesAtT.core_pce_yoy - baselines.core_pce_yoy;
    const dDeflator = valuesAtT[realFfDeflatorKey] - baselines[realFfDeflatorKey];

    const unemployment = derivedBaselines.unemployment - 0.5 * dGdp;
    const payrolls3m = derivedBaselines.payrolls_3m + 80 * dGdp;
    // legacyGap: reproduce A.3's output_gap = base + Δgdp*h/12 exactly, for
    // the standing-rule-4 regression gate. Otherwise (real time_stepped
    // usage) accumulate only from month 1 onward, per spec 5a/B.3's note
    // that this is a deliberate fix for a delayed start.
    if (legacyGap) {
      outputGapCumDelta = dGdp * (t / 12);
    } else if (t >= 1) {
      outputGapCumDelta += dGdp / 12;
    }
    const outputGap = derivedBaselines.output_gap + outputGapCumDelta;
    const dOutputGap = outputGap - derivedBaselines.output_gap;
    const ffLevelCombined = exoFfLevelPath[t] + fLevel;
    const realFf = derivedBaselines.real_ff + ffLevelCombined / 100 - dDeflator;
    const fedFundsLevel = carryBase + ffLevelCombined / 100;

    monthlyDerived.unemployment.push(unemployment);
    monthlyDerived.payrolls_3m.push(payrolls3m);
    monthlyDerived.output_gap.push(outputGap);
    monthlyDerived.real_ff.push(realFf);
    monthlyDerived.fed_funds_level.push(fedFundsLevel);
    monthlyGates.push(t >= start ? 1 : 0);

    // 4. B.3 — asset returns at month t.
    const dY10 = valuesAtT.y10 - baselines.y10;
    const dBreakeven = valuesAtT.breakeven_10y - baselines.breakeven_10y;
    const dCpi = valuesAtT.cpi_yoy - baselines.cpi_yoy;
    const cpiAtT = valuesAtT.cpi_yoy;
    const tOver12 = t / 12;
    const dxyLevel = shockLevelPaths.dxy_pct?.[t] ?? 0;
    const spxLevel = shockLevelPaths.spx_pct?.[t] ?? 0;
    const oilLevel = shockLevelPaths.oil_pct?.[t] ?? 0;

    monthlyAssets.us_equities.push(c.equity_drift_pct_yr * tOver12 + spxLevel + c.equity_gdp_beta * dGdp);
    monthlyAssets.long_treasuries.push(c.long_tsy_yield * tOver12 - c.long_tsy_duration * dY10);
    monthlyAssets.intermediate_treasuries.push(y10Base * tOver12 - c.int_tsy_duration * dY10);
    monthlyAssets.tips.push((y10Base - beBase + cpiAtT) * tOver12 - c.tips_duration * (dY10 - dBreakeven));
    monthlyAssets.gold.push(c.gold_dollar_beta * dxyLevel + c.gold_real_rate_beta * (realFf - realFfBase) + c.gold_cpi_beta * dCpi);
    monthlyAssets.commodities.push(carryBase * tOver12 + (c.commod_oil_beta * oilLevel + c.commod_dollar_beta * dxyLevel) + c.commod_gdp_beta * dGdp);

    // Cash/FRN: the ff/carry term is ALWAYS the B.3 cumulative-sum form
    // (Σ_{k<t}(ff path(k)+F(k))/100/12) -- it reduces exactly to A.5's
    // elapsed-based term under step profiles with fedFeedback off, which is
    // what makes the regression gate hold under "legacy" too. Only the
    // bill-stress TERM itself differs between legacy/xdate.
    const cashCarry = carryBase * tOver12 + ffCumBeforeT;
    if (billMode === "xdate") {
      const bAtT = billStressLevel(billStressBpRaw, start, t, params.bill_stress_profile);
      const mtmHaircut = c.cash_haircut_per_bp * bAtT;
      monthlyAssets.cash_frn.push(cashCarry + stressCumBeforeT - mtmHaircut);
      monthlyAssets.cash_frn_no_haircut.push(cashCarry + stressCumBeforeT);
      stressCumBeforeT += bAtT / 100 / 12;
    } else {
      const elapsedSinceStart = Math.max(0, t - start);
      const extraYield = (billStressBpRaw / 100) * (Math.min(elapsedSinceStart, c.bill_stress_extra_yield_months) / 12);
      const gateNow = t >= start ? 1 : 0;
      const haircut = (gateNow === 1 && t - start < c.cash_haircut_window_months) ? c.cash_haircut_per_bp * billStressBpRaw : 0;
      monthlyAssets.cash_frn.push(cashCarry + extraYield - haircut);
      monthlyAssets.cash_frn_no_haircut.push(cashCarry + extraYield);
    }
    ffCumBeforeT += ffLevelCombined / 100 / 12;

    // 5. B.4 — this month's Fed target, smoothed into NEXT month's F*(t+1).
    const coefInfl = fedRule.coef_inflation ?? 1.5;
    const coefGap = fedRule.coef_gap ?? 0.5;
    targetPrev = 100 * (coefInfl * dCorePce + coefGap * dOutputGap);

    // Phase 7f: the "level" anchor's own target, a nominal RATE LEVEL
    // (Taylor-rule form), computed from this month's actual levels (not
    // deviations) -- i*(t) = r_star + core_pce(t) + gapCoef*(core_pce(t) -
    // pi_star) - uCoef*(unemployment(t) - u_star). Smoothed into next
    // month's i(t+1) below, mirroring the deviation rule's targetPrev.
    const rStar = fedRule.r_star ?? 1.0;
    const piStar = fedRule.pi_star ?? FED_INFLATION_TARGET;
    const levelGapCoef = fedRule.level_gap_coef ?? 0.5;
    const levelUCoef = fedRule.level_unemployment_coef ?? 1.0;
    const uStar = baselines.nairu;
    iTargetPrev = rStar + valuesAtT.core_pce_yoy + levelGapCoef * (valuesAtT.core_pce_yoy - piStar) - levelUCoef * (unemployment - uStar);
  }

  // B.5 — regime, computed per month over the now-complete monthly arrays.
  // sheet/production_lean reuse the exact Appendix A.4/Phase 2 functions,
  // called once per month instead of once per horizon -- never re-derived.
  const regimeMode = params.regime_mode ?? "sheet";
  let regimeMonthly;
  if (regimeMode === "production_crossover") {
    if (!baselines.cpi_yoy_monthly_history || !baselines.gdp_yoy_quarterly_history) {
      throw new Error('scenarioEngine: regime_mode "production_crossover" requires baselines.cpi_yoy_monthly_history and baselines.gdp_yoy_quarterly_history');
    }
    if (!options.liveStructuralKey) throw new Error('scenarioEngine: regime_mode "production_crossover" requires options.liveStructuralKey');
    if (options.asOfDate == null) throw new Error('scenarioEngine: regime_mode "production_crossover" requires options.asOfDate');
    const calendarMonth0 = new Date(`${options.asOfDate}T00:00:00Z`).getUTCMonth();
    regimeMonthly = computeRegimeCrossover({
      cpiMonthlyHistory: baselines.cpi_yoy_monthly_history,
      cpiBaseline: baselines.cpi_yoy,
      cpiPath: monthlyMetrics.cpi_yoy,
      gdpQuarterlyHistory: baselines.gdp_yoy_quarterly_history,
      gdpBaseline: baselines.gdp_yoy,
      gdpPath: monthlyMetrics.gdp_yoy,
      unemploymentPath: monthlyDerived.unemployment,
      unemploymentBaseline: derivedBaselines.unemployment,
      payrolls3mPath: monthlyDerived.payrolls_3m,
      liveStructuralKey: options.liveStructuralKey,
      calendarMonth0, T,
    });
  } else if (regimeMode === "production_lean") {
    const deadBands = params.regime_dead_bands;
    if (!deadBands) throw new Error('scenarioEngine: regime_mode "production_lean" requires params.regime_dead_bands');
    const regimeReference = params.regime_reference;
    regimeMonthly = [];
    for (let t = 0; t <= T; t++) {
      regimeMonthly.push(productionLeanRegime(
        monthlyMetrics.gdp_yoy[t], monthlyMetrics.cpi_yoy[t],
        monthlyDerived.unemployment[t], monthlyDerived.payrolls_3m[t],
        derivedBaselines.unemployment, regimeReference, deadBands
      ));
    }
  } else {
    const regimeReference = params.regime_reference;
    regimeMonthly = [];
    for (let t = 0; t <= T; t++) {
      regimeMonthly.push(sheetRegimeKey(monthlyMetrics.gdp_yoy[t], monthlyMetrics.cpi_yoy[t], regimeReference).key);
    }
  }
  const regime = { mode: regimeMode, baseline: regimeMonthly[0], h: horizons.map((h) => regimeMonthly[h]), monthly: regimeMonthly };

  // Horizon-sampled view -- same shape/contract as sheet_parity's return,
  // so existing consumers (portfolioImpact.js, the projection/asset tables)
  // work unchanged; `monthly` below carries the full grid for the chart.
  const metricsAtHorizons = {};
  for (const k of PRIMARY_METRIC_KEYS) metricsAtHorizons[k] = horizons.map((h) => monthlyMetrics[k][h]);
  const derivedAtHorizons = {};
  for (const k of Object.keys(monthlyDerived)) derivedAtHorizons[k] = horizons.map((h) => monthlyDerived[k][h]);
  const gatesAtHorizons = horizons.map((h) => (h >= start ? 1 : 0));

  const flags = {};
  const flagH = horizons.includes(12) ? 12 : horizons[horizons.length - 1];
  for (const key of PRIMARY_METRIC_KEYS) {
    const def = metricDefByKey.get(key);
    const f = evalThreshold(def.threshold, monthlyMetrics[key][flagH]);
    if (f != null) flags[key] = f;
  }
  const derivedThresholds = params.derived_thresholds ?? {};
  for (const key of Object.keys(derivedThresholds)) {
    if (monthlyDerived[key]) flags[key] = evalThreshold(derivedThresholds[key], monthlyDerived[key][flagH]);
  }

  const assets = {};
  for (const k of Object.keys(monthlyAssets)) assets[k] = horizons.map((h) => monthlyAssets[k][h]);
  const assetKeys = Object.keys(assets).filter((k) => k !== "cash_frn_no_haircut");
  assets.best = horizons.map((_, i) => assetKeys.reduce((best, k) => (assets[k][i] > assets[best][i] ? k : best), assetKeys[0]));
  assets.worst = horizons.map((_, i) => assetKeys.reduce((worst, k) => (assets[k][i] < assets[worst][i] ? k : worst), assetKeys[0]));

  return {
    horizons, gates: gatesAtHorizons, start_month: start,
    metrics: metricsAtHorizons, derived: derivedAtHorizons, flags, regime, assets,
    monthly: { metrics: monthlyMetrics, derived: monthlyDerived, assets: monthlyAssets, regime: regimeMonthly, gates: monthlyGates },
  };
}

export function runScenario({ params, baselines, scenario, options = {} }) {
  const mode = options.mode ?? "sheet_parity";
  if (mode === "time_stepped") {
    return runTimeStepped({ params, baselines, scenario, options });
  }
  if (mode !== "sheet_parity") {
    throw new Error(`scenarioEngine: mode "${mode}" is not implemented (only "sheet_parity" and "time_stepped" exist).`);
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
