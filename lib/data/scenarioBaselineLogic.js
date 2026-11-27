/**
 * lib/data/scenarioBaselineLogic.js
 *
 * Pure (no I/O, no Supabase import) baseline-shaping logic, split out of
 * lib/data/scenarios.js specifically so it's unit-testable -- importing
 * lib/data/scenarios.js itself triggers lib/supabase.js's top-level
 * createClient() call, which throws without real env vars configured
 * (confirmed: the repo's other Supabase-touching data loader,
 * lib/data/assetReturns.js, has no test file for exactly this reason).
 * scenarios.js imports from here and adds the actual Supabase calls.
 */

// Standard case: read macro_indicators.current_value by name. Phase 0 (JC-3)
// found metadata.data_as_of doesn't exist on any row checked -- the real
// as-of date, where it exists at all, lives under a per-series metadata key
// instead (reference_period for most FRED series). Default fallback when no
// specific key is known for a series: last_fetched_at (when RatioBo's job
// last ran, not when the underlying economic reading is from -- a weaker
// signal, but the only one guaranteed to exist on every row).
export const MACRO_INDICATOR_MAP = {
  gdp_yoy:              { name: "Real GDP Growth" },
  ism_mfg:               { name: "ISM Manufacturing PMI" },
  housing_starts:         { name: "Housing Starts" },
  mortgage_30y:           { name: "30Y Mortgage Rate" },
  y10:                    { name: "10Y Treasury Yield" },
  hy_oas:                 { name: "HY Credit Spread (OAS)" },
  cpi_yoy:                { name: "CPI (YoY)" },
  core_pce_yoy:           { name: "Core PCE (YoY)" },
  ppi_yoy:                { name: "PPI (YoY)" },
  breakeven_10y:          { name: "10Y Breakeven Inflation" },
  umich_sentiment:        { name: "UMich Consumer Sentiment" },
  interest_pct_revenue:   { name: "Interest Expense % of Federal Revenue" },
  unemployment:           { name: "Unemployment Rate" },
  payrolls_3m:            { name: "Payrolls (3M Avg)" },
  output_gap:             { name: "Output Gap" },
  real_ff:                { name: "Real Fed Funds Rate" },
  // Replaces the sheet's hard-coded 5.3 long-Treasury yield. No data_as_of
  // of any kind on this row (metadata only has zscore/change3m_pct) --
  // last_fetched_at is the only fallback available.
  y30_treasury:           { name: "30Y Treasury Yield" },
  // current_value already equals metadata.umich_1yr (confirmed in Phase 0),
  // but read the metadata field explicitly rather than rely on that holding.
  umich_1y_exp:           { name: "Consumer Inflation Expectations", metadataValueKey: "umich_1yr", metadataAsOfKey: "umich_date" },
};

export const STANDARD_KEYS = Object.keys(MACRO_INDICATOR_MAP);

// Placeholder staleness rule pending D-8 (baseline staleness, was open in
// the decisions log through Phase 4): flag anything with no resolvable
// as-of date, or older than 45 days, since no per-series cadence table
// existed yet to implement D-8's actual "cadence x 1.5" proposal. Phase 5e
// resolves D-8 below (CADENCE_DAYS / resolveStale's cadence argument);
// STALE_AFTER_DAYS stays as the fallback for a caller that doesn't pass a
// cadence bucket, so phase0-sheet/v1-live/v2-live stay byte-identical.
export const STALE_AFTER_DAYS = 45;

// D-8 (Phase 5e): the 4 cadence buckets and their day-counts, named
// directly in the spec. Which BUCKET each series falls into is a judgment
// call (not derivable from the DB -- no table records a series' natural
// publication frequency), so that assignment lives in params
// (params.staleness_cadence, model-version-editable), never hardcoded here
// -- only the bucket->days table itself is a fixed constant.
export const CADENCE_DAYS = { daily: 5, weekly: 14, monthly: 45, quarterly: 120 };

export function resolveAsOf(row, meta) {
  if (meta?.metadataAsOfKey) return row.metadata?.[meta.metadataAsOfKey] ?? null;
  return row.metadata?.data_as_of ?? row.last_fetched_at ?? null;
}

// `cadenceBucket`: one of CADENCE_DAYS's keys, or null/undefined to fall
// back to the old flat 45-day threshold (STALE_AFTER_DAYS).
export function resolveStale(asOf, now = Date.now(), cadenceBucket = null) {
  if (!asOf) return true; // can't verify freshness -> treat as stale
  const ageDays = (now - new Date(asOf).getTime()) / 86_400_000;
  const threshold = cadenceBucket && CADENCE_DAYS[cadenceBucket] != null ? CADENCE_DAYS[cadenceBucket] * 1.5 : STALE_AFTER_DAYS;
  return ageDays > threshold;
}

export function makeBaseline(value, asOf, now = Date.now(), cadenceBucket = null) {
  return { value: value != null ? Number(value) : null, data_as_of: asOf, stale: resolveStale(asOf, now, cadenceBucket) };
}

