// lib/portfolioImpact.js — Scenario War-Game Phase 4 (docs/specs/
// scenario-wargame.md §4 Phase 4): maps a portfolio's holdings onto the
// engine's 7 asset returns and aggregates a per-portfolio scenario impact.
//
// Pure, deterministic, no I/O (same discipline as scenarioEngine.js) --
// takes already-fetched holdings/bond-duration data and already-computed
// engine results, never touches Supabase itself. lib/data/portfolios.js
// is the I/O wrapper.
//
// Simulator-key -> engine-asset mapping (spec §4 Phase 4 item 2):
//   eq   -> us_equities
//   intl -> us_equities * intl_beta.us_equities_mult + intl_beta.dollar_mult * dxy_pct * gate
//   em   -> us_equities * em_beta.us_equities_mult + em_beta.dollar_mult * dxy_pct * gate
//   nb   -> duration-aware: when a holding's real effective_duration is known
//           (Bond Lens, Phase 0: 13/34 classified holdings populated), linearly
//           interpolate between intermediate_treasuries (at
//           asset_model_constants.int_tsy_duration) and long_treasuries (at
//           long_tsy_duration), clamped at both ends -- a judgment call: the
//           engine only computes bond returns at exactly 2 discrete durations,
//           so this is the most duration-responsive blend obtainable without
//           fabricating a yield curve the data doesn't support. Otherwise,
//           long_treasuries for tickers on params.long_duration_tickers,
//           else intermediate_treasuries.
//   tip  -> tips
//   com  -> commodities
//   gld  -> gold
//   cash -> cash_frn for tickers on params.bill_frn_tickers (T-bill/FRN
//           funds: bill-stress haircut applies), else cash_frn_no_haircut
//           (sweep money-market cash, D-6).
//   alt_* -> not modeled at all (excluded from the return math, not treated
//           as 0%) -- tracked separately as notModeledPct.

import { REGIME_RETURNS } from "./simulatorKeys.js";

function clamp01(x) {
  return Math.max(0, Math.min(1, x));
}

function interpolateBondReturn(duration, intermediateReturn, longReturn, params) {
  const c = params.asset_model_constants;
  const lo = c.int_tsy_duration;
  const hi = c.long_tsy_duration;
  if (hi === lo) return longReturn;
  const t = clamp01((duration - lo) / (hi - lo));
  return intermediateReturn + t * (longReturn - intermediateReturn);
}

function nbReturn(holding, bondDuration, engineAssets, params, i) {
  if (bondDuration != null) {
    return interpolateBondReturn(bondDuration, engineAssets.intermediate_treasuries[i], engineAssets.long_treasuries[i], params);
  }
  const longDurationTickers = params.long_duration_tickers ?? [];
  return longDurationTickers.includes(holding.symbol) ? engineAssets.long_treasuries[i] : engineAssets.intermediate_treasuries[i];
}

function cashReturn(holding, engineAssets, params, i) {
  const billFrnTickers = params.bill_frn_tickers ?? [];
  return billFrnTickers.includes(holding.symbol) ? engineAssets.cash_frn[i] : engineAssets.cash_frn_no_haircut[i];
}

function intlEmReturn(betaConfig, engineAssets, dxyPctRaw, gates, i) {
  return engineAssets.us_equities[i] * betaConfig.us_equities_mult + betaConfig.dollar_mult * dxyPctRaw * gates[i];
}

/**
 * Returns an array of per-horizon returns for one holding, or null if its
 * simulator key is an alt_* bucket (not modeled) or unmapped.
 */
export function holdingReturnSeries(holding, { bondDuration, engineAssets, params, dxyPctRaw, gates }) {
  const key = holding.simulator_key;
  if (!key || key.startsWith("alt_")) return null;
  const horizons = engineAssets.us_equities.length;
  const out = new Array(horizons);
  for (let i = 0; i < horizons; i++) {
    switch (key) {
      case "eq": out[i] = engineAssets.us_equities[i]; break;
      case "intl": out[i] = intlEmReturn(params.intl_beta, engineAssets, dxyPctRaw, gates, i); break;
      case "em": out[i] = intlEmReturn(params.em_beta, engineAssets, dxyPctRaw, gates, i); break;
      case "nb": out[i] = nbReturn(holding, bondDuration, engineAssets, params, i); break;
      case "tip": out[i] = engineAssets.tips[i]; break;
      case "com": out[i] = engineAssets.commodities[i]; break;
      case "gld": out[i] = engineAssets.gold[i]; break;
      case "cash": out[i] = cashReturn(holding, engineAssets, params, i); break;
      default: return null; // unrecognized key -- treat like not-modeled rather than guess
    }
  }
  return out;
}

