#!/usr/bin/env node
// Scenario War-Game Phase 7a (docs/specs/scenario-wargame.md v0.2 §4
// Phase 7, docs/specs/scenario-wargame-decisions.md): one-time pull of
// monthly history (2010-01 to today) for every engine baseline and shock
// series, from FRED's public (no-API-key) CSV endpoint -- same source and
// pattern as scripts/backfill-dtb3.mjs, which already established that
// this repo's security posture keeps this kind of work local/manual
// rather than routed through the assistant's own tools.
//
// No API key needed: https://fred.stlouisfed.org/graph/fredgraph.csv is a
// public, unauthenticated download endpoint (confirmed against the live
// server; distinct from the keyed observations/ API fetch-macro-data and
// get-regime-analysis use server-side).
//
// Output: tests/fixtures/replay-history.json --
//   { asOf, series: { [engineKey]: { source, method, unit, monthly: [{date, value}] } },
//     unscored: [{ key, reason }] }
// Every derived/composite series documents its FRED source id(s) and the
// exact computation, per the spec's "document the measurement rule" ask
// (extended here to history sourcing, not just the episode shocks).
//
// Usage: node scripts/replay-history-fixture.mjs

import { writeFileSync } from "node:fs";

const FRED_CSV = "https://fred.stlouisfed.org/graph/fredgraph.csv";
const START = "2008-01-01"; // buffer before 2010-01 so every YoY series has a full prior-year match from month 1
const today = new Date();
const TODAY_ISO = today.toISOString().slice(0, 10);

async function fetchSeries(id) {
  const url = `${FRED_CSV}?id=${id}&cosd=${START}&coed=${TODAY_ISO}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const csv = await res.text();
  if (csv.trim().startsWith("<!DOCTYPE") || csv.trim().startsWith("<html")) {
    throw new Error("FRED returned an HTML error page (series id not found)");
  }
  const lines = csv.trim().split("\n");
  const header = lines[0].split(",");
  if (header[1] !== id) throw new Error(`unexpected CSV header for ${id}: ${lines[0]}`);
  const obs = [];
  for (const line of lines.slice(1)) {
    const [date, raw] = line.split(",");
    if (raw === "." || raw === "" || raw == null) continue;
    const value = parseFloat(raw);
    if (Number.isNaN(value)) continue;
    obs.push({ date, value });
  }
  return obs;
}

async function fetchAll(ids) {
  const out = {};
  const errors = {};
  for (const id of ids) {
    try {
      await new Promise((r) => setTimeout(r, 150)); // be polite to FRED's public endpoint
      out[id] = await fetchSeries(id);
      console.log(`  ✓ ${id} (${out[id].length} obs, ${out[id][0]?.date} .. ${out[id][out[id].length - 1]?.date})`);
    } catch (e) {
      errors[id] = e.message;
      console.log(`  ✗ ${id}: ${e.message}`);
    }
  }
  return { out, errors };
}

// Resample daily/weekly observations to one value per calendar month: the
// LAST valid observation on or before each month's end -- matches how a
// baseline read "as of a given month" would actually be available live
// (not a monthly average, which the engine's own live baselines never use
// either -- they read whatever macro_indicators.current_value is, a
// snapshot, not a period average).
function toMonthlyLastValue(obs) {
  const byMonth = new Map();
  for (const { date, value } of obs) {
    const month = date.slice(0, 7); // YYYY-MM
    byMonth.set(month, value); // later dates overwrite earlier -- obs are chronological
  }
  return [...byMonth.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([month, value]) => ({ date: `${month}-01`, value }));
}

// Already-monthly or quarterly series: just re-key to YYYY-MM-01 / quarter-start.
function toMonthlySeries(obs) {
  return obs.map(({ date, value }) => ({ date: `${date.slice(0, 7)}-01`, value }));
}

function yoy(monthly, lagMonths) {
  const byMonth = new Map(monthly.map((r) => [r.date.slice(0, 7), r.value]));
  const out = [];
  for (const { date, value } of monthly) {
    const d = new Date(`${date}T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() - lagMonths);
    const priorKey = d.toISOString().slice(0, 7);
    const prior = byMonth.get(priorKey);
    if (prior == null || prior === 0) continue;
    out.push({ date, value: (value / prior - 1) * 100 });
  }
  return out;
}

