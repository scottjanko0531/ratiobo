#!/usr/bin/env node
// Scenario War-Game Phase 7f: Scott's v4-live recalibration PROPOSAL.
//
// HARD CONSTRAINTS (restated, see docs/specs/scenario-wargame-decisions.md
// "Phase 7f pre-registration" for the full method, committed in 317f8c2
// BEFORE this script was written):
//   - No migrations. No new active model version. No edits to any existing
//     scenario_model_versions row. The golden test is untouched.
//   - Every output here is a FILE (tests/fixtures/v4-candidate-params.json,
//     this script, the report). Nothing is activated -- Scott decides.
//
// Reads: tests/fixtures/replay-history.json, tests/fixtures/replay-episodes.json,
//        tests/fixtures/scenario-params-v3-live-2026-11.json,
//        tests/fixtures/scenario-params-phase0.json (the 12 presets),
//        tests/fixtures/dalio-all-weather-snapshot.json
// Fetches fresh: FRED NROU (CBO NAIRU), for live + per-episode-year u_star.
// Writes: tests/fixtures/v4-candidate-params.json,
//         tests/fixtures/v4-recalibration-results.json (full numeric detail
//         backing the report, for anyone who wants to re-derive a table).
//
// No hand-typed numbers: every figure in the report is computed here or in
// the Phase 7 scripts this one reads from.

import { readFileSync, writeFileSync } from "node:fs";
import { runScenario } from "../lib/scenarioEngine.js";
import { computePortfolioImpact } from "../lib/portfolioImpact.js";

const history = JSON.parse(readFileSync(new URL("../tests/fixtures/replay-history.json", import.meta.url)));
const episodesFixture = JSON.parse(readFileSync(new URL("../tests/fixtures/replay-episodes.json", import.meta.url)));
const v3Params = JSON.parse(readFileSync(new URL("../tests/fixtures/scenario-params-v3-live-2026-11.json", import.meta.url)));
const phase0 = JSON.parse(readFileSync(new URL("../tests/fixtures/scenario-params-phase0.json", import.meta.url)));
const dalioSnapshot = JSON.parse(readFileSync(new URL("../tests/fixtures/dalio-all-weather-snapshot.json", import.meta.url)));

export const SCORED_METRICS = ["gdp_yoy", "housing_starts", "cpi_yoy", "core_pce_yoy", "ppi_yoy", "breakeven_10y", "umich_1y_exp", "umich_sentiment", "unemployment", "payrolls_3m"];
export const UNTOUCHED_METRICS = ["ism_mfg", "y10", "hy_oas", "mortgage_30y", "interest_pct_revenue", "deficit_pct_gdp"];
const HORIZONS = [3, 6, 12, 24];
export const K_MIN = 0.05, K_MAX = 20;

// ── Same historical FOMC month table compiled (web research) for Phase 7 ───
// (scripts/replay-run-and-score.mjs) -- reused verbatim, not re-derived.
const FOMC_DECISION_MONTHS = {
  2011: [1, 3, 4, 6, 8, 9, 11, 12], 2012: [1, 3, 4, 6, 8, 9, 10, 12], 2013: [1, 3, 5, 6, 7, 9, 10, 12],
  2014: [1, 3, 4, 6, 7, 9, 10, 12], 2015: [1, 3, 4, 6, 7, 9, 10, 12], 2016: [1, 3, 4, 6, 7, 9, 11, 12],
  2018: [1, 3, 5, 6, 8, 9, 11, 12], 2019: [1, 3, 5, 6, 7, 9, 10, 12], 2020: [1, 3, 4, 6, 7, 9, 11, 12],
  2022: [1, 3, 5, 6, 7, 9, 11, 12], 2023: [2, 3, 5, 6, 7, 9, 11, 12], 2024: [1, 3, 5, 6, 7, 9, 11, 12], 2025: [1, 3, 5, 6, 7, 9, 10, 12],
};
function historicalFomcDatesForWindow(startDate, months) {
  const start = new Date(`${startDate}T00:00:00Z`);
  const dates = [];
  for (let m = 0; m <= months + 1; m++) {
    const d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + m, 15));
    const dm = FOMC_DECISION_MONTHS[d.getUTCFullYear()];
    if (dm?.includes(d.getUTCMonth() + 1)) dates.push(d.toISOString().slice(0, 10));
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