/**
 * Pure row-shaping: takes already-fetched rows (plain objects, no Supabase
 * client involved) and produces the { [engineKey]: {value, data_as_of,
 * stale} } map loadBaselines() returns, plus the dual-candidate
 * nominal_fed_funds entry.
 *
 * @param indicatorRowsByName {Record<string, {current_value, metadata, last_fetched_at}>}
 *   macro_indicators rows, keyed by `name` (one row per STANDARD_KEYS entry, or absent).
 * @param deficitRow {{value_numeric, last_updated}|null}
 *   the big_cycle_metrics row for key='deficit_pct_gdp' (different table/schema -- Phase 0 finding).
 * @param now
 * @param stalenessCadence {Record<string,string>|undefined}
 *   Phase 5e (D-8): params.staleness_cadence, engineKey -> cadence bucket
 *   name. Undefined for phase0-sheet/v1-live/v2-live (falls back to the old
 *   flat 45-day rule for every key, byte-identical to pre-Phase-5).
 */
export function buildBaselines(indicatorRowsByName, deficitRow, now = Date.now(), stalenessCadence = undefined) {
  const baselines = {};
  for (const key of STANDARD_KEYS) {
    const meta = MACRO_INDICATOR_MAP[key];
    const row = indicatorRowsByName[meta.name];
    const cadenceBucket = stalenessCadence?.[key] ?? null;
    if (!row) {
      baselines[key] = makeBaseline(null, null, now, cadenceBucket);
      continue;
    }
    const value = meta.metadataValueKey ? (row.metadata?.[meta.metadataValueKey] ?? row.current_value) : row.current_value;
    baselines[key] = makeBaseline(value, resolveAsOf(row, meta), now, cadenceBucket);
  }

  // deficit_pct_gdp lives in big_cycle_metrics, not macro_indicators --
  // different table, different columns (Phase 0 finding).
  baselines.deficit_pct_gdp = makeBaseline(deficitRow?.value_numeric, deficitRow?.last_updated ?? null, now, stalenessCadence?.deficit_pct_gdp ?? null);

  // Nominal fed funds: no direct series (Phase 0 finding, JC-2). The sheet's
  // own derivation (real_ff + core_pce) is inconsistent with how real_ff is
  // actually computed in this codebase (FEDFUNDS - CPI YoY, not - core PCE,
  // per fetch-macro-data/index.ts:340) -- so don't silently pick one. Expose
  // both candidates; D-9 (Phase 2) picked self_consistent for the engine's
  // fed_funds_carry_base, but this loader still surfaces both for reference.
  const realFf = baselines.real_ff;
  const corePce = baselines.core_pce_yoy;
  const cpi = baselines.cpi_yoy;
  baselines.nominal_fed_funds = {
    sheet_style: makeBaseline(
      realFf.value != null && corePce.value != null ? realFf.value + corePce.value : null,
      realFf.data_as_of, now
    ),
    self_consistent: makeBaseline(
      realFf.value != null && cpi.value != null ? realFf.value + cpi.value : null,
      realFf.data_as_of, now
    ),
    todo: "No direct nominal fed funds series exists. sheet_style matches the prototype's real_ff + core_pce derivation (~3.05 as of Phase 0); self_consistent matches how real_ff is actually computed elsewhere in this codebase, real_ff + cpi_yoy (~3.88 as of Phase 0). D-9 (Phase 2) resolved this for the engine: v1-live's fed_funds_carry_base uses self_consistent.",
  };

  return baselines;
}

/**
 * Pure merge: overlays live values onto a model version's stored params,
 * for the fields that are seed-time snapshots rather than values the engine
 * should trust indefinitely (Phase 2, D-9 items 1/3/4). Only overlays a
 * field when the live source actually has a value -- a stale/missing live
 * fetch degrades to "use the stored snapshot," never to null/NaN.
 */
export function applyLiveOverrides(params, { baselines, regimeReferences } = {}) {
  const next = { ...params };

  if (baselines?.y30_treasury?.value != null) {
    next.asset_model_constants = { ...params.asset_model_constants, long_tsy_yield: baselines.y30_treasury.value };
  }
  if (regimeReferences?.growth_ref_gdp3y != null || regimeReferences?.infl_ref_cpi3y != null) {
    next.regime_reference = {
      growth_ref_gdp3y: regimeReferences.growth_ref_gdp3y ?? params.regime_reference.growth_ref_gdp3y,
      infl_ref_cpi3y: regimeReferences.infl_ref_cpi3y ?? params.regime_reference.infl_ref_cpi3y,
    };
  }
  if (params.fed_funds_carry_base?.mode === "fedfunds_direct" && baselines?.nominal_fed_funds?.self_consistent?.value != null) {
    next.fed_funds_carry_base = { ...params.fed_funds_carry_base, fedfunds_value: baselines.nominal_fed_funds.self_consistent.value };
  }

  return next;
}
