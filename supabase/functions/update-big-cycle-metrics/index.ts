import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import * as XLSX from "npm:xlsx";
import { classifyDebtCycleStageV2, WeeklyPoint, isSustainedRising, isSustainedPositive } from "../_shared/debtCycleClassifier.ts";
import {
  evalMp2OnsetWatch,
  evalStockBondCorrPositive,
  evalDollarDivergenceWidening,
  evalFiscalDominanceConfirmed,
  FiscalDominanceDailyRow,
  TripWireResult,
} from "../_shared/debtCycleTripWires.ts";
import {
  fetchMtsTable1Trailing12,
  fetchMtsNetInterestTrailing12,
  fetchTrailingNominalGdp4Q,
  fetchDebtHeldPublicLatest,
  fetchDebtAddedTrailing,
} from "../_shared/mtsFiscalData.ts";
import { computeIndirectBidderSnapshot, computeIndirectBidderFullSeries, zScoreOf, evalAuctionDemandDeterioration, AuctionRow } from "../_shared/indirectBidder.ts";
import { INDIRECT_BIDDER_THRESHOLDS, DEBT_SERVICE_STRAINED_GATE, convergenceGapStatus } from "../_shared/statusThresholds.ts";
import { hysteresisGate } from "../_shared/hysteresisGate.ts";

// v1 Phase 2b switched "Interest Expense % of Federal Revenue" from NIPA to
// Treasury MTS net-interest basis. At the time v2 Phase 3 built the
// debtServiceStrained hysteresis gate, macro_snapshots only had MTS-basis
// history from 2026-11-16 onward (everything before that was the old
// NIPA-basis definition), so Phase 3 filtered the gate's query to
// `snapshot_date >= 2026-11-16` -- correct then, but a HARDCODED DATE, not
// a statement about the data that stays true forever. v2 Phase 5 backfilled
// real MTS-basis values for every month back to 2022-11-30 and replaced
// every pre-existing NIPA-basis row in that range outright (see
// docs/specs/debt-metrics-integrity-decisions.md's v2 Phase 5 section) --
// the cutover filter is gone; it was silently excluding exactly the
// backfilled history it was supposed to let through. There is no longer
// any date before which this indicator's macro_snapshots rows are a
// different definition, so there is nothing left to filter on.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const FRED = "https://api.stlouisfed.org/fred/series/observations";
const FRED_KEY = Deno.env.get("FRED_API_KEY")!;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

interface MetricRow {
  id: string; key: string; refresh_method: string; fred_series_id: string | null;
}

