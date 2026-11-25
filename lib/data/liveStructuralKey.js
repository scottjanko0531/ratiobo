/**
 * lib/data/liveStructuralKey.js
 *
 * Fetches today's live production `structural_key` for the War Game page's
 * "RatioBo's official call" row (Phase 3, D-2 display requirements) --
 * NOT the engine's `production_lean` proxy. Reuses the already-tested,
 * already-drift-checked classifier pieces from lib/simulatorKeys.js
 * (resolveAxisState, isLaborDeteriorating, GROWTH_MIN_GAP, CPI_MIN_GAP)
 * against freshly-fetched macro_indicators values, mirroring
 * detectRegimeKeyLive in get-regime-analysis/fetch-macro-data exactly --
 * rather than calling get-regime-analysis itself, which also generates an
 * LLM narrative and is too heavy/slow for a page-load read of one field.
 *
 * Simplification, logged here rather than silently: when either axis is in
 * Persistence, the production edge functions fall back to a "last
 * confirmed regime" anchor computed a third way (detectRegimeKeyRaw, using
 * raw GDP/CPI vs a potential-GDP floor and the 10Y breakeven). This loader
 * does NOT replicate that third path -- it reports `key: null` with a
 * `reason` string instead, which is honest (no forced quadrant) even if
 * less complete than the live /macro page's own display in that case.
 */

import { supabase } from "../supabase.js";
import { resolveAxisState, isLaborDeteriorating, GROWTH_MIN_GAP, CPI_MIN_GAP } from "../simulatorKeys.js";

const NAMES = [
  "GDP Growth (2Q Avg)", "GDP Growth (4Q Avg)",
  "CPI Growth (3M Avg)", "CPI Growth (9M Avg)",
  "Payrolls (3M Avg)", "Unemployment Rate Trend", "Initial Jobless Claims Trend",
];

export async function loadLiveStructuralKey() {
  const { data, error } = await supabase.from("macro_indicators").select("name, current_value").in("name", NAMES);
  if (error) throw new Error(`macro_indicators: ${error.message}`);
  const byName = Object.fromEntries(
    (data ?? []).map((r) => [r.name, r.current_value != null ? Number(r.current_value) : null])
  );

  const gdpFast = byName["GDP Growth (2Q Avg)"];
  const gdpSlow = byName["GDP Growth (4Q Avg)"];
  const cpiFast = byName["CPI Growth (3M Avg)"];
  const cpiSlow = byName["CPI Growth (9M Avg)"];
  if (gdpFast == null || gdpSlow == null || cpiFast == null || cpiSlow == null) {
    return { key: null, reason: "one or more live crossover inputs are missing" };
  }

  const growthAxis = resolveAxisState(gdpFast, gdpSlow, GROWTH_MIN_GAP);
  const inflAxis = resolveAxisState(cpiFast, cpiSlow, CPI_MIN_GAP);
  if (growthAxis.persistence || inflAxis.persistence) {
    const which = growthAxis.persistence && inflAxis.persistence ? "both axes" : growthAxis.persistence ? "the growth axis" : "the inflation axis";
    return { key: null, reason: `Persistence on ${which} -- no new confirmed signal (carries the prior regime forward)` };
  }

  const vetoed = isLaborDeteriorating(
    byName["Payrolls (3M Avg)"], byName["Unemployment Rate Trend"], byName["Initial Jobless Claims Trend"]
  );
  const growing = growthAxis.up === true && !vetoed;
  const rising = inflAxis.up === true;
  const key = growing && !rising ? "rg_fi" : growing && rising ? "rg_ri" : !growing && rising ? "fg_ri" : "fg_fi";
  return { key, reason: null };
}
