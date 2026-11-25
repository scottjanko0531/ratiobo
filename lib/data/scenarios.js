/**
 * lib/data/scenarios.js
 *
 * Loads live baselines for the Scenario War-Game engine (scenarioEngine.js)
 * from the tables Phase 0 mapped them to (docs/specs/scenario-wargame.md
 * §4 Phase 0, and the decisions log's mapping table / JC-1..JC-6).
 *
 * This is the ONLY place that knows about macro_indicators/big_cycle_metrics/
 * macro_regime_history schema quirks -- scenarioEngine.js stays pure and
 * never touches Supabase. Not exercised by the golden-parity test (that
 * uses the frozen fixture baselines per the spec); this module is real and
 * callable, for Phase 3's War Game page to use directly.
 *
 * The actual row-shaping logic (and the pure applyLiveOverrides merge) lives
 * in ./scenarioBaselineLogic.js, split out specifically so it's unit-
 * testable without a live Supabase connection -- see that file's header.
 */

import { supabase } from "../supabase.js";
import { STANDARD_KEYS, MACRO_INDICATOR_MAP, buildBaselines } from "./scenarioBaselineLogic.js";

export { applyLiveOverrides } from "./scenarioBaselineLogic.js";

let _promise = null;

/**
 * Returns { [engineKey]: { value, data_as_of, stale } } for all 18 baseline
 * keys the engine needs, PLUS a `nominal_fed_funds` entry shaped differently
 * (see scenarioBaselineLogic.js) because no direct series exists for it.
 */
export async function loadBaselines() {
  if (_promise) return _promise;
  _promise = _load().catch((err) => {
    _promise = null; // allow retry after a transient failure
    throw err;
  });
  return _promise;
}

export function invalidateBaselineCache() {
  _promise = null;
}

async function _load() {
  const names = STANDARD_KEYS.map((k) => MACRO_INDICATOR_MAP[k].name);
  const [
    { data: indicatorRows, error: indicatorErr },
    { data: deficitRow, error: deficitErr },
  ] = await Promise.all([
    supabase
      .from("macro_indicators")
      .select("name, current_value, metadata, last_fetched_at")
      .in("name", names),
    // deficit_pct_gdp lives in big_cycle_metrics, not macro_indicators --
    // different table, different columns (Phase 0 finding).
    supabase
      .from("big_cycle_metrics")
      .select("value_numeric, last_updated")
      .eq("key", "deficit_pct_gdp")
      .maybeSingle(),
  ]);

  if (indicatorErr) throw new Error(`macro_indicators: ${indicatorErr.message}`);
  if (deficitErr) throw new Error(`big_cycle_metrics: ${deficitErr.message}`);

  const byName = Object.fromEntries((indicatorRows ?? []).map((r) => [r.name, r]));
  return buildBaselines(byName, deficitRow ?? null);
}

/**
 * Returns the live regime references (Phase 0 §2 / D-2 / D-9): the slow
 * line of macro_regime_history's fast/slow crossover, stored under the
 * gdp_3y_avg/cpi_3y_avg column names despite no longer holding literal
 * 3-year averages (see decisions log JC-6). This is what v1-live's
 * regime_reference should be refreshed from before invoking the engine --
 * the model-version row's stored value is a seed-time snapshot, not a
 * live value (see scenario-params-v1-live-2026-11.json's note field).
 */
export async function loadRegimeReferences() {
  const { data, error } = await supabase
    .from("macro_regime_history")
    .select("period_date, gdp_3y_avg, cpi_3y_avg")
    .order("period_date", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`macro_regime_history: ${error.message}`);
  if (!data) return { growth_ref_gdp3y: null, infl_ref_cpi3y: null, as_of: null };
  return {
    growth_ref_gdp3y: data.gdp_3y_avg != null ? Number(data.gdp_3y_avg) : null,
    infl_ref_cpi3y: data.cpi_3y_avg != null ? Number(data.cpi_3y_avg) : null,
    as_of: data.period_date,
  };
}
