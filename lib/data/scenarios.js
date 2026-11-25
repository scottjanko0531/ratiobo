/**
 * lib/data/scenarios.js
 *
 * Loads live baselines for the Scenario War-Game engine (scenarioEngine.js)
 * from the tables Phase 0 mapped them to (docs/specs/scenario-wargame.md
 * §4 Phase 0, and the decisions log's mapping table / JC-1..JC-6).
 *
 * This is the ONLY place that knows about macro_indicators/big_cycle_metrics
 * schema quirks -- scenarioEngine.js stays pure and never touches Supabase.
 * Not exercised by the golden-parity test (that uses the frozen fixture
 * baselines per the spec); this module is real and callable, for Phase 3's
 * War Game page to use directly.
 */

import { supabase } from "../supabase.js";

// Standard case: read macro_indicators.current_value by name. Phase 0 (JC-3)
// found metadata.data_as_of doesn't exist on any row checked -- the real
// as-of date, where it exists at all, lives under a per-series metadata key
// instead (reference_period for most FRED series). Default fallback when no
// specific key is known for a series: last_fetched_at (when RatioBo's job
// last ran, not when the underlying economic reading is from -- a weaker
// signal, but the only one guaranteed to exist on every row).
const MACRO_INDICATOR_MAP = {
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

const STANDARD_KEYS = Object.keys(MACRO_INDICATOR_MAP);

// Placeholder staleness rule pending D-8 (baseline staleness, still open in
// the decisions log): flag anything with no resolvable as-of date, or older
// than 45 days, since no per-series cadence table exists yet to implement
// D-8's actual "cadence + 50%" proposal. Revisit once D-8 is decided.
const STALE_AFTER_DAYS = 45;

function resolveAsOf(row, meta) {
  if (meta?.metadataAsOfKey) return row.metadata?.[meta.metadataAsOfKey] ?? null;
  return row.metadata?.data_as_of ?? row.last_fetched_at ?? null;
}

function resolveStale(asOf) {
  if (!asOf) return true; // can't verify freshness -> treat as stale
  const ageDays = (Date.now() - new Date(asOf).getTime()) / 86_400_000;
  return ageDays > STALE_AFTER_DAYS;
}

function makeBaseline(value, asOf) {
  return { value: value != null ? Number(value) : null, data_as_of: asOf, stale: resolveStale(asOf) };
}

let _promise = null;

/**
 * Returns { [engineKey]: { value, data_as_of, stale } } for all 18 baseline
 * keys the engine needs, PLUS a `nominal_fed_funds` entry shaped differently
 * (see below) because no direct series exists for it.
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

  const baselines = {};
  for (const key of STANDARD_KEYS) {
    const meta = MACRO_INDICATOR_MAP[key];
    const row = byName[meta.name];
    if (!row) {
      baselines[key] = makeBaseline(null, null);
      continue;
    }
    const value = meta.metadataValueKey ? (row.metadata?.[meta.metadataValueKey] ?? row.current_value) : row.current_value;
    baselines[key] = makeBaseline(value, resolveAsOf(row, meta));
  }

  baselines.deficit_pct_gdp = makeBaseline(deficitRow?.value_numeric, deficitRow?.last_updated ?? null);

  // Nominal fed funds: no direct series (Phase 0 finding, JC-2). The sheet's
  // own derivation (real_ff + core_pce) is inconsistent with how real_ff is
  // actually computed in this codebase (FEDFUNDS - CPI YoY, not - core PCE,
  // per fetch-macro-data/index.ts:340) -- so don't silently pick one. Expose
  // both candidates and leave the choice open.
  // TODO(D-nominal-ff, see scenario-wargame-decisions.md JC-2): pick one of
  // these as "the" nominal_fed_funds value once Scott decides, or confirm
  // Appendix A truly never needs a single resolved number (it doesn't appear
  // to consume one directly in sheet-parity mode).
  const realFf = baselines.real_ff;
  const corePce = baselines.core_pce_yoy;
  const cpi = baselines.cpi_yoy;
  baselines.nominal_fed_funds = {
    sheet_style: makeBaseline(
      realFf.value != null && corePce.value != null ? realFf.value + corePce.value : null,
      realFf.data_as_of
    ),
    self_consistent: makeBaseline(
      realFf.value != null && cpi.value != null ? realFf.value + cpi.value : null,
      realFf.data_as_of
    ),
    todo: "No direct nominal fed funds series exists. sheet_style matches the prototype's real_ff + core_pce derivation (~3.05 as of Phase 0); self_consistent matches how real_ff is actually computed elsewhere in this codebase, real_ff + cpi_yoy (~3.88 as of Phase 0). Scott to decide which is \"the\" value -- see decisions log JC-2. Not resolved here; Appendix A's formulas don't appear to consume a single nominal-ff baseline directly in sheet-parity mode.",
  };

  return baselines;
}