/**
 * Aggregates one portfolio's scenario impact.
 *
 * @param holdings {Array<{id, symbol, simulator_key, current_value}>}
 * @param bondDurationByHoldingId {Record<string, number>} from bond_instrument_meta.effective_duration
 * @param scenarioResult the engine's runScenario() output for the selected scenario
 * @param baseResult the engine's runScenario() output for the "base" (no-shock) scenario, same params/baselines
 * @param params the active model version's (live-overridden) params
 * @param dxyPctRaw the scenario's raw shocks.dxy_pct (0 for base, by construction)
 */
export function computePortfolioImpact({ holdings, bondDurationByHoldingId, scenarioResult, baseResult, params, dxyPctRaw }) {
  const horizons = scenarioResult.horizons;
  const totalValue = holdings.reduce((s, h) => s + Math.max(0, Number(h.current_value ?? 0)), 0);

  const contributionsByKey = {};
  const baseContributionsByKey = {};
  const weightsByKey = {};
  let altValue = 0;
  let modeledValue = 0;

  for (const h of holdings) {
    const val = Math.max(0, Number(h.current_value ?? 0));
    if (val <= 0 || !h.simulator_key) continue;
    if (h.simulator_key.startsWith("alt_")) { altValue += val; continue; }
    if (totalValue <= 0) continue;

    const bondDuration = bondDurationByHoldingId?.[h.id] ?? null;
    const series = holdingReturnSeries(h, { bondDuration, engineAssets: scenarioResult.assets, params, dxyPctRaw, gates: scenarioResult.gates });
    const baseSeries = holdingReturnSeries(h, { bondDuration, engineAssets: baseResult.assets, params, dxyPctRaw: 0, gates: baseResult.gates });
    if (!series) continue; // unrecognized key -- don't guess, don't silently count as 0

    const weight = val / totalValue;
    modeledValue += val;
    const key = h.simulator_key;
    contributionsByKey[key] = contributionsByKey[key] ?? horizons.map(() => 0);
    baseContributionsByKey[key] = baseContributionsByKey[key] ?? horizons.map(() => 0);
    weightsByKey[key] = (weightsByKey[key] ?? 0) + weight;
    for (let i = 0; i < horizons.length; i++) {
      contributionsByKey[key][i] += weight * series[i];
      baseContributionsByKey[key][i] += weight * baseSeries[i];
    }
  }

  const portfolioReturn = horizons.map((_, i) => Object.values(contributionsByKey).reduce((s, arr) => s + arr[i], 0));
  const baseReturn = horizons.map((_, i) => Object.values(baseContributionsByKey).reduce((s, arr) => s + arr[i], 0));
  const diffVsBase = horizons.map((_, i) => portfolioReturn[i] - baseReturn[i]);

  const biggestDrag = horizons.map((_, i) => {
    let worstKey = null;
    let worstVal = Infinity;
    for (const [k, arr] of Object.entries(contributionsByKey)) {
      if (arr[i] < worstVal) { worstVal = arr[i]; worstKey = k; }
    }
    return worstKey ? { key: worstKey, contribution: worstVal } : null;
  });

  return {
    totalValue, modeledValue, altValue,
    notModeledPct: totalValue > 0 ? (altValue / totalValue) * 100 : 0,
    weightsByKey, contributionsByKey, portfolioReturn, baseReturn, diffVsBase, biggestDrag,
  };
}

/**
 * Cross-check column (spec item 5): what REGIME_RETURNS (annual %, a
 * domain-knowledge table, not the engine's own math) implies for the
 * regime the engine assigns at each horizon, pro-rated to that horizon and
 * weighted by the same per-key portfolio weights. Explicitly a different
 * approach shown for comparison -- never blended into portfolioReturn.
 */
export function computeRegimeTableView({ weightsByKey, regimeKeyPerHorizon, horizons }) {
  return horizons.map((h, i) => {
    const regimeKey = regimeKeyPerHorizon[i];
    const table = regimeKey ? REGIME_RETURNS[regimeKey] : null;
    if (!table) return null;
    let total = 0;
    for (const [key, w] of Object.entries(weightsByKey)) {
      total += w * (table[key] ?? 0) * (h / 12);
    }
    return total;
  });
}
