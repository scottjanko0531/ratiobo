#!/usr/bin/env node
// Scenario War-Game Phase 7c/7d: runs every replay episode through the
// real time_stepped engine (v3-live params) in two modes -- Run A
// (realized Fed path, fedFeedback:false) and Run B (fedFeedback:true, no
// realized path) -- and scores both against the Phase 7d criteria, which
// were committed to the decisions log BEFORE this script was written.
//
// No parameter changes: this script only reads v3-live's params, never
// edits any sensitivity/lag/Fed-rule value.
//
// Usage: node scripts/replay-run-and-score.mjs
// Reads:  tests/fixtures/replay-history.json, tests/fixtures/replay-episodes.json,
//         tests/fixtures/scenario-params-v3-live-2026-11.json
// Writes: tests/fixtures/replay-scores.json

import { readFileSync, writeFileSync } from "node:fs";
import { runScenario } from "../lib/scenarioEngine.js";

const history = JSON.parse(readFileSync(new URL("../tests/fixtures/replay-history.json", import.meta.url)));
const episodesFixture = JSON.parse(readFileSync(new URL("../tests/fixtures/replay-episodes.json", import.meta.url)));
const v3Params = JSON.parse(readFileSync(new URL("../tests/fixtures/scenario-params-v3-live-2026-11.json", import.meta.url)));
// production_crossover needs live crossover inputs this script doesn't
// supply (regime isn't a Phase 7d scored metric) -- same simplification
// used by tests/scenarioTimeStepped.test.js for non-regime-crossover tests.
const REPLAY_PARAMS = { ...v3Params, regime_mode: "production_lean" };

const SCORED_METRICS = ["gdp_yoy", "housing_starts", "cpi_yoy", "core_pce_yoy", "ppi_yoy", "breakeven_10y", "umich_1y_exp", "umich_sentiment", "unemployment", "payrolls_3m"];
const DERIVED_BASELINE_KEYS = ["unemployment", "payrolls_3m", "output_gap", "real_ff"];
const PRIMARY_METRIC_KEYS = v3Params.metrics.map((m) => m.key); // includes ism_mfg, which has no history -- falls back to the model's own seeded baseline (see below), unscored regardless
const HORIZONS = [3, 6, 12, 24];

// Real historical FOMC decision months (not v3-live's 2026-2028 forward
// calendar, which is meaningless for a 2011-2025 replay). Month-level
// granularity only, matching the day-of-month convention already used for
// v3-live's own fomc_dates: a 2-day meeting is keyed to its SECOND day's
// month (e.g. Jul 31-Aug 1 -> August). Compiled from the Fed's own posted
// historical meeting calendars (federalreserve.gov press releases),
// cross-checked against aggregator coverage -- these are settled historical
// record, not a forward guess, so (unlike Phase 5's 2027-2028 FOMC dates)
// there's no "ask Scott" situation here. 2020 also had two emergency
// intermeeting cuts (Mar 3 and Mar 15) -- both already fall in March, the
// same month as that year's regularly scheduled Mar 17-18 meeting, so they
// don't add a new decision month.
const FOMC_DECISION_MONTHS = {
  2011: [1, 3, 4, 6, 8, 9, 11, 12],
  2012: [1, 3, 4, 6, 8, 9, 10, 12],
  2013: [1, 3, 5, 6, 7, 9, 10, 12],
  2014: [1, 3, 4, 6, 7, 9, 10, 12],
  2015: [1, 3, 4, 6, 7, 9, 10, 12],
  2016: [1, 3, 4, 6, 7, 9, 11, 12],
  2018: [1, 3, 5, 6, 8, 9, 11, 12],
  2019: [1, 3, 5, 6, 7, 9, 10, 12],
  2020: [1, 3, 4, 6, 7, 9, 11, 12],
  2022: [1, 3, 5, 6, 7, 9, 11, 12],
  2023: [2, 3, 5, 6, 7, 9, 11, 12],
  2024: [1, 3, 5, 6, 7, 9, 11, 12],
  2025: [1, 3, 5, 6, 7, 9, 10, 12],
};
function historicalFomcDatesForWindow(startDate, months) {
  const start = new Date(`${startDate}T00:00:00Z`);
  const dates = [];
  for (let m = 0; m <= months + 1; m++) {
    const d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + m, 15));
    const decisionMonths = FOMC_DECISION_MONTHS[d.getUTCFullYear()];
    if (decisionMonths?.includes(d.getUTCMonth() + 1)) dates.push(d.toISOString().slice(0, 10));
  }
  return [...new Set(dates)];
}