// Quarterly series upsampled to monthly by holding each quarter's value
// flat across its 3 months -- used where the engine needs a monthly grid
// but the underlying series only prints quarterly (GDP, interest/revenue,
// output gap, the demand/tariff shock proxies).
function quarterlyToMonthlyHold(quarterly) {
  const out = [];
  for (const { date, value } of quarterly) {
    const d = new Date(`${date}T00:00:00Z`);
    for (let m = 0; m < 3; m++) {
      const dd = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + m, 1));
      out.push({ date: dd.toISOString().slice(0, 10), value });
    }
  }
  return out;
}

function ratio(aMonthly, bMonthly, scale = 100) {
  const bByMonth = new Map(bMonthly.map((r) => [r.date, r.value]));
  const out = [];
  for (const { date, value } of aMonthly) {
    const b = bByMonth.get(date);
    if (b == null || b === 0) continue;
    out.push({ date, value: (value / b) * scale });
  }
  return out;
}

function sum(seriesList) {
  const dates = new Set();
  for (const s of seriesList) for (const { date } of s) dates.add(date);
  const maps = seriesList.map((s) => new Map(s.map((r) => [r.date, r.value])));
  const out = [];
  for (const date of [...dates].sort()) {
    const vals = maps.map((m) => m.get(date));
    if (vals.some((v) => v == null)) continue;
    out.push({ date, value: vals.reduce((a, b) => a + b, 0) });
  }
  return out;
}

function trimFrom(monthly, fromDate) {
  return monthly.filter((r) => r.date >= fromDate);
}

