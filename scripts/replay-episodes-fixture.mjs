#!/usr/bin/env node
// Scenario War-Game Phase 7b: derives each replay episode's shock vector
// (and the realized Fed path) PROGRAMMATICALLY from tests/fixtures/
// replay-history.json -- never hand-typed, so the numbers are exactly
// reproducible from the history fixture and the documented measurement
// rule below, not eyeballed.
//
// Usage: node scripts/replay-episodes-fixture.mjs
// Reads:  tests/fixtures/replay-history.json
// Writes: tests/fixtures/replay-episodes.json

import { readFileSync, writeFileSync } from "node:fs";

const history = JSON.parse(readFileSync(new URL("../tests/fixtures/replay-history.json", import.meta.url)));

function monthsAfter(dateStr, n) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 10);
}

function valueAt(key, dateStr) {
  const row = history.series[key]?.monthly.find((r) => r.date === dateStr);
  return row?.value ?? null;
}

// Monthly series (daily/weekly/monthly-native): 1-2mo window. The engine's
// shock keys are ALL "change from the gate's reference point", so every
// measurement is value(start + lagMonths) - value(start) (or %% change for
// pct-denominated shocks), per the spec's "measured from the actual data
// over the episode's first 1-2 months" instruction.
function bpChange(key, start, lagMonths) {
  const a = valueAt(key, start);
  const b = valueAt(key, monthsAfter(start, lagMonths));
  if (a == null || b == null) return null;
  return Math.round((b - a) * 100 * 100) / 100; // pp -> bp, 2dp
}
// For series already stored in bp (shock_bill_stress_bp_spread is built
// that way in replay-history-fixture.mjs), a plain difference -- no *100
// unit conversion, unlike bpChange() above which expects a raw %% level.
function rawDiff(key, start, lagMonths) {
  const a = valueAt(key, start);
  const b = valueAt(key, monthsAfter(start, lagMonths));
  if (a == null || b == null) return null;
  return Math.round((b - a) * 100) / 100;
}
function pctChange(key, start, lagMonths) {
  const a = valueAt(key, start);
  const b = valueAt(key, monthsAfter(start, lagMonths));
  if (a == null || b == null || a === 0) return null;
  return Math.round(((b / a - 1) * 100) * 100) / 100;
}
// Quarterly-sourced shocks (tariff_pp, demand_pp_gdp, deficit_pp_gdp) are
// held flat within a quarter in the history fixture, so a 1-2mo window
// often captures zero quarter-over-quarter movement by construction.
// Documented adaptation: measure these over the first full quarter
// transition after the start month instead (still "the episode's early
// data", just the smallest window where quarterly series can move at all).
function ppChangeNextQuarter(key, start) {
  const a = valueAt(key, start);
  const b = valueAt(key, monthsAfter(start, 3));
  if (a == null || b == null) return null;
  return Math.round((b - a) * 100) / 100;
}

function realizedFfPath(start, maxMonth) {
  const base = valueAt("shock_ff_bp", start);
  const path = [];
  for (let t = 0; t <= maxMonth; t++) {
    const v = valueAt("shock_ff_bp", monthsAfter(start, t));
    path.push(v == null || base == null ? null : Math.round((v - base) * 100 * 100) / 100);
  }
  // Trailing nulls (ran past the end of available history) hold the last known value.
  for (let t = path.length - 1; t >= 1; t--) if (path[t] == null) path[t] = path[t - 1];
  return path;
}

const MEASUREMENT_RULES = {
  y10_bp: { fn: (start) => bpChange("shock_y10_bp", start, 1), window: "+1mo", note: "GS10 level change, converted to bp" },
  oil_pct: { fn: (start) => pctChange("shock_oil_pct", start, 2), window: "+2mo", note: "MCOILWTICO %% change (oil moves need a bit more than 1mo to clear monthly-average noise)" },
  ff_bp: { fn: () => 0, window: "n/a", note: "NOT a step shock here -- the realized path is supplied separately as an exogenous ff_bp shock_profile (array), per spec 7b" },
  tariff_pp: { fn: (start) => ppChangeNextQuarter("shock_tariff_pp_effective_rate", start), window: "+1 quarter (quarterly-sourced series)", note: "customs duties / imports ratio change, pp" },
  dxy_pct: { fn: (start) => pctChange("shock_dxy_pct", start, 1), window: "+1mo", note: "DTWEXBGS %% change" },
  spx_pct: { fn: (start) => pctChange("shock_spx_pct", start, 1), window: "+1mo", note: "NASDAQCOM %% change (substitute for SPX, see replay-history.json)" },
  deficit_pp_gdp: { fn: (start) => ppChangeNextQuarter("shock_deficit_pp_gdp", start), window: "+1 quarter (quarterly-sourced series)", note: "monthly deficit annualized / nominal GDP, pp change" },
  hy_bp: { fn: (start) => bpChange("shock_hy_bp", start, 1), window: "+1mo", note: "BAA10Y change, bp (substitute for HY OAS, see replay-history.json)" },
  demand_pp_gdp: { fn: (start) => ppChangeNextQuarter("shock_demand_pp_gdp_yoy", start), window: "+1 quarter (quarterly-sourced series)", note: "constructed private-demand composite YoY growth, pp change" },
  bill_stress_bp: { fn: (start) => rawDiff("shock_bill_stress_bp_spread", start, 1), window: "+1mo", note: "TB3MS - FEDFUNDS spread change, bp (series already stored in bp) -- expected near 0 except around debt-ceiling X-dates" },
};

const EPISODES = [
  { key: "debt_ceiling_2011", start: "2011-07-01", what_it_tests: "Bill stress, equity shock, the downgrade" },
  { key: "taper_tantrum_2013", start: "2013-05-01", what_it_tests: "10Y shock with no growth shock" },
  { key: "oil_collapse_2014", start: "2014-07-01", what_it_tests: "Oil -50%%, dollar up" },
  { key: "tariffs_2018", start: "2018-03-01", what_it_tests: "Tariff and dollar channels" },
  { key: "hikes_oil_2022", start: "2022-03-01", what_it_tests: "Fed, oil and dollar together" },
  { key: "debt_ceiling_2023", start: "2023-05-01", what_it_tests: "Bill stress, mild version" },
  { key: "term_premium_2023", start: "2023-08-01", what_it_tests: "10Y +100bp with no Fed move" },
];

const MAX_MONTH = 24;

const episodes = {};
for (const ep of EPISODES) {
  const shocks = {};
  const measurement = {};
  for (const [shockKey, rule] of Object.entries(MEASUREMENT_RULES)) {
    const v = rule.fn(ep.start);
    shocks[shockKey] = v ?? 0;
    measurement[shockKey] = { value: v, window: rule.window, note: rule.note, missing: v == null };
  }
  const realizedFfBp = realizedFfPath(ep.start, MAX_MONTH);
  episodes[ep.key] = {
    start_month_date: ep.start,
    what_it_tests: ep.what_it_tests,
    shocks,
    shock_profiles: { ff_bp: { kind: "array", values: realizedFfBp } }, // every other shock uses the engine's default "step" profile
    realized_ff_bp_path: realizedFfBp,
    measurement,
  };
}

writeFileSync(new URL("../tests/fixtures/replay-episodes.json", import.meta.url), JSON.stringify({ as_of: history.as_of, episodes }, null, 1));
console.log(`Wrote tests/fixtures/replay-episodes.json: ${Object.keys(episodes).length} episodes.`);
for (const [key, ep] of Object.entries(episodes)) {
  console.log(`  ${key} (${ep.start_month_date}): shocks=${JSON.stringify(ep.shocks)}`);
}