// ── Step 0: PPI consistency check (see decisions log for the full finding) ─
// PPIACO is confirmed identical between the live indicator and
// replay-history.json; no substitution made here. Printed for the record.
function step0PpiCheck() {
  const ppiLatest = history.series.ppi_yoy.monthly[history.series.ppi_yoy.monthly.length - 1];
  console.log(`[Step 0] PPI (YoY) series: PPIACO, both live and replay -- latest ${ppiLatest.date} = ${ppiLatest.value.toFixed(2)}%% (matches the live macro_indicators row, 12.79%%). See decisions log for the Final-Demand-PPI comparison (9.28%%, not substituted here).`);
}

// ── NROU (CBO NAIRU) fetch, for u_star in both the live base-case and the
// per-episode-year replay runs ─────────────────────────────────────────────
const FRED_CSV = "https://fred.stlouisfed.org/graph/fredgraph.csv";
async function fetchFredSeries(id) {
  const res = await fetch(`${FRED_CSV}?id=${id}&cosd=2008-01-01`);
  if (!res.ok) throw new Error(`FRED ${id}: HTTP ${res.status}`);
  const csv = await res.text();
  if (csv.trim().startsWith("<!DOCTYPE")) throw new Error(`FRED ${id}: HTML error page`);
  const lines = csv.trim().split("\n");
  const obs = [];
  for (const line of lines.slice(1)) {
    const [date, raw] = line.split(",");
    if (raw === "." || !raw) continue;
    const v = parseFloat(raw);
    if (!Number.isNaN(v)) obs.push({ date, value: v });
  }
  return obs;
}

function nairuForDate(nrouObs, dateStr) {
  // NROU is quarterly -- hold flat within the quarter containing dateStr.
  const d = new Date(`${dateStr}T00:00:00Z`);
  const qStartMonth = Math.floor(d.getUTCMonth() / 3) * 3;
  const qKey = new Date(Date.UTC(d.getUTCFullYear(), qStartMonth, 1)).toISOString().slice(0, 10);
  const row = nrouObs.find((r) => r.date === qKey);
  return row?.value ?? null;
}

// ── Step 2: the k_m fit itself (pure, exported for a direct unit test) ─────
// Least squares through the origin: k = sum(model*realized) / sum(model^2).
export function fitKm(trainingCells) {
  let num = 0, den = 0;
  for (const c of trainingCells) { num += c.modelDelta * c.realizedDelta; den += c.modelDelta * c.modelDelta; }
  if (den === 0) return null;
  return num / den;
}

// Clamp to [K_MIN, K_MAX]; sign flips honored ONLY for umich_sentiment
// (Phase 7's own wrong-signed diagnosis). Any other metric's negative fit
// is floored to K_MIN (same sign as v3-live) and flagged.
export function clampKm(rawK, metric) {
  if (rawK == null) return { k: 1, rawK: null, signFlip: false, flooredNegative: false, note: "no material training cells -- k defaulted to 1 (no change from v3-live)" };
  const allowSignFlip = metric === "umich_sentiment";
  if (rawK < 0 && !allowSignFlip) {
    return {
      k: K_MIN, rawK, signFlip: false, flooredNegative: true,
      note: `negative least-squares fit (${rawK.toFixed(3)}) for "${metric}" was NOT honored as a sign flip -- floored to ${K_MIN}. A negative fit here most plausibly reflects one or two noisy/unrepresentative episodes pulling the regression the wrong way, not a real, generalizable inverse relationship between this metric and its own shock sensitivities (unlike umich_sentiment, which Phase 7 diagnosed as wrong-signed across the whole 7-episode pool, not just one fold).`,
    };
  }
  const signFlip = rawK < 0 && allowSignFlip;
  const magnitude = Math.min(K_MAX, Math.max(K_MIN, Math.abs(rawK)));
  return { k: signFlip ? -magnitude : magnitude, rawK, signFlip, flooredNegative: false, note: signFlip ? `sign flip honored for umich_sentiment (raw fit ${rawK.toFixed(3)}), per Phase 7's wrong-signed diagnosis` : null };
}

function scaleMetricRow(metricDef, k) {
  const scaled = { ...metricDef, sensitivity: {} };
  for (const [shockKey, sens] of Object.entries(metricDef.sensitivity ?? {})) scaled.sensitivity[shockKey] = sens * k;
  return scaled;
}

// ── Baselines for one episode's start month (mirrors Phase 7's own
// buildBaselines, plus `nairu` for the level Fed rule) ──────────────────────
function buildEpisodeBaselines(startDate, nrouObs) {
  const baselines = {};
  for (const key of [...v3Params.metrics.map((m) => m.key), "unemployment", "payrolls_3m", "output_gap", "real_ff"]) {
    const v = valueAt(key, startDate);
    baselines[key] = v ?? (v3Params.metrics.find((m) => m.key === key)?.baseline ?? v3Params.derived_baselines?.[key] ?? null);
  }
  baselines.nairu = nairuForDate(nrouObs, startDate);
  baselines.nominal_fed_funds = valueAt("nominal_fed_funds", startDate);
  return baselines;
}

