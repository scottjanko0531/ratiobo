import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// ── Standalone, temporary verification tool (same role as growth-axis-
// backtest) — answers a user question: "does the Near-Term forward-signal
// composite (lib/simulatorKeys.js NEARTERM_GROWTH_SIGNALS/NEARTERM_INFL_
// SIGNALS, mirrored in fetch-macro-data's NEARTERM_G/NEARTERM_I) actually
// predict what GDP/CPI do next?" Nothing in the repo had ever backtested
// this — every prior backtest (growth-axis-backtest) only scored the
// STRUCTURAL fast/slow crossover, a different model entirely.
//
// Scope: 2025-01 through whatever's actually resolvable today, since that's
// what the user asked for and it's also the only window where most inputs
// have real history.
//
// Two real data-availability walls, confirmed against the DB before writing
// this, both handled by DROPPING the affected signal and re-weighting the
// rest (rescale ÷ remaining weight, same convention already used elsewhere
// in this repo for the medium-term composite):
//   - ISM Manufacturing/Services "new_orders" (ism_history/ism_services_
//     history) is scraped and only goes back to 2025-12 (9/8 rows) — dropped
//     from the GROWTH composite for the ENTIRE window (not just pre-Dec-2025)
//     so the composite's composition doesn't silently change mid-test, which
//     would bias any month-to-month comparison. Combined weight 0.25 of 1.00.
//   - "Tariff Inflation Impact" has no historical table at all (data_source
//     "supabase", a live-only computed number) — dropped from the INFLATION
//     composite for the entire window. Weight 0.05 of 1.00.
// Every other input has real, exact point-in-time history: FRED for GDPNow/
// payrolls/jobless-claims/retail-sales/unemployment/HY-OAS/CPI/PPI/WTI/
// copper (formulas copied verbatim from fetch-macro-data's processors),
// consumer_expectations (umich_1yr, real history back to 1978) and
// liquidity_monthly (total_composite_yoy, back to 2017) for the two DB-
// sourced ones. DXY is substituted with FRED's DTWEXBGS (broad trade-
// weighted dollar index) since the real Yahoo DX-Y.NYB series isn't
// reachable from here — footnoted in the report, not silently substituted.
//
// Outcome scoring reuses the EXACT same dead-band actual-direction
// methodology as growth-axis-backtest (GROWTH_MIN_GAP=0.80/CPI_MIN_GAP=1.00,
// actual vs the fast trailing-average naive anchor, N periods ahead) so the
// Near-Term composite's accuracy is directly comparable to the Structural
// axis's own already-reported 56%/36.4% strict directional hit rates — same
// question, different model.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const FRED = "https://api.stlouisfed.org/fred/series/observations";
const FRED_KEY = Deno.env.get("FRED_API_KEY")!;
const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

interface Obs { date: string; value: number; }