interface Update {
  key: string;
  value_numeric: number;
  value_display: string;
  status?: "good" | "warn" | "bad" | null;
  status_label?: string | null;
  note_suffix?: string; // appended context, e.g. "as of 2026 Q2"
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

async function fredLatest(seriesId: string): Promise<{ value: number; date: string } | null> {
  try {
    const res = await fetch(`${FRED}?series_id=${seriesId}&api_key=${FRED_KEY}&file_type=json&sort_order=desc&limit=1`);
    if (!res.ok) return null;
    const j = await res.json();
    const obs = j.observations?.[0];
    const v = obs ? parseFloat(obs.value) : NaN;
    return obs && !isNaN(v) ? { value: v, date: obs.date } : null;
  } catch { return null; }
}

const pct1 = (v: number) => `${v.toFixed(1)}%`;

interface FredUpdatesResult {
  updates: Update[];
  fedFundsMid: number | null;
  deficitAbs: number | null;
}

async function computeFredUpdates(): Promise<FredUpdatesResult> {
  const updates: Update[] = [];
  let fedFundsMid: number | null = null;
  let deficitAbs: number | null = null;

  // debt_to_gdp is cross-referenced from the Macro dashboard's Layer 1 (total
  // nonfinancial debt, not just federal) — see computeMacroCrossRefUpdates.

  const [fedFundsUpper, fedFundsLower] = await Promise.all([fredLatest("DFEDTARU"), fredLatest("DFEDTARL")]);
  if (fedFundsUpper && fedFundsLower) {
    const mid = (fedFundsUpper.value + fedFundsLower.value) / 2;
    fedFundsMid = mid;
    updates.push({
      key: "fed_funds_rate", value_numeric: mid,
      value_display: `${fedFundsLower.value.toFixed(2)}–${fedFundsUpper.value.toFixed(2)}%`,
      note_suffix: `Fed funds target range; effective rate is typically near the midpoint (~${mid.toFixed(2)}%).`,
      status: "good", status_label: "MP1 intact",
    });
  } else if (fedFundsUpper) {
    fedFundsMid = fedFundsUpper.value;
    updates.push({ key: "fed_funds_rate", value_numeric: fedFundsUpper.value, value_display: pct1(fedFundsUpper.value) });
  }

  // Phase 2a (debt-metrics-integrity spec): primary = trailing-12-month MTS
  // deficit ÷ trailing-4-quarter nominal GDP (FRED GDP SAAR, summed/4 per
  // quarter — see fetchTrailingNominalGdp4Q); only falls back to
  // FYFSGDA188S (a stale, signed annual-FY series) if the live Treasury/FRED
  // pull fails, and labels that fallback explicitly so its age is visible.
  try {
    const [mtsDeficit, gdp4q] = await Promise.all([fetchMtsTable1Trailing12(), fetchTrailingNominalGdp4Q(FRED_KEY)]);
    const mag = (mtsDeficit.deficitB / gdp4q.gdpB) * 100;
    deficitAbs = mag;
    updates.push({
      key: "deficit_pct_gdp", value_numeric: mag, value_display: pct1(mag),
      note_suffix: `Trailing-12-month MTS deficit ($${mtsDeficit.deficitB.toFixed(0)}B, ${mtsDeficit.windowStart} to ${mtsDeficit.windowEnd}) ÷ trailing-4-quarter nominal GDP ($${gdp4q.gdpB.toFixed(0)}B, sum of each quarter's SAAR value ÷ 4). CBO's FY2026 figure (Oct 2025-Sep 2026) runs about 0.3-0.4pts lower — this window is shifted one month forward (drops Oct 2025, picks up Oct 2026), a timing difference, not a data error.`,
      status: mag > 6 ? "bad" : mag > 3 ? "warn" : "good",
      status_label: mag > 6 ? "Wide" : mag > 3 ? "Structural" : "Contained",
    });
  } catch (e) {
    console.error("[deficit_pct_gdp] MTS/GDP primary calc failed, falling back to FYFSGDA188S:", e);
    const deficit = await fredLatest("FYFSGDA188S");
    if (deficit) {
      const mag = Math.abs(deficit.value);
      const fy = new Date(deficit.date).getUTCFullYear();
      deficitAbs = mag;
      updates.push({
        key: "deficit_pct_gdp", value_numeric: mag, value_display: pct1(mag),
        note_suffix: `FY${fy} (annual) — fallback figure; the live MTS trailing-12/GDP calculation failed this run. FRED series is signed; displayed here as positive magnitude.`,
        status: mag > 6 ? "bad" : mag > 3 ? "warn" : "good",
        status_label: mag > 6 ? "Wide" : mag > 3 ? "Structural" : "Contained",
      });
    }
  }

  const top1 = await fredLatest("WFRBST01134");
  if (top1) updates.push({
    key: "top1_wealth_share", value_numeric: top1.value, value_display: pct1(top1.value),
    status: top1.value > 35 ? "bad" : top1.value > 28 ? "warn" : "good",
    status_label: top1.value > 35 ? "Wide" : top1.value > 28 ? "Elevated" : "Moderate",
  });

  const [interest, defense, mtsNetInterest] = await Promise.all([
    fredLatest("A091RC1Q027SBEA"), fredLatest("FDEFX"), fetchMtsNetInterestTrailing12(),
  ]);
  if (interest && defense && defense.value > 0) {
    const ratio = (interest.value / defense.value) * 100;
    const fmtT = (v: number) => `$${(v / 1000).toFixed(2)}T`;
    updates.push({
      key: "interest_vs_defense", value_numeric: ratio, value_display: `${fmtT(interest.value)} vs ${fmtT(defense.value)}`,
      // v2 Phase 2d: both sides here are NIPA (incl. imputed pension
      // interest), which no longer matches the net-interest headline
      // ($1.06T budget-basis) now shown elsewhere on this dashboard —
      // clarify rather than change the calculation.
      note_suffix: `Interest on federal debt vs. defense spending (SAAR). Interest overtook defense in FY2024 and the gap is widening. NIPA basis on both sides (includes imputed pension interest); budget-basis net interest (Treasury MTS, trailing 12 months) is ${fmtT(mtsNetInterest.netInterestB)}.`,
      status: ratio > 100 ? "bad" : ratio > 70 ? "warn" : "good",
      status_label: ratio > 100 ? "Crossed over" : ratio > 70 ? "Approaching defense spending" : "Below defense spending",
    });
  }

  return { updates, fedFundsMid, deficitAbs };
}

// v2 Phase 7a: the old redfin-public-data.s3-us-west-2.amazonaws.com/
// redfin_market_tracker/us_national_market_tracker.tsv000.gz path has
// returned HTTP 403 AccessDenied since ~2026-10-27 — confirmed live
// (2026-11-18) this is NOT a dead/abandoned feed: Redfin relaunched their
// Data Center in May 2026 under a new bucket layout
// (redfin-public-data.s3.us-west-2.amazonaws.com/redfin_data_center/...).
// The restorable replacement, confirmed live:
// .../redfin_data_center/housing_market/monthly/country.csv — REGION TYPE
// "Country" / REGION NAME "National" is the one national row per period
// (this file has no PROPERTY_TYPE column at all; it's already an
// all-residential aggregate, simpler than the old file's property-type
// breakout). Plain CSV now, not gzipped. Same underlying measurement
// (national median sale price, raw/non-seasonally-adjusted) and the same
// denominator (Census median household income) as before — this is a
// hosting-path change, not a definition change, so rule 2.2 doesn't apply
// here (nothing to backfill or rename; same series, same meaning,
// continues under home_price_income_ratio).
async function computeRedfinHomePriceUpdate(): Promise<Update | null> {
  try {
    const res = await fetch(
      "https://redfin-public-data.s3.us-west-2.amazonaws.com/redfin_data_center/housing_market/monthly/country.csv",
      { signal: AbortSignal.timeout(30_000) },
    );
    if (!res.ok) return null;

    const text = await res.text();
    const lines = text.split("\n");
    const header = lines[0].split(",").map((s) => s.replace(/^"|"$/g, ""));
    const iPeriodEnd = header.indexOf("PERIOD END");
    const iRegionType = header.indexOf("REGION TYPE");
    const iSA = header.indexOf("IS SEASONALLY ADJUSTED");
    const iPrice = header.indexOf("MEDIAN SALE PRICE NSA ($)");
    if ([iPeriodEnd, iRegionType, iSA, iPrice].some((i) => i === -1)) return null;

    let latestPeriod = "";
    let latestPrice: number | null = null;
    for (let i = 1; i < lines.length; i++) {
      if (!lines[i]) continue;
      // Safe to split on a bare "," for this specific file: every quoted
      // field here (dates, "Monthly", "Country", "National") is
      // comma-free. The metro-level sibling file (all_metros.csv) has
      // metro names like "New York, NY" and would need real CSV parsing —
      // not a concern for this national-only file.
      const cols = lines[i].split(",");
      if (cols[iRegionType]?.replace(/"/g, "") !== "Country") continue;
      if (cols[iSA]?.replace(/"/g, "") !== "false") continue; // raw, not seasonally adjusted — matches how Redfin quotes its headline median
      const period = cols[iPeriodEnd]?.replace(/"/g, "");
      const price = parseFloat(cols[iPrice]);
      if (!period || !isFinite(price)) continue;
      if (period > latestPeriod) { latestPeriod = period; latestPrice = price; }
    }
    if (latestPrice == null) return null;

    const income = await fredLatest("MEHOINUSA646N");
    if (!income) return null;
    const ratio = latestPrice / income.value;
    // v2 Phase 7a: the data period must be prominent, not buried in the
    // note — this card's UI renders value_display large/bold and note as
    // a small caption underneath, so the period goes into value_display
    // itself, not just the note text.
    const periodLabel = new Date(latestPeriod + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });

    return {
      key: "home_price_income_ratio", value_numeric: ratio, value_display: `${ratio.toFixed(2)}x (${periodLabel})`,
      note_suffix: `National median sale price ($${Math.round(latestPrice).toLocaleString()}, period ending ${latestPeriod}) from Redfin's public national-level data (Data Center, relaunched May 2026), divided by Census median household income ($${income.value.toLocaleString()}, ${income.date}). Approximates but won't exactly match Redfin's own published affordability ratio, which uses a median family income denominator instead of household income.`,
      status: ratio > 5.5 ? "bad" : ratio > 4.5 ? "warn" : "good",
      status_label: ratio > 5.5 ? "Stretched" : ratio > 4.5 ? "Elevated" : "Historically normal",
    };
  } catch (e) { console.error("[big-cycle] redfin home price:", e); return null; }
}

// NY Fed publishes the Household Debt and Credit Report's full underlying data as a
// plain xlsx at a predictable per-quarter URL — no auth, no scraping. "Page 12 Data"
// is "Percent of Balance 90+ Days Delinquent by Loan Type", with a STUDENT LOAN
// column; this is the exact series the dashboard's figure was originally sourced
// from by hand (confirmed: Q2 2026 = 10.6%, an exact match to the prior manual entry).
// Reports publish ~6-8 weeks after quarter-end, so this tries the current calendar
// quarter first and steps back up to 3 quarters until a file actually resolves.
async function computeNyFedStudentLoanUpdate(): Promise<Update | null> {
  const now = new Date();
  let y = now.getUTCFullYear();
  let q = Math.floor(now.getUTCMonth() / 3) + 1; // 1-4

  for (let attempt = 0; attempt < 4; attempt++) {
    const url = `https://www.newyorkfed.org/medialibrary/interactives/householdcredit/data/xls/HHD_C_Report_${y}Q${q}.xlsx`;
    try {
      const res = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
          "Referer": "https://www.newyorkfed.org/microeconomics/hhdc",
          "Accept": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,*/*",
        },
      });
      // A not-yet-published quarter 302-redirects to an HTML error page.
      // Deno's fetch follows redirects, so res.ok is TRUE and the body is
      // HTML -- XLSX.read then falls back to its HTML-table parser and
      // throws "no table" (the error Scott reported). Harmless in effect
      // (the loop steps back a quarter and the real report parses fine --
      // 26:Q3 resolved correctly), but it logged a scary error every run.
      // Gate on the content type so an unpublished quarter is a quiet skip.
      const ctype = res.headers.get("content-type") ?? "";
      const isSpreadsheet = ctype.includes("spreadsheetml") || ctype.includes("application/vnd.ms-excel") || ctype.includes("octet-stream");
      if (res.ok && !isSpreadsheet) {
        console.log(`[big-cycle] nyfed ${y}Q${q} not published yet (content-type: ${ctype || "none"}), trying previous quarter`);
      } else if (res.ok) {
        const buf = await res.arrayBuffer();
        const wb = XLSX.read(new Uint8Array(buf), { type: "array" });
        const ws = wb.Sheets["Page 12 Data"];
        if (!ws) { q--; if (q < 1) { q = 4; y--; } continue; }
        const data = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, defval: null });

        let studentCol = -1;
        for (const row of data) {
          const idx = (row as unknown[]).findIndex((c) => typeof c === "string" && c.trim().toUpperCase() === "STUDENT LOAN");
          if (idx !== -1) { studentCol = idx; break; }
        }
        if (studentCol === -1) return null;

        // Last row matching a "YY:QN" quarter label in column 0 is the latest observation.
        let latestLabel: string | null = null;
        let latestVal: number | null = null;
        for (const row of data) {
          const r = row as unknown[];
          const label = r[0];
          if (typeof label !== "string" || !/^\d{2}:Q[1-4]$/.test(label)) continue;
          const v = Number(r[studentCol]);
          if (!isFinite(v)) continue;
          latestLabel = label; latestVal = v;
        }
        if (latestVal == null) return null;

        const rounded = Math.round(latestVal * 10) / 10;
        return {
          key: "student_loan_delinquency", value_numeric: rounded, value_display: `${rounded.toFixed(1)}%`,
          note_suffix: `Percent of balance 90+ days delinquent, student loans (${latestLabel}). NY Fed Consumer Credit Panel/Equifax, Quarterly Report on Household Debt and Credit.`,
          status: rounded > 12 ? "bad" : rounded > 8 ? "warn" : "good",
          status_label: rounded > 12 ? "Elevated" : rounded > 8 ? "Rebounded post-forbearance" : "Contained",
        };
      }
    } catch (e) { console.error(`[big-cycle] nyfed student loan (${y}Q${q}):`, e); }
    q--; if (q < 1) { q = 4; y--; }
  }
  return null;
}

// "Threats Against Public Officials" combines two disjoint sources (per
// confirmation, Princeton's incident set does not include USCP-reported
// Congress incidents, so the two are additive without double-counting):
//   - US Capitol Police (source_type "Capitol Police"): Congress-specific,
//     scraped live every run from USCP's predictable annual press-release
//     URL, no API/auth. Released ~late January covering the prior calendar
//     year, so this tries the current year first and steps back until a
//     real release resolves — same pattern as computeNyFedStudentLoanUpdate.
//   - Princeton's Threats and Harassment Dataset (source_type "Princeton
//     THD"): broader (judicial, school, election, and other public
//     officials), static — seeded from a one-off spreadsheet export, not
//     auto-refreshed, and only updated when someone re-runs that migration
//     with a newer export.
//
// Every USCP-parsed year is upserted into big_cycle_metric_history (seeded
// back to 2017 for Capitol Police, 2022 for Princeton THD — see
// 20260823_threats_against_congress_history.sql and
// 20260823_princeton_thd_public_officials.sql; nothing reliable was found
// before either start year). A year only enters the combined index/z-score
// series once USCP has reported it — USCP always reports a just-closed
// calendar year, so its presence is the "this year is closed" gate, keeping
// a still-partial current-year Princeton count (e.g. 73 incidents through
// only part of 2026) from being combined and read as a real full-year total.
// For each closed year, this backs two derived reads instead of a bare YoY
// delta against last year:
//   - an index vs. the earliest confirmed year (2017 = 100)
//   - a leave-one-out z-score of this year's YoY % change against the mean/
//     stdev of every *prior* YoY % change, so a big jump doesn't get muted by
//     pulling its own baseline toward itself. This answers "is this year's
//     jump unusually large for this series" rather than just "is the level
//     historically high," which is guaranteed to trend up regardless.
async function computeThreatsAgainstCongressUpdate(sb: ReturnType<typeof createClient>): Promise<Update | null> {
  const now = new Date();
  let year = now.getUTCFullYear();

  for (let attempt = 0; attempt < 3; attempt++) {
    const url = `https://www.uscp.gov/media-center/press-releases/uscp-threat-assessment-cases-${year}`;
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36" },
      });
      if (res.ok) {
        const html = await res.text();
        const m = html.match(/In\s+(\d{4}),\s+the\s+USCP.s\s+Threat\s+Assessment\s+Section\s+\(TAS\)\s+investigated\s+([\d,]+)\s+concerning\s+statements/i);
        if (m) {
          const caseYear = parseInt(m[1], 10);
          const count = parseInt(m[2].replace(/,/g, ""), 10);
          if (!isFinite(count) || count <= 0) { year--; continue; }

          await sb.from("big_cycle_metric_history").upsert(
            { metric_key: "threats_against_congress", year: caseYear, value_numeric: count, source_type: "Capitol Police" },
            { onConflict: "metric_key,year,source_type" },
          );

          const { data: historyRows } = await sb
            .from("big_cycle_metric_history")
            .select("year, value_numeric, source_type")
            .eq("metric_key", "threats_against_congress")
            .order("year", { ascending: true });
          const rows = (historyRows ?? []).map((r: { year: number; value_numeric: number; source_type: string }) => ({
            year: Number(r.year), value: Number(r.value_numeric), source: r.source_type,
          }));

          const closedYears = [...new Set(rows.filter((r) => r.source === "Capitol Police").map((r) => r.year))].sort((a, b) => a - b);
          const combined = closedYears.map((y) => ({
            year: y,
            value: rows.filter((r) => r.year === y).reduce((s, r) => s + r.value, 0),
          }));
          const latestCombined = combined.find((c) => c.year === caseYear)!;
          const princetonComponent = rows.find((r) => r.year === caseYear && r.source === "Princeton THD")?.value ?? null;

          const baseYearRow = combined[0];
          const indexVal = baseYearRow && baseYearRow.value > 0 ? (latestCombined.value / baseYearRow.value) * 100 : null;

          const yoyChanges: number[] = [];
          for (let i = 1; i < combined.length; i++) {
            const prevVal = combined[i - 1].value;
            if (prevVal > 0) yoyChanges.push(((combined[i].value - prevVal) / prevVal) * 100);
          }
          const latestYoY = yoyChanges.length ? yoyChanges[yoyChanges.length - 1] : null;
          const baselineYoY = yoyChanges.slice(0, -1);

          let z: number | null = null;
          if (latestYoY != null && baselineYoY.length >= 2) {
            const mean = baselineYoY.reduce((s, v) => s + v, 0) / baselineYoY.length;
            const variance = baselineYoY.reduce((s, v) => s + (v - mean) ** 2, 0) / (baselineYoY.length - 1);
            const stdev = Math.sqrt(variance);
            if (stdev > 0) z = (latestYoY - mean) / stdev;
          }

          const rising = latestYoY != null && latestYoY > 0;
          const status: Update["status"] = z != null && z >= 1.5 ? "bad" : rising ? "warn" : "good";
          const status_label =
            z == null ? "Reported" :
            z >= 1.5 ? "Sharp acceleration" :
            z >= 0.5 ? "Accelerating" :
            z <= -1.5 ? "Sharp reversal" :
            z <= -0.5 ? (rising ? "Decelerating" : "Declining") :
            rising ? "Trend-consistent rise" : "Trend-consistent decline";

          const componentsPart = princetonComponent != null
            ? ` Capitol Police ${count.toLocaleString()} + Princeton THD ${princetonComponent.toLocaleString()} = ${latestCombined.value.toLocaleString()} combined.`
            : ` Capitol Police ${count.toLocaleString()} (no Princeton THD figure yet for ${caseYear}).`;
          const indexPart = indexVal != null ? ` Index ${indexVal.toFixed(0)} (${baseYearRow.year}=100).` : "";
          const yoyPart = latestYoY != null ? ` YoY ${latestYoY >= 0 ? "+" : ""}${latestYoY.toFixed(1)}%` : "";
          const zPart = z != null ? ` (z=${z >= 0 ? "+" : ""}${z.toFixed(2)} vs. ${baselineYoY.length}-yr avg YoY change)` : "";

          return {
            key: "threats_against_congress",
            value_numeric: latestCombined.value,
            value_display: `${latestCombined.value.toLocaleString()}/yr`,
            status,
            status_label,
            note_suffix: `${caseYear} combined total.${componentsPart}${indexPart}${yoyPart}${zPart} — threats and harassment against Members of Congress and other public officials (judicial, school, election, elected/appointed officials).`,
          };
        }
      }
    } catch (e) { console.error(`[big-cycle] USCP threat assessment (${year}):`, e); }
    year--;
  }
  return null;
}

// Phase 2d (debt-metrics-integrity spec): headline is now the trailing-12-
// month change (was trailing-30-day); the 30-day figure moves into the note
// as a secondary line flagged seasonal. Both pulled by date filter, not a
// fixed row count, so a run of market holidays never silently shrinks the
// window (fetchDebtAddedTrailing filters debt_to_penny by record_date).
async function computeTreasuryUpdate(): Promise<Update | null> {
  try {
    const [trailing12mo, trailing30d] = await Promise.all([
      fetchDebtAddedTrailing(365),
      fetchDebtAddedTrailing(30),
    ]);
    return {
      key: "debt_added_period", value_numeric: trailing12mo.addedB,
      value_display: `$${trailing12mo.addedB >= 0 ? "+" : ""}${trailing12mo.addedB.toFixed(0)}B`,
      note_suffix: `${trailing12mo.startDate} → ${trailing12mo.endDate} (trailing 12 months). ` +
        `Trailing 30 days: $${trailing30d.addedB >= 0 ? "+" : ""}${trailing30d.addedB.toFixed(0)}B ` +
        `(${trailing30d.startDate} → ${trailing30d.endDate}) — seasonal, Oct/Apr swings are tax- and ` +
        `fiscal-year-timing driven. Total debt: $${(trailing12mo.endB / 1000).toFixed(2)}T.`,
    };
  } catch (e) { console.error("[debt_added_period]:", e); return null; }
}

async function computeImfUpdate(): Promise<Update | null> {
  try {
    // Nominal GDP share (not PPP-adjusted) — matches Dalio's "share of world GDP" framing.
    // NGDPD/WEOWORLD is IMF's own world-aggregate pseudo-country code.
    const res = await fetch("https://www.imf.org/external/datamapper/api/v1/NGDPD/USA/WEOWORLD");
    if (!res.ok) return null;
    const j = await res.json();
    const usa = j?.values?.NGDPD?.USA as Record<string, number> | undefined;
    const world = j?.values?.NGDPD?.WEOWORLD as Record<string, number> | undefined;
    if (!usa || !world) return null;
    // IMF WEO includes forward-looking projection years; cap at the current year so
    // this never cites a future-year forecast as if it were an observed figure.
    const currentYear = new Date().getUTCFullYear();
    const years = Object.keys(usa).map(Number).filter((y) => y <= currentYear && world[String(y)] != null).sort((a, b) => b - a);
    if (!years.length) return null;
    const y = years[0];
    const share = (usa[String(y)] / world[String(y)]) * 100;
    return {
      key: "gdp_share_world", value_numeric: share, value_display: pct1(share),
      note_suffix: `${y} figure, nominal GDP basis (IMF WEO; recent years may be IMF estimates, not final actuals).`,
      status: "good", status_label: "Leading",
    };
  } catch { return null; }
}

async function computeCoferUpdate(sb: ReturnType<typeof createClient>): Promise<Update | null> {
  try {
    const { data } = await sb
      .from("fx_reserves_observations")
      .select("period_year,period_quarter,share_pct")
      .eq("currency_code", "USD")
      .order("period_year", { ascending: false })
      .order("period_quarter", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (!data?.share_pct) return null;
    const v = Number(data.share_pct);
    return {
      key: "usd_reserve_share", value_numeric: v, value_display: pct1(v),
      note_suffix: `${data.period_year} Q${data.period_quarter} (IMF COFER, via RatioBo's existing pipeline).`,
      status: v > 60 ? "good" : v > 50 ? "warn" : "bad",
      status_label: v > 60 ? "Dominant" : v > 50 ? "Eroding" : "Challenged",
    };
  } catch { return null; }
}

async function computeVoteviewUpdate(): Promise<Update | null> {
  try {
    const res = await fetch("https://voteview.com/static/data/out/members/HSall_members.csv");
    if (!res.ok) return null;
    const text = await res.text();
    const lines = text.split("\n");
    const header = lines[0].split(",");
    const idx = (name: string) => header.indexOf(name);
    const iCongress = idx("congress"), iChamber = idx("chamber"), iParty = idx("party_code"), iDim1 = idx("nominate_dim1");
    if ([iCongress, iChamber, iParty, iDim1].some((i) => i === -1)) return null;

    // Simple CSV split — bioname field contains commas but is quoted; skip lines that fail to parse cleanly.
    const parseLine = (line: string): string[] | null => {
      const out: string[] = [];
      let cur = "", inQuotes = false;
      for (let i = 0; i < line.length; i++) {
        const c = line[i];
        if (c === '"') inQuotes = !inQuotes;
        else if (c === "," && !inQuotes) { out.push(cur); cur = ""; }
        else cur += c;
      }
      out.push(cur);
      return out;
    };

    let maxCongress = 0;
    for (let i = 1; i < lines.length; i++) {
      if (!lines[i]) continue;
      const cols = parseLine(lines[i]);
      if (!cols) continue;
      const c = parseInt(cols[iCongress], 10);
      if (!isNaN(c) && c > maxCongress) maxCongress = c;
    }
    if (!maxCongress) return null;

    // House only — Senate has a different size/institutional dynamic, and Voteview's
    // own published polarization series reports the two chambers separately.
    let demSum = 0, demN = 0, repSum = 0, repN = 0;
    for (let i = 1; i < lines.length; i++) {
      if (!lines[i]) continue;
      const cols = parseLine(lines[i]);
      if (!cols) continue;
      const c = parseInt(cols[iCongress], 10);
      if (c !== maxCongress) continue;
      if (cols[iChamber] !== "House") continue;
      const party = cols[iParty];
      const dim1 = parseFloat(cols[iDim1]);
      if (isNaN(dim1)) continue;
      if (party === "100") { demSum += dim1; demN++; }
      else if (party === "200") { repSum += dim1; repN++; }
    }
    if (demN === 0 || repN === 0) return null;
    const demMean = demSum / demN, repMean = repSum / repN;
    const polarization = Math.abs(repMean - demMean);
    return {
      key: "elite_polarization", value_numeric: polarization, value_display: polarization.toFixed(3),
      note_suffix: `Congress ${maxCongress}: mean DW-NOMINATE dim1 distance between House Democrats (n=${demN}) and Republicans (n=${repN}). Includes anyone who served during this Congress, so counts can exceed 435 with mid-term replacements.`,
    };
  } catch { return null; }
}

// Cross-references the Macro dashboard's Layer 1 ("Long-term Debt Cycle") indicators
// and Dalio gauge composites instead of re-deriving them from FRED independently —
// keeps Big Cycle's debt panel consistent with /macro rather than a parallel,
// narrower slice of the same underlying data.
const MACRO_STATUS_MAP: Record<string, "good" | "warn" | "bad"> = { healthy: "good", watch: "warn", danger: "bad" };

async function computeMacroCrossRefUpdates(sb: ReturnType<typeof createClient>): Promise<Update[]> {
  const updates: Update[] = [];
  try {
    // v2 Phase 6b: metadata selected too -- the new "Effective Rate on
    // Federal Debt (r_eff)" card reads r_eff/convergence_gap from "Effective
    // Rate vs. Nominal Growth (r_eff − g)"'s own metadata, not its
    // current_value (which is r_eff - g, not r_eff itself).
    const { data } = await sb
      .from("macro_indicators")
      .select("name, current_value, status, metadata")
      .in("name", ["Total Debt / GDP", "Fed Balance Sheet % GDP", "Rate vs. GDP Growth Spread", "Fed SOMA Long-Duration Holdings (Δ)", "Foreign Official Share of UST Holdings (YoY Δ)", "Treasury Convenience Yield (10Y)", "Foreign Official Custody Holdings", "Interest Expense % of Federal Revenue", "Treasury Bid-to-Cover", "Indirect Bidder Share (10Y/30Y)", "Federal Debt / Tax Revenue", "Effective Rate vs. Nominal Growth (r_eff − g)"]);
    const byName = new Map((data ?? []).map((r: { name: string }) => [r.name, r]));

    const totalDebt = byName.get("Total Debt / GDP") as { current_value: number; status: string } | undefined;
    if (totalDebt?.current_value != null) {
      const v = Number(totalDebt.current_value);
      const status = MACRO_STATUS_MAP[totalDebt.status] ?? null;
      updates.push({
        key: "debt_to_gdp", value_numeric: v, value_display: pct1(v),
        status, status_label: status === "bad" ? "High" : status === "warn" ? "Elevated" : "Sustainable",
        note_suffix: "Total nonfinancial debt (household + corporate + government) as % of GDP — matches Dalio's aggregate-debt framing. Cross-referenced from the Macro dashboard's Long-Term Debt Cycle layer, not re-derived here.",
      });
    }

    const walcl = byName.get("Fed Balance Sheet % GDP") as { current_value: number; status: string } | undefined;
    if (walcl?.current_value != null) {
      const v = Number(walcl.current_value);
      const status = MACRO_STATUS_MAP[walcl.status] ?? null;
      updates.push({
        key: "fed_balance_sheet_gdp", value_numeric: v, value_display: pct1(v),
        status, status_label: status === "bad" ? "MP2 — QE-driven" : status === "warn" ? "Watch" : "MP1 — no active QE",
        note_suffix: "Fed total assets as % of GDP — the direct empirical signal for whether QE (MP2) is active, i.e. the evidence behind the debt-cycle stage call above. Cross-referenced from Macro.",
      });
    }

    const rg = byName.get("Rate vs. GDP Growth Spread") as { current_value: number; status: string } | undefined;
    if (rg?.current_value != null) {
      const v = Number(rg.current_value);
      const status = MACRO_STATUS_MAP[rg.status] ?? null;
      updates.push({
        key: "rate_growth_spread", value_numeric: v, value_display: pct1(v),
        status, status_label: status === "bad" ? "r > g — new debt compounding faster than the economy" : status === "warn" ? "r ≈ g — borderline" : "r < g — growth outpacing rates",
        // v2 Phase 2: retired "sustainable"/"unsustainable" — r < g alone
        // doesn't stabilize debt/GDP while a primary deficit persists, so
        // the caveat is spelled out rather than implied by the label.
        note_suffix: "10Y Treasury yield minus nominal GDP growth (r−g) — the marginal cost of new federal borrowing vs. growth of the nominal tax base. Cross-referenced from Macro. r < g alone doesn't stabilize debt/GDP while a primary deficit persists.",
      });
    }

    const somaDuration = byName.get("Fed SOMA Long-Duration Holdings (Δ)") as { current_value: number; status: string } | undefined;
    if (somaDuration?.current_value != null) {
      const v = Number(somaDuration.current_value);
      const status = MACRO_STATUS_MAP[somaDuration.status] ?? null;
      updates.push({
        key: "soma_long_duration_delta", value_numeric: v, value_display: `${v >= 0 ? "+" : ""}$${v.toFixed(1)}B`,
        status, status_label: status === "bad" ? "Absorbing duration" : status === "warn" ? "Watch" : "No absorption",
        note_suffix: "Weekly change in Fed SOMA Treasury holdings, 5Y+ remaining maturity — a composition signal distinct from the balance-sheet-size test above; not yet used to classify the MP-stage itself, since a single week's reading isn't a trend. Cross-referenced from Macro.",
      });
    }

    const ticOfficial = byName.get("Foreign Official Share of UST Holdings (YoY Δ)") as { current_value: number; status: string } | undefined;
    if (ticOfficial?.current_value != null) {
      const v = Number(ticOfficial.current_value);
      const status = MACRO_STATUS_MAP[ticOfficial.status] ?? null;
      updates.push({
        key: "tic_foreign_official_share_yoy", value_numeric: v, value_display: `${v >= 0 ? "+" : ""}${v.toFixed(2)}pts`,
        status, status_label: status === "bad" ? "Official retreat" : status === "warn" ? "Watch" : "Stable",
        note_suffix: "12-month change in foreign central banks' share of total foreign-held US Treasuries (Treasury TIC data) — a declining official share means private buyers, the Fed (QE), or banks (regulatory pressure) must absorb more of the slack; not yet used to classify the MP-stage itself. Cross-referenced from Macro.",
      });
    }

    const convenienceYield = byName.get("Treasury Convenience Yield (10Y)") as { current_value: number; status: string } | undefined;
    if (convenienceYield?.current_value != null) {
      const v = Number(convenienceYield.current_value);
      const status = MACRO_STATUS_MAP[convenienceYield.status] ?? null;
      updates.push({
        key: "convenience_yield_10y", value_numeric: v, value_display: `${v >= 0 ? "+" : ""}${v.toFixed(1)}bp`,
        // Phase 3c: labels now describe the TREND (current level vs. its own
        // trailing 1-year average), not the level's absolute sign — "Subsidy
        // inverted" was a level-based label that could read as deteriorating
        // even while the level was recovering off a low, or vice versa.
        status, status_label: status === "bad" ? "Treasuries cheap to swaps (deteriorating)" : status === "warn" ? "Stable" : "Improving",
        note_suffix: "10Y SOFR swap rate minus 10Y Treasury yield — the market-priced nonpecuniary premium the world pays to hold Treasuries. Status reflects the trend (current level minus its trailing 1-year average), not the level's sign — a positive level that's falling toward zero shows as deteriorating, a negative level recovering toward zero shows as improving. Not yet used to classify the MP-stage itself. Cross-referenced from Macro's Sovereign Risk panel.",
      });
    }

    const custody = byName.get("Foreign Official Custody Holdings") as { current_value: number; status: string } | undefined;
    if (custody?.current_value != null) {
      const v = Number(custody.current_value);
      const status = MACRO_STATUS_MAP[custody.status] ?? null;
      updates.push({
        key: "foreign_custody_holdings", value_numeric: v, value_display: `${v >= 0 ? "+" : ""}$${v.toFixed(0)}B`,
        status, status_label: status === "bad" ? "Custody falling" : status === "warn" ? "Watch" : "Custody stable/rising",
        note_suffix: "52-week change in marketable Treasuries held in custody at the NY Fed for foreign official accounts — a weekly, ~1-day-lag leading indicator for the Foreign Official Share of UST Holdings card above, which runs on TIC data with a ~2-month lag. Does not tie to that card's level (custody covers only FRBNY-held securities); track the trend, not the level. Cross-referenced from Macro.",
      });
    }

    const debtTaxRevenue = byName.get("Federal Debt / Tax Revenue") as { current_value: number; status: string } | undefined;
    if (debtTaxRevenue?.current_value != null) {
      const v = Number(debtTaxRevenue.current_value);
      const status = MACRO_STATUS_MAP[debtTaxRevenue.status] ?? null;
      updates.push({
        key: "debt_tax_revenue_multiple", value_numeric: v, value_display: `${v.toFixed(2)}x`,
        status, status_label: status === "bad" ? "High" : status === "warn" ? "Elevated" : "Manageable",
        note_suffix: "Federal debt as a multiple of annual tax receipts — sovereign repayment capacity, and a Debt Cycle Position Check benchmark comparison point against Dalio's ~6x now / ~7x in 10yr figures. Cross-referenced from Macro.",
      });
    }

    // The three classic Dalio big-debt-cycle monitors: (1) debt service vs.
    // revenue — "plaque in the circulatory system"; (2) auction supply vs.
    // demand — "plaque breaking off"; (3) the Fed printing to cover the
    // shortfall — already covered above via fed_balance_sheet_gdp /
    // soma_long_duration_delta. All three now sit explicitly on this panel
    // instead of #1 and #2 being inferred from adjacent proxies.
    const interestRevenue = byName.get("Interest Expense % of Federal Revenue") as { current_value: number; status: string } | undefined;
    if (interestRevenue?.current_value != null) {
      const v = Number(interestRevenue.current_value);
      const status = MACRO_STATUS_MAP[interestRevenue.status] ?? null;
      updates.push({
        key: "interest_expense_revenue_pct", value_numeric: v, value_display: pct1(v),
        status, status_label: status === "bad" ? "Debt service straining revenue" : status === "warn" ? "Watch" : "Manageable",
        note_suffix: "Federal interest payments as % of federal tax receipts — Dalio's debt-service-relative-to-revenue test (\"plaque in the circulatory system\"): how much of what the government collects is already spoken for by servicing debt already issued. Cross-referenced from Macro.",
      });
    }

    const bidToCover = byName.get("Treasury Bid-to-Cover") as { current_value: number; status: string } | undefined;
    if (bidToCover?.current_value != null) {
      const v = Number(bidToCover.current_value);
      const status = MACRO_STATUS_MAP[bidToCover.status] ?? null;
      updates.push({
        key: "treasury_bid_to_cover", value_numeric: v, value_display: v.toFixed(2),
        status, status_label: status === "bad" ? "Weak demand" : status === "warn" ? "Watch" : "Adequate demand",
        note_suffix: "10-Year Treasury auction bid-to-cover ratio — direct read on demand for new government debt relative to the amount being sold. Dalio's \"selling vs. demand\" test (\"plaque breaking off\"). Cross-referenced from Macro.",
      });
    }

    const indirectBidder = byName.get("Indirect Bidder Share (10Y/30Y)") as { current_value: number; status: string } | undefined;
    if (indirectBidder?.current_value != null) {
      const v = Number(indirectBidder.current_value);
      const status = MACRO_STATUS_MAP[indirectBidder.status] ?? null;
      updates.push({
        key: "indirect_bidder_share", value_numeric: v, value_display: `${v.toFixed(1)}%`,
        status, status_label: status === "bad" ? "Dealers absorbing supply" : status === "warn" ? "Watch" : "Price-insensitive demand holding",
        note_suffix: "Trailing 6-auction average share of accepted bids from indirect bidders on 10Y/30Y Treasury auctions — the standard proxy for foreign official and price-insensitive demand; a falling share means primary dealers must absorb more supply. Cross-referenced from Macro.",
      });
    }

    // v2 Phase 6b: "Effective Rate on Federal Debt (r_eff)" -- reads
    // r_eff/convergence_gap from "Effective Rate vs. Nominal Growth (r_eff
    // − g)"'s metadata (that card's own current_value is r_eff - g, not
    // r_eff). Status is based on the CONVERGENCE GAP, not r_eff's own
    // level -- a large gap means a lot of the debt stock is still priced
    // well below today's rate and has yet to reprice as it matures.
    const rEffRow = byName.get("Effective Rate vs. Nominal Growth (r_eff − g)") as
      { metadata: { r_eff?: number; convergence_gap?: number } | null } | undefined;
    const rEffMetaVal = rEffRow?.metadata?.r_eff;
    const convergenceGapVal = rEffRow?.metadata?.convergence_gap;
    if (rEffMetaVal != null && convergenceGapVal != null) {
      // big_cycle_metrics.status has its OWN check constraint
      // (good/warn/bad), a different vocabulary than macro_indicators'
      // healthy/watch/danger (confirmed live the hard way: the first
      // version of this block used convergenceGapStatus's raw return
      // value directly and every write failed constraint
      // "big_cycle_metrics_status_check", silently caught by this same
      // function's own per-row try/skip loop -- MACRO_STATUS_MAP is the
      // existing, already-used translation every other cross-ref block in
      // this function already runs through; this block just hadn't been.
      const gapStatus = convergenceGapStatus(convergenceGapVal);
      const status = MACRO_STATUS_MAP[gapStatus] ?? null;
      updates.push({
        key: "effective_rate_on_debt", value_numeric: rEffMetaVal, value_display: pct1(rEffMetaVal),
        status, status_label: gapStatus === "danger" ? "Large repricing gap ahead" : gapStatus === "watch" ? "Watch" : "Gap narrow",
        note_suffix: `Blended effective rate on all outstanding federal debt (trailing-12mo net interest ÷ average debt held by the public) — sits ${convergenceGapVal.toFixed(2)} pts below the 10Y; as maturing debt refinances at today's rate, this converges upward. Status reflects the convergence gap (10Y − r_eff), not r_eff's own level — a large gap means more repricing is still ahead. Cross-referenced from Macro.`,
      });
    }

    const { data: gaugeRow } = await sb
      .from("dalio_gauge_readings")
      .select("year, gauge1, gauge5, gauge7")
      .order("year", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (gaugeRow) {
      const g1 = gaugeRow.gauge1 != null ? Number(gaugeRow.gauge1) : null;
      const g5 = gaugeRow.gauge5 != null ? Number(gaugeRow.gauge5) : null;
      const g7 = gaugeRow.gauge7 != null ? Number(gaugeRow.gauge7) : null;
      // Mirrors the exact band thresholds/labels from debtSustAssessment() and
      // reserveConfAssessment() in components/DalioGauges.jsx — must stay in sync
      // with that file so the same z-score never shows two different verdicts.
      const debtSustAssessment = (g: number) => {
        if (g > 2.0) return { status: "bad" as const, label: "Critical Risk" };
        if (g > 1.5) return { status: "bad" as const, label: "Elevated Risk" };
        if (g > 1.0) return { status: "bad" as const, label: "Elevated — Watch" };
        if (g > 0.0) return { status: "warn" as const, label: "Mild Pressure" };
        return { status: "good" as const, label: "Sustainable" };
      };
      const reserveConfAssessment = (g: number) => {
        if (g > 1.5) return { status: "bad" as const, label: "Critical" };
        if (g > 1.0) return { status: "bad" as const, label: "Elevated Risk" };
        if (g > 0.25) return { status: "warn" as const, label: "Watch" };
        if (g > -0.25) return { status: "good" as const, label: "Neutral" };
        return { status: "good" as const, label: "Low Risk" };
      };
      // Mirrors privilegeErosionAssessment() in components/DalioGauges.jsx —
      // same reasoning as the two assessments above: keep in sync so the same
      // z-score never shows two different verdicts across pages.
      const privilegeErosionAssessment = (g: number) => {
        if (g > 1.5) return { status: "bad" as const, label: "Critical" };
        if (g > 1.0) return { status: "bad" as const, label: "Elevated Risk" };
        if (g > 0.25) return { status: "warn" as const, label: "Watch" };
        if (g > -0.25) return { status: "good" as const, label: "Neutral" };
        return { status: "good" as const, label: "Low Risk" };
      };
      if (g1 != null) {
        const a = debtSustAssessment(g1);
        updates.push({
          key: "debt_sustainability_gauge", value_numeric: g1, value_display: `${g1 >= 0 ? "+" : ""}${g1.toFixed(2)}`,
          status: a.status, status_label: a.label,
          note_suffix: `${gaugeRow.year} composite z-score (debt-to-GDP + debt-to-income gap, annual). See Macro dashboard, Gauge 1 — Debt Sustainability Risk.`,
        });
      }
      if (g5 != null) {
        const a = reserveConfAssessment(g5);
        updates.push({
          key: "reserve_confidence_gauge", value_numeric: g5, value_display: `${g5 >= 0 ? "+" : ""}${g5.toFixed(2)}`,
          status: a.status, status_label: a.label,
          note_suffix: `${gaugeRow.year} composite z-score (CB gold buying + declining USD reserve share, annual). See Macro dashboard, Gauge 5 — Reserve Confidence Risk.`,
        });
      }
      if (g7 != null) {
        const a = privilegeErosionAssessment(g7);
        updates.push({
          key: "privilege_erosion_gauge", value_numeric: g7, value_display: `${g7 >= 0 ? "+" : ""}${g7.toFixed(2)}`,
          status: a.status, status_label: a.label,
          note_suffix: `${gaugeRow.year} grouped composite z-score (convenience yield + foreign demand + gold/real-yield regime tell, updated daily). See Macro dashboard, Gauge 7 — Privilege Erosion.`,
        });
      }
    }
  } catch (e) { console.error("[big-cycle] macro cross-ref:", e); }
  return updates;
}

const DEBT_CYCLE_ID = "da204e3f-ae22-47dd-95bb-2844d4f75685";

// Classifies the debt cycle's current stage (MP1 / MP1 (strained) / MP2 / MP3) using
// classifyDebtCycleStageV2 (supabase/functions/_shared/debtCycleClassifier.ts), a
// trend-aware classifier — replaces the old single-snapshot version, which treated one
// weekly WALCL reading as sufficient evidence of "QE active" and used r-g >= 2 as the
// strained threshold (inconsistent with Dalio's own stated r > g test). See that file
// for the full rule set; this function is just the data-fetching/wiring layer.
function toWeeklyPointSeries(
  rows: Record<string, unknown>[] | null, dateKey: string, valueKey: string,
): WeeklyPoint[] {
  return (rows ?? [])
    .map((r) => ({ date: String(r[dateKey]), value: Number(r[valueKey]) }))
    .filter((p) => !isNaN(p.value));
}

interface StageUpdateResult {
  stage: string;
  conditions: Record<string, boolean>;
  rawInputs: Record<string, number | null>;
  trendConfidence: string;
}

async function updateDebtCycleStage(
  sb: ReturnType<typeof createClient>, fedFundsMid: number | null,
): Promise<StageUpdateResult | null> {
  try {
    if (fedFundsMid == null) return null;

    const [{ data: macroRows }, { data: walclSnaps }, { data: somaSnaps }, { data: auctionRows }, { data: interestExpenseSnaps }] = await Promise.all([
      // v2 Phase 6a: metadata selected too -- r_eff/convergence_gap/
      // r_eff_12mo_ago live in "Effective Rate vs. Nominal Growth (r_eff −
      // g)"'s own metadata (set in fetch-macro-data's effective_rate_minus_
      // nominal_yoy case), not as a separate indicator.
      sb.from("macro_indicators").select("name, current_value, metadata")
        .in("name", ["Interest Expense % of Federal Revenue", "Rate vs. GDP Growth Spread", "Federal Debt / Tax Revenue", "Effective Rate vs. Nominal Growth (r_eff − g)"]),
      sb.from("macro_snapshots").select("snapshot_date, value")
        .eq("indicator_name", "Fed Balance Sheet % GDP").order("snapshot_date", { ascending: false }).limit(60),
      sb.from("macro_snapshots").select("snapshot_date, value")
        .eq("indicator_name", "Fed SOMA Long-Duration Holdings (Δ)").order("snapshot_date", { ascending: false }).limit(60),
      // v1 Phase 4a: one shared calculation (_shared/indirectBidder.ts) for
      // the indirect-bidder number — per-term trailing-6 averages (10Y and
      // 30Y), then an equal-weighted mean, the macro card's own original
      // method. security_term is selected (not just filtered on) because
      // the shared function needs it to split the two terms apart.
      // v2 Phase 1: fetch the FULL history (not just enough for one
      // trailing-6 window) — the classifier gate is now a z-score against
      // this metric's own full history, same basis as the macro card.
      // v3 Phase 1c: filter on original_tenor + security_type instead of
      // exact-matching security_term, so reopenings are included.
      // TIPS-contamination fix (Scott, 2026-11-20): security_type alone
      // does not exclude TIPS (same security_type as nominal) -- must
      // both SELECT and filter inflation_indexed, since indirectBidder.ts's
      // own cleanRows() can only filter a field it was actually given.
      sb.from("treasury_auction_results").select("auction_date, security_term, original_tenor, security_type, indirect_share_pct, bid_to_cover_ratio, inflation_indexed")
        .in("original_tenor", ["10Y", "30Y"]).in("security_type", ["Note", "Bond"]).eq("inflation_indexed", false).order("auction_date", { ascending: false }).limit(1000),
      // v2 Phase 3b: history for the debt-service-strained hysteresis gate.
      // v2 Phase 5 backfilled ~4 years of consistent MTS-basis history for
      // this indicator (no date filter needed any more -- see the comment
      // at this file's top). limit(2000) comfortably covers 4 years of
      // daily rows (even un-deduped) with margin, matching the sizing
      // convention used for other full-history fetches in this file (e.g.
      // the auction-demand trip-wire's limit(1000)).
      sb.from("macro_snapshots").select("snapshot_date, value")
        .eq("indicator_name", "Interest Expense % of Federal Revenue")
        .order("snapshot_date", { ascending: false }).limit(2000),
    ]);

    const byName = new Map((macroRows ?? []).map((r: { name: string; current_value: number }) => [r.name, Number(r.current_value)]));
    const metaByName = new Map((macroRows ?? []).map((r: { name: string; metadata: Record<string, unknown> | null }) => [r.name, r.metadata]));
    const interestExpenseRevenuePct = byName.get("Interest Expense % of Federal Revenue");
    const debtServiceStrainedGate = hysteresisGate(
      toWeeklyPointSeries(interestExpenseSnaps, "snapshot_date", "value"),
      DEBT_SERVICE_STRAINED_GATE,
    );
    const rateGrowthSpread = byName.get("Rate vs. GDP Growth Spread");
    const debtToTaxRevenueX = byName.get("Federal Debt / Tax Revenue") ?? null;
    const effectiveRateGrowthSpread = byName.get("Effective Rate vs. Nominal Growth (r_eff − g)") ?? null;
    if (interestExpenseRevenuePct == null || rateGrowthSpread == null) return null;

    // v2 Phase 6a: "refinancing pressure ahead" informational inputs --
    // r_eff, the convergence gap (DGS10 - r_eff), and r_eff's 12-month-ago
    // reading (for the trend arrow), all read from the r_eff card's own
    // metadata rather than a separate query. 10Y itself isn't fetched
    // separately -- DGS10 = r_eff + convergence_gap is exact (that's
    // literally how convergence_gap was defined when fetch-macro-data
    // computed it), so deriving it avoids a redundant fetch.
    const rEffMeta = metaByName.get("Effective Rate vs. Nominal Growth (r_eff − g)") as
      { r_eff?: number; convergence_gap?: number; r_eff_12mo_ago?: number | null } | null | undefined;
    const rEff = rEffMeta?.r_eff ?? null;
    const convergenceGap = rEffMeta?.convergence_gap ?? null;
    const dgs10Derived = rEff != null && convergenceGap != null ? Math.round((rEff + convergenceGap) * 1000) / 1000 : null;
    const rEff12moAgo = rEffMeta?.r_eff_12mo_ago ?? null;

    const auctionRowsTyped = (auctionRows ?? []) as AuctionRow[];
    const indirectBidderShareAvg6 = computeIndirectBidderSnapshot(auctionRowsTyped, 0).value;
    const indirectBidderFullSeries = computeIndirectBidderFullSeries(auctionRowsTyped);
    const indirectBidderShareZ = indirectBidderShareAvg6 != null
      ? zScoreOf(indirectBidderShareAvg6, indirectBidderFullSeries.map((s) => s.value))
      : null;

    const result = classifyDebtCycleStageV2({
      fedFundsMid,
      interestExpenseRevenuePct,
      debtServiceStrainedGate,
      rateGrowthSpread,
      effectiveRateGrowthSpread,
      rEff,
      convergenceGap,
      dgs10: dgs10Derived,
      rEff12moAgo,
      debtToTaxRevenueX,
      walclPctGdpSeries: toWeeklyPointSeries(walclSnaps, "snapshot_date", "value"),
      indirectBidderShareAvg6,
      indirectBidderShareZ,
      bidToCoverSeries: toWeeklyPointSeries(auctionRows, "auction_date", "bid_to_cover_ratio"),
      somaLongDurationDeltaSeries: toWeeklyPointSeries(somaSnaps, "snapshot_date", "value"),
    });

    await sb.from("big_cycle_stages").update({ is_current: false }).eq("cycle_id", DEBT_CYCLE_ID);
    const { error } = await sb.from("big_cycle_stages").update({ is_current: true }).eq("cycle_id", DEBT_CYCLE_ID).eq("label", result.stage);
    if (error) { console.error("[big-cycle] stage write:", error); return null; }

    return {
      stage: result.stage,
      conditions: result.conditions,
      rawInputs: result.rawInputs,
      trendConfidence: result.trendConfidence,
    };
  } catch (e) { console.error("[big-cycle] stage classification:", e); return null; }
}

// Debt Cycle Position Check trip-wires — the doc's four explicitly-named early
// warning signals (supabase/functions/_shared/debtCycleTripWires.ts). Deliberately
// distinct from the classifier's own gates above: these fire earlier, on a shorter
// streak, as an advance-warning layer rather than a confirmed-trend conclusion.
const TRIP_WIRE_LABELS: Record<string, string> = {
  mp2_onset_watch: "MP2 onset watch",
  auction_demand_deterioration: "Auction demand deterioration",
  dollar_divergence_widening: "Dollar confidence divergence widening",
  // Phase 4b: renamed from fiscal_dominance_confirmed (rule 2.1) — this key
  // now only ever means the stock/bond-correlation test; the real fiscal-
  // dominance test is the NEW fiscal_dominance_confirmed key below.
  stock_bond_corr_positive: "Positive stock-bond correlation regime",
  fiscal_dominance_confirmed: "Fiscal-dominance regime confirmed",
};

// "Fed is easing" (Phase 4b condition 3, one of three ORed signals) — the
// upper target (DFEDTARU) is below where it sat ~90 days ago. A simple,
// directional read, not a formal easing-cycle classifier; consistent with
// how lightly the other two ORed signals (WALCL trend, SOMA trend) are
// themselves defined elsewhere in this file.
async function fetchFedEasingNow(): Promise<boolean> {
  try {
    const url = `${FRED}?series_id=DFEDTARU&api_key=${FRED_KEY}&file_type=json&sort_order=desc&limit=200`;
    const res = await fetch(url);
    if (!res.ok) return false;
    const j = await res.json();
    const obs = (j.observations as { date: string; value: string }[])
      .filter((o) => o.value !== "." && o.value !== "")
      .map((o) => ({ date: o.date, value: parseFloat(o.value) }));
    if (obs.length < 2) return false;
    const latest = obs[0];
    const cutoff = new Date(latest.date + "T00:00:00Z");
    cutoff.setUTCDate(cutoff.getUTCDate() - 90);
    const cutoffStr = cutoff.toISOString().slice(0, 10);
    const ninetyDaysAgo = obs.find((o) => o.date <= cutoffStr);
    if (!ninetyDaysAgo) return false;
    return latest.value < ninetyDaysAgo.value;
  } catch { return false; }
}

async function evaluateTripWires(
  sb: ReturnType<typeof createClient>, fedPrintingRisingNow: boolean, somaAbsorbingNow: boolean, debtServiceStrainedNow: boolean,
): Promise<Record<string, TripWireResult>> {
  try {
    const [
      { data: walclSnaps }, { data: cpiRow }, { data: auctionRows }, { data: t30ySnaps }, { data: dxyRow },
      { data: sbCorrRows }, fedEasingNow, { data: realFedFundsSnaps },
      { data: cpiYoySnaps }, { data: paradigmARow },
    ] = await Promise.all([
      sb.from("macro_snapshots").select("snapshot_date, value")
        .eq("indicator_name", "Fed Balance Sheet % GDP").order("snapshot_date", { ascending: false }).limit(10),
      sb.from("macro_indicators").select("current_value").eq("name", "CPI (YoY)").maybeSingle(),
      // v1 Phase 4a: security_term selected (not just filtered).
      // v2 Phase 1: fetch the FULL history (not just a handful of rounds)
      // — evalAuctionDemandDeterioration now walks the entire available
      // history to find the trip-wire's current hysteresis state and when
      // that state actually began (see _shared/indirectBidder.ts).
      // v3 Phase 1c: filter on original_tenor + security_type instead of
      // exact-matching security_term, so reopenings are included.
      // TIPS-contamination fix (Scott, 2026-11-20): same reasoning as above.
      sb.from("treasury_auction_results").select("auction_date, security_term, original_tenor, security_type, indirect_share_pct, inflation_indexed")
        .in("original_tenor", ["10Y", "30Y"]).in("security_type", ["Note", "Bond"]).eq("inflation_indexed", false).order("auction_date", { ascending: false }).limit(1000),
      sb.from("macro_snapshots").select("snapshot_date, value")
        .eq("indicator_name", "30Y Treasury Yield").order("snapshot_date", { ascending: false }).limit(260),
      sb.from("macro_indicators").select("metadata").eq("name", "DXY").maybeSingle(),
      // No small limit here on purpose: evalStockBondCorrPositive's
      // sinceDate now walks backward through this full set to find the
      // streak's true start, not just a 90-day window boundary — a small
      // cap (previously 100 rows) would silently truncate that walk for
      // any streak running longer than the cap. 5000 comfortably covers
      // ~19 years of daily rows against the table's actual ~4.5-year history.
      sb.from("stock_bond_correlation").select("obs_date, corr_90d")
        .not("corr_90d", "is", null).order("obs_date", { ascending: false }).limit(5000),
      fetchFedEasingNow(),
      // Phase 4b conditions 2/4, each already a daily macro_snapshots
      // history. Condition 1 (net interest/receipts) is no longer evaluated
      // per-day here — v2 Phase 3c wires it to the SAME debtServiceStrained
      // hysteresis gate state the classifier computes (passed in as
      // debtServiceStrainedNow), the same way condition 3 is already a
      // current-only read rather than a per-day one.
      sb.from("macro_snapshots").select("snapshot_date, value")
        .eq("indicator_name", "Real Fed Funds Rate").order("snapshot_date", { ascending: false }).limit(400),
      sb.from("macro_snapshots").select("snapshot_date, value")
        .eq("indicator_name", "CPI (YoY)").order("snapshot_date", { ascending: false }).limit(400),
      sb.from("big_cycle_paradigm_scores").select("recorded_at, composite_score, label")
        .eq("paradigm", "A").order("recorded_at", { ascending: false }).limit(1).maybeSingle(),
    ]);

    const cpiYoy = cpiRow?.current_value != null ? Number(cpiRow.current_value) : null;
    const dxyChange3mPct = (dxyRow?.metadata as { change3m_pct?: number } | undefined)?.change3m_pct ?? null;
    const sbCorrRowsClean = (sbCorrRows ?? []).map((r: { obs_date: string; corr_90d: number }) => ({
      obs_date: r.obs_date, corr_90d: Number(r.corr_90d),
    }));

    // Date-join conditions 2/4 into one daily series — a day only counts
    // if BOTH have a value that day (see evalFiscalDominanceConfirmed's
    // own doc comment for why a partial day breaks the streak rather than
    // being skipped).
    const byDate = (rows: { snapshot_date: string; value: number }[] | null) =>
      new Map((rows ?? []).map((r) => [r.snapshot_date, Number(r.value)]));
    const fedFundsByDate = byDate(realFedFundsSnaps);
    const cpiByDate = byDate(cpiYoySnaps);
    const allDates = [...new Set([...fedFundsByDate.keys(), ...cpiByDate.keys()])].sort().reverse();
    const fiscalDominanceDailyRows: FiscalDominanceDailyRow[] = allDates.map((date) => ({
      date,
      realFedFunds: fedFundsByDate.get(date) ?? null,
      cpiYoy: cpiByDate.get(date) ?? null,
    }));
    const condition3Now = fedEasingNow || fedPrintingRisingNow || somaAbsorbingNow;
    const fiscalDominanceResult = evalFiscalDominanceConfirmed(fiscalDominanceDailyRows, condition3Now, debtServiceStrainedNow, 60);

    // Cross-check against Paradigm A (Phase 4b) — a reporting requirement,
    // not a gate: the new trip-wire can still arm even if A disagrees, this
    // just makes the disagreement visible instead of silent.
    const paradigmAScore = paradigmARow?.composite_score != null ? Number(paradigmARow.composite_score) : null;
    if (fiscalDominanceResult.armed && paradigmAScore != null && paradigmAScore < 0.5) {
      console.error(
        `[big-cycle] fiscal_dominance_confirmed armed while Paradigm A composite is ${paradigmAScore} (< 0.5, "${paradigmARow?.label}") — flagging disagreement for review, not suppressing either reading.`
      );
      fiscalDominanceResult.values.paradigmAComposite = paradigmAScore;
      fiscalDominanceResult.values.paradigmADisagreement = 1;
    } else if (paradigmAScore != null) {
      fiscalDominanceResult.values.paradigmAComposite = paradigmAScore;
    }

    return {
      mp2_onset_watch: evalMp2OnsetWatch(toWeeklyPointSeries(walclSnaps, "snapshot_date", "value"), cpiYoy),
      auction_demand_deterioration: evalAuctionDemandDeterioration((auctionRows ?? []) as AuctionRow[], INDIRECT_BIDDER_THRESHOLDS.tripWire),
      dollar_divergence_widening: evalDollarDivergenceWidening(toWeeklyPointSeries(t30ySnaps, "snapshot_date", "value"), dxyChange3mPct),
      stock_bond_corr_positive: evalStockBondCorrPositive(sbCorrRowsClean),
      fiscal_dominance_confirmed: fiscalDominanceResult,
    };
  } catch (e) {
    console.error("[big-cycle] trip-wire evaluation:", e);
    return {};
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  try {
    const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

    const { data: metrics, error: mErr } = await sb
      .from("big_cycle_metrics")
      .select("id,key,refresh_method,fred_series_id")
      .in("refresh_method", ["api_fred", "api_treasury", "api_imf", "api_cofer", "csv_voteview", "api_macro_xref", "api_redfin", "api_nyfed", "api_uscp"]);
    if (mErr || !metrics) return json({ error: mErr?.message ?? "no metrics" }, 500);
    const byKey = new Map((metrics as MetricRow[]).map((m) => [m.key, m]));

    const [fredResult, treasuryUpdate, imfUpdate, coferUpdate, voteviewUpdate, macroXrefUpdates, redfinUpdate, nyFedUpdate, threatsUpdate] = await Promise.all([
      computeFredUpdates(),
      computeTreasuryUpdate(),
      computeImfUpdate(),
      computeCoferUpdate(sb),
      computeVoteviewUpdate(),
      computeMacroCrossRefUpdates(sb),
      computeRedfinHomePriceUpdate(),
      computeNyFedStudentLoanUpdate(),
      computeThreatsAgainstCongressUpdate(sb),
    ]);
    const allUpdates = [...fredResult.updates, treasuryUpdate, imfUpdate, coferUpdate, voteviewUpdate, ...macroXrefUpdates, redfinUpdate, nyFedUpdate, threatsUpdate].filter((u): u is Update => u != null);
    const stageResult = await updateDebtCycleStage(sb, fredResult.fedFundsMid);
    const tripWires = await evaluateTripWires(
      sb,
      stageResult?.conditions.fedPrintingRising ?? false,
      stageResult?.conditions.mp3SomaAbsorbing ?? false,
      stageResult?.conditions.debtServiceStrained ?? false,
    );

    if (stageResult) {
      const { data: priorAudit } = await sb
        .from("big_cycle_stage_audit_log")
        .select("stage, trip_wires")
        .eq("cycle_id", DEBT_CYCLE_ID)
        .order("run_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      const priorTripWires = (priorAudit?.trip_wires ?? {}) as Record<string, { armed?: boolean }>;

      await sb.from("big_cycle_stage_audit_log").insert({
        cycle_id: DEBT_CYCLE_ID,
        stage: stageResult.stage,
        previous_stage: priorAudit?.stage ?? null,
        conditions: stageResult.conditions,
        raw_inputs: stageResult.rawInputs,
        trip_wires: tripWires,
        trend_confidence: stageResult.trendConfidence,
      });

      // v2 Phase 1e: suppress a fired notification for auction_demand_
      // deterioration on the day its definition was recalibrated — a
      // redefinition isn't a new signal (today's projected transition is
      // actually armed->disarmed, so the existing not-armed->armed filter
      // below wouldn't fire anyway; this guards the edge case where live
      // numbers differ from the pre-deploy projection and it fires armed
      // on deploy day regardless). Reuses the SAME big_cycle_stage_notes
      // row this phase already writes (not a new table/column) — the
      // suppression window is exactly "today, if today's note exists,"
      // so it auto-expires the next day with no separate cleanup needed.
      // v1's r-g stage note (Phase 1) had no applicable notification path
      // to suppress, so there's no prior "how we did this before"
      // mechanism to reuse beyond the notes table itself.
      const todayForSuppressionCheck = new Date().toISOString().slice(0, 10);
      const { data: recalibrationNote } = await sb
        .from("big_cycle_stage_notes")
        .select("created_at")
        .eq("cycle_id", DEBT_CYCLE_ID)
        .ilike("note", "Auction-demand trip-wire recalibrated%")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();
      const suppressAuctionDemandNotificationToday =
        recalibrationNote?.created_at?.slice(0, 10) === todayForSuppressionCheck;

      // Only notify on a not-armed -> armed transition, mirroring
      // generateSovereignRiskNotifications()'s exact pattern (dedup key
      // scoped to the crossing date, ignoreDuplicates so re-running the
      // classifier on an already-armed trip-wire is a silent no-op).
      const notifRows = Object.entries(tripWires)
        .filter(([key, r]) => r.armed && !priorTripWires[key]?.armed)
        .filter(([key]) => !(key === "auction_demand_deterioration" && suppressAuctionDemandNotificationToday))
        .map(([key, r]) => ({
          category: "debt_cycle", type: "trip_wire", importance: "high",
          title: `Trip-wire fired: ${TRIP_WIRE_LABELS[key] ?? key}`,
          description: JSON.stringify(r.values),
          metadata: { trip_wire_key: key, values: r.values },
          dedup_key: `debt_cycle_tw_${key}:${r.sinceDate}`,
        }));
      if (notifRows.length) {
        await sb.from("notifications").upsert(notifRows, { onConflict: "dedup_key", ignoreDuplicates: true });
      }
    }

    const today = new Date().toISOString().slice(0, 10);
    const now = new Date().toISOString();
    let updated = 0;
    const skipped: string[] = [];

    for (const u of allUpdates) {
      const metric = byKey.get(u.key);
      if (!metric) { skipped.push(u.key); continue; }

      const noteAppend = u.note_suffix ? { note: u.note_suffix } : {};
      const { error: updErr } = await sb.from("big_cycle_metrics").update({
        value_numeric: u.value_numeric, value_display: u.value_display,
        ...(u.status !== undefined ? { status: u.status, status_label: u.status_label ?? null } : {}),
        ...noteAppend,
        last_updated: now,
      }).eq("id", metric.id);
      if (updErr) { console.error(`[big-cycle] update ${u.key}:`, updErr); skipped.push(u.key); continue; }

      await sb.from("big_cycle_snapshots").upsert({
        metric_id: metric.id, value_numeric: u.value_numeric, recorded_at: today,
      }, { onConflict: "metric_id,recorded_at" });

      updated++;
    }

    // Propagate live metrics into their corresponding determinant row's reading_text
    // (strength_pct/status on those rows are fixed editorial scores, not touched here).
    const determinantSync: { metricKey: string; determinantName: string }[] = [
      { metricKey: "gdp_share_world", determinantName: "Economic Output" },
    ];
    for (const { metricKey, determinantName } of determinantSync) {
      const u = allUpdates.find((x) => x.key === metricKey);
      if (!u) continue;
      await sb.from("big_cycle_determinants").update({
        reading_text: `${u.value_display}${u.note_suffix ? ` — ${u.note_suffix}` : ""}`,
      }).eq("name", determinantName);
    }

    // Both determinant fixes below read the STORED big_cycle_metrics value
    // (not allUpdates, this run's own results only) — found live while
    // verifying the Phase 4d fix: home_price_income_ratio's upstream Redfin
    // S3 fetch was returning HTTP 403 from 2026-10-27 until v2 Phase 7a's
    // URL fix, and so was absent from allUpdates on every run during that
    // window. Reading the stored card value instead means these
    // determinants track the best available live number even when one of
    // their inputs has a bad run, rather than requiring every dependency to
    // succeed in the exact same invocation — the same flakiness could just
    // as easily hit Debt Burden's own inputs on a different day, so this
    // design choice stays even now that the specific Redfin outage is fixed.
    const { data: determinantSourceRows } = await sb
      .from("big_cycle_metrics")
      .select("key, value_display")
      .in("key", ["debt_to_gdp", "deficit_pct_gdp", "top1_wealth_share", "home_price_income_ratio"]);
    const metricDisplay = new Map((determinantSourceRows ?? []).map((r: { key: string; value_display: string }) => [r.key, r.value_display]));

    // Phase 2e: "Debt Burden" determinant — was refresh_method 'manual' with
    // a hand-typed reading_text ("124.6% federal debt/GDP" — gross debt, not
    // debt HELD BY THE PUBLIC, the figure that actually represents external
    // repayment burden). Built live from three already-computed figures:
    // total nonfinancial debt/GDP (all sectors), federal debt held by the
    // public/GDP, and the 2a deficit %GDP figure.
    let debtBurdenText: string | null = null;
    try {
      const totalDebtGdpDisplay = metricDisplay.get("debt_to_gdp");
      const deficitPctGdpDisplay = metricDisplay.get("deficit_pct_gdp");
      const [debtPublic, gdp4q] = await Promise.all([fetchDebtHeldPublicLatest(), fetchTrailingNominalGdp4Q(FRED_KEY)]);
      const debtPublicGdpPct = (debtPublic.heldByPublicB / gdp4q.gdpB) * 100;
      if (totalDebtGdpDisplay && deficitPctGdpDisplay) {
        debtBurdenText = `${totalDebtGdpDisplay} total nonfinancial debt/GDP (${debtPublicGdpPct.toFixed(1)}% federal debt held by the public/GDP); ${deficitPctGdpDisplay} deficit/GDP`;
      }
    } catch (e) { console.error("[big-cycle] Debt Burden determinant:", e); }
    if (debtBurdenText) {
      await sb.from("big_cycle_determinants").update({ reading_text: debtBurdenText }).eq("name", "Debt Burden");
    }

    // Phase 4d: "Gaps in Wealth, Opportunity, Values" determinant — was a
    // hand-typed reading_text ("Top 1% holds 31.6%... home price/income
    // 7.1x") despite refresh_method already saying 'api_fred'; both numbers
    // were stale/unsourced (the live top1_wealth_share card reads 32.5%,
    // and no other code or data in this repo computes anything resembling
    // 7.1x — the only live affordability figure is home_price_income_ratio,
    // the Redfin-sourced card at ~5.14x; checked for a second, deliberately
    // different affordability measure before assuming 7.1x was just wrong,
    // and found none). Built from the same two already-computed cards the
    // Internal Order section itself uses.
    const top1WealthShareDisplay = metricDisplay.get("top1_wealth_share");
    const homePriceIncomeRatioDisplay = metricDisplay.get("home_price_income_ratio");
    if (top1WealthShareDisplay && homePriceIncomeRatioDisplay) {
      const gapsText = `Top 1% holds ${top1WealthShareDisplay} of household wealth; home price/income ${homePriceIncomeRatioDisplay}.`;
      await sb.from("big_cycle_determinants").update({ reading_text: gapsText }).eq("name", "Gaps in Wealth, Opportunity, Values");
    }

    return json({ updated, skipped, total: allUpdates.length, debtCycleStage: stageResult, tripWires, debtBurdenText, timestamp: now });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