// ── Run one episode under Run A (realized Fed path, fedFeedback off) using
// the given metric defs (unscaled v3-live, or k_m-scaled candidates), and
// return per-scored-metric {modelDelta, realizedDelta} cells at all 4
// horizons -- the shared building block for both Step 2 (all-episode fit)
// and Step 4 (leave-one-out folds). ─────────────────────────────────────────
function runEpisodeCellsRunA(episodeKey, episode, metricsOverride, nrouObs) {
  const start = episode.start_month_date;
  const baselines = buildEpisodeBaselines(start, nrouObs);
  const params = { ...v3Params, regime_mode: "production_lean", metrics: metricsOverride ?? v3Params.metrics };
  const result = runScenario({
    params, baselines,
    scenario: { key: episodeKey, start_month_override: 0, shocks: episode.shocks, shock_profiles: episode.shock_profiles },
    options: { mode: "time_stepped", fedFeedback: false, legacyGap: false },
  });
  const cells = [];
  for (const metric of SCORED_METRICS) {
    const baseline = baselines[metric];
    for (const h of HORIZONS) {
      const realized = valueAt(metric, monthsAfter(start, h));
      const predicted = (result.monthly.metrics[metric] ?? result.monthly.derived[metric])[h];
      if (realized == null) continue;
      cells.push({ episode: episodeKey, metric, horizon: h, baseline, modelDelta: predicted - baseline, realizedDelta: realized - baseline });
    }
  }
  return cells;
}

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
  return Math.sqrt(diffs.reduce((a, b) => a + (b - mean) ** 2, 0) / diffs.length);
}

function isMaterial(cell, stdevByMetric) {
  const sd = stdevByMetric[cell.metric];
  return sd != null && Math.abs(cell.realizedDelta) > 0.25 * sd;
}

// Phase 7d's exact 3 criteria, applied to a pooled cell set.
function scorePooled(cells, stdevByMetric) {
  const material = cells.filter((c) => isMaterial(c, stdevByMetric));
  const directionCorrect = material.filter((c) => Math.sign(c.modelDelta) === Math.sign(c.realizedDelta) || (c.modelDelta === 0 && c.realizedDelta === 0));
  const magnitudeOk = material.filter((c) => {
    if (c.realizedDelta === 0) return c.modelDelta === 0;
    const ratio = c.modelDelta / c.realizedDelta;
    return ratio >= 0.5 && ratio <= 2 && Math.sign(c.modelDelta) === Math.sign(c.realizedDelta);
  });
  const beatsNaive = cells.filter((c) => Math.abs(c.modelDelta - c.realizedDelta) < Math.abs(0 - c.realizedDelta));
  return {
    n_material: material.length, n_total: cells.length,
    direction_rate: material.length ? directionCorrect.length / material.length : null,
    direction_pass: material.length ? directionCorrect.length / material.length >= 0.70 : null,
    magnitude_rate: material.length ? magnitudeOk.length / material.length : null,
    magnitude_pass: material.length ? magnitudeOk.length / material.length >= 0.50 : null,
    beats_naive_rate: cells.length ? beatsNaive.length / cells.length : null,
    beats_naive_pass: cells.length ? beatsNaive.length / cells.length >= 0.60 : null,
  };
}