async function fredSeries(seriesId: string, start = "2020-01-01"): Promise<Obs[]> {
  const url = `${FRED}?series_id=${seriesId}&api_key=${FRED_KEY}&file_type=json&sort_order=asc&observation_start=${start}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`FRED ${seriesId}: HTTP ${res.status}`);
  const j = await res.json();
  const obs = (j.observations ?? []) as { date: string; value: string }[];
  return obs.map((o) => ({ date: o.date, value: parseFloat(o.value) })).filter((o) => !isNaN(o.value));
}

// Near-Term Inflation Signal Validation, Step 2 (nearterm-inflation-signal-
// validation-decisions.md, JC-2): ALFRED's "initial release" vintage mode
// (output_type=4) -- for each reference-month observation, the date it was
// ACTUALLY first published (realtime_start), not today's current-vintage
// value treated as if known on the reference month's own first-of-month
// date (the JC-1-flagged gap). Confirmed directly against BLS's own public
// release schedule before trusting it (Oct 2026 CPI: ALFRED says
// realtime_start 2026-11-10; BLS's own schedule page says Nov. 10, 2026 --
// exact match). Preferred over a fixed lag for CPI/PPI specifically,
// per the spec's own "prefer real calendars where gettable" instruction.
async function fredInitialReleaseMap(seriesId: string): Promise<Map<string, string>> {
  const url = `${FRED}?series_id=${seriesId}&api_key=${FRED_KEY}&output_type=4&realtime_start=1900-01-01&realtime_end=9999-12-31&file_type=json&sort_order=asc`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`FRED ${seriesId} (initial release): HTTP ${res.status}`);
  const j = await res.json();
  const obs = (j.observations ?? []) as { date: string; value: string; realtime_start: string }[];
  const m = new Map<string, string>();
  for (const o of obs) if (o.value !== "." && o.value !== "") m.set(o.date, o.realtime_start);
  return m;
}

function addDaysToDate(dateStr: string, days: number): string {
  const d = new Date(dateStr + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Real-time-honest version of asOf: among obs/yoy entries whose OWN real
// publication date (via releaseMap) was on or before `queryDate`, return the
// most recent one. An entry missing from releaseMap (older than ALFRED's own
// vintage coverage) is conservatively excluded rather than assumed available.
function realTimeAsOf(entries: Obs[], releaseMap: Map<string, string>, queryDate: string): Obs | null {
  let best: Obs | null = null;
  for (const e of entries) {
    const releaseDate = releaseMap.get(e.date);
    if (releaseDate == null || releaseDate > queryDate) continue;
    if (!best || e.date > best.date) best = e;
  }
  return best;
}

// Most recent observation on or before `asOf` — the point-in-time "known as
// of this date" read, never a future value (no lookahead).
function asOf(obs: Obs[], date: string): Obs | null {
  let best: Obs | null = null;
  for (const o of obs) { if (o.date <= date) { if (!best || o.date > best.date) best = o; } }
  return best;
}
function monthKey(d: string) { return d.slice(0, 7); }

function yoyMap(obs: Obs[]): Map<string, number> {
  const byDate = new Map(obs.map((o) => [o.date, o.value]));
  const m = new Map<string, number>();
  for (const o of obs) {
    const d = new Date(o.date);
    const yaKey = new Date(Date.UTC(d.getUTCFullYear() - 1, d.getUTCMonth(), 1)).toISOString().slice(0, 10);
    const prev = byDate.get(yaKey);
    if (prev != null && prev !== 0) m.set(o.date, (o.value / prev - 1) * 100);
  }
  return m;
}

function dateNPeriodsAhead(date: string, n: number, unit: "month" | "quarter"): string {
  const d = new Date(date);
  const monthsAhead = unit === "quarter" ? n * 3 : n;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + monthsAhead, 1)).toISOString().slice(0, 10);
}

type Vote = 1 | 0 | -1;
type Sig = { label: string; w: number; get: (asOfDate: string) => number | null; vote: (v: number) => Vote };

function scoreGroup(sigs: Sig[], asOfDate: string) {
  let weighted = 0, totalW = 0;
  const detail: { label: string; w: number; val: number | null; vote: Vote | null }[] = [];
  for (const s of sigs) {
    const val = s.get(asOfDate);
    if (val == null) { detail.push({ label: s.label, w: s.w, val: null, vote: null }); continue; }
    const v = s.vote(val);
    weighted += v * s.w; totalW += s.w;
    detail.push({ label: s.label, w: s.w, val, vote: v });
  }
  return { score: totalW > 0 ? weighted / totalW : null, totalW, detail };
}

// Weighted % of signals agreeing with the call direction — exact port of
// get-regime-analysis's own consensus() confidence formula, so this
// backtest's confidence-bucket analysis (see bucketByConfidence/
// thresholdSweep below) answers the real question: "if production's 60%
// floor had been applied historically, what hit rate would it actually
// have produced?" A 0-vote signal never agrees with either direction, so
// it drags confidence down same as a contradicting signal, just less.
function confidenceFor(detail: { w: number; vote: Vote | null }[], call: "up" | "down" | null): number | null {
  if (!call) return null;
  const target = call === "up" ? 1 : -1;
  let agreed = 0, total = 0;
  for (const s of detail) {
    if (s.vote == null) continue;
    total += s.w;
    if (s.vote === target) agreed += s.w;
  }
  return total > 0 ? Math.round((agreed / total) * 100) : null;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const url = new URL(req.url);
    const startMonth = url.searchParams.get("start") ?? "2025-01-01";
    const NEARTERM_THRESH = 0.15;
    const GROWTH_MIN_GAP = 0.80, CPI_MIN_GAP = 1.00;

    // ── Fetch every real-history source up front ──────────────────────────
    const [
      gdpnow, payems, icsa, rsafs, unrate, hyOas,
      cpiRaw, ppiRaw, wtiRaw, copperRaw, dxyRaw, gdpRaw,
      rrsfsRaw, neworderRaw,
      ppifisRaw, wpsfdRaw,
    ] = await Promise.all([
      // Extended from 2024-06 (growth series only had ~6 quarters, too few
      // for a confidence-bucket analysis — see growthResultsLong) back to
      // 2010, before GDPNOW's own real FRED inception (~2011-07) — fetch
      // just returns whatever actually exists, same null-handling as before.
      fredSeries("GDPNOW", "2010-06-01"),
      fredSeries("PAYEMS", "2010-01-01"),
      fredSeries("ICSA", "2010-06-01"),
      fredSeries("RSAFS", "2010-06-01"),
      fredSeries("UNRATE", "2010-01-01"),
      fredSeries("BAMLH0A0HYM2", "2010-06-01"),
      fredSeries("CPIAUCSL", "1990-01-01"),
      fredSeries("PPIACO", "1990-01-01"),
      fredSeries("DCOILWTICO", "1990-01-01"),
      fredSeries("PCOPPUSDM", "1990-01-01"),
      fredSeries("DTWEXBGS", "2006-01-01"), // DTWEXBGS itself only starts Jan 2006 — earlier months just drop Dollar's weight and renormalize (scoreGroup already does this for any null signal)
      fredSeries("GDPC1", "2010-01-01"), // extended to cover growthResultsLong's warmup + earliest issue dates
      // growth-inflation-indicator-gaps spec, Phase 4a candidates:
      fredSeries("RRSFS", "2010-01-01"),  // Real Retail Sales (YoY) — near-term growth candidate A
      fredSeries("NEWORDER", "2010-01-01"), // Core Capex Orders 3M-annualized — near-term growth candidate B
      // PPI series investigation Step 4 (growth-inflation-indicator-gaps-
      // decisions.md): PPIFIS (real headline Final Demand, SA, starts Nov
      // 2009) and WPSFD49207 (Final Demand: Finished Goods, SA, real
      // history back to Apr 1947) — same splice this tool's companion
      // ingest-ppi-final-demand-splice function already built and
      // populated into ppi_final_demand_spliced_history; re-fetched fresh
      // here (not read from that table) so this backtest has zero
      // dependency on that table ever having been populated or staying
      // fresh, per this tool's own "real history, no live-table
      // dependency" convention (see every other fredSeries call above).
      fredSeries("PPIFIS", "2005-01-01"),
      fredSeries("WPSFD49207", "1990-01-01"),
    ]);

    // Near-Term Inflation Signal Validation, Step 2: real release-date maps
    // for the two series with a practically-gettable real calendar (CPI,
    // PPI). WTI/Copper/Dollar (market series) and UMich (DB-sourced survey,
    // not a FRED series our pipeline reads directly) use the spec's own
    // fixed-lag fallback instead -- logged explicitly per series, not
    // silently defaulted everywhere.
    const [cpiReleaseMap, ppiReleaseMap, payemsReleaseMap, unrateReleaseMap, rsafsReleaseMap, icsaReleaseMap] = await Promise.all([
      fredInitialReleaseMap("CPIAUCSL"),
      fredInitialReleaseMap("PPIACO"),
      fredInitialReleaseMap("PAYEMS"),
      fredInitialReleaseMap("UNRATE"),
      fredInitialReleaseMap("RSAFS"),
      fredInitialReleaseMap("ICSA"),
    ]);
    const RELEASE_LAG_METHOD = {
      "CPI Momentum (3M pp)": "real calendar (ALFRED output_type=4, CPIAUCSL)",
      "PPI Trend (3M pp)": "real calendar (ALFRED output_type=4, PPIACO)",
      "WTI 3M": "fixed lag, +1 day (market series)",
      "Copper 3M": "fixed lag, +1 day (market series)",
      "Dollar (3M, DTWEXBGS proxy)": "fixed lag, +1 day (market series)",
      "Short-Run Infl Expectations": "fixed lag, +15 days (DB-sourced UMich survey table, no real calendar pursued)",
      // Step 3 (growth-half audit) -- same discipline, extended to NEARTERM_G's
      // own inputs. Logged per-series since none of these were named in Scott's
      // two prescribed buckets.
      "Payrolls (3M Avg)": "real calendar (ALFRED output_type=4, PAYEMS)",
      "Unemployment Trend": "real calendar (ALFRED output_type=4, UNRATE)",
      "Retail Sales": "real calendar (ALFRED output_type=4, RSAFS)",
      "Jobless Claims": "real calendar (ALFRED output_type=4, ICSA)",
      "GDPNow": "no added lag -- GDPNOW is a continuously-updated nowcast (Atlanta Fed), not a scheduled release; its current value is already a real-time read by construction, so lagging it further would be wrong, not conservative",
      "HY Spread": "fixed lag, +1 day (daily market-derived index, same treatment as WTI/Copper/Dollar)",
      "Liquidity": "fixed lag, +7 days (RatioBo's own derived metric from the Fed's weekly H.4.1 balance-sheet release; no practical real calendar for a composite built in-house, 7 days approximates the Fed's own weekly cadence)",
    };

    const { data: ismMfg } = await supabase.from("ism_history").select("period_date, new_orders").order("period_date");
    const { data: ismSvc } = await supabase.from("ism_services_history").select("period_date, new_orders").order("period_date");
    const { data: umich } = await supabase.from("consumer_expectations").select("survey_date, michigan_inf_exp_1yr").not("michigan_inf_exp_1yr", "is", null).order("survey_date");
    const { data: liq } = await supabase.from("liquidity_monthly").select("month, total_composite_yoy").not("total_composite_yoy", "is", null).order("month");
    // Phase 4a near-term inflation candidate: GSCPI (ingest-gscpi, Phase 2b) — real history since ~1998.
    const { data: gscpi } = await supabase.from("gscpi_history").select("period_date, value").order("period_date");
    // Phase 4a: ISM Prices Paid data-availability check — NOT backtested (see note below).
    const { data: ismMfgPrices } = await supabase.from("ism_history").select("prices").not("prices", "is", null);
    const { data: ismSvcPrices } = await supabase.from("ism_services_history").select("prices").not("prices", "is", null);

    const ismMfgObs: Obs[] = (ismMfg ?? []).filter((r) => r.new_orders != null).map((r) => ({ date: r.period_date, value: Number(r.new_orders) }));
    const ismSvcObs: Obs[] = (ismSvc ?? []).filter((r) => r.new_orders != null).map((r) => ({ date: r.period_date, value: Number(r.new_orders) }));
    const umichObs: Obs[] = (umich ?? []).map((r) => ({ date: r.survey_date, value: Number(r.michigan_inf_exp_1yr) }));
    const liqObs: Obs[] = (liq ?? []).map((r) => ({ date: r.month, value: Number(r.total_composite_yoy) }));
    const gscpiObs: Obs[] = (gscpi ?? []).map((r) => ({ date: r.period_date, value: Number(r.value) }));
    const ismPricesPaidAvailability = {
      manufacturing_rows_with_prices: ismMfgPrices?.length ?? 0,
      services_rows_with_prices: ismSvcPrices?.length ?? 0,
      note: "PRNewswire is currently blocking both ISM scrapers (confirmed in the Phase 2 deploy report, unrelated to this spec's own code). Zero rows have a populated `prices` column in either table as of this backtest run. ISM Prices Paid is therefore NOT backtested — solo or in any combined basket — rather than approximated on a zero-length or synthetic series.",
    };

    const cpiYoyMap = yoyMap(cpiRaw), ppiYoyMap = yoyMap(ppiRaw), rsafsYoyMap = yoyMap(rsafs), rrsfsYoyMap = yoyMap(rrsfsRaw);
    const cpiYoyByDate = new Map(cpiRaw.map((o) => [o.date, o.value])); // for change3m_pp we need YoY at obs[3]-months-ago too
    const gdpYoyMap = yoyMap(gdpRaw);

    // PPI series investigation Step 4: PPIFIS-spliced YoY map, exact same
    // splice point and method as ingest-ppi-final-demand-splice (PPIFIS's
    // base is Nov 2009 — Nov 2010 is its first point with a real trailing
    // YoY; WPSFD49207 covers every month before that).
    const PPI_SPLICE_DATE = "2010-11-01";
    const ppifisYoyMap = yoyMap(ppifisRaw), wpsfdYoyMap = yoyMap(wpsfdRaw);
    const ppiSplicedYoyMap = new Map<string, number>();
    for (const [date, v] of wpsfdYoyMap) if (date < PPI_SPLICE_DATE) ppiSplicedYoyMap.set(date, v);
    for (const [date, v] of ppifisYoyMap) if (date >= PPI_SPLICE_DATE) ppiSplicedYoyMap.set(date, v);

    // change3m_pp for a YoY-rate series (CPI/PPI): today's YoY minus the YoY
    // reading 3 months ago — exact port of yoy_monthly_with_3m.
    function pp3m(yoyByDate: Map<string, number>, asOfDate: string): number | null {
      const cur = asOf([...yoyByDate.entries()].map(([date, value]) => ({ date, value })), asOfDate);
      if (!cur) return null;
      const threeAgo = dateNPeriodsAhead(cur.date, -3, "month");
      const prior = yoyByDate.get(threeAgo);
      return prior != null ? cur.value - prior : null;
    }
    // Real-time-honest version of pp3m: the "current" reading must have
    // actually been PUBLISHED by queryDate (via releaseMap), not just dated
    // to a reference month on or before it. The "3 months before" comparison
    // point is still a plain map lookup once the current reference month is
    // correctly identified -- that comparison is already fully historical
    // from the perspective of the (now correctly real-time-gated) current point.
    function pp3mRealTime(yoyByDate: Map<string, number>, releaseMap: Map<string, string>, queryDate: string): number | null {
      const entries = [...yoyByDate.entries()].map(([date, value]) => ({ date, value }));
      const cur = realTimeAsOf(entries, releaseMap, queryDate);
      if (!cur) return null;
      const threeAgo = dateNPeriodsAhead(cur.date, -3, "month");
      const prior = yoyByDate.get(threeAgo);
      return prior != null ? cur.value - prior : null;
    }
    // change3m_pct for a price LEVEL series: latest monthly obs vs the obs 3
    // months before it, relative % change — exact port of level_with_3m.
    function pct3m(raw: Obs[], asOfDate: string): number | null {
      const cur = asOf(raw, asOfDate);
      if (!cur) return null;
      const threeAgoDate = dateNPeriodsAhead(cur.date, -3, "month");
      const prior = asOf(raw, threeAgoDate);
      return prior && prior.value !== 0 ? (cur.value / prior.value - 1) * 100 : null;
    }
    // payrolls_3m_avg: 3-month trailing average of monthly level changes.
    function payrolls3mAvg(asOfDate: string): number | null {
      const upto = payems.filter((o) => o.date <= asOfDate);
      if (upto.length < 4) return null;
      const last4 = upto.slice(-4);
      const changes = [1, 2, 3].map((i) => last4[i].value - last4[i - 1].value);
      return changes.reduce((a, b) => a + b, 0) / changes.length;
    }
    // unemployment_trend: current UNRATE minus its own trailing 6-month avg
    // (the 6 months strictly before current — matches production's obs.slice(1,7)).
    function unemploymentTrend(asOfDate: string): number | null {
      const upto = unrate.filter((o) => o.date <= asOfDate);
      if (upto.length < 7) return null;
      const cur = upto[upto.length - 1].value;
      const trail = upto.slice(-7, -1);
      const trailAvg = trail.reduce((a, b) => a + b.value, 0) / trail.length;
      return cur - trailAvg;
    }
    // jobless_claims_trend: % change latest-4wk avg vs prior-4wk avg (ICSA weekly).
    function joblessClaimsTrend(asOfDate: string): number | null {
      const upto = icsa.filter((o) => o.date <= asOfDate);
      if (upto.length < 8) return null;
      const last8 = upto.slice(-8);
      const latest4 = last8.slice(4, 8).reduce((a, b) => a + b.value, 0) / 4;
      const prior4 = last8.slice(0, 4).reduce((a, b) => a + b.value, 0) / 4;
      return prior4 > 0 ? (latest4 / prior4 - 1) * 100 : null;
    }
    function yoyAt(m: Map<string, number>, raw: Obs[], asOfDate: string): number | null {
      const cur = asOf(raw, asOfDate);
      return cur ? (m.get(cur.date) ?? null) : null;
    }
    // Real-time-honest variants of yoyAt/payrolls3mAvg/unemploymentTrend/
    // joblessClaimsTrend (Step 3, growth-half audit) -- same shape as each
    // original, swapping the "reference date <= queryDate" filter for
    // "release date <= queryDate" via the series' own ALFRED release map.
    function yoyAtRealTime(m: Map<string, number>, raw: Obs[], releaseMap: Map<string, string>, asOfDate: string): number | null {
      const cur = realTimeAsOf(raw, releaseMap, asOfDate);
      return cur ? (m.get(cur.date) ?? null) : null;
    }
    function payrolls3mAvgRealTime(asOfDate: string): number | null {
      const upto = payems.filter((o) => { const r = payemsReleaseMap.get(o.date); return r != null && r <= asOfDate; });
      if (upto.length < 4) return null;
      const last4 = upto.slice(-4);
      const changes = [1, 2, 3].map((i) => last4[i].value - last4[i - 1].value);
      return changes.reduce((a, b) => a + b, 0) / changes.length;
    }
    function unemploymentTrendRealTime(asOfDate: string): number | null {
      const upto = unrate.filter((o) => { const r = unrateReleaseMap.get(o.date); return r != null && r <= asOfDate; });
      if (upto.length < 7) return null;
      const cur = upto[upto.length - 1].value;
      const trail = upto.slice(-7, -1);
      const trailAvg = trail.reduce((a, b) => a + b.value, 0) / trail.length;
      return cur - trailAvg;
    }
    function joblessClaimsTrendRealTime(asOfDate: string): number | null {
      const upto = icsa.filter((o) => { const r = icsaReleaseMap.get(o.date); return r != null && r <= asOfDate; });
      if (upto.length < 8) return null;
      const last8 = upto.slice(-8);
      const latest4 = last8.slice(4, 8).reduce((a, b) => a + b.value, 0) / 4;
      const prior4 = last8.slice(0, 4).reduce((a, b) => a + b.value, 0) / 4;
      return prior4 > 0 ? (latest4 / prior4 - 1) * 100 : null;
    }
    function levelAt(raw: Obs[], asOfDate: string): number | null {
      const cur = asOf(raw, asOfDate);
      return cur ? cur.value : null;
    }
    // Phase 4a: 3-month annualized change, exact-port shape of
    // _shared/annualizedMath.ts's formula ((x_t/x_t-3)^4 - 1) * 100, but
    // using this tool's existing simple asOf() lookup (no single-month
    // gap-fill) — consistent with how pp3m/pct3m above are already
    // "exact ports" of the production formula without importing _shared,
    // this tool's established convention.
    function annualized3mAt(raw: Obs[], asOfDate: string): number | null {
      const cur = asOf(raw, asOfDate);
      if (!cur) return null;
      const threeAgoDate = dateNPeriodsAhead(cur.date, -3, "month");
      const prior = asOf(raw, threeAgoDate);
      if (!prior || prior.value === 0) return null;
      return (Math.pow(cur.value / prior.value, 4) - 1) * 100;
    }

    // ── NEARTERM_G / NEARTERM_I, exact weights/votes from lib/simulatorKeys.js, ──
    // ISM new_orders and Tariff Inflation Impact DROPPED (see file-header note),
    // remaining weights re-normalized automatically by scoreGroup's totalW divide.
    const NEARTERM_G: Sig[] = [
      { label: "GDPNow", w: 0.20, get: (d) => levelAt(gdpnow, d), vote: (v) => v > 2.5 ? 1 : v >= 1.0 ? 0 : -1 },
      { label: "Jobless Claims", w: 0.15, get: joblessClaimsTrend, vote: (v) => v < 0 ? 1 : v <= 5 ? 0 : -1 },
      { label: "Payrolls (3M Avg)", w: 0.15, get: payrolls3mAvg, vote: (v) => v > 100 ? 1 : v >= 0 ? 0 : -1 },
      { label: "Retail Sales", w: 0.10, get: (d) => yoyAt(rsafsYoyMap, rsafs, d), vote: (v) => v >= 2 ? 1 : v >= 0 ? 0 : -1 },
      { label: "Unemployment Trend", w: 0.05, get: unemploymentTrend, vote: (v) => v < -0.05 ? 1 : v <= 0.05 ? 0 : -1 },
      { label: "HY Spread", w: 0.05, get: (d) => levelAt(hyOas, d), vote: (v) => v < 4 ? 1 : v <= 6 ? 0 : -1 },
      { label: "Liquidity", w: 0.05, get: (d) => levelAt(liqObs, d), vote: (v) => v > 0 ? 1 : v > -3 ? 0 : -1 },
    ];
    // Near-Term Inflation Signal Validation, Step 3 (growth-half audit):
    // SAME weights/votes as NEARTERM_G, only the `get` functions are
    // real-time-honest -- see RELEASE_LAG_METHOD above for which method
    // backs which signal.
    const NEARTERM_G_REALTIME: Sig[] = [
      { label: "GDPNow", w: 0.20, get: (d) => levelAt(gdpnow, d), vote: (v) => v > 2.5 ? 1 : v >= 1.0 ? 0 : -1 },
      { label: "Jobless Claims", w: 0.15, get: joblessClaimsTrendRealTime, vote: (v) => v < 0 ? 1 : v <= 5 ? 0 : -1 },
      { label: "Payrolls (3M Avg)", w: 0.15, get: payrolls3mAvgRealTime, vote: (v) => v > 100 ? 1 : v >= 0 ? 0 : -1 },
      { label: "Retail Sales", w: 0.10, get: (d) => yoyAtRealTime(rsafsYoyMap, rsafs, rsafsReleaseMap, d), vote: (v) => v >= 2 ? 1 : v >= 0 ? 0 : -1 },
      { label: "Unemployment Trend", w: 0.05, get: unemploymentTrendRealTime, vote: (v) => v < -0.05 ? 1 : v <= 0.05 ? 0 : -1 },
      { label: "HY Spread", w: 0.05, get: (d) => levelAt(hyOas, addDaysToDate(d, -1)), vote: (v) => v < 4 ? 1 : v <= 6 ? 0 : -1 },
      { label: "Liquidity", w: 0.05, get: (d) => levelAt(liqObs, addDaysToDate(d, -7)), vote: (v) => v > 0 ? 1 : v > -3 ? 0 : -1 },
    ];
    // Current production weights (WTI Shock and Tariff Impact dropped for
    // the whole tool, per the file-header note — this is what "current" has
    // meant in every prior run of this tool, kept as-is for a like-for-like
    // comparison against the reweighted version below).
    const NEARTERM_I: Sig[] = [
      { label: "CPI Momentum (3M pp)", w: 0.20, get: (d) => pp3m(cpiYoyMap, d), vote: (v) => v < -0.5 ? -1 : v > 0.5 ? 1 : 0 },
      { label: "PPI Trend (3M pp)", w: 0.20, get: (d) => pp3m(ppiYoyMap, d), vote: (v) => v < -1.0 ? -1 : v > 1.0 ? 1 : 0 },
      { label: "WTI 3M", w: 0.10, get: (d) => pct3m(wtiRaw, d), vote: (v) => v > 5 ? 1 : v >= -5 ? 0 : -1 },
      { label: "Copper 3M", w: 0.10, get: (d) => pct3m(copperRaw, d), vote: (v) => v > 5 ? 1 : v >= -5 ? 0 : -1 },
      { label: "Dollar (3M, DTWEXBGS proxy)", w: 0.10, get: (d) => pct3m(dxyRaw, d), vote: (v) => v > 5 ? -1 : v < -5 ? 1 : 0 },
      { label: "Short-Run Infl Expectations", w: 0.10, get: (d) => levelAt(umichObs, d), vote: (v) => v > 4 ? 1 : v >= 2.5 ? 0 : -1 },
    ];
    // Near-Term Inflation Signal Validation, Step 2: SAME weights/votes as
    // NEARTERM_I (byte-for-byte, nothing about the live composite's design
    // changed), only the `get` functions are real-time-honest -- see
    // RELEASE_LAG_METHOD above for which method backs which signal.
    const NEARTERM_I_REALTIME: Sig[] = [
      { label: "CPI Momentum (3M pp)", w: 0.20, get: (d) => pp3mRealTime(cpiYoyMap, cpiReleaseMap, d), vote: (v) => v < -0.5 ? -1 : v > 0.5 ? 1 : 0 },
      { label: "PPI Trend (3M pp)", w: 0.20, get: (d) => pp3mRealTime(ppiYoyMap, ppiReleaseMap, d), vote: (v) => v < -1.0 ? -1 : v > 1.0 ? 1 : 0 },
      { label: "WTI 3M", w: 0.10, get: (d) => pct3m(wtiRaw, addDaysToDate(d, -1)), vote: (v) => v > 5 ? 1 : v >= -5 ? 0 : -1 },
      { label: "Copper 3M", w: 0.10, get: (d) => pct3m(copperRaw, addDaysToDate(d, -1)), vote: (v) => v > 5 ? 1 : v >= -5 ? 0 : -1 },
      { label: "Dollar (3M, DTWEXBGS proxy)", w: 0.10, get: (d) => pct3m(dxyRaw, addDaysToDate(d, -1)), vote: (v) => v > 5 ? -1 : v < -5 ? 1 : 0 },
      { label: "Short-Run Infl Expectations", w: 0.10, get: (d) => levelAt(umichObs, addDaysToDate(d, -15)), vote: (v) => v > 4 ? 1 : v >= 2.5 ? 0 : -1 },
    ];
    // Reweighted per the multiple-regression result from cpi-core-measures-
    // backtest (delta ~ cpi3m + ppi3m + wti3m + copper3m, n=261, standardized
    // coefficients PPI 0.499 / Copper 0.156 / CPI -0.074 / WTI -0.020):
    // only CPI Momentum/PPI/WTI/Copper are touched (proportional to
    // |standardized coefficient| among their combined 0.60 prior weight);
    // Dollar and Short-Run Infl Expectations are untouched — they weren't
    // part of that regression.
    const NEARTERM_I_REWEIGHTED: Sig[] = [
      { label: "CPI Momentum (3M pp)", w: 0.06, get: (d) => pp3m(cpiYoyMap, d), vote: (v) => v < -0.5 ? -1 : v > 0.5 ? 1 : 0 },
      { label: "PPI Trend (3M pp)", w: 0.40, get: (d) => pp3m(ppiYoyMap, d), vote: (v) => v < -1.0 ? -1 : v > 1.0 ? 1 : 0 },
      { label: "WTI 3M", w: 0.02, get: (d) => pct3m(wtiRaw, d), vote: (v) => v > 5 ? 1 : v >= -5 ? 0 : -1 },
      { label: "Copper 3M", w: 0.125, get: (d) => pct3m(copperRaw, d), vote: (v) => v > 5 ? 1 : v >= -5 ? 0 : -1 },
      { label: "Dollar (3M, DTWEXBGS proxy)", w: 0.10, get: (d) => pct3m(dxyRaw, d), vote: (v) => v > 5 ? -1 : v < -5 ? 1 : 0 },
      { label: "Short-Run Infl Expectations", w: 0.10, get: (d) => levelAt(umichObs, d), vote: (v) => v > 4 ? 1 : v >= 2.5 ? 0 : -1 },
    ];

    // ── growth-inflation-indicator-gaps spec, Phase 4a candidates ──────────
    // Growth candidate A: swap nominal Retail Sales → Real Retail Sales,
    // same 10% weight. Threshold per the spec's own text ("≥1% real");
    // reused verbatim as a three-tier vote shape (reusing Phase 1's own
    // logged starting-status band for "Real Retail Sales (YoY)": >1
    // healthy / 0-1 watch / <0 danger) rather than inventing a new shape,
    // per rule "keep sign conventions consistent with neighboring signals."
    const NEARTERM_G_CAND_A: Sig[] = [
      { label: "GDPNow", w: 0.20, get: (d) => levelAt(gdpnow, d), vote: (v) => v > 2.5 ? 1 : v >= 1.0 ? 0 : -1 },
      { label: "Jobless Claims", w: 0.15, get: joblessClaimsTrend, vote: (v) => v < 0 ? 1 : v <= 5 ? 0 : -1 },
      { label: "Payrolls (3M Avg)", w: 0.15, get: payrolls3mAvg, vote: (v) => v > 100 ? 1 : v >= 0 ? 0 : -1 },
      { label: "Real Retail Sales (YoY)", w: 0.10, get: (d) => yoyAt(rrsfsYoyMap, rrsfsRaw, d), vote: (v) => v > 1 ? 1 : v >= 0 ? 0 : -1 },
      { label: "Unemployment Trend", w: 0.05, get: unemploymentTrend, vote: (v) => v < -0.05 ? 1 : v <= 0.05 ? 0 : -1 },
      { label: "HY Spread", w: 0.05, get: (d) => levelAt(hyOas, d), vote: (v) => v < 4 ? 1 : v <= 6 ? 0 : -1 },
      { label: "Liquidity", w: 0.05, get: (d) => levelAt(liqObs, d), vote: (v) => v > 0 ? 1 : v > -3 ? 0 : -1 },
    ];
    // Growth candidate B: add Core Capex Orders (3M annualized) at 10%,
    // 5pts each from GDPNow (20→15) and Payrolls (15→10). Vote threshold
    // reuses Phase 1's own logged band for this exact series (>2 healthy /
    // -2..2 watch / <-2 danger), same sign convention (rising capex =
    // pro-growth = +1).
    const NEARTERM_G_CAND_B: Sig[] = [
      { label: "GDPNow", w: 0.15, get: (d) => levelAt(gdpnow, d), vote: (v) => v > 2.5 ? 1 : v >= 1.0 ? 0 : -1 },
      { label: "Jobless Claims", w: 0.15, get: joblessClaimsTrend, vote: (v) => v < 0 ? 1 : v <= 5 ? 0 : -1 },
      { label: "Payrolls (3M Avg)", w: 0.10, get: payrolls3mAvg, vote: (v) => v > 100 ? 1 : v >= 0 ? 0 : -1 },
      { label: "Retail Sales", w: 0.10, get: (d) => yoyAt(rsafsYoyMap, rsafs, d), vote: (v) => v >= 2 ? 1 : v >= 0 ? 0 : -1 },
      { label: "Unemployment Trend", w: 0.05, get: unemploymentTrend, vote: (v) => v < -0.05 ? 1 : v <= 0.05 ? 0 : -1 },
      { label: "HY Spread", w: 0.05, get: (d) => levelAt(hyOas, d), vote: (v) => v < 4 ? 1 : v <= 6 ? 0 : -1 },
      { label: "Liquidity", w: 0.05, get: (d) => levelAt(liqObs, d), vote: (v) => v > 0 ? 1 : v > -3 ? 0 : -1 },
      { label: "Core Capex Orders (3M Ann.)", w: 0.10, get: (d) => annualized3mAt(neworderRaw, d), vote: (v) => v > 2 ? 1 : v >= -2 ? 0 : -1 },
    ];
    // Combined growth candidate (A + B together).
    const NEARTERM_G_CAND_AB: Sig[] = [
      { label: "GDPNow", w: 0.15, get: (d) => levelAt(gdpnow, d), vote: (v) => v > 2.5 ? 1 : v >= 1.0 ? 0 : -1 },
      { label: "Jobless Claims", w: 0.15, get: joblessClaimsTrend, vote: (v) => v < 0 ? 1 : v <= 5 ? 0 : -1 },
      { label: "Payrolls (3M Avg)", w: 0.10, get: payrolls3mAvg, vote: (v) => v > 100 ? 1 : v >= 0 ? 0 : -1 },
      { label: "Real Retail Sales (YoY)", w: 0.10, get: (d) => yoyAt(rrsfsYoyMap, rrsfsRaw, d), vote: (v) => v > 1 ? 1 : v >= 0 ? 0 : -1 },
      { label: "Unemployment Trend", w: 0.05, get: unemploymentTrend, vote: (v) => v < -0.05 ? 1 : v <= 0.05 ? 0 : -1 },
      { label: "HY Spread", w: 0.05, get: (d) => levelAt(hyOas, d), vote: (v) => v < 4 ? 1 : v <= 6 ? 0 : -1 },
      { label: "Liquidity", w: 0.05, get: (d) => levelAt(liqObs, d), vote: (v) => v > 0 ? 1 : v > -3 ? 0 : -1 },
      { label: "Core Capex Orders (3M Ann.)", w: 0.10, get: (d) => annualized3mAt(neworderRaw, d), vote: (v) => v > 2 ? 1 : v >= -2 ? 0 : -1 },
    ];
    // NOTE: NEARTERM_G above kept the ISM Manufacturing/Services weights
    // (0.25 combined) DROPPED for the whole window (file-header note) --
    // all three growth candidate baskets above inherit that same drop,
    // for a like-for-like comparison against the existing growthResults/
    // growthResultsLong baseline runs.

    // Inflation candidate: add GSCPI at 5%, from Copper (10→5). Vote
    // mirrors the Phase 2 status band's own direction (elevated pressure
    // = more inflation evidence = +1), applied to a genuine forward-vote
    // use rather than a risk-badge use — logged as a distinct judgment
    // call from that status threshold.
    const NEARTERM_I_CAND_GSCPI: Sig[] = [
      { label: "CPI Momentum (3M pp)", w: 0.20, get: (d) => pp3m(cpiYoyMap, d), vote: (v) => v < -0.5 ? -1 : v > 0.5 ? 1 : 0 },
      { label: "PPI Trend (3M pp)", w: 0.20, get: (d) => pp3m(ppiYoyMap, d), vote: (v) => v < -1.0 ? -1 : v > 1.0 ? 1 : 0 },
      { label: "WTI 3M", w: 0.10, get: (d) => pct3m(wtiRaw, d), vote: (v) => v > 5 ? 1 : v >= -5 ? 0 : -1 },
      { label: "Copper 3M", w: 0.05, get: (d) => pct3m(copperRaw, d), vote: (v) => v > 5 ? 1 : v >= -5 ? 0 : -1 },
      { label: "Dollar (3M, DTWEXBGS proxy)", w: 0.10, get: (d) => pct3m(dxyRaw, d), vote: (v) => v > 5 ? -1 : v < -5 ? 1 : 0 },
      { label: "Short-Run Infl Expectations", w: 0.10, get: (d) => levelAt(umichObs, d), vote: (v) => v > 4 ? 1 : v >= 2.5 ? 0 : -1 },
      { label: "GSCPI", w: 0.05, get: (d) => levelAt(gscpiObs, d), vote: (v) => v > 1 ? 1 : v >= 0 ? 0 : -1 },
    ];
    // NOTE: this candidate basket omits "Tariff Inflation Impact" (0.05)
    // the same way the baseline NEARTERM_I does in this tool (file-header
    // note: no historical table exists for it) -- so its weights sum to
    // 0.80 of the full 0.85 (ex-Tariff) basket here, identical rescale
    // treatment to the baseline, via scoreGroup's own totalW normalize.
    // ISM Prices Paid candidate is NOT built here at all -- see
    // ismPricesPaidAvailability above; zero real data, not backtested.

    // PPI series investigation Step 4 (growth-inflation-indicator-gaps-
    // decisions.md): two cuts, so the series-swap effect and the threshold-
    // recalibration effect can be told apart rather than conflated into one
    // number. SERIES_ONLY keeps today's live ±1.0pp threshold but swaps the
    // underlying series (isolates what the series change alone does).
    // RECALIB additionally applies Step 2's percentile-matched new
    // threshold (-0.47pp / +0.36pp) — this is the actual "new inputs" run
    // Scott asked for in Step 4.
    const NEARTERM_I_CAND_PPIFIS_SERIES_ONLY: Sig[] = [
      { label: "CPI Momentum (3M pp)", w: 0.20, get: (d) => pp3m(cpiYoyMap, d), vote: (v) => v < -0.5 ? -1 : v > 0.5 ? 1 : 0 },
      { label: "PPI Trend (3M pp, PPIFIS-spliced)", w: 0.20, get: (d) => pp3m(ppiSplicedYoyMap, d), vote: (v) => v < -1.0 ? -1 : v > 1.0 ? 1 : 0 },
      { label: "WTI 3M", w: 0.10, get: (d) => pct3m(wtiRaw, d), vote: (v) => v > 5 ? 1 : v >= -5 ? 0 : -1 },
      { label: "Copper 3M", w: 0.10, get: (d) => pct3m(copperRaw, d), vote: (v) => v > 5 ? 1 : v >= -5 ? 0 : -1 },
      { label: "Dollar (3M, DTWEXBGS proxy)", w: 0.10, get: (d) => pct3m(dxyRaw, d), vote: (v) => v > 5 ? -1 : v < -5 ? 1 : 0 },
      { label: "Short-Run Infl Expectations", w: 0.10, get: (d) => levelAt(umichObs, d), vote: (v) => v > 4 ? 1 : v >= 2.5 ? 0 : -1 },
    ];
    const PPI_RECALIB_DOWN = -0.47, PPI_RECALIB_UP = 0.36; // Step 2's percentile-matched values
    const NEARTERM_I_CAND_PPIFIS_RECALIB: Sig[] = [
      { label: "CPI Momentum (3M pp)", w: 0.20, get: (d) => pp3m(cpiYoyMap, d), vote: (v) => v < -0.5 ? -1 : v > 0.5 ? 1 : 0 },
      { label: "PPI Trend (3M pp, PPIFIS-spliced, recalibrated)", w: 0.20, get: (d) => pp3m(ppiSplicedYoyMap, d), vote: (v) => v < PPI_RECALIB_DOWN ? -1 : v > PPI_RECALIB_UP ? 1 : 0 },
      { label: "WTI 3M", w: 0.10, get: (d) => pct3m(wtiRaw, d), vote: (v) => v > 5 ? 1 : v >= -5 ? 0 : -1 },
      { label: "Copper 3M", w: 0.10, get: (d) => pct3m(copperRaw, d), vote: (v) => v > 5 ? 1 : v >= -5 ? 0 : -1 },
      { label: "Dollar (3M, DTWEXBGS proxy)", w: 0.10, get: (d) => pct3m(dxyRaw, d), vote: (v) => v > 5 ? -1 : v < -5 ? 1 : 0 },
      { label: "Short-Run Infl Expectations", w: 0.10, get: (d) => levelAt(umichObs, d), vote: (v) => v > 4 ? 1 : v >= 2.5 ? 0 : -1 },
    ];

    function callFor(score: number | null): "up" | "down" | null {
      if (score == null) return null;
      if (score > NEARTERM_THRESH) return "up";
      if (score < -NEARTERM_THRESH) return "down";
      return null; // Persistence — no directional claim
    }

    // ── Growth: quarterly issue dates, 1Q-ahead GDP outcome, same dead band ──
    // as the Structural axis (GROWTH_MIN_GAP=0.80 vs the fast 2Q-avg naive).
    const gdpFastByDate = new Map<string, number>();
    { // 2Q trailing avg YoY, date-keyed, mirrors growth-axis-backtest's trailingAvg
      const yoyArr = [...gdpYoyMap.entries()].map(([date, value]) => ({ date, value })).sort((a, b) => a.date < b.date ? -1 : 1);
      for (let i = 1; i < yoyArr.length; i++) gdpFastByDate.set(yoyArr[i].date, (yoyArr[i].value + yoyArr[i - 1].value) / 2);
    }
    function runGrowth(fromDate: string, toDate: string, sigs: Sig[] = NEARTERM_G): any[] {
      const out: any[] = [];
      const [fy, fm] = fromDate.split("-").map(Number);
      let year = fy, q = Math.floor((fm - 1) / 3);
      for (;;) {
        const issueDate = `${year}-${String(q * 3 + 1).padStart(2, "0")}-01`;
        if (issueDate > toDate) break;
        const g = scoreGroup(sigs, issueDate);
        const call = callFor(g.score);
        const confidence = confidenceFor(g.detail, call);
        const naive = asOf([...gdpFastByDate.entries()].map(([date, value]) => ({ date, value })), issueDate);
        const targetDate = dateNPeriodsAhead(issueDate, 1, "quarter");
        const actualObs = asOf(gdpRaw, targetDate);
        const actualYoy = actualObs ? gdpYoyMap.get(actualObs.date) : null;
        let actualDirection: "up" | "down" | "flat" | null = null;
        // Step 3 (growth-half audit): the raw realized delta itself, same
        // reason/shape as runInflation's own `delta` field added for Phase 0.
        let delta: number | null = null;
        if (naive != null && actualYoy != null && actualObs?.date === targetDate) {
          delta = Math.round((actualYoy - naive.value) * 1000) / 1000;
          actualDirection = delta > GROWTH_MIN_GAP ? "up" : delta < -GROWTH_MIN_GAP ? "down" : "flat";
        }
        out.push({
          issueDate, score: g.score != null ? Math.round(g.score * 1000) / 1000 : null, call, confidence,
          naive: naive?.value ?? null, targetDate, actual: actualYoy, actualDirection, delta,
          hit: call != null && actualDirection != null ? call === actualDirection : null,
          detail: g.detail,
        });
        q++; if (q > 3) { q = 0; year++; }
      }
      return out;
    }
    const growthResults = runGrowth(startMonth, "2026-07-01");
    // GDPNow's real FRED history starts ~2011-07 — the short window
    // (default 2025-01+) only ever produced ~6 quarterly calls, nowhere
    // near enough to bucket by confidence. This reruns the identical
    // model/logic from much further back so the confidence-bucket/
    // threshold-sweep analysis below has a real sample.
    const growthLongStart = url.searchParams.get("growthLongStart") ?? "2012-01-01";
    const growthResultsLong = runGrowth(growthLongStart, "2026-07-01");
    // Step 3 (growth-half audit): same window, real-time-lag-applied inputs.
    const growthResultsRealTimeLong = runGrowth(growthLongStart, "2026-07-01", NEARTERM_G_REALTIME);
    // Regime Portfolio Backtest spec, Phase 2 item 2a (2026-11-29): NEW,
    // additive -- same inputs/sigs/method as growthResultsRealTimeLong, only
    // the upper bound is today instead of the stale "2026-07-01" hardcode,
    // so score/confidence/call are computed for every quarter through today
    // regardless of whether GDP has resolved that far yet (hit/
    // actualDirection correctly stay null for any unresolved target -- that
    // part of runGrowth was never the bug, only its callers' hardcoded
    // bound was). runGrowth already took `toDate` as a real parameter, so
    // no function signature change was needed, just this one new caller.
    const growthResultsRealTimeThroughToday = runGrowth(growthLongStart, new Date().toISOString().slice(0, 10), NEARTERM_G_REALTIME);
    // Phase 4a/4b candidates, run over the SAME long window as the
    // baseline for a like-for-like comparison (real sample size, not the
    // short default window).
    const growthCandA_Long = runGrowth(growthLongStart, "2026-07-01", NEARTERM_G_CAND_A);
    const growthCandB_Long = runGrowth(growthLongStart, "2026-07-01", NEARTERM_G_CAND_B);
    const growthCandAB_Long = runGrowth(growthLongStart, "2026-07-01", NEARTERM_G_CAND_AB);

    // "Regime agreement with the current live engine" (per the coordinator's
    // ask, log the definition): % of issue dates where the candidate's call
    // matches the BASELINE composite's call at that same date — i.e. how
    // often swapping in the candidate would have changed what the engine
    // actually said, vs the production composite as it exists today.
    function regimeAgreement(baseline: any[], candidate: any[]): { n: number; agree: number; agreePct: number | null } {
      const byDate = new Map(baseline.map((r) => [r.issueDate, r.call]));
      let n = 0, agree = 0;
      for (const c of candidate) {
        if (!byDate.has(c.issueDate)) continue;
        n++;
        if (byDate.get(c.issueDate) === c.call) agree++;
      }
      return { n, agree, agreePct: n ? Math.round((agree / n) * 1000) / 10 : null };
    }
    // "Quadrant flips per year" (per the coordinator's ask, log the
    // definition): for a single-axis signal (not the full 2-axis
    // quadrant), this counts how often the CALL itself changes from one
    // issue date to the next (up→down, down→up, into/out of persistence
    // both count as a flip), normalized to flips/year by the window's
    // actual span — a direct whipsaw measure for this signal's own call
    // sequence.
    function flipsPerYear(results: any[], periodsPerYear: number): number | null {
      const calls = results.map((r) => r.call);
      if (calls.length < 2) return null;
      let flips = 0;
      for (let i = 1; i < calls.length; i++) if (calls[i] !== calls[i - 1]) flips++;
      const years = calls.length / periodsPerYear;
      return years > 0 ? Math.round((flips / years) * 100) / 100 : null;
    }

    // ── Inflation: monthly issue dates, 3M-ahead CPI outcome, same dead band ──
    const cpiFastByDate = new Map<string, number>();
    {
      const yoyArr = [...cpiYoyMap.entries()].map(([date, value]) => ({ date, value })).sort((a, b) => a.date < b.date ? -1 : 1);
      for (let i = 2; i < yoyArr.length; i++) {
        const w = yoyArr.slice(i - 2, i + 1);
        cpiFastByDate.set(yoyArr[i].date, w.reduce((s, o) => s + o.value, 0) / 3);
      }
    }
    function wilsonCI(hits: number, n: number): { low: number; high: number } | null {
      if (n === 0) return null;
      const z = 1.96, phat = hits / n, denom = 1 + (z * z) / n;
      const center = phat + (z * z) / (2 * n);
      const margin = z * Math.sqrt((phat * (1 - phat)) / n + (z * z) / (4 * n * n));
      const r1 = (x: number) => Math.round(x * 1000) / 10;
      return { low: r1((center - margin) / denom), high: r1((center + margin) / denom) };
    }
    // Scott's follow-up (Phase 4a/4b review): the INFLATION axis here is
    // monthly issue dates with a 3-month-ahead outcome, so consecutive
    // months' target windows overlap (share 2 of 3 months) — wilsonCI's
    // independence assumption is wrong for that axis, same issue the
    // medium-term tool has at 12 months. The GROWTH axis does NOT have
    // this problem: it's quarterly issue with a 1-quarter-ahead outcome,
    // so consecutive outcome windows are distinct, non-overlapping
    // quarters — no HAC correction needed there, logged explicitly rather
    // than silently applying (or silently skipping) the same fix to both.
    // Newey-West HAC SE for the hit-rate mean, Bartlett kernel, maxLag =
    // horizon-1 (here 2, for the 3-month inflation horizon) — exact same
    // method as mediumterm-signal-backtest's own neweyWestHitRateCI.
    function neweyWestHitRateCI(results: any[], maxLag: number): { mean: number; seHac: number; ciLow: number; ciHigh: number; n: number; naiveWilsonWidth: number; hacWidth: number; widthRatio: number | null } | null {
      const calls = results.filter((r: any) => r.call != null && r.hit !== null);
      const n = calls.length;
      if (n === 0) return null;
      const h = calls.map((r: any) => (r.hit ? 1 : 0));
      const mean = h.reduce((a: number, b: number) => a + b, 0) / n;
      const e = h.map((x: number) => x - mean);
      let gamma0 = 0;
      for (let t = 0; t < n; t++) gamma0 += e[t] * e[t];
      gamma0 /= n;
      let longRunVar = gamma0;
      const L = Math.min(maxLag, n - 1);
      for (let k = 1; k <= L; k++) {
        let gammaK = 0;
        for (let t = k; t < n; t++) gammaK += e[t] * e[t - k];
        gammaK /= n;
        const w = 1 - k / (L + 1);
        longRunVar += 2 * w * gammaK;
      }
      const varMean = Math.max(longRunVar, 0) / n;
      const seHac = Math.sqrt(varMean);
      const z = 1.96;
      const r1 = (x: number) => Math.round(x * 1000) / 10;
      const ciLow = r1(mean - z * seHac);
      const ciHigh = r1(mean + z * seHac);
      const naive = wilsonCI(h.reduce((a: number, b: number) => a + b, 0), n);
      const naiveWidth = naive ? naive.high - naive.low : 0;
      const hacWidth = ciHigh - ciLow;
      return {
        mean: r1(mean), seHac: Math.round(seHac * 1000) / 10, ciLow, ciHigh, n,
        naiveWilsonWidth: Math.round(naiveWidth * 10) / 10,
        hacWidth: Math.round(hacWidth * 10) / 10,
        widthRatio: naiveWidth > 0 ? Math.round((hacWidth / naiveWidth) * 100) / 100 : null,
      };
    }
    function round1(x: number): number { return Math.round(x * 10) / 10; }
    // Buckets real calls (call != null) by their own confidence score into
    // fixed bands — answers "does accuracy actually rise with confidence,
    // and if so where," rather than assuming the production 60% floor
    // (CONFIDENCE_FLOOR in update-regime-portfolio-targets) is correct.
    function bucketByConfidence(results: any[]) {
      const calls = results.filter((r) => r.call != null && r.hit !== null && r.confidence != null);
      const bins = [
        { label: "<50%", min: 0, max: 50 },
        { label: "50-60%", min: 50, max: 60 },
        { label: "60-70%", min: 60, max: 70 },
        { label: "70-80%", min: 70, max: 80 },
        { label: "80-90%", min: 80, max: 90 },
        { label: "90-100%", min: 90, max: 101 },
      ];
      return bins.map((b) => {
        const inBin = calls.filter((r) => r.confidence >= b.min && r.confidence < b.max);
        const hits = inBin.filter((r) => r.hit === true).length;
        return {
          bucket: b.label, n: inBin.length, nHits: hits,
          hitRatePct: inBin.length ? round1((hits / inBin.length) * 100) : null,
          hitRateCI: inBin.length ? wilsonCI(hits, inBin.length) : null,
        };
      });
    }
    // The actual "optimal trigger" question: for each candidate confidence
    // floor, what hit rate (and sample size) would REQUIRING that floor
    // have produced historically, cumulative (>= X, not a discrete band).
    // n shrinks monotonically as the floor rises — a floor only earns its
    // keep if hit rate rises enough to justify the smaller, noisier sample
    // (compare CIs, not just point estimates, especially past n<20 or so).
    function thresholdSweep(results: any[]) {
      const calls = results.filter((r) => r.call != null && r.hit !== null && r.confidence != null);
      const thresholds = [0, 40, 50, 55, 60, 65, 70, 75, 80, 85, 90, 95];
      return thresholds.map((t) => {
        const atOrAbove = calls.filter((r) => r.confidence >= t);
        const hits = atOrAbove.filter((r) => r.hit === true).length;
        return {
          minConfidence: t, n: atOrAbove.length, nHits: hits,
          hitRatePct: atOrAbove.length ? round1((hits / atOrAbove.length) * 100) : null,
          hitRateCI: atOrAbove.length ? wilsonCI(hits, atOrAbove.length) : null,
        };
      });
    }
    // Regime Portfolio Backtest spec, Phase 2 item 2a (Scott, 2026-11-29):
    // `toDate` added as an optional param, defaulting to the SAME hardcoded
    // "2026-06-01" every existing call site below already relies on --
    // every EXISTING call is therefore byte-identical, unchanged. The one
    // NEW call this item adds (see inflResultsRealTimeThroughToday below)
    // passes today's real date instead, to decouple the SCORE/CONFIDENCE
    // computation (needs only each issue date's own inputs, already
    // computed regardless of outcome) from OUTCOME SCORING (hit/
    // actualDirection, which this function already correctly leaves null
    // when the 3-month-ahead target hasn't resolved -- that part was never
    // the bug). The bug was purely this loop's hardcoded upper bound.
    function runInflation(sigs: Sig[], fromMonth: string, toDate: string = "2026-06-01"): any[] {
      const out: any[] = [];
      for (let d = new Date(fromMonth); d <= new Date(toDate); d.setUTCMonth(d.getUTCMonth() + 1)) {
        const issueDate = d.toISOString().slice(0, 10);
        const i = scoreGroup(sigs, issueDate);
        const call = callFor(i.score);
        const confidence = confidenceFor(i.detail, call);
        const naive = asOf([...cpiFastByDate.entries()].map(([date, value]) => ({ date, value })), issueDate);
        const targetDate = dateNPeriodsAhead(issueDate, 3, "month");
        const actualObs = asOf(cpiRaw, targetDate);
        const actualYoy = actualObs ? cpiYoyMap.get(actualObs.date) : null;
        let actualDirection: "up" | "down" | "flat" | null = null;
        // Near-Term Inflation Signal Validation, Phase 0 (nearterm-inflation-
        // signal-validation-decisions.md): the realized 3-month delta itself
        // (not just its up/down/flat label against CPI_MIN_GAP) is needed
        // for R2/R4's own, independently-chosen thresholds/correlation --
        // computed once, here, with the exact same no-lookahead guard
        // actualDirection already uses, not re-derived downstream.
        let delta: number | null = null;
        if (naive != null && actualYoy != null && actualObs?.date === targetDate) {
          delta = Math.round((actualYoy - naive.value) * 1000) / 1000;
          actualDirection = delta > CPI_MIN_GAP ? "up" : delta < -CPI_MIN_GAP ? "down" : "flat";
        }
        // PPI series investigation Step 4: carry the PPI signal's own val/
        // vote through (whichever label this sigs basket's PPI entry uses —
        // "PPI Trend (3M pp)" baseline, or one of the PPIFIS-spliced
        // candidate labels) so a per-month PPI-only diff can be built
        // without re-running scoreGroup.
        const ppiDetail = i.detail.find((s) => s.label.startsWith("PPI Trend"));
        out.push({
          issueDate, score: i.score != null ? Math.round(i.score * 1000) / 1000 : null, call, confidence,
          naive: naive?.value ?? null, targetDate, actual: actualYoy, actualDirection, delta,
          hit: call != null && actualDirection != null ? call === actualDirection : null,
          ppiVal: ppiDetail?.val ?? null, ppiVote: ppiDetail?.vote ?? null,
        });
      }
      return out;
    }
    // Long window (real history back to 2000, same era as the Structural
    // CPI backtest's own 36.4%/n=44 baseline) so the current-vs-reweighted
    // comparison has a real sample, not just the 2025-2026 slice this tool
    // originally shipped with.
    const longWindowStart = url.searchParams.get("longStart") ?? "2000-01-01";
    const inflResultsCurrent = runInflation(NEARTERM_I, longWindowStart);
    const inflResultsReweighted = runInflation(NEARTERM_I_REWEIGHTED, longWindowStart);
    // Step 2 (real-time alignment): same window, real-time-lag-applied inputs.
    const inflResultsRealTimeLong = runInflation(NEARTERM_I_REALTIME, longWindowStart);
    // Regime Portfolio Backtest spec, Phase 2 item 2a (2026-11-29): NEW,
    // additive -- same as inflResultsRealTimeLong, only the upper bound is
    // today instead of the stale "2026-06-01" default, so score/confidence/
    // call are computed through today regardless of whether CPI has
    // resolved that far yet (hit/actualDirection correctly stay null for
    // any unresolved target -- never the bug; the hardcoded bound was).
    const inflResultsRealTimeThroughToday = runInflation(NEARTERM_I_REALTIME, longWindowStart, new Date().toISOString().slice(0, 10));
    // Phase 4a/4b: GSCPI candidate, same long window as the baseline for a
    // like-for-like comparison. GSCPI's own real history starts ~1998, so
    // it fully covers longWindowStart (2000-01-01 default) — no truncation.
    const inflCandGSCPI_Long = runInflation(NEARTERM_I_CAND_GSCPI, longWindowStart);
    function summarizeHitRate(results: any[]) {
      const calls = results.filter((r) => r.call != null && r.hit !== null);
      const hits = calls.filter((r) => r.hit === true).length;
      const r1 = (x: number) => Math.round(x * 1000) / 10;
      return { n: calls.length, nHits: hits, hitRatePct: calls.length ? r1(hits / calls.length) : null, hitRateCI: calls.length ? wilsonCI(hits, calls.length) : null };
    }
    const inflCompare = {
      window: `${longWindowStart} to ~2026-06`,
      current: summarizeHitRate(inflResultsCurrent),
      reweighted: summarizeHitRate(inflResultsReweighted),
    };

    // Was a hand-duplicated copy of runInflation's body over a shorter
    // window — replaced with the real call now that confidence needs to
    // stay in sync in exactly one place.
    const inflResults = runInflation(NEARTERM_I, startMonth);

    function summarize(results: any[]) {
      const scored = results.filter((r) => r.hit !== null);
      const calls = scored.filter((r) => r.call != null);
      const hits = calls.filter((r) => r.hit === true).length;
      return {
        nEvaluated: results.length,
        nWithRealCall: calls.length,
        nHits: hits,
        hitRatePct: calls.length ? Math.round((hits / calls.length) * 1000) / 10 : null,
        nPersistenceCall: scored.length - calls.length,
      };
    }

    // ── PPI series investigation Step 4: shadow comparison (growth-inflation-
    // indicator-gaps-decisions.md) ──────────────────────────────────────────
    // Two inflation-axis runs over the same long window, same method as
    // every other candidate above (runInflation, unmodified).
    const inflCandPPIFIS_SeriesOnly_Long = runInflation(NEARTERM_I_CAND_PPIFIS_SERIES_ONLY, longWindowStart);
    const inflCandPPIFIS_Recalib_Long = runInflation(NEARTERM_I_CAND_PPIFIS_RECALIB, longWindowStart);

    // Regime-key combination: EXACT port of fetch-macro-data's
    // computeEdgeForwardPanel's dir()/quadrant logic for the near-term panel
    // specifically (NEARTERM_THRESH=0.15, confirmed against that function's
    // own source — NOT the separate backfill-only fwd() helper elsewhere in
    // that file, which uses a different threshold/sign-fallback and feeds a
    // different column). Per that function's own "dead-band-persistence"
    // comment: a neutral score is Persistence (null), never coin-flipped by
    // sign. callFor() above is already this exact function (same threshold,
    // same null-on-neutral, no sign-fallback) — reused as-is, not reimplemented.
    function regimeKeyFor(gCall: "up" | "down" | null, iCall: "up" | "down" | null): string | null {
      if (gCall === "up" && iCall === "down") return "rg_fi";
      if (gCall === "up" && iCall === "up") return "rg_ri";
      if (gCall === "down" && iCall === "up") return "fg_ri";
      if (gCall === "down" && iCall === "down") return "fg_fi";
      return null;
    }
    // Growth's own composite score, at MONTHLY cadence (not runGrowth's
    // quarterly issue dates — production computes nearTerm.forwardKey every
    // month, pairing that month's growth score with that month's inflation
    // score). Same NEARTERM_G array and scoreGroup/callFor already used by
    // runGrowth above — just invoked at a different, finer cadence, not a
    // new composite.
    function growthCallMonthly(issueDate: string): "up" | "down" | null {
      return callFor(scoreGroup(NEARTERM_G, issueDate).score);
    }

    type RegimeRow = { issueDate: string; gCall: "up" | "down" | null; iCall: "up" | "down" | null; regimeKey: string | null };
    function regimeSeriesFor(inflResults: any[]): RegimeRow[] {
      return inflResults.map((r) => {
        const gCall = growthCallMonthly(r.issueDate);
        const regimeKey = regimeKeyFor(gCall, r.call);
        return { issueDate: r.issueDate, gCall, iCall: r.call, regimeKey };
      });
    }
    const regimeBaseline = regimeSeriesFor(inflResultsCurrent);
    const regimeSeriesOnly = regimeSeriesFor(inflCandPPIFIS_SeriesOnly_Long);
    const regimeRecalib = regimeSeriesFor(inflCandPPIFIS_Recalib_Long);

    function ppiVoteDiffMonths(baseline: any[], candidate: any[]) {
      const byDate = new Map(candidate.map((r) => [r.issueDate, r]));
      const diffs: { issueDate: string; ppiValBaseline: number | null; ppiValCandidate: number | null; ppiVoteBaseline: number | null; ppiVoteCandidate: number | null }[] = [];
      for (const b of baseline) {
        const c = byDate.get(b.issueDate);
        if (c && c.ppiVote !== b.ppiVote) {
          diffs.push({ issueDate: b.issueDate, ppiValBaseline: b.ppiVal, ppiValCandidate: c.ppiVal, ppiVoteBaseline: b.ppiVote, ppiVoteCandidate: c.ppiVote });
        }
      }
      return diffs;
    }
    function compositeCallDiffMonths(baseline: any[], candidate: any[]) {
      const byDate = new Map(candidate.map((r) => [r.issueDate, r]));
      const diffs: { issueDate: string; callBaseline: string | null; callCandidate: string | null }[] = [];
      for (const b of baseline) {
        const c = byDate.get(b.issueDate);
        if (c && c.call !== b.call) diffs.push({ issueDate: b.issueDate, callBaseline: b.call, callCandidate: c.call });
      }
      return diffs;
    }
    function regimeKeyDiffMonths(baseline: RegimeRow[], candidate: RegimeRow[]) {
      const byDate = new Map(candidate.map((r) => [r.issueDate, r]));
      const diffs: { issueDate: string; regimeKeyBaseline: string | null; regimeKeyCandidate: string | null }[] = [];
      for (const b of baseline) {
        const c = byDate.get(b.issueDate);
        if (c && c.regimeKey !== b.regimeKey) diffs.push({ issueDate: b.issueDate, regimeKeyBaseline: b.regimeKey, regimeKeyCandidate: c.regimeKey });
      }
      return diffs;
    }

    const latestBaseline = inflResultsCurrent[inflResultsCurrent.length - 1];
    const latestSeriesOnly = inflCandPPIFIS_SeriesOnly_Long[inflCandPPIFIS_SeriesOnly_Long.length - 1];
    const latestRecalib = inflCandPPIFIS_Recalib_Long[inflCandPPIFIS_Recalib_Long.length - 1];
    const latestRegimeBaseline = regimeBaseline[regimeBaseline.length - 1];
    const latestRegimeRecalib = regimeRecalib[regimeRecalib.length - 1];

    const ppiShadowComparison = {
      note: "Step 4 shadow comparison (growth-inflation-indicator-gaps-decisions.md, 'PPI series switch'). Report only -- nothing here is wired into any live composite, threshold, or portfolio job. Two candidate cuts: seriesOnly swaps PPIACO -> PPIFIS-spliced but keeps today's live ±1.0pp threshold (isolates the series-swap effect); recalib additionally applies Step 2's percentile-matched threshold (-0.47pp/+0.36pp) -- this second cut is the actual 'new inputs' comparison Scott asked for.",
      window: `${longWindowStart} to ~2026-06`,
      todayValue: {
        issueDate: latestBaseline?.issueDate ?? null,
        baseline_PPIACO_pp3m: latestBaseline?.ppiVal ?? null,
        baseline_PPIACO_vote: latestBaseline?.ppiVote ?? null,
        seriesOnly_PPIFISspliced_pp3m: latestSeriesOnly?.ppiVal ?? null,
        seriesOnly_PPIFISspliced_vote: latestSeriesOnly?.ppiVote ?? null,
        recalib_PPIFISspliced_pp3m: latestRecalib?.ppiVal ?? null,
        recalib_PPIFISspliced_vote: latestRecalib?.ppiVote ?? null,
        baseline_compositeCall: latestBaseline?.call ?? null,
        recalib_compositeCall: latestRecalib?.call ?? null,
        baseline_regimeKey: latestRegimeBaseline?.regimeKey ?? null,
        recalib_regimeKey: latestRegimeRecalib?.regimeKey ?? null,
      },
      seriesOnly: {
        hitRate: summarizeHitRate(inflCandPPIFIS_SeriesOnly_Long),
        hitRateCI_neweyWestHAC: neweyWestHitRateCI(inflCandPPIFIS_SeriesOnly_Long, 2),
        regimeAgreementWithBaseline: regimeAgreement(inflResultsCurrent, inflCandPPIFIS_SeriesOnly_Long),
        flipsPerYear: flipsPerYear(inflCandPPIFIS_SeriesOnly_Long, 12),
        monthsWherePpiVoteDiffers: ppiVoteDiffMonths(inflResultsCurrent, inflCandPPIFIS_SeriesOnly_Long),
        monthsWhereCompositeCallDiffers: compositeCallDiffMonths(inflResultsCurrent, inflCandPPIFIS_SeriesOnly_Long),
        monthsWhereRegimeKeyDiffers: regimeKeyDiffMonths(regimeBaseline, regimeSeriesOnly),
      },
      recalib: {
        thresholds: { down: PPI_RECALIB_DOWN, up: PPI_RECALIB_UP },
        hitRate: summarizeHitRate(inflCandPPIFIS_Recalib_Long),
        hitRateCI_neweyWestHAC: neweyWestHitRateCI(inflCandPPIFIS_Recalib_Long, 2),
        baselineHitRateSameWindow: summarizeHitRate(inflResultsCurrent),
        regimeAgreementWithBaseline: regimeAgreement(inflResultsCurrent, inflCandPPIFIS_Recalib_Long),
        flipsPerYear: flipsPerYear(inflCandPPIFIS_Recalib_Long, 12),
        baselineFlipsPerYearSameWindow: flipsPerYear(inflResultsCurrent, 12),
        monthsWherePpiVoteDiffers: ppiVoteDiffMonths(inflResultsCurrent, inflCandPPIFIS_Recalib_Long),
        monthsWhereCompositeCallDiffers: compositeCallDiffMonths(inflResultsCurrent, inflCandPPIFIS_Recalib_Long),
        monthsWhereRegimeKeyDiffers: regimeKeyDiffMonths(regimeBaseline, regimeRecalib),
      },
      portfolioImpact: {
        note:
          "No existing backtest in this repo measures portfolio-dollar performance (CAGR/Sharpe/drawdown) for the near-term composite specifically. " +
          "run-backtest's 'Regime-Driven' portfolio replay (the repo's one portfolio-performance backtest framework) reads macro_regime_history.forward_key/" +
          "forward_confidence -- confirmed by reading that function's own query -- and those columns are written from the MEDIUM-TERM composite " +
          "(mediumTerm.forwardKey in fetch-macro-data's computeEdgeFwdSignals), not the near-term one. MEDTERM_INFL_SIGNALS has no PPI entry at all " +
          "(confirmed by grep) -- so switching PPIACO->PPIFIS has ZERO effect on run-backtest's reported CAGR/Sharpe/max-drawdown/Calmar numbers, because " +
          "that framework never touches PPI. The actual live mechanism by which the near-term composite's PPI weight affects real portfolios is " +
          "nearterm_signal_state -> update-regime-portfolio-targets (confirmed by grep) -- a live confirmation-clock STATE table, not a historical series " +
          "run-backtest (or anything else in this repo) replays for portfolio performance. Building that backtest would be new parallel infrastructure " +
          "beyond what Step 4 asked for reusing -- not built here. The best available proxy, given what exists: the call-sequence/confidence changes " +
          "reported above (regimeAgreementWithBaseline, flipsPerYear, monthsWhereCompositeCallDiffers, monthsWhereRegimeKeyDiffers) ARE exactly the inputs " +
          "nearterm_signal_state's confirmation-clock consumes, so a change there is the real leading indicator of portfolio impact even without a dollarized number.",
      },
    };

    // ── growth-inflation-indicator-gaps spec, Phase 4a/4b report ───────────
    // hacMaxLag: pass a lag for axes with an overlapping-window design
    // (inflation: monthly issue, 3mo-ahead outcome, lag=2); omit for
    // growth (quarterly issue, 1-quarter-ahead outcome — non-overlapping,
    // no HAC correction needed, explicitly noted rather than silently
    // applied or silently skipped without comment).
    function candidateReport(label: string, baseline: any[], candidate: any[], periodsPerYear: number, hacMaxLag?: number) {
      return {
        label,
        hitRate: summarizeHitRate(candidate),
        hitRateCI_neweyWestHAC: hacMaxLag != null ? neweyWestHitRateCI(candidate, hacMaxLag) : "N/A — non-overlapping quarterly design, naive Wilson CI is already valid here",
        baselineHitRateSameWindow: summarizeHitRate(baseline),
        baselineHitRateCI_neweyWestHAC: hacMaxLag != null ? neweyWestHitRateCI(baseline, hacMaxLag) : "N/A — non-overlapping quarterly design",
        flipsPerYear: flipsPerYear(candidate, periodsPerYear),
        baselineFlipsPerYearSameWindow: flipsPerYear(baseline, periodsPerYear),
        regimeAgreementWithBaseline: regimeAgreement(baseline, candidate),
      };
    }
    const phase4 = {
      window: `${growthLongStart} to ~2026-07 (growth), ${longWindowStart} to ~2026-06 (inflation)`,
      ismPricesPaidAvailability,
      nearTermGrowth: {
        note: "Growth axis is quarterly issue dates with a 1-quarter-ahead outcome -- consecutive outcome windows are distinct, non-overlapping quarters, so no Newey-West correction is needed here (unlike inflation below and the medium-term tool).",
        candidateA_realRetailSales: candidateReport("Swap Retail Sales → Real Retail Sales (10%)", growthResultsLong, growthCandA_Long, 4),
        candidateB_coreCapex: candidateReport("Add Core Capex Orders 3M-Ann. (10%, -5 GDPNow, -5 Payrolls)", growthResultsLong, growthCandB_Long, 4),
        candidateAB_combined: candidateReport("A+B combined", growthResultsLong, growthCandAB_Long, 4),
      },
      nearTermInflation: {
        note: "Monthly issue dates with a 3mo-ahead outcome DO overlap -- Newey-West HAC CI (maxLag=2) reported alongside the naive Wilson interval.",
        candidateGSCPI: candidateReport("Add GSCPI (5%, -5 Copper)", inflResultsCurrent, inflCandGSCPI_Long, 12, 2),
        candidateISMPricesPaid: "NOT BACKTESTED — zero real data (see ismPricesPaidAvailability above).",
        candidateCombined: "Combined basket not run — ISM Prices Paid has no data to combine; candidateGSCPI above IS the only testable near-term-inflation candidate right now.",
      },
    };

    return new Response(JSON.stringify({
      note: "Research tool, not a shipped feature. ISM new-orders (growth, 0.25 wt) and Tariff Inflation Impact (inflation, 0.05 wt) dropped for the whole window — no usable point-in-time history in the DB. DXY approximated with FRED DTWEXBGS (broad trade-weighted dollar), not the real Yahoo DX-Y.NYB series.",
      growth: { summary: summarize(growthResults), results: growthResults },
      inflation: { summary: summarize(inflResults), results: inflResults },
      inflationCurrentVsReweighted_longWindow: inflCompare,
      phase4CandidatesReport: phase4,
      ppiShadowComparisonReport: ppiShadowComparison,
      // Near-Term Inflation Signal Validation, Phase 0 (nearterm-inflation-
      // signal-validation-decisions.md): raw long-window monthly panel for
      // the live composite (NEARTERM_I, PPIACO) -- same rows inflCompare's
      // "current" summary is computed from, exposed in full so Phase 0's
      // R1-R4 scoring/baseline analysis reads real per-month data rather
      // than re-deriving it. Reuses this function's own existing
      // inflResultsCurrent, not a parallel computation.
      phase0_nearTermInflationLongWindow: {
        window: `${longWindowStart} to ~2026-06`,
        signalDefinition: "NEARTERM_I (live composite, PPIACO) -- same Sig[] every other field in this response scores against",
        results: inflResultsCurrent,
      },
      // Near-Term Inflation Signal Validation, Step 2 (real-time alignment)
      // and Step 3 (growth-half audit), both pre-registered in
      // nearterm-inflation-signal-validation-decisions.md JC-2 before this
      // was run. Raw panels only -- scoring/bootstrap/confidence-bucket
      // analysis happens downstream (scripts/), not in this response.
      step2_nearTermInflationRealTimeLongWindow: {
        window: `${longWindowStart} to ~2026-06`,
        releaseLagMethodPerSignal: RELEASE_LAG_METHOD,
        results: inflResultsRealTimeLong,
      },
      // Regime Portfolio Backtest spec, Phase 2 item 2a (2026-11-29): NEW,
      // additive field -- byte-identical signal definitions/method to
      // step2 above, extended through today instead of capped at the
      // hardcoded "~2026-06" bound. hit/actualDirection are null for any
      // issue date whose outcome hasn't resolved yet (unchanged, correct
      // behavior) -- only the reach of the SCORE/CONFIDENCE/CALL fields
      // changes. step2 itself is untouched so nothing that already cites
      // its numbers (hit rates, confidence buckets) shifts.
      step2b_nearTermInflationRealTimeThroughToday: {
        window: `${longWindowStart} to today`,
        releaseLagMethodPerSignal: RELEASE_LAG_METHOD,
        results: inflResultsRealTimeThroughToday,
      },
      step3_nearTermGrowthLongWindow: {
        window: `${growthLongStart} to ~2026-07`,
        noLagResults: growthResultsLong,
        realTimeLagResults: growthResultsRealTimeLong,
        releaseLagMethodPerSignal: RELEASE_LAG_METHOD,
      },
      // Same additive convention as step2b above, for the growth axis.
      step3b_nearTermGrowthRealTimeThroughToday: {
        window: `${growthLongStart} to today`,
        releaseLagMethodPerSignal: RELEASE_LAG_METHOD,
        results: growthResultsRealTimeThroughToday,
      },
      // Answers "what confidence level is the optimal trigger for the
      // near-term signal": bucketed accuracy by confidence band, plus a
      // cumulative threshold sweep, for both axes independently (growth
      // vs GDP, inflation vs CPI). growthResultsLong/inflResultsCurrent are
      // the long-window runs — the short windows (growthResults/inflResults
      // above) don't have enough real calls to bucket meaningfully.
      confidenceAnalysis: {
        growth: {
          window: `${growthLongStart} to ~2026-07`,
          summary: summarize(growthResultsLong),
          confidenceBuckets: bucketByConfidence(growthResultsLong),
          thresholdSweep: thresholdSweep(growthResultsLong),
        },
        inflation: {
          window: inflCompare.window,
          current: {
            confidenceBuckets: bucketByConfidence(inflResultsCurrent),
            thresholdSweep: thresholdSweep(inflResultsCurrent),
          },
          reweighted: {
            confidenceBuckets: bucketByConfidence(inflResultsReweighted),
            thresholdSweep: thresholdSweep(inflResultsReweighted),
          },
        },
      },
    }, null, 2), { headers: { ...CORS, "Content-Type": "application/json" } });
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e), stack: (e as Error)?.stack }), {
      status: 500, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }
});