function monthsAfter(dateStr, n) {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toISOString().slice(0, 10);
}
function valueAt(key, dateStr) {
  const s = history.series[key];
  if (!s) return null;
  const row = s.monthly.find((r) => r.date === dateStr);
  return row?.value ?? null;
}

function buildBaselines(startDate) {
  const baselines = {};
  for (const key of [...PRIMARY_METRIC_KEYS, ...DERIVED_BASELINE_KEYS]) {
    const v = valueAt(key, startDate);
    if (v != null) { baselines[key] = v; continue; }
    // ism_mfg (and anything else genuinely missing history) falls back to
    // the model's own seeded baseline -- a necessary engine input, not a
    // scored value (ism_mfg is excluded from SCORED_METRICS regardless).
    const def = v3Params.metrics.find((m) => m.key === key);
    baselines[key] = def?.baseline ?? v3Params.derived_baselines?.[key] ?? null;
  }
  return baselines;
}

// Historical materiality threshold (spec 7d criterion 1): stdev of the
// metric's own 12-month differences across its FULL available history,
// not just the replay window -- "that series' historical 12-month
// standard deviation."
function historical12moStdev(key) {
  const monthly = history.series[key]?.monthly;
  if (!monthly) return null;
  const byDate = new Map(monthly.map((r) => [r.date, r.value]));
  const diffs = [];
  for (const { date, value } of monthly) {
    const prior = byDate.get(monthsAfter(date, -12));
    if (prior != null) diffs.push(value - prior);
  }
  if (diffs.length < 2) return null;
  const mean = diffs.reduce((a, b) => a + b, 0) / diffs.length;
  const variance = diffs.reduce((a, b) => a + (b - mean) ** 2, 0) / diffs.length;
  return Math.sqrt(variance);
}

function runEpisode(episodeKey, episode) {
  const start = episode.start_month_date;
  const baselines = buildBaselines(start);
  const scenarioBase = { key: episodeKey, start_month_override: 0, shocks: episode.shocks };

  const runA = runScenario({
    params: REPLAY_PARAMS, baselines,
    scenario: { ...scenarioBase, shock_profiles: episode.shock_profiles }, // realized ff_bp array
    options: { mode: "time_stepped", fedFeedback: false, legacyGap: false },
  });
  // Run B's Fed rule needs REAL historical FOMC months for this episode's
  // own 24-month window -- v3-live's own fomc_dates (2026-2028) are
  // meaningless for a 2011-2025 replay, so this swaps in the real
  // historical calendar for just this run.
  const runBParams = { ...REPLAY_PARAMS, fomc_dates: historicalFomcDatesForWindow(start, 24) };
  const runB = runScenario({
    params: runBParams, baselines,
    scenario: { ...scenarioBase, shock_profiles: {} }, // no realized path -- let the Fed rule decide
    options: { mode: "time_stepped", fedFeedback: true, legacyGap: false, asOfDate: start },
  });

  const cellsByRun = { A: [], B: [] };
  for (const [runLabel, result] of [["A", runA], ["B", runB]]) {
    for (const metric of SCORED_METRICS) {
      const baseline = baselines[metric];
      for (const h of HORIZONS) {
        const realized = valueAt(metric, monthsAfter(start, h));
        // unemployment/payrolls_3m are DERIVED fields, not primary metrics -- the rest live in .metrics.
        const predicted = (result.monthly.metrics[metric] ?? result.monthly.derived[metric])[h];
        const predictedDelta = predicted - baseline;
        const realizedDelta = realized == null ? null : realized - baseline;
        cellsByRun[runLabel].push({ episode: episodeKey, metric, horizon: h, baseline, predicted, realized, predictedDelta, realizedDelta });
      }
    }
  }
  return cellsByRun;
}