async function main() {
  console.log(`Fetching FRED history, ${START} to ${TODAY_ISO}...`);
  const ids = [
    "GDPC1", "GDPPOT", "HOUST", "MORTGAGE30US", "GS10", "GS30", "BAA10Y",
    "CPIAUCSL", "PCEPILFE", "PPIACO", "T10YIE", "MICH", "UMCSENT",
    "A091RC1Q027SBEA", "W006RC1Q027SBEA", "UNRATE", "PAYEMS", "FEDFUNDS",
    "MCOILWTICO", "DTWEXBGS", "NASDAQCOM", "B235RC1Q027SBEA", "IMPGS",
    "MTSDS133FMS", "GDP", "PCECC96", "PNFIC1", "PRFIC1", "TB3MS",
    "NAPM", // expected to fail -- ISM Manufacturing PMI, no continuous free source
  ];
  const { out: raw, errors } = await fetchAll(ids);

  const series = {};
  const unscored = [];

  // ── Scored baselines (spec 7d's 11 named metrics, minus ISM) ──────────
  series.gdp_yoy = { source: "GDPC1 (FRED, quarterly, YoY)", method: "YoY %% change, lag 12mo (4 quarters), upsampled flat across each quarter's 3 months", unit: "%", monthly: trimFrom(quarterlyToMonthlyHold(yoy(toMonthlySeries(raw.GDPC1), 12)), "2010-01-01") };
  series.housing_starts = { source: "HOUST (FRED, monthly)", method: "level, as published", unit: "K ann.", monthly: trimFrom(toMonthlySeries(raw.HOUST), "2010-01-01") };
  series.cpi_yoy = { source: "CPIAUCSL (FRED, monthly)", method: "YoY %% change", unit: "%", monthly: trimFrom(yoy(toMonthlySeries(raw.CPIAUCSL), 12), "2010-01-01") };
  series.core_pce_yoy = { source: "PCEPILFE (FRED, monthly)", method: "YoY %% change", unit: "%", monthly: trimFrom(yoy(toMonthlySeries(raw.PCEPILFE), 12), "2010-01-01") };
  series.ppi_yoy = { source: "PPIACO (FRED, monthly)", method: "YoY %% change", unit: "%", monthly: trimFrom(yoy(toMonthlySeries(raw.PPIACO), 12), "2010-01-01") };
  series.breakeven_10y = { source: "T10YIE (FRED, daily)", method: "last valid daily observation per month", unit: "%", monthly: trimFrom(toMonthlyLastValue(raw.T10YIE), "2010-01-01") };
  series.umich_1y_exp = { source: "MICH (FRED, monthly)", method: "level, as published", unit: "%", monthly: trimFrom(toMonthlySeries(raw.MICH), "2010-01-01") };
  series.umich_sentiment = { source: "UMCSENT (FRED, monthly)", method: "level, as published", unit: "index", monthly: trimFrom(toMonthlySeries(raw.UMCSENT), "2010-01-01") };
  series.unemployment = { source: "UNRATE (FRED, monthly)", method: "level, as published", unit: "%", monthly: trimFrom(toMonthlySeries(raw.UNRATE), "2010-01-01") };
  { // payrolls_3m: 3-month trailing average of the monthly PAYEMS CHANGE (matches the live indicator's own description).
    const level = toMonthlySeries(raw.PAYEMS);
    const changes = [];
    for (let i = 1; i < level.length; i++) changes.push({ date: level[i].date, value: level[i].value - level[i - 1].value });
    const avg3 = [];
    for (let i = 2; i < changes.length; i++) avg3.push({ date: changes[i].date, value: (changes[i].value + changes[i - 1].value + changes[i - 2].value) / 3 });
    series.payrolls_3m = { source: "PAYEMS (FRED, monthly)", method: "3-month trailing average of month-over-month level change", unit: "K/mo", monthly: trimFrom(avg3, "2010-01-01") };
  }
  unscored.push({ key: "ism_mfg", reason: "No continuous free historical source: FRED discontinued carrying ISM Manufacturing PMI (series NAPM) in 2016 after ISM changed its data-licensing terms; no replacement free series covers 2010-present continuously. Treated as unscored for every episode, not imputed or proxied." });

  // ── Not individually scored, but needed as engine baselines ───────────
  series.mortgage_30y = { source: "MORTGAGE30US (FRED, weekly)", method: "last valid weekly observation per month", unit: "%", monthly: trimFrom(toMonthlyLastValue(raw.MORTGAGE30US), "2010-01-01") };
  series.y10 = { source: "GS10 (FRED, monthly avg)", method: "level, as published", unit: "%", monthly: trimFrom(toMonthlySeries(raw.GS10), "2010-01-01") };
  series.y30_treasury = { source: "GS30 (FRED, monthly avg)", method: "level, as published", unit: "%", monthly: trimFrom(toMonthlySeries(raw.GS30), "2010-01-01") };
  // hy_oas substitute: FRED restricts ALL ICE BofA index series (BAMLH0A0HYM2 included) to a
  // rolling ~3-year public distribution window (confirmed live: the CSV endpoint returns data
  // only from 2023-10 onward regardless of the requested start date -- a licensing restriction,
  // not a request bug). That doesn't cover 6 of these 7 episodes. Baa-Treasury spread (BAA10Y,
  // investment-grade, NOT high-yield OAS, but moves directionally with credit stress and has
  // full history back to 1986) is used as a documented, consistently-applied substitute across
  // ALL 7 episodes (not a per-episode hybrid) -- see the Phase 7 report for the caveat this implies.
  series.hy_oas = { source: "BAA10Y (FRED, daily) -- SUBSTITUTE for the engine's intended ICE BofA HY OAS (BAMLH0A0HYM2), which FRED only distributes for a rolling ~3yr window", method: "last valid daily observation per month", unit: "%", monthly: trimFrom(toMonthlyLastValue(raw.BAA10Y), "2010-01-01") };
  series.nominal_fed_funds = { source: "FEDFUNDS (FRED, monthly)", method: "level, as published (effective rate)", unit: "%", monthly: trimFrom(toMonthlySeries(raw.FEDFUNDS), "2010-01-01") };
  { // real_ff = FEDFUNDS - CPI YoY, matching this codebase's own established definition (D-9, fetch-macro-data/index.ts:340).
    const ff = new Map(toMonthlySeries(raw.FEDFUNDS).map((r) => [r.date, r.value]));
    const cpiYoy = new Map(yoy(toMonthlySeries(raw.CPIAUCSL), 12).map((r) => [r.date, r.value]));
    const out = [];
    for (const [date, ffVal] of ff) { const c = cpiYoy.get(date); if (c != null) out.push({ date, value: ffVal - c }); }
    series.real_ff = { source: "FEDFUNDS - CPIAUCSL YoY (FRED, computed)", method: "FEDFUNDS level minus CPI YoY %%, matching this codebase's D-9 definition", unit: "%", monthly: trimFrom(out, "2010-01-01") };
  }
  { // output_gap = 100 * (GDPC1 - GDPPOT) / GDPPOT, upsampled flat across each quarter.
    const gdp = new Map(toMonthlySeries(raw.GDPC1).map((r) => [r.date, r.value]));
    const pot = new Map(toMonthlySeries(raw.GDPPOT).map((r) => [r.date, r.value]));
    const out = [];
    for (const [date, g] of gdp) { const p = pot.get(date); if (p != null) out.push({ date, value: ((g - p) / p) * 100 }); }
    series.output_gap = { source: "GDPC1 vs GDPPOT (FRED, both quarterly)", method: "100*(real GDP - CBO potential GDP)/potential GDP, upsampled flat across each quarter's 3 months", unit: "%", monthly: trimFrom(quarterlyToMonthlyHold(out), "2010-01-01") };
  }
  { // interest_pct_revenue proxy: quarterly NIPA interest / current receipts. Documented
    // as a methodological approximation -- the LIVE indicator uses Treasury MTS
    // trailing-12mo data, which isn't available as a clean historical FRED pull;
    // this ratio is a reasonable, consistently-applied proxy, not a replica.
    const r = ratio(toMonthlySeries(raw.A091RC1Q027SBEA), toMonthlySeries(raw.W006RC1Q027SBEA));
    series.interest_pct_revenue = { source: "A091RC1Q027SBEA / W006RC1Q027SBEA (FRED, both quarterly NIPA, computed)", method: "net interest outlays / federal current receipts * 100, upsampled flat across each quarter. Approximates (does not replicate) the live indicator's MTS trailing-12mo methodology -- see Phase 7 report.", unit: "%", monthly: trimFrom(quarterlyToMonthlyHold(r), "2010-01-01") };
  }
  { // deficit_pct_gdp proxy: annualized monthly MTS deficit / nominal GDP (held flat per quarter for GDP's own cadence).
    const defM = toMonthlySeries(raw.MTSDS133FMS); // monthly, $M, negative = deficit
    const gdpQ = toMonthlySeries(raw.GDP); // nominal GDP, quarterly, $B SAAR
    const gdpByQuarter = new Map(gdpQ.map((r) => [r.date, r.value]));
    const out = [];
    for (const { date, value } of defM) {
      const d = new Date(`${date}T00:00:00Z`);
      const qStartMonth = Math.floor(d.getUTCMonth() / 3) * 3;
      const qKey = new Date(Date.UTC(d.getUTCFullYear(), qStartMonth, 1)).toISOString().slice(0, 10);
      const gdp = gdpByQuarter.get(qKey);
      if (gdp == null) continue;
      out.push({ date, value: (-value / 1000 * 12 / gdp) * 100 }); // MTS is $M, GDP is $B SAAR -> /1000 to $B, *12 to annualize the single month
    }
    series.deficit_pct_gdp = { source: "MTSDS133FMS (FRED, monthly Treasury deficit) / GDP (FRED, quarterly nominal GDP)", method: "-1 * monthly deficit, annualized (x12), as %% of that month's quarter's nominal GDP (SAAR). A monthly-resolution proxy for a metric usually read at lower frequency -- noisier than the live indicator; not one of Phase 7's scored metrics, used only as an engine baseline.", unit: "%", monthly: trimFrom(out, "2010-01-01") };
  }

  // ── Shock-measurement series (not engine baselines; used to build replay-episodes.json) ──
  series.shock_y10_bp = { source: "GS10 (FRED, monthly avg, same series as the y10 baseline)", method: "level in %%, convert differences to bp when measuring a shock", unit: "%", monthly: series.y10.monthly };
  series.shock_oil_pct = { source: "MCOILWTICO (FRED, monthly avg WTI)", method: "level, %% change measures the shock", unit: "$/bbl", monthly: trimFrom(toMonthlySeries(raw.MCOILWTICO), "2010-01-01") };
  series.shock_ff_bp = { source: "FEDFUNDS (FRED, monthly, same series as nominal_fed_funds)", method: "level in %%, used as the realized Fed path (bp change from each episode's own start month)", unit: "%", monthly: series.nominal_fed_funds.monthly };
  series.shock_dxy_pct = { source: "DTWEXBGS (FRED, daily, Trade Weighted Dollar Index: Broad)", method: "last valid daily observation per month, %% change measures the shock", unit: "index", monthly: trimFrom(toMonthlyLastValue(raw.DTWEXBGS), "2010-01-01") };
  series.shock_hy_bp = { source: "BAA10Y (FRED, daily, same substitute series as the hy_oas baseline)", method: "level in %%, convert differences to bp when measuring a shock", unit: "%", monthly: series.hy_oas.monthly };
  // spx_pct substitute: FRED restricts BOTH its SP500 and DJIA series to a rolling ~10yr public
  // distribution window (confirmed live: both start exactly 2016-11-28 regardless of requested
  // cosd -- a second, separate index-licensing restriction, this one from S&P Dow Jones Indices).
  // That rules out BOTH as a substitute for each other for this project's 3 oldest episodes.
  // NASDAQCOM has full, unrestricted history back to 2008 and is used as a consistent proxy
  // across all 7 episodes instead -- more tech-concentrated than the S&P 500, a real caveat
  // documented in the Phase 7 report, not a precise substitute.
  series.shock_spx_pct = { source: "NASDAQCOM (FRED, daily) -- SUBSTITUTE for the engine's intended S&P 500 (SP500/DJIA), both of which FRED only distributes for a rolling ~10yr window", method: "last valid daily observation per month, %% change measures the shock", unit: "index", monthly: trimFrom(toMonthlyLastValue(raw.NASDAQCOM), "2010-01-01") };
  { // tariff_pp proxy: customs duties as %% of imports, quarterly.
    const r = ratio(toMonthlySeries(raw.B235RC1Q027SBEA), toMonthlySeries(raw.IMPGS));
    series.shock_tariff_pp_effective_rate = { source: "B235RC1Q027SBEA / IMPGS (FRED, both quarterly NIPA)", method: "customs duties / imports of goods and services * 100 -- an EFFECTIVE average tariff rate proxy (not a statutory/announced rate), upsampled flat across each quarter. The shock is the change in this ratio, in pp, over the episode's first 1-2 quarters.", unit: "%", monthly: trimFrom(quarterlyToMonthlyHold(r), "2010-01-01") };
  }
  { // deficit_pp_gdp shock: same construction as the deficit_pct_gdp baseline above, reused directly.
    series.shock_deficit_pp_gdp = { ...series.deficit_pct_gdp, method: series.deficit_pct_gdp.method + " The shock is the change in this %%, in pp, over the episode's first 1-2 months." };
  }
  { // demand_pp_gdp proxy: YoY growth of a constructed "private domestic demand" = real PCE + real private fixed investment (nonres + res).
    const composite = sum([toMonthlySeries(raw.PCECC96), toMonthlySeries(raw.PNFIC1), toMonthlySeries(raw.PRFIC1)]);
    const growth = yoy(composite, 12);
    series.shock_demand_pp_gdp_yoy = { source: "PCECC96 + PNFIC1 + PRFIC1 (FRED, all quarterly, real $, SAAR, computed)", method: "YoY %% growth of (real PCE + real private nonresidential fixed investment + real private residential fixed investment), a constructed 'private domestic demand' composite -- NOT an official series. The shock is the change in this YoY growth rate, in pp, over the episode's first 1-2 quarters, upsampled flat across each quarter.", unit: "%", monthly: trimFrom(quarterlyToMonthlyHold(growth), "2010-01-01") };
  }
  { // bill_stress_bp: TB3MS (3mo T-bill) minus FEDFUNDS -- a short-end stress spread, meaningful
    // mainly around debt-ceiling episodes (2011, 2023); ~0 and not meaningfully shocked elsewhere.
    const tb3 = new Map(toMonthlySeries(raw.TB3MS).map((r) => [r.date, r.value]));
    const ff = new Map(toMonthlySeries(raw.FEDFUNDS).map((r) => [r.date, r.value]));
    const out = [];
    for (const [date, t] of tb3) { const f = ff.get(date); if (f != null) out.push({ date, value: (t - f) * 100 }); } // already in bp (pp*100)
    series.shock_bill_stress_bp_spread = { source: "TB3MS - FEDFUNDS (FRED, both monthly, computed)", method: "3-month T-bill secondary market rate minus the effective Fed funds rate, in bp. A short-end stress proxy -- meaningfully negative/volatile mainly around debt-ceiling X-date episodes; near 0 in normal conditions. Monthly resolution only (FRED's historical daily 1-month-bill series doesn't cover 2011 cleanly), so this is deliberately a coarser proxy than the live engine's intraday-sensitive bill-stress concept.", unit: "bp", monthly: trimFrom(out, "2010-01-01") };
  }

  for (const [id, msg] of Object.entries(errors)) {
    if (id === "NAPM") continue; // already logged above as the expected ISM gap
    unscored.push({ key: `fred:${id}`, reason: `FRED fetch failed: ${msg}` });
  }

  const fixture = { as_of: TODAY_ISO, source_note: "Fetched from FRED's public fredgraph.csv endpoint (no API key required), 2008-01 onward, trimmed to 2010-01 for output.", series, unscored };
  writeFileSync(new URL("../tests/fixtures/replay-history.json", import.meta.url), JSON.stringify(fixture, null, 1));
  console.log(`\nWrote tests/fixtures/replay-history.json: ${Object.keys(series).length} series, ${unscored.length} unscored/failed.`);
  for (const u of unscored) console.log(`  unscored: ${u.key} -- ${u.reason}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