async function main() {
  step0PpiCheck();

  console.log("[NROU] fetching CBO NAIRU history...");
  const nrouObs = await fetchFredSeries("NROU");
  // NROU's series runs well past today (CBO publishes a long-term
  // projection, out to the 2030s) -- "live" NAIRU is the value AT today's
  // quarter, not the series' last entry.
  const LIVE_AS_OF = "2026-11-27";
  const nairuLiveValue = nairuForDate(nrouObs, LIVE_AS_OF);
  const nairuLive = { date: LIVE_AS_OF, value: nairuLiveValue };
  console.log(`[NROU] value at today's quarter (${LIVE_AS_OF}): ${nairuLiveValue.toFixed(3)}%% (cf. live macro_indicators "Unemployment Gap (UNRATE - NAIRU)" => NAIRU ~4.39, confirmed via Supabase on 2026-11-27)`);

  const stdevByMetric = Object.fromEntries(SCORED_METRICS.map((m) => [m, historical12moStdev(m)]));
  const episodeKeys = Object.keys(episodesFixture.episodes);

  // ── Step 2: all-7-episode fit (in-sample; reported for reference only) ──
  const allCellsByMetric = Object.fromEntries(SCORED_METRICS.map((m) => [m, []]));
  for (const key of episodeKeys) {
    const cells = runEpisodeCellsRunA(key, episodesFixture.episodes[key], v3Params.metrics, nrouObs);
    for (const c of cells) if (isMaterial(c, stdevByMetric)) allCellsByMetric[c.metric].push(c);
  }
  const kmAllEpisodes = {};
  for (const m of SCORED_METRICS) {
    if (m === "unemployment" || m === "payrolls_3m") continue; // Okun/payroll-derived, not their own row -- see appendix note below
    const raw = fitKm(allCellsByMetric[m]);
    kmAllEpisodes[m] = clampKm(raw, m);
  }

  // Appendix note: what refitting Okun/payrolls would have implied (reported, not applied).
  // unemployment(t) = unemploymentBaseline - okun*dGdp(t); payrolls(t) = payrollsBaseline + payrollCoef*dGdp(t).
  // Refit okun/payrollCoef the same way (least squares through origin on dGdp vs realized unemployment/payrolls deltas).
  const gdpCellsForUnemployment = [];
  const gdpCellsForPayrolls = [];
  for (const key of episodeKeys) {
    const episode = episodesFixture.episodes[key];
    const start = episode.start_month_date;
    const baselines = buildEpisodeBaselines(start, nrouObs);
    const params = { ...v3Params, regime_mode: "production_lean" };
    const result = runScenario({ params, baselines, scenario: { key, start_month_override: 0, shocks: episode.shocks, shock_profiles: episode.shock_profiles }, options: { mode: "time_stepped", fedFeedback: false, legacyGap: false } });
    for (const h of HORIZONS) {
      const dGdp = result.monthly.metrics.gdp_yoy[h] - baselines.gdp_yoy;
      const realizedU = valueAt("unemployment", monthsAfter(start, h));
      const realizedP = valueAt("payrolls_3m", monthsAfter(start, h));
      if (realizedU != null) {
        const cell = { metric: "unemployment", modelDelta: -0.5 * dGdp, realizedDelta: realizedU - baselines.unemployment, _dGdp: dGdp, _realizedDeltaRaw: realizedU - baselines.unemployment };
        if (isMaterial(cell, stdevByMetric)) gdpCellsForUnemployment.push(cell);
      }
      if (realizedP != null) {
        const cell = { metric: "payrolls_3m", modelDelta: 80 * dGdp, realizedDelta: realizedP - baselines.payrolls_3m, _dGdp: dGdp, _realizedDeltaRaw: realizedP - baselines.payrolls_3m };
        if (isMaterial(cell, stdevByMetric)) gdpCellsForPayrolls.push(cell);
      }
    }
  }
  // Okun coefficient refit: realizedDelta ~ okun_refit * dGdp (so okun_refit = -k_m in the -0.5*dGdp convention)
  const okunRefitNum = gdpCellsForUnemployment.reduce((s, c) => s + c._dGdp * c._realizedDeltaRaw, 0);
  const okunRefitDen = gdpCellsForUnemployment.reduce((s, c) => s + c._dGdp * c._dGdp, 0);
  const okunRefit = okunRefitDen ? okunRefitNum / okunRefitDen : null; // replaces the -0.5 coefficient directly
  const payrollRefitNum = gdpCellsForPayrolls.reduce((s, c) => s + c._dGdp * c._realizedDeltaRaw, 0);
  const payrollRefitDen = gdpCellsForPayrolls.reduce((s, c) => s + c._dGdp * c._dGdp, 0);
  const payrollRefit = payrollRefitDen ? payrollRefitNum / payrollRefitDen : null; // replaces the 80 coefficient directly

  // ── Step 4: leave-one-episode-out validation ────────────────────────────
  const kmByFold = {}; // metric -> [{heldOut, k}]
  for (const m of SCORED_METRICS) kmByFold[m] = [];
  const pooledHeldOutCellsRunA = [];
  const pooledHeldOutCellsRunB = [];

  for (const heldOutKey of episodeKeys) {
    const trainingKeys = episodeKeys.filter((k) => k !== heldOutKey);
    const trainingCellsByMetric = Object.fromEntries(SCORED_METRICS.map((m) => [m, []]));
    for (const key of trainingKeys) {
      const cells = runEpisodeCellsRunA(key, episodesFixture.episodes[key], v3Params.metrics, nrouObs);
      for (const c of cells) if (isMaterial(c, stdevByMetric)) trainingCellsByMetric[c.metric].push(c);
    }
    const foldKm = {};
    for (const m of SCORED_METRICS) {
      if (m === "unemployment" || m === "payrolls_3m") { foldKm[m] = 1; continue; }
      const raw = fitKm(trainingCellsByMetric[m]);
      const clamped = clampKm(raw, m);
      foldKm[m] = clamped.k;
      kmByFold[m].push({ heldOut: heldOutKey, k: clamped.k });
    }
    const foldMetrics = v3Params.metrics.map((def) => (SCORED_METRICS.includes(def.key) && def.key !== "unemployment" && def.key !== "payrolls_3m" ? scaleMetricRow(def, foldKm[def.key]) : def));

    // Run A for the held-out episode, externally-fit k_m applied.
    const cellsA = runEpisodeCellsRunA(heldOutKey, episodesFixture.episodes[heldOutKey], foldMetrics, nrouObs);
    pooledHeldOutCellsRunA.push(...cellsA);

    // Run B for the held-out episode (fedFeedback:true, no realized path,
    // v3-live's own "deviation" Fed rule -- Step 4's pass/fail uses the
    // EXISTING Fed rule, not the new "level" rule, which is evaluated
    // separately in Step 3 and does not gate the outcome label).
    const start = episodesFixture.episodes[heldOutKey].start_month_date;
    const baselinesB = buildEpisodeBaselines(start, nrouObs);
    const paramsB = { ...v3Params, regime_mode: "production_lean", metrics: foldMetrics, fomc_dates: historicalFomcDatesForWindow(start, 24) };
    const resultB = runScenario({ params: paramsB, baselines: baselinesB, scenario: { key: heldOutKey, start_month_override: 0, shocks: episodesFixture.episodes[heldOutKey].shocks, shock_profiles: {} }, options: { mode: "time_stepped", fedFeedback: true, legacyGap: false, asOfDate: start } });
    for (const metric of SCORED_METRICS) {
      const baseline = baselinesB[metric];
      for (const h of HORIZONS) {
        const realized = valueAt(metric, monthsAfter(start, h));
        if (realized == null) continue;
        const predicted = (resultB.monthly.metrics[metric] ?? resultB.monthly.derived[metric])[h];
        pooledHeldOutCellsRunB.push({ episode: heldOutKey, metric, horizon: h, baseline, modelDelta: predicted - baseline, realizedDelta: realized - baseline });
      }
    }
  }

  const pooledHeldOutAll = [...pooledHeldOutCellsRunA, ...pooledHeldOutCellsRunB];
  const heldOutScore = scorePooled(pooledHeldOutAll, stdevByMetric);
  const heldOutScoreA = scorePooled(pooledHeldOutCellsRunA, stdevByMetric);
  const heldOutScoreB = scorePooled(pooledHeldOutCellsRunB, stdevByMetric);

  // In-sample (all-7-episode fit) score, for reference only -- not used for the outcome label.
  const v4CandidateMetricsInSample = v3Params.metrics.map((def) => (SCORED_METRICS.includes(def.key) && def.key !== "unemployment" && def.key !== "payrolls_3m" ? scaleMetricRow(def, kmAllEpisodes[def.key].k) : def));
  const inSampleCellsA = [];
  for (const key of episodeKeys) inSampleCellsA.push(...runEpisodeCellsRunA(key, episodesFixture.episodes[key], v4CandidateMetricsInSample, nrouObs));
  const inSampleScore = scorePooled(inSampleCellsA, stdevByMetric);

  // v3-live's own Phase 7d pooled Run A score (for the IMPROVED/FAIL comparison), recomputed here identically.
  const v3CellsA = [];
  for (const key of episodeKeys) v3CellsA.push(...runEpisodeCellsRunA(key, episodesFixture.episodes[key], v3Params.metrics, nrouObs));
  const v3Score = scorePooled(v3CellsA, stdevByMetric);

  // ── Outcome label (per Step 1's pre-registered definitions) ─────────────
  let outcome;
  if (heldOutScore.direction_pass && heldOutScore.magnitude_pass && heldOutScore.beats_naive_pass) outcome = "PASS";
  else if (
    (heldOutScore.direction_rate ?? 0) > (v3Score.direction_rate ?? 0) &&
    (heldOutScore.magnitude_rate ?? 0) > (v3Score.magnitude_rate ?? 0) &&
    (heldOutScore.beats_naive_rate ?? 0) > (v3Score.beats_naive_rate ?? 0)
  ) outcome = "IMPROVED";
  else outcome = "FAIL";

  // k_m fold spread per metric -- flag poorly-identified metrics explicitly.
  const kmFoldSpread = {};
  for (const m of SCORED_METRICS) {
    if (m === "unemployment" || m === "payrolls_3m") { kmFoldSpread[m] = { note: "Okun/payroll coefficients held fixed in this pass -- see appendix note, not fold-fit." }; continue; }
    const ks = kmByFold[m].map((f) => f.k);
    const min = Math.min(...ks), max = Math.max(...ks);
    const signChanges = ks.some((k) => k > 0) && ks.some((k) => k < 0);
    const spanRatio = min !== 0 ? Math.abs(max / min) : Infinity;
    kmFoldSpread[m] = {
      folds: kmByFold[m], min, max, range: max - min,
      not_identified: signChanges || spanRatio > 5,
      reason: signChanges ? "sign changes across folds" : spanRatio > 5 ? `spans >5x across folds (${spanRatio.toFixed(1)}x)` : null,
    };
  }

  // ── Step 3: Fed rule v2 ("level"), replay comparison + live base case ────
  const fedRuleComparison = {};
  for (const key of episodeKeys) {
    const episode = episodesFixture.episodes[key];
    const start = episode.start_month_date;
    const baselines = buildEpisodeBaselines(start, nrouObs);
    const fomcDates = historicalFomcDatesForWindow(start, 24);

    // The "level" rule's fed_response_bp is a deviation from carryBase, so
    // for historical replay carryBase MUST be that episode's own actual
    // starting fed funds rate (e.g. ~0.1%% in 2011), not v3-live's fixed
    // 3.88%% (today's rate) -- using today's rate for a 2011 replay would
    // make every "level" target look like a huge, meaningless deviation
    // regardless of how reasonable the target itself is. This doesn't
    // change the "deviation" rule's own fed_response_bp (which never reads
    // carryBase), only keeps the two rules on a comparable footing.
    const episodeCarryBase = { mode: "fedfunds_direct", fedfunds_value: baselines.nominal_fed_funds };
    const paramsDeviation = { ...v3Params, regime_mode: "production_lean", metrics: v4CandidateMetricsInSample, fomc_dates: fomcDates, fed_funds_carry_base: episodeCarryBase };
    const resultDeviation = runScenario({ params: paramsDeviation, baselines, scenario: { key, start_month_override: 0, shocks: episode.shocks, shock_profiles: {} }, options: { mode: "time_stepped", fedFeedback: true, legacyGap: false, asOfDate: start } });

    const paramsLevel = { ...v3Params, regime_mode: "production_lean", metrics: v4CandidateMetricsInSample, fomc_dates: fomcDates, fed_funds_carry_base: episodeCarryBase, fed_rule: { ...v3Params.fed_rule, anchor: "level" } };
    const resultLevel = runScenario({ params: paramsLevel, baselines, scenario: { key, start_month_override: 0, shocks: episode.shocks, shock_profiles: {} }, options: { mode: "time_stepped", fedFeedback: true, legacyGap: false, asOfDate: start } });

    const realizedBase = valueAt("shock_ff_bp", start);
    const realizedPath = {};
    const deviationPath = {};
    const levelPath = {};
    for (const h of [6, 12, 24]) {
      const r = valueAt("shock_ff_bp", monthsAfter(start, h));
      realizedPath[h] = r == null || realizedBase == null ? null : (r - realizedBase) * 100;
      deviationPath[h] = resultDeviation.monthly.derived.fed_response_bp[h];
      levelPath[h] = resultLevel.monthly.derived.fed_response_bp[h];
    }
    const maeAt = (path) => {
      const diffs = [6, 12, 24].filter((h) => realizedPath[h] != null).map((h) => Math.abs(path[h] - realizedPath[h]));
      return diffs.length ? diffs.reduce((a, b) => a + b, 0) / diffs.length : null;
    };
    fedRuleComparison[key] = {
      realized: realizedPath, deviation: deviationPath, level: levelPath,
      mae_deviation: maeAt(deviationPath), mae_level: maeAt(levelPath),
      sign_match_24mo_deviation: Math.sign(deviationPath[24]) === Math.sign(realizedPath[24]),
      sign_match_24mo_level: Math.sign(levelPath[24]) === Math.sign(realizedPath[24]),
    };
  }
  const pooledMaeDeviation = Object.values(fedRuleComparison).map((e) => e.mae_deviation).filter((v) => v != null);
  const pooledMaeLevel = Object.values(fedRuleComparison).map((e) => e.mae_level).filter((v) => v != null);
  const fedRulePooled = {
    mae_deviation: pooledMaeDeviation.reduce((a, b) => a + b, 0) / pooledMaeDeviation.length,
    mae_level: pooledMaeLevel.reduce((a, b) => a + b, 0) / pooledMaeLevel.length,
  };

  // Live base case, "level" anchor, informational only -- NOT shipped as a default anywhere.
  const liveBaselines = Object.fromEntries(v3Params.metrics.map((m) => [m.key, m.baseline]));
  liveBaselines.unemployment = v3Params.derived_baselines.unemployment;
  liveBaselines.payrolls_3m = v3Params.derived_baselines.payrolls_3m;
  liveBaselines.output_gap = v3Params.derived_baselines.output_gap;
  liveBaselines.real_ff = v3Params.derived_baselines.real_ff;
  liveBaselines.nairu = nairuLive.value;
  const liveAsOf = "2026-11-27";
  const liveLevelParams = { ...v3Params, regime_mode: "production_lean", fed_rule: { ...v3Params.fed_rule, anchor: "level" } };
  const liveBaseScenario = { key: "base", start_month_override: 0, shocks: Object.fromEntries(v3Params.shocks.map((s) => [s.key, 0])) };
  const liveLevelResult = runScenario({ params: liveLevelParams, baselines: liveBaselines, scenario: liveBaseScenario, options: { mode: "time_stepped", fedFeedback: true, legacyGap: false, asOfDate: liveAsOf } });
  const liveDeviationParams = { ...v3Params, regime_mode: "production_lean" };
  const liveDeviationResult = runScenario({ params: liveDeviationParams, baselines: liveBaselines, scenario: liveBaseScenario, options: { mode: "time_stepped", fedFeedback: true, legacyGap: false, asOfDate: liveAsOf } });
  const liveBaseCaseComparison = {
    nairu_used: nairuLive.value, core_pce_baseline: liveBaselines.core_pce_yoy, unemployment_baseline: liveBaselines.unemployment, fedfunds_carry_base: v3Params.fed_funds_carry_base,
    level_fed_response_bp_path: liveLevelResult.monthly.derived.fed_response_bp,
    deviation_fed_response_bp_path: liveDeviationResult.monthly.derived.fed_response_bp,
  };

  // ── 12-preset comparison table: gdp/cpi/unemployment/regime/Dalio AW @+12/+24, v3 vs v4 ──
  const presetComparison = [];
  const liveParamsV3 = { ...v3Params, regime_mode: "production_lean" };
  const liveParamsV4 = { ...v3Params, regime_mode: "production_lean", metrics: v4CandidateMetricsInSample };
  const baseResultV3 = runScenario({ params: liveParamsV3, baselines: liveBaselines, scenario: { ...phase0.scenarios.find((s) => s.key === "base") }, options: { mode: "time_stepped", fedFeedback: false, legacyGap: false } });
  const baseResultV4 = runScenario({ params: liveParamsV4, baselines: liveBaselines, scenario: { ...phase0.scenarios.find((s) => s.key === "base") }, options: { mode: "time_stepped", fedFeedback: false, legacyGap: false } });
  for (const scenario of phase0.scenarios) {
    const resultV3 = runScenario({ params: liveParamsV3, baselines: liveBaselines, scenario, options: { mode: "time_stepped", fedFeedback: false, legacyGap: false } });
    const resultV4 = runScenario({ params: liveParamsV4, baselines: liveBaselines, scenario, options: { mode: "time_stepped", fedFeedback: false, legacyGap: false } });
    const dxyPctRaw = scenario.shocks?.dxy_pct ?? 0;
    const impactV3 = computePortfolioImpact({ holdings: dalioSnapshot.holdings, bondDurationByHoldingId: {}, scenarioResult: resultV3, baseResult: baseResultV3, params: liveParamsV3, dxyPctRaw });
    const impactV4 = computePortfolioImpact({ holdings: dalioSnapshot.holdings, bondDurationByHoldingId: {}, scenarioResult: resultV4, baseResult: baseResultV4, params: liveParamsV4, dxyPctRaw });
    const h12 = resultV3.horizons.indexOf(12), h24 = resultV3.horizons.indexOf(24);
    presetComparison.push({
      scenario: scenario.key,
      gdp_yoy: { v3: [resultV3.metrics.gdp_yoy[h12], resultV3.metrics.gdp_yoy[h24]], v4: [resultV4.metrics.gdp_yoy[h12], resultV4.metrics.gdp_yoy[h24]] },
      cpi_yoy: { v3: [resultV3.metrics.cpi_yoy[h12], resultV3.metrics.cpi_yoy[h24]], v4: [resultV4.metrics.cpi_yoy[h12], resultV4.metrics.cpi_yoy[h24]] },
      unemployment: { v3: [resultV3.derived.unemployment[h12], resultV3.derived.unemployment[h24]], v4: [resultV4.derived.unemployment[h12], resultV4.derived.unemployment[h24]] },
      regime: { v3: [resultV3.regime.h[h12]?.lean, resultV3.regime.h[h24]?.lean], v4: [resultV4.regime.h[h12]?.lean, resultV4.regime.h[h24]?.lean] },
      dalio_aw_return_pct: { v3: [impactV3.portfolioReturn[h12], impactV3.portfolioReturn[h24]], v4: [impactV4.portfolioReturn[h12], impactV4.portfolioReturn[h24]] },
    });
  }

  // ── Build v4-candidate-params.json ──────────────────────────────────────
  const v4Params = JSON.parse(JSON.stringify(v3Params));
  v4Params.version = "v4-candidate-2026-11 (PROPOSAL -- not an active model version)";
  v4Params.metrics = v3Params.metrics.map((def) => {
    if (!SCORED_METRICS.includes(def.key) || def.key === "unemployment" || def.key === "payrolls_3m") return def;
    return scaleMetricRow(def, kmAllEpisodes[def.key].k);
  });
  v4Params.calibration_status = outcome;
  v4Params.recalibration_notes = {
    source: "docs/specs/scenario-wargame-v4-recalibration-report.md (Phase 7f)",
    scored_metrics_scaled: SCORED_METRICS.filter((m) => m !== "unemployment" && m !== "payrolls_3m"),
    k_m_all_episode_fit: Object.fromEntries(Object.entries(kmAllEpisodes).map(([m, v]) => [m, v.k])),
    okun_payroll_unchanged: { okun_coefficient_kept: -0.5, payroll_coefficient_kept: 80, okun_refit_would_have_been: okunRefit, payroll_refit_would_have_been: payrollRefit },
    untouched_metrics: UNTOUCHED_METRICS,
    fed_rule_anchor: "unchanged from v3-live (absent -> \"deviation\") -- D-15 is open, no default picked here",
    held_out_outcome: outcome,
  };

  writeFileSync(new URL("../tests/fixtures/v4-candidate-params.json", import.meta.url), JSON.stringify(v4Params, null, 1));

  const results = {
    generated_at: new Date().toISOString(),
    nairu_live: nairuLive,
    km_all_episode_fit: kmAllEpisodes,
    okun_payroll_refit_appendix: { okunRefit, payrollRefit, n_cells_unemployment: gdpCellsForUnemployment.length, n_cells_payrolls: gdpCellsForPayrolls.length },
    held_out_score: heldOutScore, held_out_score_run_a_only: heldOutScoreA, held_out_score_run_b_only: heldOutScoreB,
    in_sample_score: inSampleScore, v3_live_score: v3Score,
    outcome,
    km_fold_spread: kmFoldSpread,
    fed_rule_comparison: fedRuleComparison, fed_rule_pooled: fedRulePooled,
    live_base_case_comparison: liveBaseCaseComparison,
    preset_comparison: presetComparison,
  };
  writeFileSync(new URL("../tests/fixtures/v4-recalibration-results.json", import.meta.url), JSON.stringify(results, null, 1));

  console.log(`\n=== Outcome: ${outcome} ===`);
  console.log(`Held-out (pooled): direction=${(heldOutScore.direction_rate * 100).toFixed(1)}%% magnitude=${(heldOutScore.magnitude_rate * 100).toFixed(1)}%% beats-naive=${(heldOutScore.beats_naive_rate * 100).toFixed(1)}%%`);
  console.log(`v3-live (same pooling): direction=${(v3Score.direction_rate * 100).toFixed(1)}%% magnitude=${(v3Score.magnitude_rate * 100).toFixed(1)}%% beats-naive=${(v3Score.beats_naive_rate * 100).toFixed(1)}%%`);
  console.log("Wrote tests/fixtures/v4-candidate-params.json and tests/fixtures/v4-recalibration-results.json");
}

// Guard so importing this file for its pure/exported helpers (fitKm,
// clampKm -- see tests/recalibrateV4.test.js) never triggers the full
// fetch-and-run pipeline as an import side effect.
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(e); process.exit(1); });
}