function scoreCells(cells) {
  const stdevByMetric = Object.fromEntries(SCORED_METRICS.map((m) => [m, historical12moStdev(m)]));
  const materialCells = cells.filter((c) => c.realizedDelta != null && stdevByMetric[c.metric] != null && Math.abs(c.realizedDelta) > 0.25 * stdevByMetric[c.metric]);

  const directionCorrect = materialCells.filter((c) => Math.sign(c.predictedDelta) === Math.sign(c.realizedDelta) || (c.predictedDelta === 0 && c.realizedDelta === 0));
  const magnitudeOk = materialCells.filter((c) => {
    if (c.realizedDelta === 0) return c.predictedDelta === 0;
    const ratio = c.predictedDelta / c.realizedDelta;
    return ratio >= 0.5 && ratio <= 2 && Math.sign(c.predictedDelta) === Math.sign(c.realizedDelta);
  });

  const allCells = cells.filter((c) => c.realizedDelta != null);
  const maeEngine = allCells.length ? allCells.reduce((s, c) => s + Math.abs(c.predictedDelta - c.realizedDelta), 0) / allCells.length : null;
  const maeNaive = allCells.length ? allCells.reduce((s, c) => s + Math.abs(0 - c.realizedDelta), 0) / allCells.length : null;
  const beatsNaivePairs = allCells.filter((c) => Math.abs(c.predictedDelta - c.realizedDelta) < Math.abs(0 - c.realizedDelta));

  return {
    criterion1_direction: { materialCellCount: materialCells.length, correctCount: directionCorrect.length, rate: materialCells.length ? directionCorrect.length / materialCells.length : null, pass: materialCells.length ? directionCorrect.length / materialCells.length >= 0.70 : null },
    criterion2_magnitude: { materialCellCount: materialCells.length, withinFactor2Count: magnitudeOk.length, rate: materialCells.length ? magnitudeOk.length / materialCells.length : null, pass: materialCells.length ? magnitudeOk.length / materialCells.length >= 0.50 : null },
    criterion3_beats_naive: { pairCount: allCells.length, beatCount: beatsNaivePairs.length, rate: allCells.length ? beatsNaivePairs.length / allCells.length : null, pass: allCells.length ? beatsNaivePairs.length / allCells.length >= 0.60 : null, maeEngine, maeNaive },
  };
}

const results = {};
for (const [episodeKey, episode] of Object.entries(episodesFixture.episodes)) {
  console.log(`Running ${episodeKey} (${episode.start_month_date})...`);
  results[episodeKey] = runEpisode(episodeKey, episode);
}

const perEpisodeScores = {};
for (const [episodeKey, cellsByRun] of Object.entries(results)) {
  perEpisodeScores[episodeKey] = { A: scoreCells(cellsByRun.A), B: scoreCells(cellsByRun.B) };
}

const allCellsA = Object.values(results).flatMap((r) => r.A);
const allCellsB = Object.values(results).flatMap((r) => r.B);
const overallScores = { A: scoreCells(allCellsA), B: scoreCells(allCellsB) };

const output = {
  generated_at: new Date().toISOString(),
  scored_metrics: SCORED_METRICS,
  horizons: HORIZONS,
  stdev_by_metric: Object.fromEntries(SCORED_METRICS.map((m) => [m, historical12moStdev(m)])),
  cells: results,
  per_episode_scores: perEpisodeScores,
  overall_scores: overallScores,
};
writeFileSync(new URL("../tests/fixtures/replay-scores.json", import.meta.url), JSON.stringify(output, null, 1));

console.log("\n=== Overall (all 7 episodes pooled) ===");
for (const run of ["A", "B"]) {
  console.log(`Run ${run}: direction ${(overallScores[run].criterion1_direction.rate * 100).toFixed(1)}% (${overallScores[run].criterion1_direction.pass ? "PASS" : "FAIL"}), magnitude ${(overallScores[run].criterion2_magnitude.rate * 100).toFixed(1)}% (${overallScores[run].criterion2_magnitude.pass ? "PASS" : "FAIL"}), beats-naive ${(overallScores[run].criterion3_beats_naive.rate * 100).toFixed(1)}% (${overallScores[run].criterion3_beats_naive.pass ? "PASS" : "FAIL"})`);
}
console.log("\nWrote tests/fixtures/replay-scores.json");
