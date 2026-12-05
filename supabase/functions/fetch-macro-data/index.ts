import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import * as XLSX from "npm:xlsx";
import {
  fetchMtsTable1Trailing12,
  fetchMtsNetInterestTrailing12,
  fetchTrailingNominalGdp4Q,
  fetchDebtHeldPublicLatest,
  assertPeriodAligned,
} from "../_shared/mtsFiscalData.ts";
import { findYearAgo, yoyPair, yoyPairWithFallback } from "../_shared/yoyMath.ts";
import { percentileRank, percentileStatus } from "../_shared/percentileStatus.ts";
import { computeIndirectBidderSnapshot, computeIndirectBidderFullSeries, zScoreOf, AuctionRow } from "../_shared/indirectBidder.ts";
import { goldTrendStatus, goldPurchasesZScoreStatus, realFedFundsStance, convenienceYieldChangeStatus, indirectBidderCardStatus } from "../_shared/statusThresholds.ts";
import { annualized3mMonthly } from "../_shared/annualizedMath.ts";
import { ratioTwoSeries } from "../_shared/ratioTwoSeries.ts";
import { diffMonthlyMinusQuarterlyCarryForward } from "../_shared/diffTwoSeries.ts";
import { NEARTERM_PPI_WEIGHT, NEARTERM_PPI_PP3M_THRESHOLD } from "../_shared/nearTermPpiSignal.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const FRED = "https://api.stlouisfed.org/fred/series/observations";
const apiKey = Deno.env.get("FRED_API_KEY")!;
const supabase = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
);

async function fetchFred(seriesId: string, needed: number): Promise<number[]> {
  const url = `${FRED}?series_id=${seriesId}&api_key=${apiKey}&sort_order=desc&limit=${needed + 8}&file_type=json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`FRED ${seriesId}: HTTP ${res.status}`);
  const j = await res.json();
  return (j.observations as { value: string }[])
    .filter((o) => o.value !== "." && o.value !== "")
    .map((o) => parseFloat(o.value))
    .filter((n) => !isNaN(n))
    .slice(0, needed);
}

async function fetchFredObs(seriesId: string, limit: number): Promise<{ date: string; value: number }[]> {
  const url = `${FRED}?series_id=${seriesId}&api_key=${apiKey}&sort_order=desc&limit=${limit}&file_type=json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`FRED ${seriesId}: HTTP ${res.status}`);
  const j = await res.json();
  return (j.observations as { date: string; value: string }[])
    .filter((o) => o.value !== "." && o.value !== "")
    .map((o) => ({ date: o.date, value: parseFloat(o.value) }))
    .filter((o) => !isNaN(o.value));
}

async function fetchFredObsMonthly(seriesId: string, limit: number): Promise<{ date: string; value: number }[]> {
  const url = `${FRED}?series_id=${seriesId}&api_key=${apiKey}&frequency=m&aggregation_method=avg&sort_order=desc&limit=${limit}&file_type=json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`FRED ${seriesId} monthly: HTTP ${res.status}`);
  const j = await res.json();
  return (j.observations as { date: string; value: string }[])
    .filter((o) => o.value !== "." && o.value !== "")
    .map((o) => ({ date: o.date, value: parseFloat(o.value) }))
    .filter((o) => !isNaN(o.value));
}

async function fetchYahooTicker(ticker: string, range: string): Promise<{ date: string; value: number }[]> {
  const encoded = encodeURIComponent(ticker);
  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), 15000);
  let res: Response;
  try {
    res = await fetch(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encoded}?interval=1d&range=${range}`,
      { headers: { "User-Agent": "Mozilla/5.0 (compatible; macro-dashboard/1.0)" }, signal: controller.signal }
    );
  } finally { clearTimeout(tid); }
  if (!res.ok) throw new Error(`Yahoo ${ticker}: HTTP ${res.status}`);
  const j = await res.json();
  const result = j?.chart?.result?.[0];
  if (!result) throw new Error(`Yahoo ${ticker}: no result in response`);
  const timestamps: number[] = result.timestamp ?? [];
  const closes: (number | null)[] = result.indicators?.quote?.[0]?.close ?? [];
  return timestamps
    .map((ts, i) => ({ date: new Date(ts * 1000).toISOString().slice(0, 10), value: closes[i] ?? NaN }))
    .filter((o) => !isNaN(o.value))
    .sort((a, b) => b.date.localeCompare(a.date));
}

const fetchYahooGold   = (range: string) => fetchYahooTicker("GC=F", range);
const fetchYahooSilver = (range: string) => fetchYahooTicker("SI=F", range);

// findYearAgo / yoyPair live in _shared/yoyMath.ts (Vitest-importable; this
// file's module-scope Deno.env.get(...)! calls aren't).

async function fetchFredAnnual(seriesId: string): Promise<{ year: number; value: number }[]> {
  const url = `${FRED}?series_id=${seriesId}&api_key=${apiKey}&frequency=a&aggregation_method=avg&sort_order=asc&file_type=json&limit=200`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`FRED ${seriesId} annual: HTTP ${res.status}`);
  const j = await res.json();
  return (j.observations as { date: string; value: string }[])
    .filter((o) => o.value !== "." && o.value !== "")
    .map((o) => ({ year: parseInt(o.date.slice(0, 4)), value: parseFloat(o.value) }))
    .filter((o) => !isNaN(o.value));
}

const FISCAL_DATA = "https://api.fiscaldata.treasury.gov/services/api/fiscal_service";

// MTS Table 9 ("Summary of Receipts by Source and Outlays by Function"),
// classification_desc = "Net Interest" (budget-function net interest,
// line_code_nbr 320) — NOT FRED's FYOINT, which runs materially higher
// (a different, broader NIPA-adjacent concept; see
// docs/specs/debt-metrics-integrity-decisions.md Phase 0). Returns monthly
// rows, most recent first.
async function fetchMtsNetInterestMonthly(limit: number): Promise<{ date: string; value: number }[]> {
  const url = `${FISCAL_DATA}/v1/accounting/mts/mts_table_9?filter=line_code_nbr:eq:320&sort=-record_date&page[size]=${limit}&fields=record_date,current_month_rcpt_outly_amt`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`MTS table 9 net interest: HTTP ${res.status}`);
  const j = await res.json();
  return (j.data as { record_date: string; current_month_rcpt_outly_amt: string }[])
    .map((r) => ({ date: r.record_date, value: parseFloat(r.current_month_rcpt_outly_amt) }))
    .filter((r) => !isNaN(r.value));
}

// Daily debt held by the public, most recent first — more precise than
// FRED's quarterly FYGFDPUN for a trailing-12-month average (see Phase 0
// decisions log).
async function fetchDebtHeldPublicDaily(limit: number): Promise<{ date: string; value: number }[]> {
  const url = `${FISCAL_DATA}/v2/accounting/od/debt_to_penny?sort=-record_date&page[size]=${limit}&fields=record_date,debt_held_public_amt`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`debt_to_penny: HTTP ${res.status}`);
  const j = await res.json();
  return (j.data as { record_date: string; debt_held_public_amt: string }[])
    .map((r) => ({ date: r.record_date, value: parseFloat(r.debt_held_public_amt) }))
    .filter((r) => !isNaN(r.value));
}

// GDP & Inflation Regime Metrics spec, G1/I1 "Level — Hi vs. Low" — z-score
// of the current YoY reading against a FIXED calendar reference window
// (2015-01 through 2019-12, pre-COVID), not a rolling N-periods-back
// window. A rolling window computed today still contains the 2020 COVID
// GDP prints (-28.0%/+34.9% QoQ swings folding into GDP's own YoY series)
// and will keep doing so until ~2030 — silently distorting "how far
// above/below normal is growth right now" for years. Fixing the window
// avoids that entirely; see the dead-band-recalibration spec. One extra
// year of lookback (2014) is fetched so the window's own YoY series can
// date-match against a year-ago value via the existing findYearAgo, same
// gap-safe pattern used by gdp_2q_avg/cpi_3m_avg.
const ZSCORE_WINDOW_START = "2015-01-01";
const ZSCORE_WINDOW_END = "2019-12-31";
async function computeFixedWindowZScore(
  seriesId: string, currentYoy: number
): Promise<{ zscore: number; window_mean: number; window_min: number; window_max: number } | null> {
  const url = `${FRED}?series_id=${seriesId}&api_key=${apiKey}&sort_order=asc&observation_start=2014-01-01&observation_end=${ZSCORE_WINDOW_END}&file_type=json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`FRED ${seriesId} fixed-window: HTTP ${res.status}`);
  const j = await res.json();
  const obs = (j.observations as { date: string; value: string }[])
    .filter((o) => o.value !== "." && o.value !== "")
    .map((o) => ({ date: o.date, value: parseFloat(o.value) }))
    .filter((o) => !isNaN(o.value));
  const yoySeries: number[] = [];
  for (const o of obs) {
    if (o.date < ZSCORE_WINDOW_START) continue;
    const ya = findYearAgo(obs, o.date);
    if (ya) yoySeries.push((o.value / ya.value - 1) * 100);
  }
  if (yoySeries.length === 0) return null;
  const mean = yoySeries.reduce((a, b) => a + b, 0) / yoySeries.length;
  const variance = yoySeries.reduce((s, v) => s + (v - mean) ** 2, 0) / yoySeries.length;
  const stdev = Math.sqrt(variance) || 1;
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return {
    zscore: r2((currentYoy - mean) / stdev),
    window_mean: r2(mean),
    window_min: r2(Math.min(...yoySeries)),
    window_max: r2(Math.max(...yoySeries)),
  };
}

// "accommodative" / "neutral" / "restrictive" are Phase 3b's stance family
// (Real Fed Funds Rate) — a genuinely different semantic axis from the
// healthy/watch/danger risk scale, not a relabeling of it. See
// macro_indicators_status_check (widened in the Phase 3 migration) and
// app/macro/page.jsx's StatusBadge, which renders any status it doesn't
// recognize with neutral styling — exactly the "use neutral styling" the
// spec asks for, with no frontend change required.
type Status = "healthy" | "watch" | "danger" | "unknown" | "accommodative" | "neutral" | "restrictive" | "stale";
type StatusFn = (v: number) => Status;

// Live-site fix (Scott, 2026-11-20): same 35-day threshold as
// assertAuctionFeedFresh's own guard (ingest-auction-results/_shared/
// auctionFreshness.ts) -- a boolean check, not the throwing assert
// version, since this is a display-time override, not a job failure.
function staleByDataAsOf(dataAsOfDate: string, maxDays = 35): boolean {
  const ageDays = Math.floor((Date.now() - new Date(dataAsOfDate + "T00:00:00Z").getTime()) / (24 * 60 * 60 * 1000));
  return ageDays > maxDays;
}

interface Indicator {
  name: string;
  layer: number;
  layer_name: string;
  description: string;
  fred_series_id: string | null;
  unit: string;
  data_source: string;
  sort_order: number;
  type:
    | "level"
    | "yoy_monthly"
    | "yoy_monthly_agg"
    | "yoy_quarterly"
    | "gdp_2q_avg"
    | "gdp_4q_avg"
    | "cpi_3m_avg"
    | "cpi_9m_avg"
    | "mom_change"
    | "mom_pct"
    | "payrolls_3m_avg"
    | "unemployment_trend"
    | "jobless_claims_trend"
    | "computed"
    | "treasurydirect"
    | "supabase_debt_cycle"
    | "debt_tax_ratio"
    | "interest_net_gdp_pct"
    | "interest_net_revenue_pct"
    | "level_minus_yoy_quarterly"
    | "level_minus_nominal_yoy_quarterly"
    | "effective_rate_minus_nominal_yoy"
    | "level_minus_yoy_monthly"
    | "walcl_pct_gdp"
    | "m2_minus_gdp"
    | "gpr_website"
    | "gold_3m_avg"
    | "silver_3m_avg"
    | "gold_price_yoy"
    | "wgc_gold_purchases_card"
    | "level_with_3m"
    | "level_with_shock"
    | "yoy_monthly_with_3m"
    | "yahoo_price_with_3m"
    | "supabase_lei"
    | "supabase_ism"
    | "supabase_ism_services"
    | "supabase_liquidity"
    | "supabase_bigcycle_xref"
    | "supabase_soma_duration"
    | "supabase_tic_official_share"
    | "supabase_convenience_yield"
    | "supabase_custody"
    | "supabase_indirect_bidder"
    | "supabase_gold_real_corr"
    | "supabase_stock_bond_corr"
    | "supabase_bid_to_cover"
    | "output_gap"
    | "annualized_3m_monthly"
    | "ratio_two_series"
    | "diff_two_series"
    | "supabase_gscpi"
    | "supabase_paradigm_xref";
  series?: string;
  series2?: string;
  zscore?: boolean;
  // supabase_paradigm_xref only: multiply the Paradigm's stored raw value
  // by this before display. 100 for genuine ratios of same-unit dollar
  // series (Corporate Profits/GDI, Trade/GDP, and -- since the Market
  // Cap/GDP fix -- valuation_proxy too, now a real dollar/dollar ratio).
  scale?: number;
  // supabase_paradigm_xref only (Market Cap/GDP refinement, Scott
  // 2026-11-20): use a percentile-of-own-history status band instead of
  // ind.statusFn's fixed thresholds. Fetches the metric's full stored
  // history from big_cycle_paradigm_raw_series to rank today's reading
  // against it -- see the case body for why this needs its own fetch
  // beyond the usual latest-2-rows read.
  usePercentileStatus?: boolean;
  statusFn: StatusFn;
}

const INDICATORS: Indicator[] = [
  // ── LAYER 1: Long-term Debt Cycle ──
  {
    name: "Total Debt / GDP",
    layer: 1, layer_name: "Long-term Debt Cycle",
    description: "Total nonfinancial debt as % of GDP — long-term debt cycle position",
    fred_series_id: null, unit: "%", data_source: "supabase", sort_order: 1,
    type: "supabase_debt_cycle",
    statusFn: v => v < 200 ? "healthy" : v < 300 ? "watch" : "danger",
  },
  {
    name: "Federal Debt / Tax Revenue",
    layer: 1, layer_name: "Long-term Debt Cycle",
    description: "Federal debt as multiple of annual tax receipts — sovereign repayment capacity",
    fred_series_id: null, unit: "ratio", data_source: "computed", sort_order: 2,
    series: "GFDEBTN", series2: "FYFR", type: "debt_tax_ratio",
    statusFn: v => v < 5 ? "healthy" : v < 8 ? "watch" : "danger",
  },
  {
    name: "Interest Expense % GDP",
    layer: 1, layer_name: "Long-term Debt Cycle",
    description: "Net interest outlays (Treasury MTS, trailing 12 months) as % of trailing-4-quarter nominal GDP — debt service burden on a cash/budget basis. NIPA basis (incl. imputed pension interest) shown in the drawer.",
    fred_series_id: null, unit: "%", data_source: "computed", sort_order: 3,
    series: "A091RC1Q027SBEA", series2: "GDP", type: "interest_net_gdp_pct",
    statusFn: v => v < 2 ? "healthy" : v < 4 ? "watch" : "danger",
  },
  {
    name: "Interest Expense % of Federal Revenue",
    layer: 1, layer_name: "Long-term Debt Cycle",
    description: "Net interest outlays (Treasury MTS, trailing 12 months) as % of trailing-12-month federal receipts (MTS) — Dalio's classic debt-service-relative-to-revenue test (\"plaque in the circulatory system\") on the net-interest basis he quotes the ~20% checkpoint against. NIPA basis (incl. imputed pension interest) shown in the drawer.",
    fred_series_id: null, unit: "%", data_source: "computed", sort_order: 8,
    series: "A091RC1Q027SBEA", series2: "FYFR", type: "interest_net_revenue_pct",
    statusFn: v => v < 10 ? "healthy" : v < 20 ? "watch" : "danger",
  },
  {
    name: "Rate vs. GDP Growth Spread",
    layer: 1, layer_name: "Long-term Debt Cycle",
    description: "10Y Treasury yield minus nominal GDP growth (r−g) — the marginal cost of new federal borrowing vs. the growth of the nominal tax base. Positive means newly issued debt compounds faster than the economy.",
    fred_series_id: null, unit: "%", data_source: "computed", sort_order: 4,
    series: "DGS10", series2: "GDP", type: "level_minus_nominal_yoy_quarterly",
    // Thresholds are a starting point, not calibrated (logged in Phase 1
    // decisions log per spec rule 6).
    statusFn: v => v < 0 ? "healthy" : v <= 1.0 ? "watch" : "danger",
  },
  {
    name: "Effective Rate vs. Nominal Growth (r_eff − g)",
    layer: 1, layer_name: "Long-term Debt Cycle",
    description: "Trailing-12-month net interest outlays (Treasury MTS) divided by average debt held by the public over the same period, minus nominal GDP growth — the actual blended cost of outstanding federal debt vs. the growth of the nominal tax base, as opposed to the marginal cost captured by the 10Y-yield-based spread above.",
    fred_series_id: null, unit: "%", data_source: "computed", sort_order: 4,
    series: "DGS10", series2: "GDP", type: "effective_rate_minus_nominal_yoy",
    statusFn: v => v < 0 ? "healthy" : v <= 1.0 ? "watch" : "danger",
  },
  {
    name: "Real Fed Funds Rate",
    layer: 1, layer_name: "Long-term Debt Cycle",
    description: "Positive = restrictive; ≤ 0 with inflation above target = policy accommodating the debt load.",
    fred_series_id: null, unit: "%", data_source: "computed", sort_order: 5,
    // FEDFUNDS is the effective (not target) fed funds rate, date-matched
    // against CPI YoY via the shared yoyPair/findYearAgo helpers (match by
    // calendar year/month, not array position) — confirmed, no change
    // needed here per Phase 3b.
    series: "FEDFUNDS", series2: "CPIAUCSL", type: "level_minus_yoy_monthly",
    // Phase 3b: stance labels, not a risk level — macro_indicators_status_check
    // widened (see migration) to allow these three alongside healthy/watch/
    // danger/unknown. app/macro/page.jsx's StatusBadge already renders any
    // unrecognized status string with neutral styling (falls through to its
    // "unknown" branch), so no frontend change was needed — confirmed by
    // reading STATUS_STYLE's fallback before deciding this needed new UI code.
    statusFn: realFedFundsStance,
  },
  {
    name: "Fed Balance Sheet % GDP",
    layer: 1, layer_name: "Long-term Debt Cycle",
    description: "Fed total assets as % of nominal GDP — QE/QT cycle position",
    fred_series_id: null, unit: "%", data_source: "computed", sort_order: 6,
    series: "WALCL", series2: "GDP", type: "walcl_pct_gdp",
    statusFn: v => v < 20 ? "healthy" : v < 35 ? "watch" : "danger",
  },
  {
    name: "M2 Growth minus Real GDP",
    layer: 1, layer_name: "Long-term Debt Cycle",
    description: "Excess money supply growth over real output — liquidity and inflation pressure",
    fred_series_id: null, unit: "%", data_source: "computed", sort_order: 7,
    series: "M2SL", series2: "GDPC1", type: "m2_minus_gdp",
    statusFn: v => v >= 0 && v <= 4 ? "healthy" : v >= -2 && v <= 8 ? "watch" : "danger",
  },
  {
    name: "Treasury Bid-to-Cover",
    layer: 1, layer_name: "Long-term Debt Cycle",
    description: "10-Year Treasury note auction bid-to-cover ratio — demand for US government debt; below 2.0 signals weakening appetite from investors",
    fred_series_id: null, unit: "ratio", data_source: "supabase", sort_order: 95,
    type: "supabase_bid_to_cover",
    statusFn: v => v >= 2.5 ? "healthy" : v >= 2.0 ? "watch" : "danger",
  },
  {
    name: "Gold Price (3M Avg)",
    layer: 1, layer_name: "Long-term Debt Cycle",
    description: "COMEX gold futures 90-day rolling average vs prior 90 days — safe-haven demand and dollar confidence signal; rising gold signals fiat distrust",
    fred_series_id: null, unit: "$/oz", data_source: "yahoo", sort_order: 96,
    type: "gold_3m_avg",
    statusFn: v => v < 2000 ? "healthy" : v < 3000 ? "watch" : "danger",
  },
  {
    // Phase 3a (rule 2.1 rename): was "CB Gold Reserves (YoY)" — the name
    // implied central-bank reserve *holdings*, but this card has only ever
    // measured the YoY change in the gold PRICE (COMEX GC=F). Actual central
    // bank purchase tonnage is the separate "Central Bank Gold Purchases"
    // card below, sourced from wgc_gold_purchases.
    name: "Gold Price (YoY)",
    layer: 1, layer_name: "Long-term Debt Cycle",
    description: "YoY % change in gold price (COMEX GC=F) — proxy for de-dollarization pressure; rising gold signals sovereign distrust of fiat",
    fred_series_id: null, unit: "% YoY", data_source: "yahoo", sort_order: 97,
    type: "gold_price_yoy",
    statusFn: v => v < 5 ? "healthy" : v < 25 ? "watch" : "danger",
  },
  {
    name: "Central Bank Gold Purchases (4Q, tonnes)",
    layer: 1, layer_name: "Long-term Debt Cycle",
    description: "Annual net central bank gold purchases (World Gold Council) — the real purchase-volume counterpart to the price-based card above; the same demand-side de-dollarization series behind Gauge 5's Reserve Confidence Risk, z-scored against its own full history.",
    fred_series_id: null, unit: "tons", data_source: "supabase", sort_order: 97,
    type: "wgc_gold_purchases_card",
    // current_value is raw tonnage (for display); the actual threshold is on
    // the z-score, set via statusOverride in the case below (one-sided: only
    // a buying SURGE is the signal this card exists to catch — below-average
    // buying isn't itself concerning under this framework). This statusFn is
    // a defensive fallback only — never reached once the case computes a
    // z-score, which it always can with 5+ years of history. Thresholds are
    // an uncalibrated starting point, logged in the Phase 3 decisions log.
    statusFn: () => "unknown",
  },
  {
    name: "Fed SOMA Long-Duration Holdings (Δ)",
    layer: 1, layer_name: "Long-term Debt Cycle",
    description: "Weekly change in Fed SOMA Treasury holdings, 5Y+ remaining maturity — a composition signal distinct from WALCL's balance-sheet size; the Fed can quietly absorb long-duration supply (an MP1→MP2 precursor) while total balance sheet size stays flat",
    fred_series_id: null, unit: "$B", data_source: "supabase", sort_order: 98,
    type: "supabase_soma_duration",
    statusFn: v => v > 5 ? "danger" : v > 1 ? "watch" : "healthy",
  },
  {
    name: "Foreign Official Share of UST Holdings (YoY Δ)",
    layer: 1, layer_name: "Long-term Debt Cycle",
    description: "12-month change in foreign central banks' share of total foreign-held US Treasuries (Treasury TIC Table 5) — distinct from Gauge 5's global FX reserve share; a declining official share means private buyers, the Fed (QE), or banks (regulatory pressure) must absorb more of the slack",
    fred_series_id: null, unit: "pts YoY", data_source: "supabase", sort_order: 99,
    type: "supabase_tic_official_share",
    statusFn: v => v <= -3 ? "danger" : v <= -1 ? "watch" : "healthy",
  },
  {
    name: "Treasury Convenience Yield (10Y)",
    layer: 1, layer_name: "Long-term Debt Cycle",
    description: "10Y SOFR swap rate minus 10Y Treasury yield — the nonpecuniary premium the world pays to hold Treasuries (Krishnamurthy & Vissing-Jorgensen 2012). Status tracks the TREND (current level minus its trailing 1-year average), not the level's sign — see the drawer for the level and 1y/3y averages. A sustained reversal of the trend would falsify the privilege-erosion thesis.",
    fred_series_id: null, unit: "bp", data_source: "supabase", sort_order: 100, series: "10",
    type: "supabase_convenience_yield",
    // Fallback only — statusOverride (level minus trailing-1y average) is
    // always set when enough history exists. Phase 3c.
    statusFn: v => v > 10 ? "healthy" : v >= -25 ? "watch" : "danger",
  },
  {
    name: "Foreign Official Custody Holdings",
    layer: 1, layer_name: "Long-term Debt Cycle",
    description: "Marketable Treasuries held in custody at the NY Fed for foreign official and international accounts — weekly, ~1-day lag, a leading indicator for the Foreign Official Share of UST Holdings card (which runs on TIC data, ~2-month lag). Custody holdings will not tie to that card's level — it covers only FRBNY-held securities, not the whole foreign official universe. Track the trend, not the level. A sustained rise would indicate central banks re-engaging with Treasuries via this channel.",
    fred_series_id: "WMTSECL1", unit: "$B", data_source: "fred", sort_order: 103,
    type: "supabase_custody",
    statusFn: v => v > 50 ? "healthy" : v >= -50 ? "watch" : "danger",
  },
  {
    name: "Indirect Bidder Share (10Y/30Y)",
    layer: 1, layer_name: "Long-term Debt Cycle",
    description: "Trailing 6-auction average share of accepted bids from indirect bidders — the standard proxy for foreign official and central-bank auction demand — on 10Y and 30Y Treasury auctions (per-term average, then equal-weighted mean of the two). Status is a z-score against this metric's own full history (uncalibrated starting point — see docs/specs/debt-metrics-integrity-decisions.md v2 Phase 1), not a fixed level: the typical range has structurally risen since the mid-2010s, so a fixed threshold calibrated to an older regime can't tell \"low for today\" apart from \"always low.\"",
    fred_series_id: null, unit: "%", data_source: "treasurydirect", sort_order: 104,
    type: "supabase_indirect_bidder",
    // Fallback only — statusOverride (the full-history z-score) is always
    // set when enough history exists. v2 Phase 1.
    statusFn: () => "unknown",
  },
  {
    name: "Gold / Real Yield Correlation (90d)",
    layer: 1, layer_name: "Long-term Debt Cycle",
    description: "Rolling 90-day correlation of daily changes in the gold price and the 10Y TIPS real yield. Normally strongly negative — the real yield is gold's opportunity cost. A sustained flip toward positive means gold has stopped trading as a rate-sensitive asset and started trading as a substitute for the long bond — the cleanest single discriminator between cyclically high yields and a reserve-asset regime change. A return to sustained negative correlation would falsify a regime-change reading.",
    fred_series_id: null, unit: "corr", data_source: "supabase", sort_order: 105,
    type: "supabase_gold_real_corr",
    statusFn: v => v < -0.3 ? "healthy" : v <= 0.2 ? "watch" : "danger",
  },
  {
    name: "Silver Price",
    layer: 3, layer_name: "Business Cycle",
    description: "COMEX silver futures (SI=F) 90-day rolling average. Industrial and monetary metal; tracks AI/energy infrastructure demand alongside gold. Bridgewater cites silver as part of the AI-era resource grab.",
    fred_series_id: null, unit: "$/oz", data_source: "yahoo", sort_order: 91,
    type: "silver_3m_avg",
    statusFn: v => v < 25 ? "healthy" : v < 40 ? "watch" : "danger",
  },
  {
    name: "Uranium Price",
    layer: 3, layer_name: "Business Cycle",
    description: "World Bank uranium spot price (PURANUSDM, $/lb, monthly). Nuclear fuel demand signal; rising uranium reflects energy security buildout and AI data center power demand.",
    fred_series_id: "PURANUSDM", unit: "$/lb", data_source: "fred", sort_order: 92,
    series: "PURANUSDM", type: "level_with_3m",
    statusFn: v => v < 60 ? "healthy" : v < 100 ? "watch" : "danger",
  },
  // ── LAYER 2: Short-Term Debt Cycle ──
  {
    name: "30Y Treasury Yield",
    layer: 2, layer_name: "Short-Term Debt Cycle",
    description: "30-year US Treasury yield — long-duration benchmark. Rising yield = tighter financial conditions, higher debt cost; falling = easing.",
    fred_series_id: null, unit: "%", data_source: "yahoo", sort_order: 7,
    series: "^TYX", type: "yahoo_price_with_3m", zscore: true,
    statusFn: v => v > 5 ? "danger" : v > 4 ? "watch" : "healthy",
  },
  {
    name: "2yr/10yr Yield Spread",
    layer: 2, layer_name: "Short-Term Debt Cycle",
    description: "10Y minus 2Y Treasury yield — inversion signals recession 12–18 months forward",
    fred_series_id: "T10Y2Y", unit: "%", data_source: "fred", sort_order: 8,
    series: "T10Y2Y", type: "level",
    statusFn: v => v > 0.5 ? "healthy" : v >= 0 ? "watch" : "danger",
  },
  {
    name: "3mo/10yr Yield Spread",
    layer: 2, layer_name: "Short-Term Debt Cycle",
    description: "10Y minus 3M Treasury yield — Dalio's preferred recession signal, fewer false positives",
    fred_series_id: "T10Y3M", unit: "%", data_source: "fred", sort_order: 9,
    series: "T10Y3M", type: "level",
    statusFn: v => v > 1 ? "healthy" : v >= 0 ? "watch" : "danger",
  },
  {
    name: "Sr Loan Officer Survey",
    layer: 2, layer_name: "Short-Term Debt Cycle",
    description: "Net % of banks tightening C&I lending standards — leads recession 6–12 months (quarterly)",
    fred_series_id: "DRTSCILM", unit: "%", data_source: "fred", sort_order: 10,
    series: "DRTSCILM", type: "level",
    statusFn: v => v < 15 ? "healthy" : v < 35 ? "watch" : "danger",
  },
  {
    name: "HY Credit Spread (OAS)",
    layer: 2, layer_name: "Short-Term Debt Cycle",
    description: "High yield option-adjusted spread — widening signals credit stress and risk-off",
    fred_series_id: "BAMLH0A0HYM2", unit: "%", data_source: "fred", sort_order: 11,
    series: "BAMLH0A0HYM2", type: "level",
    statusFn: v => v < 4 ? "healthy" : v < 6 ? "watch" : "danger",
  },
  {
    name: "IG Credit Spread (OAS)",
    layer: 2, layer_name: "Short-Term Debt Cycle",
    description: "Investment grade option-adjusted spread — reliable financial system stress gauge",
    fred_series_id: "BAMLC0A0CM", unit: "%", data_source: "fred", sort_order: 12,
    series: "BAMLC0A0CM", type: "level",
    statusFn: v => v < 1.2 ? "healthy" : v < 2 ? "watch" : "danger",
  },
  {
    name: "C&I Loan Growth (YoY)",
    layer: 2, layer_name: "Short-Term Debt Cycle",
    description: "Commercial & industrial loan growth — contraction precedes recession",
    fred_series_id: "BUSLOANS", unit: "%", data_source: "fred", sort_order: 13,
    series: "BUSLOANS", type: "yoy_monthly_agg",
    statusFn: v => v > 5 ? "healthy" : v >= 0 ? "watch" : "danger",
  },
  {
    name: "Consumer Debt Service Ratio",
    layer: 2, layer_name: "Short-Term Debt Cycle",
    description: "Household debt payments as % of disposable income (quarterly)",
    fred_series_id: "TDSP", unit: "%", data_source: "fred", sort_order: 14,
    series: "TDSP", type: "level",
    statusFn: v => v < 10 ? "healthy" : v < 12 ? "watch" : "danger",
  },
  {
    name: "Credit Card Delinquency Rate",
    layer: 2, layer_name: "Short-Term Debt Cycle",
    description: "Delinquency rate on credit card loans, all commercial banks (quarterly) — consumer-side credit stress, distinct from the bank/corporate-facing signals above",
    fred_series_id: "DRCCLACBS", unit: "%", data_source: "fred", sort_order: 16,
    series: "DRCCLACBS", type: "level",
    // Full history: ~1.5% (2021 pandemic-stimulus low) to 6.8% (2009 GFC peak); pre-2008 normal was ~3.5-4.5%
    statusFn: v => v < 3.5 ? "healthy" : v < 5 ? "watch" : "danger",
  },
  {
    name: "Student Loan Delinquency Rate",
    layer: 2, layer_name: "Short-Term Debt Cycle",
    description: "90+ day delinquency rate on student loans (NY Fed Household Debt Report) — cross-referenced from the Big Cycle dashboard's manually-tracked figure rather than re-entered here",
    fred_series_id: null, unit: "%", data_source: "supabase", sort_order: 17,
    type: "supabase_bigcycle_xref",
    statusFn: v => v < 6 ? "healthy" : v < 9 ? "watch" : "danger",
  },
  {
    name: "Stock/Bond Correlation (90d)",
    layer: 2, layer_name: "Short-Term Debt Cycle",
    description: "Rolling 90-day correlation of daily returns between SPY and TLT — the one instrument on this dashboard that connects the macro panel to the portfolio directly. Negative = Treasuries hedge equities, the standard diversification assumption holds. A sustained flip positive means you're in an inflation/fiscal-dominated regime and any allocation model assuming negative correlation understates portfolio risk. A return to sustained negative correlation would falsify that reading.",
    fred_series_id: null, unit: "corr", data_source: "supabase", sort_order: 50,
    type: "supabase_stock_bond_corr",
    statusFn: v => v < -0.2 ? "healthy" : v <= 0.2 ? "watch" : "danger",
  },
  {
    name: "Conference Board LEI",
    layer: 2, layer_name: "Short-Term Debt Cycle",
    description: "Leading Economic Index MoM % change — 3 consecutive declines signal recession",
    fred_series_id: null, unit: "%", data_source: "supabase", sort_order: 15,
    type: "supabase_lei",
    statusFn: v => v > 0 ? "healthy" : v >= -0.3 ? "watch" : "danger",
  },
  // ── LAYER 3: Business Cycle ──
  {
    name: "ISM Manufacturing PMI", layer: 3, layer_name: "Business Cycle",
    description: "Institute for Supply Management Manufacturing PMI — above 50 signals expansion, below 50 contraction; classic leading indicator of industrial activity",
    fred_series_id: null, unit: "index", data_source: "ism_scrape", sort_order: 155,
    type: "supabase_ism",
    statusFn: v => v >= 50 ? "healthy" : v >= 45 ? "watch" : "danger",
  },
  {
    name: "ISM Services PMI", layer: 3, layer_name: "Business Cycle",
    description: "Institute for Supply Management Services PMI — above 50 signals expansion, below 50 contraction; services-side counterpart to ISM Manufacturing PMI, ~80% of the economy by output.",
    fred_series_id: null, unit: "index", data_source: "ism_scrape", sort_order: 156,
    type: "supabase_ism_services",
    statusFn: v => v >= 50 ? "healthy" : v >= 45 ? "watch" : "danger",
  },
  {
    name: "Output Gap", layer: 3, layer_name: "Business Cycle",
    description: "Real GDP minus CBO potential GDP, as % of potential — the 'above/below trend' growth-level signal the Investment Clock framework uses to define its growth axis, distinct from the momentum-based growth signals (LEI, yield curve, loan officer survey) elsewhere on this dashboard",
    fred_series_id: null, unit: "%", data_source: "computed", sort_order: 301,
    series: "GDPC1", series2: "GDPPOT", type: "output_gap",
    // Symmetric: a large gap in EITHER direction is concerning — overheating
    // (inflation risk) or deep slack (recession), not just "negative = safe"
    statusFn: v => Math.abs(v) > 2.5 ? "danger" : Math.abs(v) > 1 ? "watch" : "healthy",
  },
  {
    name: "US Total Liquidity Composite", layer: 3, layer_name: "Business Cycle",
    description: "YoY momentum of Fed net liquidity (balance sheet − TGA − RRP) and private liquidity (repo, commercial paper, M2) — public-data approximation of the Michael Howell / GL Indexes global liquidity framework",
    fred_series_id: null, unit: "%", data_source: "supabase", sort_order: 300,
    type: "supabase_liquidity",
    statusFn: v => v > 0 ? "healthy" : v > -3 ? "watch" : "danger",
  },
  {
    name: "Real GDP Growth", layer: 3, layer_name: "Business Cycle",
    description: "Real GDP YoY — expansion vs contraction",
    fred_series_id: "GDPC1", unit: "%", data_source: "fred", sort_order: 16,
    series: "GDPC1", type: "yoy_quarterly",
    statusFn: v => v >= 2 ? "healthy" : v >= 0 ? "watch" : "danger",
  },
  {
    name: "GDP Growth (2Q Avg)", layer: 3, layer_name: "Business Cycle",
    description: "2-quarter trailing average of real GDP YoY growth — the fast line in a fast/slow moving-average crossover for regime detection (paired with GDP Growth (4Q Avg) as the slow line). A single prior-quarter comparison whipsawed too readily on ordinary GDP noise (inventory/trade one-offs); averaging the two most recent quarters damps that without reintroducing the staleness of a multi-year average.",
    fred_series_id: "GDPC1", unit: "%", data_source: "fred", sort_order: 165,
    series: "GDPC1", type: "gdp_2q_avg",
    statusFn: v => v >= 2 ? "healthy" : v >= 0 ? "watch" : "danger",
  },
  {
    name: "GDP Growth (4Q Avg)", layer: 3, layer_name: "Business Cycle",
    description: "4-quarter trailing average of real GDP YoY growth — the slow line in the fast/slow crossover (paired with GDP Growth (2Q Avg)). A regime flip only fires when the 2-quarter line crosses this 4-quarter line, requiring a real, sustained shift rather than one noisy print.",
    fred_series_id: "GDPC1", unit: "%", data_source: "fred", sort_order: 166,
    series: "GDPC1", type: "gdp_4q_avg",
    statusFn: v => v >= 2 ? "healthy" : v >= 0 ? "watch" : "danger",
  },
  {
    name: "Unemployment Rate", layer: 3, layer_name: "Business Cycle",
    description: "Headline unemployment — labor market health",
    fred_series_id: "UNRATE", unit: "%", data_source: "fred", sort_order: 17,
    series: "UNRATE", type: "level",
    statusFn: v => v < 5 ? "healthy" : v < 7 ? "watch" : "danger",
  },
  {
    name: "Unemployment Rate Trend", layer: 3, layer_name: "Business Cycle",
    description: "Current unemployment rate minus its own 6-month trailing average — a rising deviation means the labor market is deteriorating relative to its recent trend, a leading growth-axis signal credit and GDP data only confirm months later.",
    fred_series_id: "UNRATE", unit: "pp", data_source: "fred", sort_order: 175,
    series: "UNRATE", type: "unemployment_trend",
    statusFn: v => v < 0 ? "healthy" : v <= 0.1 ? "watch" : "danger",
  },
  {
    name: "Payrolls (3M Avg)", layer: 3, layer_name: "Business Cycle",
    description: "3-month trailing average of monthly nonfarm payroll change — smooths the single-month print used by \"Nonfarm Payrolls (MoM)\" so one noisy report (or a batch of downward revisions) doesn't dominate the growth-axis read.",
    fred_series_id: "PAYEMS", unit: "K", data_source: "fred", sort_order: 176,
    series: "PAYEMS", type: "payrolls_3m_avg",
    statusFn: v => v > 100 ? "healthy" : v >= 0 ? "watch" : "danger",
  },
  {
    name: "Initial Jobless Claims Trend", layer: 3, layer_name: "Business Cycle",
    description: "% change in the 4-week average of initial unemployment claims vs. the prior 4-week average — the fastest-moving labor series available (weekly, ~1-week lag), substituting for an ISM employment sub-index that isn't published for free scraping.",
    fred_series_id: "ICSA", unit: "%", data_source: "fred", sort_order: 177,
    series: "ICSA", type: "jobless_claims_trend",
    statusFn: v => v < 0 ? "healthy" : v <= 5 ? "watch" : "danger",
  },
  {
    name: "CPI (YoY)", layer: 3, layer_name: "Business Cycle",
    description: "Headline consumer inflation — price stability",
    fred_series_id: "CPIAUCSL", unit: "%", data_source: "fred", sort_order: 18,
    series: "CPIAUCSL", type: "yoy_monthly_with_3m",
    statusFn: v => v >= 1 && v <= 3 ? "healthy" : v <= 5 ? "watch" : "danger",
  },
  {
    name: "Core CPI (YoY)", layer: 3, layer_name: "Business Cycle",
    description: "CPI ex-food and energy — persistent inflation signal",
    fred_series_id: "CPILFESL", unit: "%", data_source: "fred", sort_order: 19,
    series: "CPILFESL", type: "yoy_monthly",
    statusFn: v => v >= 1 && v <= 3 ? "healthy" : v <= 4.5 ? "watch" : "danger",
  },
  {
    name: "Nonfarm Payrolls (MoM)", layer: 3, layer_name: "Business Cycle",
    description: "Monthly job creation — labor market momentum",
    fred_series_id: "PAYEMS", unit: "K", data_source: "fred", sort_order: 20,
    series: "PAYEMS", type: "mom_change",
    statusFn: v => v > 150 ? "healthy" : v > 0 ? "watch" : "danger",
  },
  {
    name: "Personal Savings Rate", layer: 3, layer_name: "Business Cycle",
    description: "Savings as % of disposable income — consumer buffer",
    fred_series_id: "PSAVERT", unit: "%", data_source: "fred", sort_order: 21,
    series: "PSAVERT", type: "level",
    statusFn: v => v >= 5 ? "healthy" : v >= 3 ? "watch" : "danger",
  },
  {
    name: "Industrial Production (YoY)", layer: 3, layer_name: "Business Cycle",
    description: "Factory output growth — real economy demand signal",
    fred_series_id: "INDPRO", unit: "%", data_source: "fred", sort_order: 23,
    series: "INDPRO", type: "yoy_monthly",
    statusFn: v => v >= 1 ? "healthy" : v >= -1 ? "watch" : "danger",
  },
  // PPIFIS-becomes-display-series decision (growth-inflation-indicator-gaps-
  // decisions.md): this row is BYTE-FOR-BYTE UNCHANGED on purpose -- it is
  // the composite's actual numeric input (the near-term composite, Core
  // simulatorKeys.js lookup, and the war-game's ppi_yoy baseline all read
  // THIS row by this exact name). Hidden from the Macro page's visible grid
  // now (app/macro/page.jsx) since "PPI Final Demand (SA)" below is what
  // renders as the user-facing "PPI (YoY)" tile instead -- do not repoint
  // this row's fred_series_id/series, and do not rename it.
  {
    name: "PPI (YoY)", layer: 3, layer_name: "Business Cycle",
    description: "Producer price inflation — upstream inflation pipeline",
    fred_series_id: "PPIACO", unit: "%", data_source: "fred", sort_order: 24,
    series: "PPIACO", type: "yoy_monthly_with_3m",
    statusFn: v => v >= 0 && v <= 3 ? "healthy" : v <= 6 ? "watch" : "danger",
  },
  // PPI series investigation, Step 1 (docs/specs/growth-inflation-indicator-
  // gaps-decisions.md). Two additive rows, parallel to "PPI (YoY)" above,
  // which stays byte-for-byte UNTOUCHED (still PPIACO, still the row every
  // composite/threshold/the war-game baseline reads by that exact name --
  // see the "PPIFIS becomes the DISPLAY series only" decision, logged in
  // the same decisions file: the Macro page's headline tile now reads
  // "PPI Final Demand (SA)" below under the user-facing label "PPI (YoY)",
  // but nothing anywhere else was repointed to this row).
  {
    name: "PPI Final Demand (SA)", layer: 3, layer_name: "Business Cycle",
    description: "Producer price inflation — real headline Final Demand aggregate (FRED PPIFIS, SA). Displayed as the Macro page's headline \"PPI (YoY)\" tile; NOT read by the near-term composite, any threshold, or the war-game baseline -- those all still read the separate \"PPI (YoY)\" row above (PPIACO), unchanged.",
    fred_series_id: "PPIFIS", unit: "%", data_source: "fred", sort_order: 406,
    series: "PPIFIS", type: "yoy_monthly_with_3m",
    // Step 2's percentile-matched recalibration (growth-inflation-indicator-
    // gaps-decisions.md): old statusFn bands (0/3/6) mapped to their own
    // percentile within PPIACO's 2010-2026 history, then matched to the
    // same percentile of PPIFIS-spliced's history over the identical
    // window -- 0->1.67, 3->2.69, 6->3.44.
    statusFn: v => v >= 1.67 && v <= 2.69 ? "healthy" : v <= 3.44 ? "watch" : "danger",
  },
  {
    name: "PPI All Commodities (legacy)", layer: 3, layer_name: "Business Cycle",
    description: "Producer price inflation — all-commodities index (FRED PPIACO, NSA); same series/scale as the original \"PPI (YoY)\" row, displayed as its own tile now that the headline tile above shows PPI Final Demand instead. Original (not recalibrated) thresholds -- same series, no scale change.",
    fred_series_id: "PPIACO", unit: "%", data_source: "fred", sort_order: 407,
    series: "PPIACO", type: "yoy_monthly_with_3m",
    statusFn: v => v >= 0 && v <= 3 ? "healthy" : v <= 6 ? "watch" : "danger",
  },
  {
    name: "Financial Conditions Index", layer: 3, layer_name: "Business Cycle",
    description: "Chicago Fed NFCI — overall financial tightness (negative = loose)",
    fred_series_id: "NFCI", unit: "z-score", data_source: "fred", sort_order: 25,
    series: "NFCI", type: "level",
    statusFn: v => v < 0 ? "healthy" : v < 0.5 ? "watch" : "danger",
  },
  {
    name: "Retail Sales (YoY)", layer: 3, layer_name: "Business Cycle",
    description: "Consumer spending growth — demand-side activity",
    fred_series_id: "RSAFS", unit: "%", data_source: "fred", sort_order: 26,
    series: "RSAFS", type: "yoy_monthly",
    statusFn: v => v >= 2 ? "healthy" : v >= 0 ? "watch" : "danger",
  },
  {
    name: "Capacity Utilization", layer: 3, layer_name: "Business Cycle",
    description: "Industrial capacity use — slack vs constraint signal",
    fred_series_id: "TCU", unit: "%", data_source: "fred", sort_order: 27,
    series: "TCU", type: "level",
    statusFn: v => v >= 76 && v <= 82 ? "healthy" : v >= 72 ? "watch" : "danger",
  },
  {
    name: "10Y Breakeven Inflation", layer: 3, layer_name: "Business Cycle",
    description: "TIPS-implied 10-year inflation expectation — market pricing",
    fred_series_id: "T10YIE", unit: "%", data_source: "fred", sort_order: 28,
    series: "T10YIE", type: "level",
    statusFn: v => v >= 1.5 && v <= 2.5 ? "healthy" : v <= 3.5 ? "watch" : "danger",
  },
  {
    name: "CPI Growth (3M Avg)", layer: 3, layer_name: "Business Cycle",
    description: "3-month trailing average of CPI YoY inflation — the fast line in a fast/slow moving-average crossover for regime detection (paired with CPI Growth (9M Avg) as the slow line). Was a 3-year average, but that stayed contaminated by the 2021-22 inflation spike for years after CPI normalized.",
    fred_series_id: "CPIAUCSL", unit: "%", data_source: "fred", sort_order: 285,
    series: "CPIAUCSL", type: "cpi_3m_avg",
    statusFn: v => v >= 1 && v <= 2.5 ? "healthy" : v <= 4 ? "watch" : "danger",
  },
  {
    name: "CPI Growth (9M Avg)", layer: 3, layer_name: "Business Cycle",
    description: "9-month trailing average of CPI YoY inflation — the slow line in the fast/slow crossover (paired with CPI Growth (3M Avg)). A regime flip only fires when the 3-month line crosses this 9-month line, requiring inflation's trend to genuinely shift and persist, not just one hot or cool print.",
    fred_series_id: "CPIAUCSL", unit: "%", data_source: "fred", sort_order: 286,
    series: "CPIAUCSL", type: "cpi_9m_avg",
    statusFn: v => v >= 1 && v <= 2.5 ? "healthy" : v <= 4 ? "watch" : "danger",
  },
  {
    name: "Core CPI Growth (3M Avg)", layer: 3, layer_name: "Business Cycle",
    description: "3-month trailing average of Core CPI (ex food/energy) YoY inflation — the fast line in a fast/slow crossover for the GDP & Inflation Regime Metrics spec's I2 \"Rate of Change\" read. Uses core, not headline, so a food/energy supply shock doesn't register as an accelerating/decelerating trend shift — that's a separate, deliberately headline-based question (see I3 direction-of-change).",
    fred_series_id: "CPILFESL", unit: "%", data_source: "fred", sort_order: 287,
    series: "CPILFESL", type: "cpi_3m_avg",
    statusFn: v => v >= 1 && v <= 2.5 ? "healthy" : v <= 4 ? "watch" : "danger",
  },
  {
    name: "Core CPI Growth (9M Avg)", layer: 3, layer_name: "Business Cycle",
    description: "9-month trailing average of Core CPI YoY inflation — the slow line paired with Core CPI Growth (3M Avg) for the I2 Rate of Change read.",
    fred_series_id: "CPILFESL", unit: "%", data_source: "fred", sort_order: 288,
    series: "CPILFESL", type: "cpi_9m_avg",
    statusFn: v => v >= 1 && v <= 2.5 ? "healthy" : v <= 4 ? "watch" : "danger",
  },
  // ── LAYER 4: Tail Risk ──
  {
    name: "VIX", layer: 4, layer_name: "Tail Risk",
    description: "CBOE equity volatility — fear gauge",
    fred_series_id: "VIXCLS", unit: "index", data_source: "fred", sort_order: 29,
    series: "VIXCLS", type: "level_with_3m",
    statusFn: v => v < 20 ? "healthy" : v < 35 ? "watch" : "danger",
  },
  {
    name: "MOVE Index", layer: 4, layer_name: "Tail Risk",
    description: "ICE BofA MOVE Index — bond-market volatility, the rates equivalent of VIX. Used alongside VIX as a regime-confidence cross-check on the Forward Signal, not a standalone growth/inflation vote — rising vol (either) in a growth-down quadrant confirms the regime call; rising vol in a growth-up quadrant contradicts it.",
    fred_series_id: null, unit: "index", data_source: "yahoo", sort_order: 30,
    series: "^MOVE", type: "yahoo_price_with_3m",
    statusFn: v => v < 90 ? "healthy" : v < 130 ? "watch" : "danger",
  },
  {
    name: "Consumer Sentiment", layer: 4, layer_name: "Tail Risk",
    description: "University of Michigan confidence — behavioral leading indicator",
    fred_series_id: "UMCSENT", unit: "index", data_source: "fred", sort_order: 30,
    series: "UMCSENT", type: "level",
    statusFn: v => v >= 70 ? "healthy" : v >= 55 ? "watch" : "danger",
  },
  {
    name: "Housing Starts", layer: 4, layer_name: "Tail Risk",
    description: "New residential construction — credit cycle and wealth effect signal",
    fred_series_id: "HOUST", unit: "K", data_source: "fred", sort_order: 31,
    series: "HOUST", type: "level",
    statusFn: v => v >= 1200 ? "healthy" : v >= 800 ? "watch" : "danger",
  },
  {
    name: "M2 Growth (YoY)", layer: 4, layer_name: "Tail Risk",
    description: "Broad money supply growth — monetary stimulus and tightening signal",
    fred_series_id: "M2SL", unit: "%", data_source: "fred", sort_order: 32,
    series: "M2SL", type: "yoy_monthly",
    statusFn: v => v >= 3 && v <= 8 ? "healthy" : v >= -2 ? "watch" : "danger",
  },
  {
    name: "30Y Mortgage Rate", layer: 4, layer_name: "Tail Risk",
    description: "30-year fixed rate — housing affordability and credit transmission",
    fred_series_id: "MORTGAGE30US", unit: "%", data_source: "fred", sort_order: 33,
    series: "MORTGAGE30US", type: "level",
    statusFn: v => v < 6 ? "healthy" : v < 8 ? "watch" : "danger",
  },
  {
    name: "Real Disposable Income (YoY)", layer: 4, layer_name: "Tail Risk",
    description: "Inflation-adjusted household income growth — purchasing power trend",
    fred_series_id: "DSPIC96", unit: "%", data_source: "fred", sort_order: 34,
    series: "DSPIC96", type: "yoy_monthly",
    statusFn: v => v >= 2 ? "healthy" : v >= 0 ? "watch" : "danger",
  },
  {
    name: "10Y Treasury Yield", layer: 4, layer_name: "Tail Risk",
    description: "10-year nominal Treasury yield — risk-free rate and valuation anchor",
    fred_series_id: "DGS10", unit: "%", data_source: "fred", sort_order: 35,
    series: "DGS10", type: "level",
    statusFn: v => v >= 2 && v <= 4.5 ? "healthy" : v <= 6 ? "watch" : "danger",
  },
  {
    name: "Geopolitical Risk Index", layer: 4, layer_name: "Tail Risk",
    description: "Caldara-Iacoviello GPR index (monthly) — text-mined war/conflict/terrorism risk from global news; baseline ≈ 100",
    fred_series_id: null, unit: "index", data_source: "gpr_website", sort_order: 36,
    type: "gpr_website",
    statusFn: v => v < 100 ? "healthy" : v < 200 ? "watch" : "danger",
  },
  // ── LAYER 3 additions: Oil, Energy, Copper ──
  {
    name: "WTI Crude Oil", layer: 3, layer_name: "Business Cycle",
    description: "West Texas Intermediate spot price — energy cost signal; >20% spike in 30 days is a regime trigger. Carries a short-window (~3-week) momentum term and a realized-volatility shock flag alongside the 3-month trend, since a 3-month average structurally lags a shock that's only weeks old (e.g. a Strait of Hormuz-style supply event).",
    fred_series_id: "DCOILWTICO", unit: "$/bbl", data_source: "fred", sort_order: 290,
    series: "DCOILWTICO", type: "level_with_shock",
    statusFn: v => v < 70 ? "healthy" : v < 90 ? "watch" : "danger",
  },
  {
    name: "Gasoline Retail Price", layer: 3, layer_name: "Business Cycle",
    description: "U.S. weekly regular gasoline ($/gal) — direct consumer transmission of crude price moves",
    fred_series_id: "GASREGCOVW", unit: "$/gal", data_source: "fred", sort_order: 293,
    series: "GASREGCOVW", type: "level",
    statusFn: v => v < 3.0 ? "healthy" : v < 4.5 ? "watch" : "danger",
  },
  {
    name: "Copper Price", layer: 3, layer_name: "Business Cycle",
    description: "Global copper price (USD/metric ton, monthly) — Dr. Copper: leading indicator of industrial demand and global growth",
    fred_series_id: "PCOPPUSDM", unit: "$/mt", data_source: "fred", sort_order: 294,
    series: "PCOPPUSDM", type: "level_with_3m",
    statusFn: v => v > 9000 ? "healthy" : v > 7000 ? "watch" : "danger",
  },
  {
    name: "DXY", layer: 3, layer_name: "Business Cycle",
    description: "US Dollar Index (ICE) — strong dollar is headwind for EM, gold, and commodities (37% of BW Modified)",
    fred_series_id: null, unit: "index", data_source: "yahoo", sort_order: 295,
    series: "DX-Y.NYB", type: "yahoo_price_with_3m", zscore: true,
    statusFn: v => v > 104 ? "danger" : v > 100 ? "watch" : "healthy",
  },
  {
    name: "DBC Commodity Index",
    layer: 3, layer_name: "Business Cycle",
    description: "Invesco DB Commodity Index ETF — broad basket of 14 commodities (energy, metals, agriculture). Proxy for the TR/CC CRB Index. Rising DBC = inflationary commodity pressure.",
    fred_series_id: null, unit: "$/shr", data_source: "yahoo", sort_order: 296,
    series: "DBC", type: "yahoo_price_with_3m", zscore: true,
    statusFn: v => v > 21 ? "healthy" : v > 16 ? "watch" : "danger",
  },
  // ── Medium-Term Forward Signal panel additions (forward-signal two-horizon spec) ──
  {
    name: "Building Permits",
    layer: 3, layer_name: "Business Cycle",
    description: "New private housing units authorized by building permits (thousands, SAAR) — one of the most historically reliable 6-18 month leading indicators for growth. Carries a 3-month trend since the Medium-Term Forward Signal votes on momentum, not the raw level.",
    fred_series_id: "PERMIT", unit: "K", data_source: "fred", sort_order: 302,
    series: "PERMIT", type: "level_with_3m",
    statusFn: v => v > 1400 ? "healthy" : v > 1200 ? "watch" : "danger",
  },
  {
    name: "Unit Labor Costs (YoY)",
    layer: 3, layer_name: "Business Cycle",
    description: "Nonfarm business sector unit labor costs, YoY — wage-price dynamics unfold over quarters; a classic medium-term persistence signal for inflation.",
    fred_series_id: "ULCNFB", unit: "%", data_source: "fred", sort_order: 303,
    series: "ULCNFB", type: "yoy_quarterly",
    statusFn: v => v < 3 ? "healthy" : v < 5 ? "watch" : "danger",
  },
  {
    name: "UMich Consumer Sentiment",
    layer: 3, layer_name: "Business Cycle",
    description: "University of Michigan Consumer Sentiment Index — medium-term consumer confidence proxy. Substitutes for NFIB Small Business Optimism / Conference Board Consumer Confidence, neither of which has a free machine-readable feed.",
    fred_series_id: "UMCSENT", unit: "index", data_source: "fred", sort_order: 304,
    series: "UMCSENT", type: "level",
    statusFn: v => v > 80 ? "healthy" : v > 60 ? "watch" : "danger",
  },
  {
    name: "10-Year Expected Inflation",
    layer: 3, layer_name: "Business Cycle",
    description: "Cleveland Fed's model-based 10-year expected inflation estimate — substitutes for UMich's raw 5-10yr survey question, which has no standalone free FRED series (it's part of UMich's paid Surveys of Consumers microdata).",
    fred_series_id: "EXPINF10YR", unit: "%", data_source: "fred", sort_order: 305,
    series: "EXPINF10YR", type: "level",
    statusFn: v => v < 2.5 ? "healthy" : v < 3.5 ? "watch" : "danger",
  },
  // ── Near-Term Forward Signal panel additions (forward-signal two-horizon spec) ──
  {
    name: "GDPNow",
    layer: 3, layer_name: "Business Cycle",
    description: "Atlanta Fed's GDPNow — a purpose-built current-quarter GDP nowcast (model-based estimate standing in for a not-yet-released hard number), updated weekly as new data arrives. Tagged is_nowcast, never blended with the SPF consensus forecast.",
    fred_series_id: "GDPNOW", unit: "%", data_source: "fred", sort_order: 306,
    series: "GDPNOW", type: "level",
    statusFn: v => v > 2.5 ? "healthy" : v > 1.0 ? "watch" : "danger",
  },
  // ── growth-inflation-indicator-gaps spec, Phase 1: FRED-sourced additions ──
  // (display only — no regime-score weight change; see Phase 0's confirmed
  // mirror sync and the baseline fixture this phase must leave untouched).
  //
  // "Growth — Supply Side" (layer 5, new): capital investment, productivity,
  // and labor supply had nothing on this dashboard before this phase. These
  // four are explicitly descriptive per the spec's rule 11 ("use the v1
  // stance family, or neutral styling, for descriptive series") — "neutral"
  // is a real member of the Status union already (added for Real Fed Funds
  // Rate's stance family), and app/macro/page.jsx's StatusBadge renders it
  // without a risk color, same precedent.
  {
    name: "Labor Force Participation Rate",
    layer: 5, layer_name: "Growth — Supply Side",
    description: "Share of the civilian population working or seeking work — a supply-side growth input, not scored in any regime composite. Descriptive: rising or falling participation reflects demographic/structural shifts (retirements, return-to-work), not acute stress, so this never carries a risk-style status.",
    fred_series_id: "CIVPART", unit: "%", data_source: "fred", sort_order: 400,
    series: "CIVPART", type: "level",
    statusFn: () => "neutral",
  },
  {
    name: "Labor Force Growth (YoY)",
    layer: 5, layer_name: "Growth — Supply Side",
    description: "Year-over-year growth in the civilian labor force — the other half of potential-GDP capacity alongside productivity. A leading, years-scale signal (immigration/demographic shifts), not scored. Descriptive, no risk-style status.",
    fred_series_id: "CLF16OV", unit: "% YoY", data_source: "fred", sort_order: 401,
    series: "CLF16OV", type: "yoy_monthly",
    statusFn: () => "neutral",
  },
  {
    name: "Nonfarm Labor Productivity (YoY)",
    layer: 5, layer_name: "Growth — Supply Side",
    description: "Output per hour, nonfarm business sector — the other driver of potential GDP and the empirical evidence (or lack of it) behind the \"AI productivity\" question. Lagging, quarterly, descriptive; no risk-style status.",
    fred_series_id: "OPHNFB", unit: "% YoY", data_source: "fred", sort_order: 402,
    series: "OPHNFB", type: "yoy_quarterly",
    statusFn: () => "neutral",
  },
  {
    name: "Real Nonresidential Fixed Investment (YoY)",
    layer: 5, layer_name: "Growth — Supply Side",
    description: "Real private nonresidential fixed investment, YoY — the broad capital-investment counterpart to core capex orders below, coincident rather than leading. Descriptive; no risk-style status.",
    fred_series_id: "PNFIC1", unit: "% YoY", data_source: "fred", sort_order: 403,
    series: "PNFIC1", type: "yoy_quarterly",
    statusFn: () => "neutral",
  },
  {
    name: "Core Capex Orders (3M Annualized)",
    layer: 5, layer_name: "Growth — Supply Side",
    description: "Nondefense capital goods orders excluding aircraft, 3-month annualized — a 3-6 month leading business-investment signal, the Phase 4 growth-score candidate this group exists to surface. Thresholds are a starting point, not calibrated (logged per rule 6).",
    fred_series_id: "NEWORDER", unit: "% ann.", data_source: "fred", sort_order: 404,
    series: "NEWORDER", type: "annualized_3m_monthly",
    statusFn: v => v > 2 ? "healthy" : v >= -2 ? "watch" : "danger",
  },
  {
    name: "Trade / GDP Ratio",
    layer: 5, layer_name: "Growth — Supply Side",
    // Phase 3 placement judgment call (logged in the decisions log): not a
    // perfect thematic fit for a "growth supply drivers" group (labor,
    // productivity, capex) -- it's an economic-openness/structural ratio,
    // not a potential-growth input -- but it's the closest existing layer
    // to the spec's "structural/supply area" instruction, and a new
    // single-indicator layer would be disproportionate for this phase.
    description: "Cross-referenced from Fiscal Policy Paradigm. (Exports + Imports) / GDP, nominal — an economic-openness/trade-exposure ratio already computed for the Paradigm A-E framework (reused unmodified in both Paradigm B/Cut and Paradigm E/Total War there). Descriptive context, not a calibrated threshold.",
    fred_series_id: null, unit: "%", data_source: "supabase", sort_order: 405,
    series: "trade_gdp", scale: 100, type: "supabase_paradigm_xref",
    statusFn: () => "neutral",
  },
  // Inflation/growth additions to "Business Cycle" (layer 3), ordered leading
  // → coincident → measured/lagging per the spec. ISM Prices Paid and GSCPI
  // are Phase 2 (non-FRED sources) — this phase leaves room in the ordering
  // (sort_order gap) but doesn't add their cards yet.
  {
    name: "Real Retail Sales (YoY)",
    layer: 3, layer_name: "Business Cycle",
    description: "Retail sales deflated by CPI — the real-growth counterpart to \"Retail Sales (YoY)\" next to it, which is nominal and overstates real growth whenever inflation is elevated (currently running close to 4%). That nominal series stays as the scored regime input for now; any swap to this real series happens only in Phase 4, with its own backtest.",
    fred_series_id: "RRSFS", unit: "% YoY", data_source: "fred", sort_order: 37,
    series: "RRSFS", type: "yoy_monthly",
    statusFn: v => v > 1 ? "healthy" : v >= 0 ? "watch" : "danger",
  },
  {
    name: "NY Fed Global Supply Chain Pressure Index (GSCPI)",
    layer: 3, layer_name: "Business Cycle",
    description: "NY Fed's Global Supply Chain Pressure Index — a composite of transportation costs and manufacturing supply-chain survey components, standardized so that 0 is the historical (1998-2019) average and the units are standard deviations from it. A 3-6 month leading inflation-pipeline signal, ahead of ISM Prices Paid and import prices. Sourced from the NY Fed's own downloadable file, not FRED. Thresholds are a starting point, not calibrated.",
    fred_series_id: null, unit: "SD", data_source: "nyfed", sort_order: 38,
    type: "supabase_gscpi",
    statusFn: v => v < 0 ? "healthy" : v <= 1 ? "watch" : "danger",
  },
  {
    name: "Import Price Index (YoY)",
    layer: 3, layer_name: "Business Cycle",
    description: "BLS import price index, all commodities, YoY — a 1-3 month leading inflation-pipeline signal, imported goods' direct contribution ahead of it showing up in CPI/PPI.",
    fred_series_id: "IR", unit: "% YoY", data_source: "fred", sort_order: 39,
    series: "IR", type: "yoy_monthly",
    statusFn: v => v <= 3 ? "healthy" : v <= 6 ? "watch" : "danger",
  },
  {
    name: "5-Year, 5-Year Forward Inflation Expectation",
    layer: 3, layer_name: "Business Cycle",
    description: "Market-implied average expected inflation over the five-year period beginning five years from now — the Fed's own preferred long-run inflation-anchoring gauge. De-anchoring risk runs both directions (too low signals disinflation/deflation fear, too high signals credibility loss), so the status band is two-sided. Thresholds are a starting point, not calibrated.",
    fred_series_id: "T5YIFR", unit: "%", data_source: "fred", sort_order: 40,
    series: "T5YIFR", type: "level",
    statusFn: v => (v >= 2.0 && v <= 2.6) ? "healthy" : (v > 2.6 && v <= 3.0) ? "watch" : (v < 1.7) ? "danger" : (v > 3.0) ? "danger" : "watch",
  },
  {
    name: "Unemployment Gap (UNRATE − NAIRU)",
    layer: 3, layer_name: "Business Cycle",
    description: "Unemployment rate minus CBO's noncyclical rate of unemployment (NROU, carried forward from its own quarterly release to monthly UNRATE dates — logged in the Phase 1 decisions log). A negative gap means the labor market is running tighter than CBO's estimate of \"normal,\" the classic 6-12 month leading path to wage-driven inflation. Deliberately NEUTRAL styling, not a risk band: which direction is \"bad\" depends on the prevailing regime (tight-and-inflationary vs. loose-and-recessionary read very differently), so this is descriptive context, not a calibrated threshold.",
    fred_series_id: "UNRATE", unit: "pts", data_source: "fred", sort_order: 41,
    series: "UNRATE", series2: "NROU", type: "diff_two_series",
    statusFn: () => "neutral",
  },
  {
    name: "Job Openings per Unemployed Worker",
    layer: 3, layer_name: "Business Cycle",
    description: "JOLTS job openings divided by the unemployment level — the standard labor-tightness ratio (>1 means more open jobs than job-seekers). A 6-12 month leading path to wage inflation. Thresholds are a starting point, not calibrated.",
    fred_series_id: "JTSJOL", unit: "ratio", data_source: "fred", sort_order: 42,
    series: "JTSJOL", series2: "UNEMPLOY", type: "ratio_two_series",
    statusFn: v => (v >= 0.8 && v <= 1.2) ? "healthy" : "watch",
  },
  {
    name: "Case-Shiller National Home Price Index (YoY)",
    layer: 3, layer_name: "Business Cycle",
    description: "S&P Cotality (formerly CoreLogic) Case-Shiller U.S. National Home Price Index, YoY — a 12-18 month leading indicator for Shelter CPI, which alone is roughly a third of headline CPI. Thresholds are an uncalibrated starting point, not fit to history.",
    fred_series_id: "CSUSHPINSA", unit: "% YoY", data_source: "fred", sort_order: 43,
    series: "CSUSHPINSA", type: "yoy_monthly",
    statusFn: v => v <= 4 ? "healthy" : v <= 7 ? "watch" : "danger",
  },
  {
    name: "Real PCE (YoY)",
    layer: 3, layer_name: "Business Cycle",
    description: "Real personal consumption expenditures, YoY — the consumption-side counterpart to Real Retail Sales above, broader (services included, not just goods). Coincident growth context, not scored.",
    fred_series_id: "PCEC96", unit: "% YoY", data_source: "fred", sort_order: 44,
    series: "PCEC96", type: "yoy_monthly",
    statusFn: v => v >= 2 ? "healthy" : v >= 0 ? "watch" : "danger",
  },
  {
    name: "Atlanta Fed Wage Growth Tracker",
    layer: 3, layer_name: "Business Cycle",
    description: "3-month moving average of median hourly wage growth (unweighted, overall), YoY — a coincident wage-inflation read, confirmed on FRED in Phase 0 rather than needing a separate scrape/ingest function. Thresholds borrowed from this dashboard's existing wage-cost-inflation framing (Unit Labor Costs), logged as uncalibrated.",
    fred_series_id: "FRBATLWGT3MMAUMHWGO", unit: "% YoY", data_source: "fred", sort_order: 45,
    series: "FRBATLWGT3MMAUMHWGO", type: "level",
    statusFn: v => v <= 3 ? "healthy" : v <= 4.5 ? "watch" : "danger",
  },
  {
    name: "Core PCE (YoY)",
    layer: 3, layer_name: "Business Cycle",
    description: "Personal Consumption Expenditures price index excluding food and energy — the Fed's own preferred 2% inflation target measure, the one measure this dashboard could not previously say \"is inflation the kind the Fed reacts to\" with at all. 3-month annualized rate (the Phase 4 inflation-score candidate framing) shown as a secondary figure alongside the scored YoY headline.",
    fred_series_id: "PCEPILFE", unit: "% YoY", data_source: "fred", sort_order: 46,
    series: "PCEPILFE", type: "yoy_monthly",
    statusFn: v => v <= 2.5 ? "healthy" : v <= 3.5 ? "watch" : "danger",
  },
  {
    name: "Supercore CPI (3M Annualized)",
    layer: 3, layer_name: "Business Cycle",
    description: "CPI services less rent of shelter, 3-month annualized — the Fed's own closely-watched \"supercore\" measure, isolating services inflation from the shelter-lag distortion and from goods/energy noise. Thresholds are a starting point, not calibrated.",
    fred_series_id: "CUSR0000SASL2RS", unit: "% ann.", data_source: "fred", sort_order: 47,
    series: "CUSR0000SASL2RS", type: "annualized_3m_monthly",
    statusFn: v => v <= 3 ? "healthy" : v <= 4.5 ? "watch" : "danger",
  },
  {
    name: "Shelter CPI (YoY)",
    layer: 3, layer_name: "Business Cycle",
    description: "CPI shelter component, YoY — roughly a third of headline CPI and the main reason core CPI has stayed sticky even as goods disinflated; see Case-Shiller above for its ~12-18 month lead into this. Thresholds borrowed from headline CPI's existing band, logged as uncalibrated.",
    fred_series_id: "CUSR0000SAH1", unit: "% YoY", data_source: "fred", sort_order: 48,
    series: "CUSR0000SAH1", type: "yoy_monthly",
    statusFn: v => (v >= 1 && v <= 3) ? "healthy" : v <= 5 ? "watch" : "danger",
  },
  {
    name: "Sticky-Price Core CPI (YoY)",
    layer: 3, layer_name: "Business Cycle",
    description: "Atlanta Fed's sticky-price CPI less food and energy — a basket weighted toward slow-to-reprice items, a read on how entrenched current inflation actually is versus how much is fast-moving/transitory. Already published YoY by the source, no transform needed. Thresholds borrowed from Core CPI's existing band, logged as uncalibrated.",
    fred_series_id: "CORESTICKM159SFRBATL", unit: "% YoY", data_source: "fred", sort_order: 49,
    series: "CORESTICKM159SFRBATL", type: "level",
    statusFn: v => (v >= 1 && v <= 3) ? "healthy" : v <= 4.5 ? "watch" : "danger",
  },
  {
    name: "Employment Cost Index (YoY)",
    layer: 3, layer_name: "Business Cycle",
    description: "Total compensation, all civilian workers, YoY — the lagging, broadest wage-cost-inflation confirmation, BLS's own preferred compensation measure (includes benefits, not just wages, unlike Unit Labor Costs). Thresholds borrowed from this dashboard's existing wage-cost framing, logged as uncalibrated.",
    fred_series_id: "ECIALLCIV", unit: "% YoY", data_source: "fred", sort_order: 50,
    series: "ECIALLCIV", type: "yoy_quarterly",
    statusFn: v => v <= 3 ? "healthy" : v <= 4.5 ? "watch" : "danger",
  },
  {
    name: "Corporate Profits / GDI",
    layer: 3, layer_name: "Business Cycle",
    description: "Cross-referenced from Fiscal Policy Paradigm. Corporate profits as a share of gross domestic income (CP / GDI, both nominal) — a business-activity read already computed for the Paradigm A-E framework's Paradigm C (Grow), not re-fetched here. Descriptive context, not a calibrated threshold.",
    fred_series_id: null, unit: "%", data_source: "supabase", sort_order: 51,
    series: "corp_profits_gdi", scale: 100, type: "supabase_paradigm_xref",
    statusFn: () => "neutral",
  },
  {
    // Relabel (Scott, 2026-11-20): "Market Cap / GDP (Buffett Indicator)"
    // read as implying direct comparability to OTHER public "Buffett
    // Indicator" calculations (commonly Wilshire-5000-based), which use a
    // different numerator and will not match this one's exact level.
    // "Z.1 all-equity / GDP" names the actual series this is, so the
    // scope is explicit, not just buried in a tooltip.
    name: "Z.1 all-equity / GDP",
    layer: 3, layer_name: "Business Cycle",
    // Live-site fix (Scott, 2026-11-20): the prior "S&P 500 / GDP" framing
    // divided an index LEVEL (dimensionless points) by GDP in $bn, reading
    // ~0.23 — roughly 10x off the real Buffett Indicator's normal range,
    // and inherently so (not a units bug — an index level isn't a dollar
    // figure, so no unit fix could make it comparable). Now a genuine
    // dollar-for-dollar ratio: BOGZ1LM893064105Q (Fed Z.1, all-sectors
    // corporate equities market value, confirmed real/dollar-denominated
    // via FRED) / GDP, bridged forward between quarterly Z.1 releases by
    // the S&P 500's own % change since that quarter's end (_shared/
    // z1Bridge.ts) so this card updates daily/live rather than stepping
    // once a quarter.
    //
    // Refinement (Scott, 2026-11-20): fixed <120/120-180/>180 bands
    // replaced with percentile-of-own-history (usePercentileStatus,
    // <50th healthy, 50-85th watch, >85th danger) now that real history
    // back to 1952 is backfilled -- a level reads as "elevated" because
    // it's historically rare for THIS series specifically, not because
    // it crossed an arbitrary absolute line. The statusFn below is only
    // the defensive fallback if history is ever unavailable.
    description: "Cross-referenced from Fiscal Policy Paradigm. Total US corporate equity market value (Fed Z.1, all sectors) divided by nominal GDP, back to 1952 — NOT the same calculation as other public \"Buffett Indicator\" figures (commonly Wilshire-5000-based), which use a different numerator and will not match this exact level. Bridged daily between quarterly Z.1 releases using the S&P 500's own change since the last release. Status reflects this metric's own historical percentile (shown below), not a fixed threshold.",
    fred_series_id: null, unit: "%", data_source: "supabase", sort_order: 52,
    series: "valuation_proxy", scale: 100, type: "supabase_paradigm_xref", usePercentileStatus: true,
    statusFn: v => v < 120 ? "healthy" : v <= 180 ? "watch" : "danger",
  },
];

interface ProcessedRow {
  name: string;
  layer: number;
  layer_name: string;
  description: string;
  fred_series_id: string | null;
  unit: string;
  data_source: string;
  sort_order: number;
  current_value: number;
  previous_value: number;
  change_value: number;
  status: Status;
  last_fetched_at: string;
  updated_at: string;
  metadata?: Record<string, unknown>;
}

const fetchErrors: Record<string, string> = {};
let pendingGoldObs: Array<{ date: string; value: number }> = [];

async function processIndicator(ind: Indicator): Promise<ProcessedRow | null> {
  try {
    let current: number, previous: number;
    let metadata: Record<string, unknown> | undefined;
    // Set by a case when ind.statusFn(current) isn't the right status source
    // — e.g. a trend/change-based status that depends on more than just the
    // headline current value (gold's 3M-vs-prior-3M trend, convenience
    // yield's level-vs-trailing-average, a z-score threshold). Falls back to
    // ind.statusFn(current) when a case doesn't set it.
    let statusOverride: Status | undefined;
    switch (ind.type) {
      case "level": {
        // 10Y Breakeven Inflation is a regime-driving input (market-
        // expectations lens) — special-cased to also capture its
        // reference_period, matching the other ~10 regime indicators (#6 in
        // the regime-calc work order), rather than widening this to every
        // "level"-type indicator site-wide.
        if (ind.name === "10Y Breakeven Inflation") {
          const obs = await fetchFredObs(ind.series!, 2);
          if (obs.length < 2) return null;
          current = obs[0].value; previous = obs[1].value;
          metadata = { reference_period: obs[0].date };
          break;
        }
        // GDPNow is a genuine nowcast (a model-based estimate standing in
        // for a not-yet-released hard number) — the is_nowcast flag
        // vintageLabel was left ready for earlier this session, now
        // finally applies to something. Distinct from is_survey (a real,
        // finalized release like ISM/LEI) and from spf_consensus_gdp (a
        // forecaster consensus, not a model nowcast) — never blended.
        if (ind.name === "GDPNow") {
          const obs = await fetchFredObs(ind.series!, 2);
          if (obs.length < 2) return null;
          current = obs[0].value; previous = obs[1].value;
          metadata = { reference_period: obs[0].date, is_nowcast: true };
          break;
        }
        const obs = await fetchFred(ind.series!, 2);
        if (obs.length < 2) return null;
        current = obs[0]; previous = obs[1];
        break;
      }
      case "level_with_3m": {
        // Fetch 2 obs for current/previous display, plus monthly obs for 3M % change.
        // Uses monthly aggregation for daily series (e.g. WTI); works as-is for monthly.
        // Requests extra months as a buffer: FRED includes the current, still-in-progress
        // month as "." until it closes, and a bare limit of 4 with no headroom means that
        // single filtered-out row silently drops the count below 4 and kills change3m_pct
        // for the back half of any given month (same reasoning as fetchFred's +8 buffer).
        const [lvl, monthly] = await Promise.all([
          fetchFred(ind.series!, 2),
          fetchFredObsMonthly(ind.series!, 8),
        ]);
        if (lvl.length < 2) return null;
        current = lvl[0]; previous = lvl[1];
        if (monthly.length >= 4) {
          // monthly is desc: [0] = most recent complete month, [3] = 3 months before that
          const pct = Math.round((monthly[0].value / monthly[3].value - 1) * 10000) / 100;
          metadata = { change3m_pct: pct };
        }
        break;
      }
      case "level_with_shock": {
        // Same current/previous + 3-month trend as level_with_3m, plus two
        // fast-reacting terms a 3-month average structurally can't capture:
        // a ~3-week (15 trading day) momentum reading, and a realized-vol
        // flag (20-day annualized) marking when the series is in genuine
        // shock territory, not just its normal chop.
        const [lvl, monthly, daily] = await Promise.all([
          fetchFred(ind.series!, 2),
          fetchFredObsMonthly(ind.series!, 8),
          fetchFredObs(ind.series!, 40),
        ]);
        if (lvl.length < 2) return null;
        current = lvl[0]; previous = lvl[1];
        const meta: Record<string, unknown> = {};
        if (daily.length >= 1) meta.reference_period = daily[0].date;
        if (monthly.length >= 4) {
          meta.change3m_pct = Math.round((monthly[0].value / monthly[3].value - 1) * 10000) / 100;
        }
        if (daily.length >= 16) {
          meta.change_short_pct = Math.round((daily[0].value / daily[15].value - 1) * 10000) / 100;
        }
        if (daily.length >= 21) {
          const rets: number[] = [];
          for (let i = 0; i < 20; i++) rets.push(daily[i].value / daily[i + 1].value - 1);
          const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
          const variance = rets.reduce((s, r) => s + (r - mean) ** 2, 0) / rets.length;
          const annualizedVolPct = Math.sqrt(variance) * Math.sqrt(252) * 100;
          meta.realized_vol_annualized_pct = Math.round(annualizedVolPct * 10) / 10;
          // WTI's typical annualized vol runs ~30-40%; 55%+ marks a genuine
          // shock, not routine chop — the explicit override gate for the I
          // array's shock-only signal.
          meta.vol_shock = annualizedVolPct > 55;
        }
        metadata = Object.keys(meta).length ? meta : undefined;
        break;
      }
      case "yoy_monthly": {
        const obs = await fetchFredObs(ind.series!, 26);
        // v2 Phase 4c: yoyPairWithFallback (the shared gap rule +
        // fallback-to-most-recent-pairable-pair) replaces plain yoyPair, so
        // this card advances instead of freezing forever when the newest
        // print can't be paired even after gap-filling.
        const yoy = yoyPairWithFallback(obs);
        if (!yoy) return null;
        current = yoy.current; previous = yoy.previous;
        if (yoy.usedInterpolatedMonth) metadata = { ...metadata, used_interpolated_month: yoy.usedInterpolatedMonth };
        if (yoy.staleReason) metadata = { ...metadata, stale_reason: yoy.staleReason };
        // I1 "Level — Hi vs. Low": z-score vs. the fixed 2015-2019 reference
        // window (see computeFixedWindowZScore), computed on Core CPI
        // specifically (not headline — see the GDP & Inflation Regime
        // Metrics spec's rationale: headline is noisy from energy/food and
        // would read a supply shock as a structural regime shift).
        if (ind.name === "Core CPI (YoY)") {
          const z = await computeFixedWindowZScore(ind.series!, yoy.current);
          if (z) metadata = { ...metadata, zscore: z.zscore, window_mean: z.window_mean, window_min: z.window_min, window_max: z.window_max };
        }
        // growth-inflation-indicator-gaps spec, Phase 1: Core PCE's own
        // inventory row is "YoY, plus 3M annualized" -- the SCORED/headline
        // number is YoY (matching the starting-statuses table's threshold,
        // which is explicitly "Core PCE YoY"), with the 3M-annualized rate
        // as a secondary metadata figure, same obs already fetched above.
        if (ind.name === "Core PCE (YoY)") {
          const ann = annualized3mMonthly(obs);
          if (ann) metadata = { ...metadata, annualized_3m_pct: Math.round(ann.current * 100) / 100 };
        }
        break;
      }
      case "yoy_monthly_with_3m": {
        // Same as yoy_monthly, plus a percentage-POINT change in the YoY rate
        // itself over the last 3 months (obs[0] vs obs[3]) — for rate series
        // like CPI/PPI YoY, this is the momentum measure that actually behaves
        // sensibly. A relative-%-change-of-the-rate (as change3m_pct would give
        // for a price level) inverts sensitivity here: the same absolute pp
        // move reads as a huge swing when the YoY rate is low and a trivial one
        // when it's high, exactly backwards from what a momentum signal wants.
        const obs = await fetchFredObs(ind.series!, 26);
        const yoy = yoyPairWithFallback(obs);
        if (!yoy) return null;
        current = yoy.current; previous = yoy.previous;
        // reference_period: the FRED observation date this reading actually
        // corresponds to, so the UI can distinguish "current as of the latest
        // release" from a value that's a month or two stale relative to a
        // different vintage shown elsewhere (see #6/#10 in the regime-calc
        // work order — a CPI-vintage mismatch was mistaken for a data error).
        // v2 Phase 4c: uses yoy.usedObsDate (the observation actually paired),
        // not always obs[0].date — under the stale-fallback path those differ.
        metadata = { reference_period: yoy.usedObsDate };
        if (yoy.usedInterpolatedMonth) metadata.used_interpolated_month = yoy.usedInterpolatedMonth;
        if (yoy.staleReason) metadata.stale_reason = yoy.staleReason;
        // Skipped under the stale-fallback path: obs[3] is "3 months before
        // obs[0]," which is a different reference point than the fallback's
        // actual current reading (yoy.usedObsDate) — comparing them would be
        // apples-to-oranges, so this momentum figure is omitted rather than
        // computed against the wrong baseline.
        if (!yoy.staleReason && obs.length >= 4) {
          const ya3 = findYearAgo(obs, obs[3].date);
          if (ya3) {
            const yoy3mAgo = (obs[3].value / ya3.value - 1) * 100;
            metadata.change3m_pp = Math.round((yoy.current - yoy3mAgo) * 100) / 100;
          }
        }
        break;
      }
      case "yoy_monthly_agg": {
        const obs = await fetchFredObsMonthly(ind.series!, 26);
        const yoy = yoyPairWithFallback(obs);
        if (!yoy) return null;
        current = yoy.current; previous = yoy.previous;
        if (yoy.usedInterpolatedMonth) metadata = { ...metadata, used_interpolated_month: yoy.usedInterpolatedMonth };
        if (yoy.staleReason) metadata = { ...metadata, stale_reason: yoy.staleReason };
        break;
      }
      case "yoy_quarterly": {
        const obs = await fetchFredObs(ind.series!, 8);
        const yoy = yoyPair(obs);
        if (!yoy) return null;
        current = yoy.current; previous = yoy.previous;
        metadata = { reference_period: obs[0].date };
        // G1 "Level — Hi vs. Low": z-score vs. the fixed 2015-2019 reference
        // window (see computeFixedWindowZScore) — runs alongside the
        // existing potential-GDP-floor anchor (POTENTIAL_GDP_GROWTH), not
        // replacing it; the two answer different questions ("vs. a stable
        // pre-COVID normal" vs. "vs. the economy's structural speed limit")
        // and can disagree usefully.
        if (ind.name === "Real GDP Growth") {
          const z = await computeFixedWindowZScore(ind.series!, yoy.current);
          if (z) metadata = { ...metadata, zscore: z.zscore, window_mean: z.window_mean, window_min: z.window_min, window_max: z.window_max };
        }
        break;
      }
      case "gdp_2q_avg": {
        // Fast line of the GDP crossover: average of the 2 most recent
        // quarterly YoY readings. Date-matched year-ago lookup (via
        // findYearAgo), not a fixed positional offset — a positional offset
        // silently misaligns every downstream comparison if the source
        // series ever has a gap (see cpi_3m_avg/cpi_9m_avg below, where this
        // bit CPIAUCSL's missing October 2025 print).
        const obs = await fetchFredObs(ind.series!, 16);
        if (obs.length < 9) return null;
        const yoyRates: number[] = [];
        for (const o of obs) {
          const ya = findYearAgo(obs, o.date);
          if (!ya) continue;
          yoyRates.push((o.value / ya.value - 1) * 100);
          if (yoyRates.length >= 3) break;
        }
        if (yoyRates.length < 3) return null;
        const window = 2;
        current  = yoyRates.slice(0, window).reduce((a, b) => a + b, 0) / window;
        previous = yoyRates.slice(1, window + 1).reduce((a, b) => a + b, 0) / window;
        metadata = { reference_period: obs[0].date };
        break;
      }
      case "gdp_4q_avg": {
        // Slow line of the GDP crossover: average of the 4 most recent
        // quarterly YoY readings. Date-matched, see gdp_2q_avg above.
        const obs = await fetchFredObs(ind.series!, 16);
        if (obs.length < 9) return null;
        const yoyRates: number[] = [];
        for (const o of obs) {
          const ya = findYearAgo(obs, o.date);
          if (!ya) continue;
          yoyRates.push((o.value / ya.value - 1) * 100);
          if (yoyRates.length >= 5) break;
        }
        if (yoyRates.length < 5) return null;
        const window = 4;
        current  = yoyRates.slice(0, window).reduce((a, b) => a + b, 0) / window;
        previous = yoyRates.slice(1, window + 1).reduce((a, b) => a + b, 0) / window;
        metadata = { reference_period: obs[0].date };
        break;
      }
      case "cpi_3m_avg": {
        // Date-matched year-ago lookup, not a fixed positional offset (see
        // note on gdp_2q_avg) — CPIAUCSL has a real gap at October 2025
        // (BLS/shutdown-related), which broke the old obs[i+12] positional
        // math for any window whose 12-month lookback spanned that gap.
        const obs = await fetchFredObs(ind.series!, 20);
        if (obs.length < 16) return null;
        const yoyRates: number[] = [];
        for (const o of obs) {
          const ya = findYearAgo(obs, o.date);
          if (!ya) continue;
          yoyRates.push((o.value / ya.value - 1) * 100);
          if (yoyRates.length >= 4) break;
        }
        if (yoyRates.length < 4) return null;
        const window = 3;
        current  = yoyRates.slice(0, window).reduce((a, b) => a + b, 0) / window;
        previous = yoyRates.slice(1, window + 1).reduce((a, b) => a + b, 0) / window;
        metadata = { reference_period: obs[0].date };
        break;
      }
      case "cpi_9m_avg": {
        // Date-matched, see cpi_3m_avg above.
        const obs = await fetchFredObs(ind.series!, 26);
        if (obs.length < 22) return null;
        const yoyRates: number[] = [];
        for (const o of obs) {
          const ya = findYearAgo(obs, o.date);
          if (!ya) continue;
          yoyRates.push((o.value / ya.value - 1) * 100);
          if (yoyRates.length >= 10) break;
        }
        if (yoyRates.length < 10) return null;
        const window = 9;
        current  = yoyRates.slice(0, window).reduce((a, b) => a + b, 0) / window;
        previous = yoyRates.slice(1, window + 1).reduce((a, b) => a + b, 0) / window;
        metadata = { reference_period: obs[0].date };
        break;
      }
      case "mom_change": {
        const obs = await fetchFred(ind.series!, 3);
        if (obs.length < 3) return null;
        current = obs[0] - obs[1]; previous = obs[1] - obs[2];
        break;
      }
      case "mom_pct": {
        const obs = await fetchFred(ind.series!, 3);
        if (obs.length < 3 || obs[1] === 0 || obs[2] === 0) return null;
        current  = (obs[0] / obs[1] - 1) * 100;
        previous = (obs[1] / obs[2] - 1) * 100;
        break;
      }
      case "payrolls_3m_avg": {
        // Monthly job change is level[i] - level[i+1]; average the 3 most
        // recent monthly changes rather than voting on a single print, which
        // a batch of downward revisions (or one weak/strong outlier month)
        // can swing sharply on its own.
        const obs = await fetchFredObs(ind.series!, 6);
        if (obs.length < 6) return null;
        const changes: number[] = [];
        for (let i = 0; i < 5; i++) changes.push(obs[i].value - obs[i + 1].value);
        const window = 3;
        current  = changes.slice(0, window).reduce((a, b) => a + b, 0) / window;
        previous = changes.slice(1, window + 1).reduce((a, b) => a + b, 0) / window;
        metadata = { reference_period: obs[0].date };
        break;
      }
      case "unemployment_trend": {
        // Deviation of the current reading from its own trailing 6-month
        // average, in percentage points — positive means unemployment is
        // running above its recent trend (labor market weakening).
        const obs = await fetchFredObs(ind.series!, 8);
        if (obs.length < 8) return null;
        const window = 6;
        const trail0 = obs.slice(1, window + 1).reduce((a, b) => a + b.value, 0) / window;
        const trail1 = obs.slice(2, window + 2).reduce((a, b) => a + b.value, 0) / window;
        current  = obs[0].value - trail0;
        previous = obs[1].value - trail1;
        metadata = { reference_period: obs[0].date };
        break;
      }
      case "jobless_claims_trend": {
        // % change in the trailing 4-week average vs. the prior 4-week
        // average — smooths weekly claims noise while staying much faster
        // than a monthly payrolls print.
        const obs = await fetchFredObs(ind.series!, 12);
        if (obs.length < 12) return null;
        const avgOf = (arr: { value: number }[]) => arr.reduce((a, b) => a + b.value, 0) / arr.length;
        const latest4 = avgOf(obs.slice(0, 4));
        const prior4  = avgOf(obs.slice(4, 8));
        const priorPrior4 = avgOf(obs.slice(8, 12));
        if (prior4 <= 0 || priorPrior4 <= 0) return null;
        current  = (latest4 / prior4 - 1) * 100;
        previous = (prior4 / priorPrior4 - 1) * 100;
        metadata = { latest_4wk_avg: Math.round(latest4), reference_period: obs[0].date };
        break;
      }
      case "computed": {
        const [obs1, obs2] = await Promise.all([fetchFred(ind.series!, 2), fetchFred(ind.series2!, 2)]);
        if (obs1.length < 2 || obs2.length < 2) return null;
        current = obs1[0] - obs2[0]; previous = obs1[1] - obs2[1];
        break;
      }
      case "supabase_bid_to_cover": {
        // Now sourced from treasury_auction_results (Treasury Fiscal Data API,
        // via ingest-auction-results) instead of a separate TreasuryDirect
        // call, so bid-to-cover and bidder composition (Indirect Bidder Share
        // card) come from one consistent record. Cross-checked at build time
        // to match TreasuryDirect's own bid-to-cover value exactly on the
        // same auction.
        // v3 Phase 1c: original_tenor + security_type instead of exact-
        // matching security_term, so 10Y reopenings are included.
        // TIPS-contamination fix (Scott, 2026-11-20): security_type alone
        // does not exclude TIPS -- confirmed live, 2026-11-19's "9-Year
        // 8-Month" reopening (CUSIP 91282CRE3) is real TIPS, and without
        // this filter it would read as the newest 10Y nominal result.
        const { data: rows, error: btcErr } = await supabase
          .from("treasury_auction_results")
          .select("auction_date, bid_to_cover_ratio")
          .eq("original_tenor", "10Y")
          .in("security_type", ["Note", "Bond"])
          .eq("inflation_indexed", false)
          .not("bid_to_cover_ratio", "is", null)
          .order("auction_date", { ascending: false })
          .limit(2);
        if (btcErr || !rows || rows.length < 2) return null;
        current = Number(rows[0].bid_to_cover_ratio);
        previous = Number(rows[1].bid_to_cover_ratio);
        // v3 Phase 1d: surface the actual auction date this value came
        // from -- without it the card reads as "live today" even when the
        // feed has gone stale (see assertAuctionFeedFresh).
        metadata = { data_as_of: rows[0].auction_date };
        // Live-site fix (Scott, 2026-11-20): the data_as_of subtitle alone
        // was too quiet -- a stale feed still showed a normal healthy/
        // watch/danger badge computed from an old reading. Same 35-day
        // threshold as assertAuctionFeedFresh's own staleness guard
        // (ingest-auction-results), overriding the badge itself rather
        // than adding a second, easy-to-miss text element.
        if (staleByDataAsOf(rows[0].auction_date)) statusOverride = "stale";
        break;
      }
      case "supabase_debt_cycle": {
        const { data, error } = await supabase.from("macro_debt_cycle").select("year, debt_to_gdp_pct").not("debt_to_gdp_pct", "is", null).order("year", { ascending: false }).limit(2);
        if (error || !data || data.length < 2) return null;
        current = Number(data[0].debt_to_gdp_pct); previous = Number(data[1].debt_to_gdp_pct);
        break;
      }
      case "debt_tax_ratio": {
        // Phase 2c: assert FYFR's fiscal year matches or immediately precedes
        // the debt quarter's fiscal year (federal FY starts Oct 1, so a
        // calendar date's FY = year+1 if month >= Oct, else year) — GFDEBTN
        // is quarterly and lags FRED's publication schedule by 1-2 quarters,
        // so this assertion is about internal consistency between the two
        // series, not freshness against "today."
        const fyOf = (dateStr: string) => {
          const d = new Date(dateStr + "T00:00:00Z");
          const m = d.getUTCMonth(); // 0-indexed; >= 9 means Oct/Nov/Dec
          return d.getUTCFullYear() + (m >= 9 ? 1 : 0);
        };
        const [debtObs, taxObs] = await Promise.all([fetchFredObs(ind.series!, 2), fetchFredObs(ind.series2!, 2)]);
        if (debtObs.length < 2 || taxObs.length < 2) return null;
        const debtFy = fyOf(debtObs[0].date);
        const taxFy = fyOf(taxObs[0].date);
        if (taxFy !== debtFy && taxFy !== debtFy - 1) {
          throw new Error(`debt_tax_ratio: FYFR fiscal year ${taxFy} (as of ${taxObs[0].date}) doesn't match or immediately precede the debt quarter's fiscal year ${debtFy} (as of ${debtObs[0].date})`);
        }
        current = debtObs[0].value / taxObs[0].value; previous = debtObs[1].value / taxObs[1].value;
        try {
          const [debtPublic, mtsTrailing12] = await Promise.all([
            fetchDebtHeldPublicLatest(),
            fetchMtsTable1Trailing12(),
          ]);
          metadata = {
            debt_quarter: debtObs[0].date, fyfr_fiscal_year_end: taxObs[0].date,
            debt_held_public_vs_trailing12_receipts: Math.round((debtPublic.heldByPublicB / mtsTrailing12.receiptsB) * 1000) / 1000,
            debt_held_public_b: Math.round(debtPublic.heldByPublicB * 10) / 10,
            trailing12_receipts_b: Math.round(mtsTrailing12.receiptsB * 10) / 10,
          };
        } catch (e) { console.error("[debt_tax_ratio] drawer metadata:", e); }
        break;
      }
      case "interest_net_gdp_pct": {
        // Headline: net interest (MTS trailing-12) / trailing-4-quarter
        // nominal GDP. NIPA basis (incl. imputed pension interest, the old
        // headline) moves to metadata — Phase 2b.
        const [netInterest, gdp4q] = await Promise.all([
          fetchMtsNetInterestTrailing12(),
          fetchTrailingNominalGdp4Q(apiKey),
        ]);
        current = (netInterest.netInterestB / gdp4q.gdpB) * 100;
        // "Previous": same calc one month earlier.
        const prevAsOf = new Date(); prevAsOf.setUTCMonth(prevAsOf.getUTCMonth() - 1);
        const [netInterestPrev, gdp4qPrev] = await Promise.all([
          fetchMtsNetInterestTrailing12(prevAsOf),
          fetchTrailingNominalGdp4Q(apiKey, prevAsOf),
        ]);
        previous = (netInterestPrev.netInterestB / gdp4qPrev.gdpB) * 100;
        const [nipaInterest, nipaGdp] = await Promise.all([fetchFred(ind.series!, 1), fetchFred(ind.series2!, 1)]);
        metadata = {
          basis: "net_interest_mts_trailing12",
          nipa_pct_gdp: nipaInterest.length && nipaGdp.length ? Math.round((nipaInterest[0] / nipaGdp[0]) * 1000) / 10 : null,
          nipa_note: "NIPA basis (incl. imputed pension interest)",
          window_start: netInterest.windowStart, window_end: netInterest.windowEnd,
        };
        break;
      }
      case "interest_net_revenue_pct": {
        // Headline: net interest (MTS trailing-12) / federal receipts (MTS
        // trailing-12, SAME window) — Dalio's 20% checkpoint now compares
        // against this, not the NIPA figure. Period-alignment assertion:
        // both sides must cover the exact same trailing-12-month window. By
        // construction (both windows anchored to the same findLatestPublished
        // MonthEnd call) these should never actually diverge — but if the
        // shared module's logic ever changes and they do, this must be
        // visible on the card itself (per spec), not just a skipped refresh.
        try {
          const [netInterest, receipts] = await Promise.all([
            fetchMtsNetInterestTrailing12(),
            fetchMtsTable1Trailing12(),
          ]);
          assertPeriodAligned([
            { label: "net interest", windowStart: netInterest.windowStart, windowEnd: netInterest.windowEnd },
            { label: "receipts", windowStart: receipts.windowStart, windowEnd: receipts.windowEnd },
          ]);
          current = (netInterest.netInterestB / receipts.receiptsB) * 100;
          const prevAsOf = new Date(); prevAsOf.setUTCMonth(prevAsOf.getUTCMonth() - 1);
          const [netInterestPrev, receiptsPrev] = await Promise.all([
            fetchMtsNetInterestTrailing12(prevAsOf),
            fetchMtsTable1Trailing12(prevAsOf),
          ]);
          assertPeriodAligned([
            { label: "net interest (prev)", windowStart: netInterestPrev.windowStart, windowEnd: netInterestPrev.windowEnd },
            { label: "receipts (prev)", windowStart: receiptsPrev.windowStart, windowEnd: receiptsPrev.windowEnd },
          ]);
          previous = (netInterestPrev.netInterestB / receiptsPrev.receiptsB) * 100;
          const [nipaInterest, nipaRevenue] = await Promise.all([fetchFred(ind.series!, 1), fetchFred(ind.series2!, 1)]);
          metadata = {
            basis: "net_interest_mts_trailing12",
            nipa_pct_revenue: nipaInterest.length && nipaRevenue.length ? Math.round(((nipaInterest[0] * 1000) / nipaRevenue[0]) * 1000) / 10 : null,
            nipa_note: "NIPA basis (incl. imputed pension interest)",
            window_start: netInterest.windowStart, window_end: netInterest.windowEnd,
          };
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          if (!msg.startsWith("period mismatch")) throw e; // a genuine fetch/network failure, not a mismatch — let the outer catch skip this refresh normally
          console.error("[interest_net_revenue_pct] period mismatch:", msg);
          current = 0; previous = 0;
          metadata = { period_mismatch: true, period_mismatch_detail: msg };
        }
        break;
      }
      case "level_minus_yoy_quarterly": {
        const [levels, gdpObs] = await Promise.all([fetchFred(ind.series!, 2), fetchFredObs(ind.series2!, 8)]);
        if (levels.length < 2) return null;
        const gdpYoy = yoyPair(gdpObs);
        if (!gdpYoy) return null;
        current = levels[0] - gdpYoy.current; previous = levels[1] - gdpYoy.previous;
        break;
      }
      case "level_minus_nominal_yoy_quarterly": {
        // Same mechanics as level_minus_yoy_quarterly, but against nominal
        // GDP (series2 = "GDP") rather than real GDP (GDPC1) — kept as its
        // own type rather than silently repointing the existing one, since
        // other indicators still use level_minus_yoy_quarterly's real-GDP
        // semantics (grepped first; see Phase 1 decisions log).
        const [levels, gdpObs] = await Promise.all([fetchFred(ind.series!, 2), fetchFredObs(ind.series2!, 8)]);
        if (levels.length < 2) return null;
        const gdpYoy = yoyPair(gdpObs);
        if (!gdpYoy) return null;
        current = levels[0] - gdpYoy.current; previous = levels[1] - gdpYoy.previous;
        metadata = { reference_period: gdpObs[0].date };
        break;
      }
      case "effective_rate_minus_nominal_yoy": {
        // r_eff = trailing-12mo net interest (MTS table 9, line 320) ÷
        // trailing-12mo average debt held by the public (debt_to_penny,
        // daily). g = nominal GDP YoY. "Previous" shifts both trailing-12
        // windows back one month for a month-over-month change_value.
        // v2 Phase 6a: widened from 14/400 to 26/800 so there's also enough
        // history to compute r_eff as of 12 months ago (needs netInterest
        // indices 12-23 and the matching daily debt window ~12-24 months
        // back) for the Position Check's new "refinancing pressure" trend
        // arrow -- the existing current/previous (month-over-month) figures
        // only ever needed the first ~13/300.
        const [netInterest, debtDaily, gdpObs, dgs10] = await Promise.all([
          fetchMtsNetInterestMonthly(26),
          fetchDebtHeldPublicDaily(800),
          fetchFredObs(ind.series2!, 8),
          fetchFred(ind.series!, 2),
        ]);
        if (netInterest.length < 13 || debtDaily.length < 300 || dgs10.length < 1) return null;
        const gdpYoy = yoyPair(gdpObs);
        if (!gdpYoy) return null;

        const sum = (arr: number[]) => arr.reduce((s, v) => s + v, 0);
        const netInterest12moCurrent = sum(netInterest.slice(0, 12).map((o) => o.value));
        const netInterest12moPrevious = sum(netInterest.slice(1, 13).map((o) => o.value));

        // netInterest[0].date is the latest closed month-end (e.g.
        // 2026-10-31); debtDaily is sorted desc by record_date.
        const currentWindowStart = addMonths(netInterest[0].date, -11);
        const previousWindowStart = addMonths(netInterest[1].date, -11);
        const debtCurrentWindow = debtDaily.filter((o) => o.date >= currentWindowStart && o.date <= netInterest[0].date);
        const debtPreviousWindow = debtDaily.filter((o) => o.date >= previousWindowStart && o.date <= netInterest[1].date);
        if (debtCurrentWindow.length === 0 || debtPreviousWindow.length === 0) return null;
        const debtAvgCurrent = sum(debtCurrentWindow.map((o) => o.value)) / debtCurrentWindow.length;
        const debtAvgPrevious = sum(debtPreviousWindow.map((o) => o.value)) / debtPreviousWindow.length;

        const rEffCurrent = (netInterest12moCurrent / debtAvgCurrent) * 100;
        const rEffPrevious = (netInterest12moPrevious / debtAvgPrevious) * 100;

        current = rEffCurrent - gdpYoy.current;
        previous = rEffPrevious - gdpYoy.previous;

        // v2 Phase 6a: r_eff as of 12 months ago, for the Position Check's
        // "refinancing pressure" trend arrow. Best-effort -- if there isn't
        // enough history yet (a thinner MTS/debt_to_penny pull than usual),
        // this is just left null rather than failing the whole card over an
        // informational-only trend figure.
        let rEff12moAgo: number | null = null;
        let rEff12moAgoDate: string | null = null;
        if (netInterest.length >= 24) {
          const ago12WindowEnd = netInterest[12].date;
          const ago12WindowStart = addMonths(ago12WindowEnd, -11);
          const netInterest12moAgo = sum(netInterest.slice(12, 24).map((o) => o.value));
          const debtAgo12Window = debtDaily.filter((o) => o.date >= ago12WindowStart && o.date <= ago12WindowEnd);
          if (debtAgo12Window.length > 0) {
            const debtAvgAgo12 = sum(debtAgo12Window.map((o) => o.value)) / debtAgo12Window.length;
            rEff12moAgo = Math.round((netInterest12moAgo / debtAvgAgo12) * 100 * 1000) / 1000;
            rEff12moAgoDate = ago12WindowEnd;
          }
        }

        metadata = {
          r_eff: Math.round(rEffCurrent * 1000) / 1000,
          convergence_gap: Math.round((dgs10[0] - rEffCurrent) * 1000) / 1000,
          reference_period: netInterest[0].date,
          r_eff_12mo_ago: rEff12moAgo,
          r_eff_12mo_ago_date: rEff12moAgoDate,
        };
        break;
      }
      case "level_minus_yoy_monthly": {
        // v2 Phase 4d: Real Fed Funds Rate (FEDFUNDS minus CPI YoY) froze
        // for the exact same reason the CPI/Core CPI cards did — it calls
        // the same yoyPair on CPIAUCSL independently. yoyPairWithFallback
        // (gap-fill + stale-fallback) unfreezes this card too, same as the
        // CPI cards, without any change to the level_minus arithmetic itself.
        const [rates, cpiObs] = await Promise.all([fetchFred(ind.series!, 2), fetchFredObs(ind.series2!, 26)]);
        if (rates.length < 2) return null;
        const cpiYoy = yoyPairWithFallback(cpiObs);
        if (!cpiYoy) return null;
        current = rates[0] - cpiYoy.current; previous = rates[1] - cpiYoy.previous;
        if (cpiYoy.usedInterpolatedMonth) metadata = { ...metadata, used_interpolated_month: cpiYoy.usedInterpolatedMonth };
        if (cpiYoy.staleReason) metadata = { ...metadata, stale_reason: cpiYoy.staleReason };
        break;
      }
      case "walcl_pct_gdp": {
        const [walcl, gdp] = await Promise.all([fetchFred(ind.series!, 2), fetchFred(ind.series2!, 2)]);
        if (walcl.length < 2 || gdp.length < 2) return null;
        current = (walcl[0] / 1000) / gdp[0] * 100; previous = (walcl[1] / 1000) / gdp[1] * 100;
        break;
      }
      case "output_gap": {
        // GDPPOT (CBO potential GDP) is published as a long-horizon projection
        // extending ~10 years into the future — a naive "most recent N" fetch
        // grabs future-dated projection rows, not the current quarter. Cap
        // with observation_end so only realized-to-date quarters come back,
        // which then align by position with GDPC1's own 2 most recent quarters.
        const today = new Date().toISOString().slice(0, 10);
        const [gdpObs, potObs] = await Promise.all([
          fetchFredObs(ind.series!, 2),
          fetch(`${FRED}?series_id=${ind.series2}&api_key=${apiKey}&sort_order=desc&observation_end=${today}&limit=2&file_type=json`)
            .then((r) => r.json())
            .then((j: { observations: { date: string; value: string }[] }) =>
              (j.observations ?? []).filter((o) => o.value !== "." && o.value !== "")
                .map((o) => ({ date: o.date, value: parseFloat(o.value) }))
                .filter((o) => !isNaN(o.value))
            ),
        ]);
        if (gdpObs.length < 2 || potObs.length < 2) return null;
        current = (gdpObs[0].value - potObs[0].value) / potObs[0].value * 100;
        previous = (gdpObs[1].value - potObs[1].value) / potObs[1].value * 100;
        break;
      }
      case "annualized_3m_monthly": {
        // 20 months of history: 2 recent points + up to 3 months back from
        // each for the date-matched 3-month-ago comparator, plus headroom
        // for annualizedMath.ts's single-month gap-fill.
        const obs = await fetchFredObs(ind.series!, 20);
        const ann = annualized3mMonthly(obs);
        if (!ann) return null;
        current = ann.current; previous = ann.previous;
        metadata = { reference_period: obs[0]?.date };
        if (ann.usedInterpolatedMonth) metadata = { ...metadata, used_interpolated_month: ann.usedInterpolatedMonth };
        break;
      }
      case "ratio_two_series": {
        const [numObs, denObs] = await Promise.all([fetchFredObs(ind.series!, 14), fetchFredObs(ind.series2!, 14)]);
        const ratio = ratioTwoSeries(numObs, denObs);
        if (!ratio) return null;
        current = ratio.current; previous = ratio.previous;
        metadata = { reference_period: numObs[0]?.date };
        break;
      }
      case "diff_two_series": {
        // series2 (the quarterly comparator, e.g. NROU) is capped at
        // observation_end=today, same technique output_gap already uses for
        // GDPPOT above -- NROU is confirmed (Phase 0) to be CBO's own
        // ~10-year-FORWARD projection, so an uncapped sort_order=desc fetch
        // would return only far-future quarters and never reach "today's"
        // one at all. The pure diff function itself needs no special-casing
        // for this (it already picks "latest quarter at or before the
        // monthly date"); the cap just keeps the FETCH from being crowded
        // out by rows the diff would discard anyway.
        const today = new Date().toISOString().slice(0, 10);
        const [monthlyObs, quarterlyObs] = await Promise.all([
          fetchFredObs(ind.series!, 14),
          fetch(`${FRED}?series_id=${ind.series2}&api_key=${apiKey}&sort_order=desc&observation_end=${today}&limit=60&file_type=json`)
            .then((r) => r.json())
            .then((j: { observations: { date: string; value: string }[] }) =>
              (j.observations ?? []).filter((o) => o.value !== "." && o.value !== "")
                .map((o) => ({ date: o.date, value: parseFloat(o.value) }))
                .filter((o) => !isNaN(o.value))
            ),
        ]);
        const diff = diffMonthlyMinusQuarterlyCarryForward(monthlyObs, quarterlyObs);
        if (!diff) return null;
        current = diff.current; previous = diff.previous;
        metadata = { reference_period: monthlyObs[0]?.date, carried_forward_quarter: diff.carriedForwardQuarter };
        break;
      }
      case "m2_minus_gdp": {
        const [m2Obs, gdpObs] = await Promise.all([fetchFredObs(ind.series!, 26), fetchFredObs(ind.series2!, 8)]);
        const m2Yoy = yoyPair(m2Obs); const gdpYoy = yoyPair(gdpObs);
        if (!m2Yoy || !gdpYoy) return null;
        current = m2Yoy.current - gdpYoy.current; previous = m2Yoy.previous - gdpYoy.previous;
        break;
      }
      case "gpr_website": {
        const gprCtrl = new AbortController();
        const gprTid = setTimeout(() => gprCtrl.abort(), 20000);
        let res: Response;
        try {
          res = await fetch("https://www.matteoiacoviello.com/gpr_files/data_gpr_export.xls", {
            headers: { "User-Agent": "Mozilla/5.0 (compatible; macro-dashboard/1.0)" },
            signal: gprCtrl.signal,
          });
        } finally { clearTimeout(gprTid); }
        if (!res.ok) throw new Error(`GPR website: HTTP ${res.status}`);
        const buf = await res.arrayBuffer();
        const wb = XLSX.read(new Uint8Array(buf), { type: "array" });
        const ws = wb.Sheets[wb.SheetNames[0]];
        const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(ws, { defval: null });
        const valid = rows
          .filter(r => r.GPR != null && !isNaN(Number(r.GPR)))
          .map(r => Number(r.GPR));
        if (valid.length < 2) return null;
        current = valid[valid.length - 1];
        previous = valid[valid.length - 2];
        break;
      }
      case "gold_3m_avg": {
        const obs = await fetchYahooGold("2y");
        if (obs.length < 100) throw new Error(`gold_3m_avg: only ${obs.length} obs`);
        const half = Math.min(90, Math.floor(obs.length / 2));
        const avgFn = (arr: { value: number }[]) => arr.reduce((s, o) => s + o.value, 0) / arr.length;
        current  = avgFn(obs.slice(0, half));
        previous = avgFn(obs.slice(half, half * 2));
        metadata = { spot_price: Math.round(obs[0].value * 100) / 100 };
        pendingGoldObs = [...obs].reverse();
        // Phase 3a: status follows the TREND (3M avg vs. the prior 3M avg),
        // not the price level — gold can sit above any fixed dollar
        // threshold for years without that being news; a fast run-up is the
        // actual fiat-distrust signal. Thresholds are a starting point, not
        // calibrated (logged in the Phase 3 decisions log per spec rule 6).
        statusOverride = goldTrendStatus(current, previous);
        break;
      }
      case "silver_3m_avg": {
        const obs = await fetchYahooSilver("2y");
        if (obs.length < 100) throw new Error(`silver_3m_avg: only ${obs.length} obs`);
        const half = Math.min(90, Math.floor(obs.length / 2));
        const avgFn = (arr: { value: number }[]) => arr.reduce((s, o) => s + o.value, 0) / arr.length;
        current  = avgFn(obs.slice(0, half));
        previous = avgFn(obs.slice(half, half * 2));
        metadata = { spot_price: Math.round(obs[0].value * 100) / 100 };
        break;
      }
      case "gold_price_yoy": {
        // Phase 3a: dropped the dead dataservices.imf.org IFS call (retired
        // endpoint — confirmed in the spec and by this code's own prior
        // behavior, since every path always fell through to this exact
        // Yahoo fallback anyway). Calls Yahoo directly now, no silent
        // always-failing detour first.
        const obs = await fetchYahooGold("2y");
        if (obs.length < 260) throw new Error(`gold_price_yoy: only ${obs.length} obs`);
        current  = (obs[0].value / obs[252].value - 1) * 100;
        previous = (obs[1].value / obs[253].value - 1) * 100;
        break;
      }
      case "wgc_gold_purchases_card": {
        // Same z-scoring methodology as computeGauge5() (z-score each year's
        // tonnage against the full-history mean/stdev) — reused, not
        // reinvented, so this card and Gauge 5 can never silently disagree
        // about what "above-average buying" means.
        const { data: rows } = await supabase
          .from("wgc_gold_purchases")
          .select("year, tonnes, is_actual")
          .order("year", { ascending: true });
        if (!rows || rows.length < 5) throw new Error(`wgc_gold_purchases_card: only ${rows?.length ?? 0} years of history`);
        const vals = rows.map((r) => Number(r.tonnes));
        const mu = vals.reduce((s, v) => s + v, 0) / vals.length;
        const sd = Math.sqrt(vals.reduce((s, v) => s + (v - mu) ** 2, 0) / vals.length) || 1;
        const latest = rows[rows.length - 1];
        const prior = rows[rows.length - 2];
        current = Number(latest.tonnes);
        previous = Number(prior.tonnes);
        const z = Math.round(((current - mu) / sd) * 100) / 100;
        metadata = { zscore: z, is_actual: latest.is_actual, year: latest.year };
        statusOverride = goldPurchasesZScoreStatus(z);
        break;
      }
      case "supabase_lei": {
        // Read latest 2 rows from lei_history (written by scrape-lei edge function)
        const { data: leiRows, error: leiErr } = await supabase
          .from("lei_history")
          .select("period_date, level, mom_pct")
          .order("period_date", { ascending: false })
          .limit(2);
        if (leiErr || !leiRows || leiRows.length < 2) return null;
        current  = Number(leiRows[0].mom_pct);
        previous = Number(leiRows[1].mom_pct);
        // is_survey: LEI is a composite index published by the Conference
        // Board — a genuine, finalized monthly release, just not a hard
        // government statistic like GDP/CPI/payrolls. NOT a "nowcast"
        // (a model-based estimate of a not-yet-released hard number, e.g.
        // GDPNow) — flagging it that way would mislabel solid data as
        // provisional. Flagged distinctly per #6 in the regime-calc work
        // order so the UI can note "survey/composite" vs. "hard release."
        metadata = { level: Number(leiRows[0].level), reference_period: leiRows[0].period_date, is_survey: true };
        break;
      }
      case "supabase_ism": {
        // Read latest 2 rows from ism_history (written by scrape-ism edge function)
        const { data: ismRows, error: ismErr } = await supabase
          .from("ism_history")
          .select("period_date, pmi, new_orders, prices")
          .order("period_date", { ascending: false })
          .limit(2);
        if (ismErr || !ismRows || ismRows.length < 2) return null;
        current  = Number(ismRows[0].pmi);
        previous = Number(ismRows[1].pmi);
        // is_survey: ISM PMI is a survey-based diffusion index — a real,
        // finalized monthly release from ISM's member survey, not a hard
        // government release like GDP/CPI, but also not a "nowcast" (a
        // model-based estimate standing in for a not-yet-released hard
        // number). See the identical note on supabase_lei above.
        metadata = {
          new_orders: ismRows[0].new_orders != null ? Number(ismRows[0].new_orders) : null,
          prices_paid: ismRows[0].prices != null ? Number(ismRows[0].prices) : null,
          reference_period: ismRows[0].period_date, is_survey: true,
        };
        break;
      }
      case "supabase_ism_services": {
        // Read latest 2 rows from ism_services_history (written by
        // scrape-ism-services) — mirrors supabase_ism (Manufacturing) above.
        const { data: ismsRows, error: ismsErr } = await supabase
          .from("ism_services_history")
          .select("period_date, pmi, business_activity, new_orders, prices")
          .order("period_date", { ascending: false })
          .limit(2);
        if (ismsErr || !ismsRows || ismsRows.length < 2) return null;
        current  = Number(ismsRows[0].pmi);
        previous = Number(ismsRows[1].pmi);
        metadata = {
          business_activity: ismsRows[0].business_activity != null ? Number(ismsRows[0].business_activity) : null,
          new_orders: ismsRows[0].new_orders != null ? Number(ismsRows[0].new_orders) : null,
          prices_paid: ismsRows[0].prices != null ? Number(ismsRows[0].prices) : null,
          reference_period: ismsRows[0].period_date, is_survey: true,
        };
        break;
      }
      case "supabase_gscpi": {
        // Read latest 2 rows from gscpi_history (written by ingest-gscpi
        // edge function, one ingest path — this function never re-fetches
        // the NY Fed file itself).
        const { data: gscpiRows, error: gscpiErr } = await supabase
          .from("gscpi_history")
          .select("period_date, value")
          .order("period_date", { ascending: false })
          .limit(2);
        if (gscpiErr || !gscpiRows || gscpiRows.length < 2) return null;
        current  = Number(gscpiRows[0].value);
        previous = Number(gscpiRows[1].value);
        metadata = { reference_period: gscpiRows[0].period_date };
        break;
      }
      case "supabase_paradigm_xref": {
        // Growth & Inflation Indicator Gaps spec, Phase 3. Cross-reference
        // from big_cycle_paradigm_raw_series (written by
        // update-big-cycle-paradigm-metrics) -- no second fetch, same
        // pattern as supabase_bigcycle_xref above. `previous` is the prior
        // quarter's row, giving a natural 3-month change via the existing
        // current/previous change-arrow mechanism (the spec's own "YoY or
        // 3M change where meaningful" alternative, with no new frontend
        // code needed).
        const { data: pxRows, error: pxErr } = await supabase
          .from("big_cycle_paradigm_raw_series")
          .select("obs_date, value")
          .eq("metric_key", ind.series!)
          .order("obs_date", { ascending: false })
          .limit(2);
        if (pxErr || !pxRows || pxRows.length < 2) return null;
        const scale = ind.scale ?? 1;
        current  = Number(pxRows[0].value) * scale;
        previous = Number(pxRows[1].value) * scale;
        metadata = { reference_period: pxRows[0].obs_date };
        // Market Cap/GDP refinement (Scott, 2026-11-20): a percentile-of-
        // own-history band instead of a fixed threshold -- needs the full
        // stored series (not just the latest 2 rows already fetched
        // above) to rank today's reading against. The daily live-bridged
        // row (today's non-quarter-aligned date) is part of this
        // metric's own real history by construction, same as every other
        // stored point, so it's included in the ranking set, not
        // excluded as a special case.
        if (ind.usePercentileStatus) {
          const { data: fullHistory } = await supabase
            .from("big_cycle_paradigm_raw_series")
            .select("value")
            .eq("metric_key", ind.series!);
          const historyValues = (fullHistory ?? []).map((r) => Number(r.value) * scale);
          const pct = percentileRank(current, historyValues);
          if (pct != null) {
            metadata = { ...metadata, percentile: pct };
            statusOverride = percentileStatus(pct);
          }
        }
        break;
      }
      case "supabase_liquidity": {
        // Read latest 2 non-null months from liquidity_monthly (written by
        // ingest-liquidity-data edge function); skip any trailing null months
        // (e.g. M2 not yet published) so the card always shows a real reading.
        const { data: liqRows, error: liqErr } = await supabase
          .from("liquidity_monthly")
          .select("month, total_composite_yoy, composite_zscore, stock_yoy, is_partial")
          .not("total_composite_yoy", "is", null)
          .order("month", { ascending: false })
          .limit(2);
        if (liqErr || !liqRows || liqRows.length < 2) return null;
        current  = Number(liqRows[0].total_composite_yoy);
        previous = Number(liqRows[1].total_composite_yoy);
        metadata = {
          zscore: liqRows[0].composite_zscore != null ? Number(liqRows[0].composite_zscore) : null,
          stock_yoy: liqRows[0].stock_yoy != null ? Number(liqRows[0].stock_yoy) : null,
          is_partial: liqRows[0].is_partial, period: liqRows[0].month,
        };
        break;
      }
      case "supabase_bigcycle_xref": {
        // Read a manually-tracked figure from big_cycle_metrics rather than
        // re-entering it here — Big Cycle owns the manual-entry UI for this value.
        // No snapshot history exists for manual Big Cycle metrics, so previous_value
        // mirrors current_value (flat, no change arrow) rather than faking a trend.
        const { data: bcRow, error: bcErr } = await supabase
          .from("big_cycle_metrics")
          .select("value_numeric, note, last_updated")
          .eq("key", "student_loan_delinquency")
          .maybeSingle();
        if (bcErr || !bcRow || bcRow.value_numeric == null) return null;
        current = Number(bcRow.value_numeric);
        previous = current;
        metadata = { source_note: bcRow.note, big_cycle_last_updated: bcRow.last_updated };
        break;
      }
      case "supabase_soma_duration": {
        // Weekly change in combined 5-10Y + >10Y SOMA par value — computed from
        // bucket-total snapshots (written by update-soma-holdings), not a single
        // stored delta, so this needs at least 3 distinct weekly snapshots to
        // report both a current and a previous week-over-week change.
        const { data: rows, error: somaErr } = await supabase
          .from("soma_holdings_by_maturity")
          .select("as_of_date, bucket, par_value_bn")
          .in("bucket", ["5-10Y", ">10Y"])
          .order("as_of_date", { ascending: false });
        if (somaErr || !rows) return null;
        const byDate = new Map<string, number>();
        for (const r of rows as { as_of_date: string; bucket: string; par_value_bn: number }[]) {
          byDate.set(r.as_of_date, (byDate.get(r.as_of_date) ?? 0) + Number(r.par_value_bn));
        }
        const dates = [...byDate.keys()].sort((a, b) => b.localeCompare(a));
        if (dates.length < 2) return null;
        current = byDate.get(dates[0])! - byDate.get(dates[1])!;
        previous = dates.length >= 3 ? byDate.get(dates[1])! - byDate.get(dates[2])! : current;

        const { data: shortRows } = await supabase
          .from("soma_holdings_by_maturity")
          .select("as_of_date, bucket, par_value_bn")
          .in("bucket", ["16-90D", "91D-1Y"])
          .in("as_of_date", [dates[0], dates[1]]);
        const shortByBucket: Record<string, { curr?: number; prev?: number }> = {};
        for (const r of (shortRows ?? []) as { as_of_date: string; bucket: string; par_value_bn: number }[]) {
          if (!shortByBucket[r.bucket]) shortByBucket[r.bucket] = {};
          if (r.as_of_date === dates[0]) shortByBucket[r.bucket].curr = Number(r.par_value_bn);
          else shortByBucket[r.bucket].prev = Number(r.par_value_bn);
        }
        const shortTermDelta = Object.entries(shortByBucket)
          .filter(([, v]) => v.curr != null && v.prev != null)
          .reduce((s, [, v]) => s + (v.curr! - v.prev!), 0);
        metadata = { as_of_date: dates[0], short_term_delta_bn: Math.round(shortTermDelta * 10) / 10 };
        break;
      }
      case "supabase_tic_official_share": {
        // Foreign Official share of total foreign UST holdings (level), from
        // monthly snapshots written by update-tic-holdings. Reports the
        // 12-month point change in that share; "previous" needs a 14th month
        // of history to give a real period-over-period arrow, so it mirrors
        // current until the table has accumulated enough rows (same pattern
        // as the manual Big Cycle cross-ref fields).
        const { data: rows, error: ticErr } = await supabase
          .from("tic_foreign_official_holdings")
          .select("as_of_month, grand_total_bn, foreign_official_bn")
          .order("as_of_month", { ascending: false });
        if (ticErr || !rows || rows.length < 13) return null;
        const shares = (rows as { as_of_month: string; grand_total_bn: number; foreign_official_bn: number }[])
          .map((r) => ({ month: r.as_of_month, share: Number(r.foreign_official_bn) / Number(r.grand_total_bn) * 100 }));
        current = Math.round((shares[0].share - shares[12].share) * 100) / 100;
        previous = shares.length >= 14 ? Math.round((shares[1].share - shares[13].share) * 100) / 100 : current;
        metadata = {
          latest_share_pct: Math.round(shares[0].share * 100) / 100,
          as_of_month: shares[0].month,
          yoy_change_pts: current,
        };
        break;
      }
      case "supabase_convenience_yield": {
        const tenor = Number(ind.series);
        const { data: rows, error: cyErr } = await supabase
          .from("convenience_yield_observations")
          .select("obs_date, convenience_bp, swap_rate_pct, treasury_yield_pct, is_proxy, source")
          .eq("tenor_years", tenor)
          .order("obs_date", { ascending: false })
          .limit(1100); // Pensford's feed carries a row per calendar day (weekends included, forward-filled) — 1100 safely spans 3 years back for the 1y/3y trailing averages (Phase 3c; was 400/~12mo, only enough for change_12m_bp)
        if (cyErr || !rows || rows.length < 2) return null;
        current = Number(rows[0].convenience_bp);
        previous = Number(rows[1].convenience_bp);
        const oneYearAgo = new Date(rows[0].obs_date + "T00:00:00Z");
        oneYearAgo.setUTCFullYear(oneYearAgo.getUTCFullYear() - 1);
        const cutoff = oneYearAgo.toISOString().slice(0, 10);
        const yearAgo = rows.find((r) => r.obs_date <= cutoff);

        // Phase 3c: status follows the trend (current level minus its own
        // trailing 1-year average), not the level's absolute sign — a
        // positive level that's falling toward zero is deteriorating even
        // though the old level-based statusFn would still call it "healthy."
        const avgFn = (arr: { convenience_bp: number }[]) => arr.reduce((s, r) => s + Number(r.convenience_bp), 0) / arr.length;
        const rows1y = rows.filter((r) => r.obs_date >= cutoff);
        const threeYearsAgo = new Date(rows[0].obs_date + "T00:00:00Z");
        threeYearsAgo.setUTCFullYear(threeYearsAgo.getUTCFullYear() - 3);
        const cutoff3y = threeYearsAgo.toISOString().slice(0, 10);
        const rows3y = rows.filter((r) => r.obs_date >= cutoff3y);
        const avg1y = rows1y.length ? avgFn(rows1y) : null;
        const avg3y = rows3y.length ? avgFn(rows3y) : null;
        if (avg1y != null) {
          statusOverride = convenienceYieldChangeStatus(current, avg1y);
        }

        metadata = {
          as_of_date: rows[0].obs_date,
          swap_rate_pct: Number(rows[0].swap_rate_pct),
          treasury_yield_pct: Number(rows[0].treasury_yield_pct),
          is_proxy: rows[0].is_proxy,
          source: rows[0].source,
          change_12m_bp: yearAgo ? Math.round((current - Number(yearAgo.convenience_bp)) * 100) / 100 : null,
          avg_1y_bp: avg1y != null ? Math.round(avg1y * 100) / 100 : null,
          avg_3y_bp: avg3y != null ? Math.round(avg3y * 100) / 100 : null,
        };
        break;
      }
      case "supabase_custody": {
        const { data: rows, error: custErr } = await supabase
          .from("foreign_custody_holdings")
          .select("obs_date, treasury_bn, change_13w_bn, change_52w_bn")
          .order("obs_date", { ascending: false })
          .limit(2);
        if (custErr || !rows || rows.length < 1 || rows[0].change_52w_bn == null) return null;
        current = Number(rows[0].change_52w_bn);
        previous = rows.length >= 2 && rows[1].change_52w_bn != null ? Number(rows[1].change_52w_bn) : current;
        metadata = {
          as_of_date: rows[0].obs_date,
          latest_level_bn: Number(rows[0].treasury_bn),
          change_13w_bn: rows[0].change_13w_bn != null ? Number(rows[0].change_13w_bn) : null,
          change_52w_bn: current,
        };
        break;
      }
      case "supabase_indirect_bidder": {
        // v1 Phase 4a: computeIndirectBidderSnapshot is the ONE place this
        // calculation lives — classifyDebtCycleStageV2's input and the
        // auction-demand trip-wire both call the exact same function.
        // v2 Phase 1: status is now a z-score against the metric's own
        // FULL history, not a fixed level — fetch everything (the live
        // table is ~180 rows for these two terms; 1000 is generous
        // headroom), not just enough for one trailing-6 window.
        // v3 Phase 1c: original_tenor + security_type instead of exact-
        // matching security_term, so reopenings are included.
        // TIPS-contamination fix (Scott, 2026-11-20): same reasoning as
        // supabase_bid_to_cover above -- must SELECT and filter
        // inflation_indexed, not rely on security_type alone.
        const { data: rows, error: auErr } = await supabase
          .from("treasury_auction_results")
          .select("auction_date, security_term, original_tenor, security_type, indirect_share_pct, inflation_indexed")
          .in("original_tenor", ["10Y", "30Y"])
          .in("security_type", ["Note", "Bond"])
          .eq("inflation_indexed", false)
          .not("indirect_share_pct", "is", null)
          .order("auction_date", { ascending: false })
          .limit(1000);
        if (auErr || !rows || !rows.length) return null;
        const snap0 = computeIndirectBidderSnapshot(rows as AuctionRow[], 0);
        const snap1 = computeIndirectBidderSnapshot(rows as AuctionRow[], 1);
        if (snap0.value == null) return null;
        current = snap0.value;
        previous = snap1.value ?? current;
        const fullSeries = computeIndirectBidderFullSeries(rows as AuctionRow[]);
        const z = zScoreOf(current, fullSeries.map((s) => s.value));
        if (z != null) statusOverride = indirectBidderCardStatus(z);
        metadata = {
          avg_10y_6auction_pct: snap0.avg10,
          avg_30y_6auction_pct: snap0.avg30,
          // v3 Phase 1d: data_as_of (not just the newest row overall --
          // the newest 10Y/30Y row actually folded into the computed
          // value) so a stale feed is visible on the card itself, not
          // just in rb_job_runs.
          data_as_of: rows[0].auction_date,
          zscore: z != null ? Math.round(z * 100) / 100 : null,
          full_history_readings: fullSeries.length,
        };
        // Live-site fix (Scott, 2026-11-20): override the z-score-derived
        // status with a visible "stale" badge once the feed is actually
        // stale -- same reasoning as supabase_bid_to_cover above.
        if (staleByDataAsOf(rows[0].auction_date)) statusOverride = "stale";
        break;
      }
      case "supabase_gold_real_corr": {
        const { data: rows, error: corrErr } = await supabase
          .from("gold_rate_correlation")
          .select("obs_date, corr_90d, corr_30d, corr_180d")
          .not("corr_90d", "is", null)
          .order("obs_date", { ascending: false })
          .limit(2);
        if (corrErr || !rows || !rows.length) return null;
        current = Number(rows[0].corr_90d);
        previous = rows.length >= 2 && rows[1].corr_90d != null ? Number(rows[1].corr_90d) : current;
        metadata = {
          as_of_date: rows[0].obs_date,
          corr_30d: rows[0].corr_30d != null ? Number(rows[0].corr_30d) : null,
          corr_180d: rows[0].corr_180d != null ? Number(rows[0].corr_180d) : null,
        };
        break;
      }
      case "supabase_stock_bond_corr": {
        const { data: rows, error: sbErr } = await supabase
          .from("stock_bond_correlation")
          .select("obs_date, corr_90d, corr_30d, corr_180d")
          .not("corr_90d", "is", null)
          .order("obs_date", { ascending: false })
          .limit(2);
        if (sbErr || !rows || !rows.length) return null;
        current = Number(rows[0].corr_90d);
        previous = rows.length >= 2 && rows[1].corr_90d != null ? Number(rows[1].corr_90d) : current;
        metadata = {
          as_of_date: rows[0].obs_date,
          corr_30d: rows[0].corr_30d != null ? Number(rows[0].corr_30d) : null,
          corr_180d: rows[0].corr_180d != null ? Number(rows[0].corr_180d) : null,
        };
        break;
      }
      case "yahoo_price_with_3m": {
        const obs = await fetchYahooTicker(ind.series!, ind.zscore ? "10y" : "1y");
        if (obs.length < 2) return null;
        // obs sorted desc: obs[0] = most recent
        current = obs[0].value;
        previous = obs[1].value;
        // 3M % change: find most recent obs at or before 3 months ago
        const cutoff = new Date(obs[0].date);
        cutoff.setMonth(cutoff.getMonth() - 3);
        const cutoffStr = cutoff.toISOString().slice(0, 10);
        const threeMAgo = obs.find(o => o.date <= cutoffStr);
        if (threeMAgo) {
          const pct = Math.round((current / threeMAgo.value - 1) * 10000) / 100;
          metadata = { change3m_pct: pct };
        }
        // Z-score: compute from 10y monthly averages
        if (ind.zscore) {
          const byMonth = new Map<string, number[]>();
          for (const o of obs) {
            const m = o.date.slice(0, 7);
            if (!byMonth.has(m)) byMonth.set(m, []);
            byMonth.get(m)!.push(o.value);
          }
          const monthlyVals = [...byMonth.values()].map(vs => vs.reduce((a, b) => a + b, 0) / vs.length);
          const mean = monthlyVals.reduce((a, b) => a + b, 0) / monthlyVals.length;
          const std = Math.sqrt(monthlyVals.reduce((s, v) => s + (v - mean) ** 2, 0) / monthlyVals.length);
          const zscore = std > 0 ? Math.round((current - mean) / std * 100) / 100 : null;
          metadata = { ...metadata, zscore };
        }
        break;
      }
      default: return null;
    }
    const round = (n: number) => Math.round(n * 1000) / 1000;
    const now = new Date().toISOString();
    return {
      name: ind.name, layer: ind.layer, layer_name: ind.layer_name,
      description: ind.description, fred_series_id: ind.fred_series_id,
      unit: ind.unit, data_source: ind.data_source, sort_order: ind.sort_order,
      current_value: round(current), previous_value: round(previous),
      change_value: round(current - previous), status: statusOverride ?? ind.statusFn(current),
      last_fetched_at: now, updated_at: now,
      ...(metadata ? { metadata } : {}),
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error(`[macro] ${ind.name}:`, msg);
    fetchErrors[ind.name] = msg;
    return null;
  }
}

// CBO's rough current estimate of potential real GDP growth (~1.8–2.0%);
// update periodically as CBO revises its own estimate. A crossover barely
// above the slow line no longer counts as "growing" on its own — it must
// also clear a minimum gap AND not be running meaningfully below potential,
// so a decelerating-but-technically-positive read (e.g. 2.39% vs 2.28%, the
// live case that motivated this) correctly resolves to the growth-down side
// of the quadrant instead of "Expanding."
const POTENTIAL_GDP_GROWTH = 1.9;
// Empirically recalibrated (dead-band-recalibration spec) via the new
// supabase/functions/growth-axis-backtest walk-forward tool, swept against
// real FRED GDPC1 history — 0.15pp fired a "real" crossover on 78% of
// quarters at barely-better-than-coinflip 57% 1Q-ahead directional
// hit-rate; 0.80pp (~the gap series' own historical stdev) plateaus around
// 72% hit-rate at a still-reasonable signal frequency. Kept in sync with
// the identical constant in lib/simulatorKeys.js/get-regime-analysis/
// run-backtest.
const GROWTH_MIN_GAP = 0.80; // pp — fast line must clear the slow line by more than this
const POTENTIAL_FLOOR_FRACTION = 0.85; // fast line must be at least this fraction of potential

// Dead band for the inflation crossover's up/down read. Empirically
// recalibrated the same way as GROWTH_MIN_GAP above — 0.20pp fired on 56%
// of months at 55% hit-rate. Unlike growth, a finer sweep (0.80-1.10pp)
// found NO plateau for inflation — hit-rate climbed steadily and roughly
// monotonically the whole way (68% at 0.80pp -> 75% at 1.00pp -> 81% at
// 1.10pp -> 85% at 1.20pp), unlike growth's flat 70-73% band across
// 0.75-0.90pp. 1.00pp is a deliberate compromise, not CPI's own empirical
// ceiling — see lib/simulatorKeys.js's fuller rationale. Kept in sync with
// the identical constant in lib/simulatorKeys.js/get-regime-analysis.
const CPI_MIN_GAP = 1.00; // pp

// The Fed's actual inflation mandate, not an arbitrary round number. Kept in
// sync with the identical constant in lib/simulatorKeys.js/get-regime-analysis.
const FED_INFLATION_TARGET = 2.0;

// 3-period-forecast follow-up: horizon-matched historical MAE from
// supabase/functions/growth-axis-backtest's real, large-sample backtest
// (fullHistory naiveMAE at each horizonQ/horizonM, at the current
// GROWTH_MIN_GAP/CPI_MIN_GAP calibration) — index 0 = 1 period ahead, index
// 1 = 2 periods, index 2 = 3 periods. Error legitimately grows with horizon
// (a flat anchor gets less reliable further out); all three horizons still
// share the SAME point forecast, only the band widens. Static references,
// not recomputed on every ingestion run; re-run growth-axis-backtest at
// horizonQ=1,2,3 / horizonM=1,2,3 and update these if the dead-band
// calibration ever changes again.
const GDP_FORECAST_ERROR_BAND_PP = [0.93, 1.28, 1.56]; // Q+1, Q+2, Q+3
const CPI_FORECAST_ERROR_BAND_PP = [0.40, 0.53, 0.64]; // M+1, M+2, M+3

// The point forecast is the SAME level-anchored value for every axis
// state (Accelerating/Decelerating/Persistence) — momentum-decay
// extrapolation was tested and disproven twice over (see
// growth-axis-backtest's biasCorrection/directional-accuracy results).
// Persistence already has its own persistenceConfidence; a real
// Accelerating/Decelerating call on the Structural axis has no existing
// confidence score to reuse (only the Forward Signal panels' consensus()
// scores do) — this is the real-signal mirror of persistenceConfidence's
// own math: how far PAST the dead-band edge the gap sits, as a percentage
// of one more dead-band-width beyond the threshold, capped at 100.
function axisConviction(gap: number, minGap: number): number {
  return Math.max(0, Math.min(100, Math.round(((Math.abs(gap) - minGap) / minGap) * 100)));
}

function addMonths(dateStr: string, months: number): string {
  const d = new Date(dateStr + "T00:00:00Z");
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1)).toISOString().slice(0, 10);
}

// Upserts one production forecast per (series, issue_date, horizon_n) —
// idempotent on same-day re-runs. forecast_value/naive_forecast_value are
// stored identically by design (see macro_forecast_log's table comment);
// kept as two columns only for schema flexibility if that ever changes.
async function logForecast(
  series: "gdp" | "cpi", issueDate: string, targetDate: string, horizonLabel: string, horizonN: 1 | 2 | 3,
  forecastValue: number, errorBandPp: number, confidence: number | null,
  state: "accelerating" | "decelerating" | "persistence",
): Promise<void> {
  const v = Math.round(forecastValue * 100) / 100;
  const { error } = await supabase.from("macro_forecast_log").upsert({
    series, issue_date: issueDate, target_date: targetDate, horizon_label: horizonLabel, horizon_n: horizonN,
    forecast_value: v, naive_forecast_value: v,
    error_band_pp: errorBandPp, confidence, state,
  }, { onConflict: "series,issue_date,horizon_n", ignoreDuplicates: false });
  if (error) console.error(`[forecast_log] upsert ${series} h${horizonN}:`, error);
}

// Set per-request from ?backfillActuals=1 — see the call site in
// updateCurrentRegimeHistory. Off by default so the sequential-UPDATE
// walk below stays out of the automatic hot path, matching this file's
// existing convention for self-triggered backfills.
let BACKFILL_ACTUALS = false;

// Fills actual_value for pending forecasts once the real print for
// target_date has landed — an EXACT date match against the raw FRED
// series, never estimated or interpolated (same "skip, don't guess"
// philosophy as growth-axis-backtest's own walk-forward). Idempotent: only
// touches rows where actual_value is still null.
async function backfillForecastActuals(): Promise<void> {
  try {
    // Capped per run. Each pending row costs its own sequential UPDATE
    // round-trip, and this function had a 154-row backlog built up while
    // the `now` ReferenceError above kept it from running at all (Oct 29
    // -> Dec 5). Fixing that bug made this reachable again, and draining
    // the whole backlog in one invocation pushed the worker over its
    // compute limit (HTTP 546, reproduced three times). The backlog drains
    // over consecutive daily runs instead; steady-state is 6 new rows/day,
    // comfortably under the cap.
    const BACKFILL_MAX_PER_RUN = 40;
    const { data: pending } = await supabase
      .from("macro_forecast_log")
      .select("id, series, target_date")
      .is("actual_value", null)
      .lte("target_date", new Date().toISOString().slice(0, 10))
      .order("target_date", { ascending: true })
      .limit(BACKFILL_MAX_PER_RUN);
    if (!pending || pending.length === 0) return;

    const seriesFredId: Record<string, string> = { gdp: "GDPC1", cpi: "CPIAUCSL" };
    const obsCache = new Map<string, { date: string; value: number }[]>();
    for (const row of pending as { id: number; series: string; target_date: string }[]) {
      const fredId = seriesFredId[row.series];
      if (!fredId) continue;
      if (!obsCache.has(fredId)) {
        // 12 quarterly (GDP) / 30 monthly (CPI) observations comfortably
        // covers a 1Q/3mo-ahead target plus the extra year of lookback
        // findYearAgo needs for its own date-matched comparator.
        obsCache.set(fredId, await fetchFredObs(fredId, row.series === "gdp" ? 12 : 30));
      }
      const obs = obsCache.get(fredId)!;
      const exact = obs.find((o) => o.date === row.target_date);
      if (!exact) continue; // not released yet, or a gap — skip, don't guess
      const ya = findYearAgo(obs, row.target_date);
      if (!ya) continue;
      const actualYoy = Math.round((exact.value / ya.value - 1) * 100 * 100) / 100;
      const { error } = await supabase
        .from("macro_forecast_log")
        .update({ actual_value: actualYoy, actual_filled_at: new Date().toISOString() })
        .eq("id", row.id);
      if (error) console.error(`[forecast_log] backfill id=${row.id}:`, error);
    }
  } catch (e) { console.error("[forecast_log] actuals backfill:", e); }
}

// Labor veto for the growth axis: a GDP crossover that would otherwise read
// "Expanding" gets pulled down when the labor market is actively cracking,
// on a 2-of-3 majority of the same thresholds used for those indicators'
// own status badges elsewhere in this file — see lib/simulatorKeys.js's
// isLaborDeteriorating (canonical copy; kept in sync manually). Any null
// input doesn't vote; fewer than 2 votes present skips the veto.
function isLaborDeteriorating(payrolls3mAvg: number | null, unemploymentTrend: number | null, joblessClaimsTrend: number | null): boolean {
  const votes = [
    payrolls3mAvg      != null ? payrolls3mAvg < 0        : null,
    unemploymentTrend  != null ? unemploymentTrend > 0.1  : null,
    joblessClaimsTrend != null ? joblessClaimsTrend > 0   : null,
  ].filter((v): v is boolean => v !== null);
  if (votes.length < 2) return false;
  return votes.filter(Boolean).length >= 2;
}

// Replaces the old Direction/Level tiebreaker (resolveAxisUp) per the
// dead-band-persistence spec: a gap inside the dead band no longer
// coin-flips a direction via a secondary signal — it's an explicit
// Persistence state with its own confidence (100% at dead-band center,
// 0% at the edge). Mirrors resolveAxisState in lib/simulatorKeys.js and
// get-regime-analysis's identical function — kept in sync manually. Used
// only by updateCurrentRegimeHistory's structural_key/market_key (the live
// "today" computation); backfillRegimeHistory's historical loop below
// still calls the shared detectRegimeKey, unchanged — a different use
// case with different data. See the dead-band-persistence spec.
type AxisState = { up: boolean | null; persistence: boolean; persistenceConfidence: number | null };
function resolveAxisState(gap: number, minGap: number): AxisState {
  if (gap > minGap) return { up: true, persistence: false, persistenceConfidence: null };
  if (gap < -minGap) return { up: false, persistence: false, persistenceConfidence: null };
  const distanceFromCenter = Math.min(Math.abs(gap) / minGap, 1);
  return { up: null, persistence: true, persistenceConfidence: Math.round((1 - distanceFromCenter) * 100) };
}

function detectRegimeKey(
  gdpYoy: number, cpiYoy: number, gdp3y: number, inflThreshold: number,
  laborInputs?: { payrolls3mAvg: number | null; unemploymentTrend: number | null; joblessClaimsTrend: number | null },
): string {
  const growing = (gdpYoy - gdp3y > GROWTH_MIN_GAP) && (gdpYoy > POTENTIAL_GDP_GROWTH * POTENTIAL_FLOOR_FRACTION)
    && !(laborInputs && isLaborDeteriorating(laborInputs.payrolls3mAvg, laborInputs.unemploymentTrend, laborInputs.joblessClaimsTrend));
  const rising  = cpiYoy > inflThreshold;
  if (growing && !rising) return "rg_fi";
  if (growing && rising)  return "rg_ri";
  if (!growing && rising) return "fg_ri";
  return "fg_fi";
}

async function backfillRegimeHistory(): Promise<void> {
  try {
    // Skip if we already have recent data (2020+)
    const { data: recentCheck } = await supabase.from("macro_regime_history").select("period_date").gte("period_date", "2020-01-01").limit(1);
    if ((recentCheck?.length ?? 0) > 0) return;

    // Fetch desc (most recent first) for last 25 years, then reverse to chronological
    const [gdpRes, cpiRes, breRes] = await Promise.all([
      fetch(`${FRED}?series_id=GDPC1&api_key=${apiKey}&sort_order=desc&limit=110&file_type=json`),
      fetch(`${FRED}?series_id=CPIAUCSL&api_key=${apiKey}&sort_order=desc&limit=300&file_type=json`),
      fetch(`${FRED}?series_id=T10YIE&api_key=${apiKey}&frequency=m&aggregation_method=avg&sort_order=desc&limit=300&file_type=json`),
    ]);
    const [gdpJson, cpiJson, breJson] = await Promise.all([gdpRes.json(), cpiRes.json(), breRes.json()]);
    const parseObs = (json: { observations: { date: string; value: string }[] }) =>
      (json.observations as { date: string; value: string }[])
        .filter(o => o.value !== "." && o.value !== "")
        .map(o => ({ date: o.date, value: parseFloat(o.value) }))
        .filter(o => !isNaN(o.value))
        .reverse();
    const gdpObs = parseObs(gdpJson);
    const cpiObs = parseObs(cpiJson);
    const breObs = parseObs(breJson);

    // Monthly CPI YoY
    const cpiYoySeries: { year: number; month: number; yoy: number }[] = [];
    for (const cur of cpiObs) {
      const d = new Date(cur.date);
      const ya = cpiObs.find(o => {
        const od = new Date(o.date);
        return od.getUTCFullYear() === d.getUTCFullYear() - 1 && od.getUTCMonth() === d.getUTCMonth();
      });
      if (!ya) continue;
      cpiYoySeries.push({ year: d.getUTCFullYear(), month: d.getUTCMonth(), yoy: (cur.value / ya.value - 1) * 100 });
    }

    // Quarterly GDP YoY
    const gdpYoySeries: { date: string; year: number; quarter: number; yoy: number }[] = [];
    for (const cur of gdpObs) {
      const d = new Date(cur.date);
      const ya = gdpObs.find(o => {
        const od = new Date(o.date);
        return od.getUTCFullYear() === d.getUTCFullYear() - 1 && od.getUTCMonth() === d.getUTCMonth();
      });
      if (!ya) continue;
      gdpYoySeries.push({ date: cur.date, year: d.getUTCFullYear(), quarter: Math.floor(d.getUTCMonth() / 3) + 1, yoy: (cur.value / ya.value - 1) * 100 });
    }

    // T10YIE by YYYY-MM
    const breMap = new Map<string, number>();
    for (const b of breObs) {
      const d = new Date(b.date);
      breMap.set(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`, b.value);
    }

    const r2 = (n: number) => Math.round(n * 100) / 100;
    const now = new Date().toISOString();
    const historyRows: Record<string, unknown>[] = [];

    for (let qi = 15; qi < gdpYoySeries.length; qi++) {
      const gq = gdpYoySeries[qi];
      // GDP fast/slow crossover: 2-quarter avg vs 4-quarter avg, same as the
      // live path (see "GDP Growth (2Q/4Q Avg)" indicators).
      const gdpFast = (gdpYoySeries[qi].yoy + gdpYoySeries[qi - 1].yoy) / 2;
      const gdpSlow = gdpYoySeries.slice(qi - 3, qi + 1).reduce((s, r) => s + r.yoy, 0) / 4;

      const qCpi = cpiYoySeries.filter(m => m.year === gq.year && m.month >= (gq.quarter - 1) * 3 && m.month < gq.quarter * 3);
      if (qCpi.length === 0) continue;
      // This quarter's own within-quarter average already IS a ~3-month
      // average — the fast line of the CPI crossover, same role as the live
      // "CPI Growth (3M Avg)" indicator.
      const cpiFast = qCpi.reduce((s, m) => s + m.yoy, 0) / qCpi.length;

      // CPI slow line: trailing 9-month average, spanning 3 quarters — not
      // degenerate against cpiFast since it covers 2 additional quarters.
      const endMn = gq.year * 12 + (gq.quarter * 3 - 1);
      const cpiSlowSlice = cpiYoySeries.filter(m => { const mn = m.year * 12 + m.month; return mn >= endMn - 8 && mn <= endMn; });
      if (cpiSlowSlice.length < 7) continue;
      const cpiSlow = cpiSlowSlice.reduce((s, m) => s + m.yoy, 0) / cpiSlowSlice.length;

      let breSum = 0, breCount = 0;
      for (let m = 0; m < 3; m++) {
        const mn = (gq.quarter - 1) * 3 + m + 1;
        const bv = breMap.get(`${gq.year}-${String(mn).padStart(2, "0")}`);
        if (bv != null) { breSum += bv; breCount++; }
      }
      const breakeven = breCount > 0 ? breSum / breCount : null;
      const periodDate = `${gq.year}-${String((gq.quarter - 1) * 3 + 1).padStart(2, "0")}-01`;

      historyRows.push({
        period_date: periodDate,
        gdp_yoy: r2(gq.yoy), cpi_yoy: r2(cpiFast),
        breakeven: breakeven != null ? r2(breakeven) : null,
        gdp_3y_avg: r2(gdpSlow), cpi_3y_avg: r2(cpiSlow),
        structural_key: detectRegimeKey(gdpFast, cpiFast, gdpSlow, cpiSlow),
        market_key: detectRegimeKey(gdpFast, cpiFast, gdpSlow, breakeven ?? cpiSlow),
        forward_key: null, forward_confidence: null, updated_at: now,
      });
    }

    for (let i = 0; i < historyRows.length; i += 50) {
      const { error } = await supabase.from("macro_regime_history").upsert(historyRows.slice(i, i + 50), { onConflict: "period_date", ignoreDuplicates: false });
      if (error) console.error("[regime_history] backfill upsert:", error);
    }
    console.log(`[regime_history] backfilled ${historyRows.length} quarters`);
  } catch (e) { console.error("[regime_history] backfill:", e); }
}

type FwdSig = {
  name: string; w: number; vote: (v: number) => number;
  usePct3m?: boolean; usePP3m?: boolean; useShortPct?: boolean; useSpfSpread?: boolean | string; useMetaField?: string;
  // When set, this signal only participates (and only then does its weight
  // count) while getVolShock(sourceName ?? name) is true — an explicit
  // override, not a silent blend into the always-on 3-month term.
  shockGate?: boolean; sourceName?: string;
};

// ── Forward Signal: Near-Term (2-3mo) & Medium-Term (6-18mo) panels ────────
// Split per the forward-signal two-horizon spec — see the identical
// NEARTERM_*/MEDTERM_* arrays and rationale comments in lib/simulatorKeys.js
// (app/macro/page.jsx). Kept in sync manually (same quadruplicated-logic
// convention as the Structural/Market classifiers elsewhere in this file).
const NEARTERM_G: FwdSig[] = [
  { name: "GDPNow", w: 0.20, vote: v => v > 2.5 ? 1 : v >= 1.0 ? 0 : -1 },
  { name: "ISM Manufacturing PMI", w: 0.15, useMetaField: "new_orders", vote: v => v > 55 ? 1 : v >= 50 ? 0 : -1 },
  { name: "ISM Services PMI", w: 0.10, useMetaField: "new_orders", vote: v => v > 55 ? 1 : v >= 50 ? 0 : -1 },
  { name: "Initial Jobless Claims Trend", w: 0.15, vote: v => v < 0 ? 1 : v <= 5 ? 0 : -1 },
  { name: "Payrolls (3M Avg)", w: 0.15, vote: v => v > 100 ? 1 : v >= 0 ? 0 : -1 },
  { name: "Retail Sales (YoY)", w: 0.10, vote: v => v >= 2 ? 1 : v >= 0 ? 0 : -1 },
  { name: "Unemployment Rate Trend", w: 0.05, vote: v => v < -0.05 ? 1 : v <= 0.05 ? 0 : -1 },
  { name: "HY Credit Spread (OAS)", w: 0.05, vote: v => v < 4 ? 1 : v <= 6 ? 0 : -1 },
  { name: "US Total Liquidity Composite", w: 0.05, vote: v => v > 0 ? 1 : v > -3 ? 0 : -1 },
];
const NEARTERM_I: FwdSig[] = [
  { name: "CPI (YoY)", w: 0.20, usePP3m: true, vote: v => v < -0.5 ? -1 : v > 0.5 ? 1 : 0 },
  { name: "PPI (YoY)", w: NEARTERM_PPI_WEIGHT, usePP3m: true, vote: v => v < -NEARTERM_PPI_PP3M_THRESHOLD ? -1 : v > NEARTERM_PPI_PP3M_THRESHOLD ? 1 : 0 },
  { name: "WTI Crude Oil", w: 0.10, usePct3m: true, vote: v => v > 5 ? 1 : v >= -5 ? 0 : -1 },
  { name: "WTI Crude Oil (Shock)", sourceName: "WTI Crude Oil", w: 0.15, useShortPct: true, shockGate: true, vote: v => v > 10 ? 1 : v < -10 ? -1 : 0 },
  { name: "Copper Price", w: 0.10, usePct3m: true, vote: v => v > 5 ? 1 : v >= -5 ? 0 : -1 },
  { name: "DXY", w: 0.10, usePct3m: true, vote: v => v > 5 ? -1 : v < -5 ? 1 : 0 },
  { name: "Consumer Inflation Expectations", w: 0.10, useMetaField: "umich_1yr", vote: v => v > 4 ? 1 : v >= 2.5 ? 0 : -1 },
  { name: "Tariff Inflation Impact", w: 0.05, vote: v => v > 0.30 ? 1 : v > 0.10 ? 0 : -1 },
];
const NEARTERM_THRESH = 0.15;

const MEDTERM_G: FwdSig[] = [
  { name: "2yr/10yr Yield Spread", w: 0.20, vote: v => v > 0.5 ? 1 : v >= 0 ? 0 : -1 },
  { name: "3mo/10yr Yield Spread", w: 0.10, vote: v => v > 1 ? 1 : v >= 0 ? 0 : -1 },
  { name: "Sr Loan Officer Survey", w: 0.15, vote: v => v < 15 ? 1 : v <= 35 ? 0 : -1 },
  { name: "Building Permits", w: 0.15, usePct3m: true, vote: v => v > 3 ? 1 : v >= -3 ? 0 : -1 },
  { name: "UMich Consumer Sentiment", w: 0.15, vote: v => v > 80 ? 1 : v >= 60 ? 0 : -1 },
  { name: "Output Gap", w: 0.10, vote: v => v > 0.5 ? 1 : v >= -0.5 ? 0 : -1 },
  { name: "C&I Loan Growth (YoY)", w: 0.10, vote: v => v > 5 ? 1 : v >= 0 ? 0 : -1 },
  { name: "Real GDP Growth", w: 0.05, useSpfSpread: "spf_consensus_gdp_fwd", vote: v => v > 0.2 ? 1 : v >= -0.2 ? 0 : -1 },
];
const MEDTERM_I: FwdSig[] = [
  { name: "10Y Breakeven Inflation", w: 0.26, vote: v => v > FED_INFLATION_TARGET ? 1 : v >= 1.5 ? 0 : -1 },
  { name: "10-Year Expected Inflation", w: 0.16, vote: v => v > 2.5 ? 1 : v >= 1.5 ? 0 : -1 },
  { name: "Unit Labor Costs (YoY)", w: 0.21, vote: v => v > 4 ? 1 : v >= 2 ? 0 : -1 },
  { name: "M2 Growth (YoY)", w: 0.10, vote: v => v > 8 ? 1 : v >= 3 ? 0 : -1 },
  { name: "Capacity Utilization", w: 0.16, vote: v => v > 80 ? 1 : v >= 74 ? 0 : -1 },
  { name: "Tariff Inflation Impact", w: 0.11, vote: v => v > 0.30 ? 1 : v > 0.10 ? 0 : -1 },
];
const MEDTERM_THRESH = 0.10;

function computeEdgeForwardPanel(rows: ProcessedRow[], G: FwdSig[], I: FwdSig[], THRESH: number): { forwardKey: string | null; confidence: number | null } {
  const get = (name: string) => { const r = rows.find(r => r.name === name); return r?.current_value != null ? Number(r.current_value) : null; };
  // 3-month % change stored in metadata by level_with_3m processor
  const getPct3m = (name: string) => {
    const r = rows.find(r => r.name === name);
    const v = (r?.metadata as Record<string, unknown> | undefined)?.change3m_pct;
    return v != null ? Number(v) : null;
  };
  // 3-month percentage-POINT change in a YoY rate, stored in metadata by the
  // yoy_monthly_with_3m processor (CPI/PPI) — distinct from getPct3m above,
  // which is a relative % change appropriate for price LEVELS, not rates.
  const getPP3m = (name: string) => {
    const r = rows.find(r => r.name === name);
    const v = (r?.metadata as Record<string, unknown> | undefined)?.change3m_pp;
    return v != null ? Number(v) : null;
  };
  // ~3-week momentum and the shock-vol flag, stored in metadata by the
  // level_with_shock processor (WTI) — see #4 in the regime-calc work order.
  const getShortPct = (name: string) => {
    const r = rows.find(r => r.name === name);
    const v = (r?.metadata as Record<string, unknown> | undefined)?.change_short_pct;
    return v != null ? Number(v) : null;
  };
  const getVolShock = (name: string): boolean => {
    const r = rows.find(r => r.name === name);
    return !!(r?.metadata as Record<string, unknown> | undefined)?.vol_shock;
  };
  // Spread between the actual reading and its SPF consensus forecast
  // (stamped onto the indicator's own metadata by update-spf-forecasts) —
  // positive means the economy is beating what forecasters expected. `field`
  // selects nearest-available (spf_consensus_gdp) vs pure multi-quarter-
  // ahead (spf_consensus_gdp_fwd, MEDTERM_G's "GDP vs SPF (fwd)").
  const getSpfSpread = (name: string, field: string): number | null => {
    const r = rows.find(r => r.name === name);
    const actual = r?.current_value != null ? Number(r.current_value) : null;
    const consensus = (r?.metadata as Record<string, unknown> | undefined)?.[field];
    return actual != null && consensus != null ? actual - Number(consensus) : null;
  };
  const getMetaField = (name: string, key: string): number | null => {
    const r = rows.find(r => r.name === name);
    const v = (r?.metadata as Record<string, unknown> | undefined)?.[key];
    return typeof v === "number" ? v : null;
  };
  type ScoreSig = { w: number; vote: number | null };
  const scoreGroup = (sigs: FwdSig[]): { signals: ScoreSig[]; score: number | null } => {
    let weighted = 0, totalW = 0;
    const signals: ScoreSig[] = sigs.map(s => {
      const source = s.sourceName ?? s.name;
      if (s.shockGate && !getVolShock(source)) return { w: s.w, vote: null };
      const val = s.useSpfSpread ? getSpfSpread(source, typeof s.useSpfSpread === "string" ? s.useSpfSpread : "spf_consensus_gdp")
        : s.useMetaField ? getMetaField(source, s.useMetaField)
        : s.useShortPct ? getShortPct(source)
        : s.usePct3m ? getPct3m(source)
        : s.usePP3m ? getPP3m(source)
        : get(source);
      if (val == null) return { w: s.w, vote: null };
      const v = s.vote(val);
      weighted += v * s.w; totalW += s.w;
      return { w: s.w, vote: v };
    });
    return { signals, score: totalW > 0 ? weighted / totalW : null };
  };
  const growth = scoreGroup(G);
  const infl   = scoreGroup(I);
  const dir = (s: number | null) => s == null ? null : s > THRESH ? "up" : s < -THRESH ? "down" : "neutral";
  const rawGDir = dir(growth.score);
  const rawIDir = dir(infl.score);
  // Dead-band-persistence spec: no sign-fallback — a neutral score is
  // Persistence, not a coin-flipped Up/Down (mirrors app/macro/page.jsx's
  // computeForwardSignal and get-regime-analysis's computePanel).
  const gDir = rawGDir === "neutral" ? null : rawGDir;
  const iDir = rawIDir === "neutral" ? null : rawIDir;
  const forwardKey =
    gDir === "up"   && iDir === "down" ? "rg_fi" :
    gDir === "up"   && iDir === "up"   ? "rg_ri" :
    gDir === "down" && iDir === "up"   ? "fg_ri" :
    gDir === "down" && iDir === "down" ? "fg_fi" : null;
  if (!forwardKey) return { forwardKey: null, confidence: null };
  const consensus = (sigs: ScoreSig[], d: string) => {
    const target = d === "up" ? 1 : -1;
    let agreed = 0, total = 0;
    for (const s of sigs) { if (s.vote == null) continue; total += s.w; if (s.vote === target) agreed += s.w; }
    return total > 0 ? Math.round(agreed / total * 100) : null;
  };
  const gConf = consensus(growth.signals, gDir!);
  const iConf = consensus(infl.signals, iDir!);
  let confidence = gConf != null && iConf != null ? Math.round((gConf + iConf) / 2) : null;
  // Vol-regime cross-check: VIX/MOVE are countercyclical (rise in downturns,
  // fall in expansions) — ties to the GROWTH direction specifically, kept in
  // sync with the identical logic in app/macro/page.jsx and get-regime-analysis.
  if (confidence != null) {
    const vixChg = getPct3m("VIX");
    const moveChg = getPct3m("MOVE Index");
    const trends = [vixChg, moveChg].filter((v): v is number => v != null);
    if (trends.length) {
      const avgTrend = trends.reduce((s, v) => s + v, 0) / trends.length;
      if (avgTrend > 5 || avgTrend < -5) {
        const volRising = avgTrend > 5;
        const confirms = (gDir === "down" && volRising) || (gDir === "up" && !volRising);
        confidence = Math.max(0, Math.min(100, confidence + (confirms ? 5 : -8)));
      }
    }
  }
  return { forwardKey, confidence };
}

function computeEdgeFwdSignals(rows: ProcessedRow[]): {
  nearTerm: { forwardKey: string | null; confidence: number | null };
  mediumTerm: { forwardKey: string | null; confidence: number | null };
} {
  return {
    nearTerm: computeEdgeForwardPanel(rows, NEARTERM_G, NEARTERM_I, NEARTERM_THRESH),
    mediumTerm: computeEdgeForwardPanel(rows, MEDTERM_G, MEDTERM_I, MEDTERM_THRESH),
  };
}

async function backfillForwardSignals(): Promise<void> {
  try {
    const now = new Date();
    const curQStart = `${now.getUTCFullYear()}-${String(Math.floor(now.getUTCMonth() / 3) * 3 + 1).padStart(2, "0")}-01`;
    const { data: pending } = await supabase.from("macro_regime_history").select("period_date").is("forward_key", null).lt("period_date", curQStart).limit(1);
    if (!pending?.length) return;

    const fm = (id: string, extra = "") =>
      fetch(`${FRED}?series_id=${id}&api_key=${apiKey}&sort_order=desc&limit=320${extra}&file_type=json`)
        .then(r => r.json())
        .then((j: { observations: { date: string; value: string }[] }) =>
          (j.observations ?? []).filter(o => o.value !== "." && o.value !== "")
            .map(o => ({ date: o.date, value: parseFloat(o.value) }))
            .filter(o => !isNaN(o.value)).reverse()
        );

    const [t10y2y, t10y3m, baml, mich, t10yie, copper, wti, sloos, usslind, busloans, ppiaco, m2sl, uranium] = await Promise.all([
      fm("T10Y2Y",       "&frequency=m&aggregation_method=avg"),
      fm("T10Y3M",       "&frequency=m&aggregation_method=avg"),
      fm("BAMLH0A0HYM2", "&frequency=m&aggregation_method=avg"),
      fm("MICH"),
      fm("T10YIE",       "&frequency=m&aggregation_method=avg"),
      fm("PCOPPUSDM"),
      fm("DCOILWTICO",   "&frequency=m&aggregation_method=avg"),
      fm("DRTSCILM",     "&frequency=q"),
      fm("USSLIND"),
      fm("BUSLOANS"),
      fm("PPIACO"),
      fm("M2SL"),
      fm("PURANUSDM"),
    ]);
    // Silver: no reliable FRED monthly series; fetch Yahoo SI=F and convert to monthly
    let silver: { date: string; value: number }[] = [];
    try {
      const raw = await fetchYahooTicker("SI=F", "10y");
      const byMonth = new Map<string, number[]>();
      for (const o of raw) {
        const m = o.date.slice(0, 7);
        if (!byMonth.has(m)) byMonth.set(m, []);
        byMonth.get(m)!.push(o.value);
      }
      silver = [...byMonth.entries()]
        .map(([date, vals]) => ({ date: date + "-01", value: vals.reduce((s, v) => s + v, 0) / vals.length }))
        .sort((a, b) => a.date.localeCompare(b.date));
    } catch { /* silver signals will be null in backfill */ }

    const bm = (obs: { date: string; value: number }[]) => {
      const m = new Map<string, number>();
      for (const o of obs) m.set(o.date.slice(0, 7), o.value);
      return m;
    };
    // SLOOS is quarterly — remap from quarter-start to quarter-end month key
    const mkSloos = new Map<string, number>();
    for (const o of sloos) {
      const d = new Date(o.date);
      const em = d.getUTCMonth() + 3; // 0-indexed start + 3 = 1-indexed end
      mkSloos.set(`${d.getUTCFullYear()}-${String(em).padStart(2, "0")}`, o.value);
    }
    const yoy = (obs: { date: string; value: number }[]) => {
      const m = new Map<string, number>();
      for (const o of obs) {
        const d = new Date(o.date);
        const yaKey = `${d.getUTCFullYear() - 1}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
        const ya = obs.find(x => x.date.slice(0, 7) === yaKey);
        if (ya) m.set(o.date.slice(0, 7), (o.value / ya.value - 1) * 100);
      }
      return m;
    };

    const mkT10y2y = bm(t10y2y), mkT10y3m = bm(t10y3m), mkBaml = bm(baml);
    const mkMich = bm(mich), mkT10yie = bm(t10yie), mkCopper = bm(copper), mkWti = bm(wti);
    const mkUsslind = bm(usslind), mkBusYoY = yoy(busloans), mkPpiYoY = yoy(ppiaco), mkM2YoY = yoy(m2sl);
    const mkSilver = bm(silver), mkUranium = bm(uranium);

    type MapSig = { map: Map<string, number>; w: number; vote: (v: number) => number };
    const GS: MapSig[] = [
      { map: mkT10y2y,  w: 0.25, vote: v => v > 0.5 ? 1 : v >= 0    ? 0 : -1 },
      { map: mkT10y3m,  w: 0.20, vote: v => v > 1   ? 1 : v >= 0    ? 0 : -1 },
      { map: mkSloos,   w: 0.20, vote: v => v < 15  ? 1 : v <= 35   ? 0 : -1 },
      { map: mkUsslind, w: 0.15, vote: v => v > 0   ? 1 : v >= -0.3 ? 0 : -1 },
      { map: mkBaml,    w: 0.10, vote: v => v < 4   ? 1 : v <= 6    ? 0 : -1 },
      { map: mkBusYoY,  w: 0.10, vote: v => v > 5   ? 1 : v >= 0    ? 0 : -1 },
    ];
    const IS: MapSig[] = [
      { map: mkMich,    w: 0.20, vote: v => v > 4    ? 1 : v >= 2.5 ? 0 : -1 },
      { map: mkT10yie,  w: 0.20, vote: v => v > FED_INFLATION_TARGET ? 1 : v >= 1.5 ? 0 : -1 },
      { map: mkCopper,  w: 0.15, vote: v => v > 9000 ? 1 : v >= 7000 ? 0 : -1 },
      { map: mkWti,     w: 0.15, vote: v => v > 90   ? 1 : v >= 70  ? 0 : -1 },
      { map: mkSilver,  w: 0.10, vote: v => v > 35   ? 1 : v >= 25  ? 0 : -1 },
      { map: mkUranium, w: 0.10, vote: v => v > 75   ? 1 : v >= 50  ? 0 : -1 },
      { map: mkPpiYoY,  w: 0.05, vote: v => v > 3    ? 1 : v >= 0   ? 0 : -1 },
      { map: mkM2YoY,   w: 0.05, vote: v => v > 8    ? 1 : v >= 3   ? 0 : -1 },
    ];
    type ScoreSig = { w: number; vote: number | null };
    const sg = (sigs: MapSig[], mk: string): { signals: ScoreSig[]; score: number | null } => {
      let weighted = 0, totalW = 0;
      const signals: ScoreSig[] = sigs.map(s => {
        const val = s.map.get(mk);
        if (val == null) return { w: s.w, vote: null };
        const v = s.vote(val); weighted += v * s.w; totalW += s.w;
        return { w: s.w, vote: v };
      });
      return { signals, score: totalW > 0 ? weighted / totalW : null };
    };
    const fwd = (mk: string): { forwardKey: string | null; confidence: number | null } => {
      const g = sg(GS, mk), inf = sg(IS, mk);
      const THRESH = 0.10; // dead band — see #8 in the regime-calc work order
      const dir = (s: number | null) => s == null ? null : s > THRESH ? "up" : s < -THRESH ? "down" : "neutral";
      const rawGd = dir(g.score), rawId = dir(inf.score);
      // fall back to sign when score is in the neutral band
      const gd = rawGd === "neutral" ? (g.score! >= 0 ? "up" : "down") : rawGd;
      const id = rawId === "neutral" ? (inf.score! >= 0 ? "up" : "down") : rawId;
      const fk = gd === "up" && id === "down" ? "rg_fi" : gd === "up" && id === "up" ? "rg_ri" : gd === "down" && id === "up" ? "fg_ri" : gd === "down" && id === "down" ? "fg_fi" : null;
      if (!fk) return { forwardKey: null, confidence: null };
      const cons = (sigs: ScoreSig[], d: string) => { const t = d === "up" ? 1 : -1; let a = 0, tot = 0; for (const s of sigs) { if (s.vote == null) continue; tot += s.w; if (s.vote === t) a += s.w; } return tot > 0 ? Math.round(a / tot * 100) : null; };
      const gc = cons(g.signals, gd!), ic = cons(inf.signals, id!);
      return { forwardKey: fk, confidence: gc != null && ic != null ? Math.round((gc + ic) / 2) : null };
    };

    const { data: rows } = await supabase.from("macro_regime_history").select("period_date").is("forward_key", null).lt("period_date", curQStart).order("period_date");
    if (!rows?.length) return;
    const updates = rows.map(r => {
      const d = new Date(r.period_date);
      const endMon = String(d.getUTCMonth() + 3).padStart(2, "0");
      const mk = `${d.getUTCFullYear()}-${endMon}`;
      const { forwardKey, confidence } = fwd(mk);
      return { period_date: r.period_date, forward_key: forwardKey, forward_confidence: confidence };
    });
    for (let i = 0; i < updates.length; i += 50) {
      await supabase.from("macro_regime_history").upsert(updates.slice(i, i + 50), { onConflict: "period_date" });
    }
    console.log(`[fwd_history] backfilled ${updates.length} forward signals`);
  } catch (e) { console.error("[fwd_history]", e); }
}

async function updateCurrentRegimeHistory(processedRows: ProcessedRow[]): Promise<void> {
  try {
    // Wall-clock reference for the 3-period-forecast block below (issueDate
    // and cpiPeriodDate). Previously used there as a bare `now` that was
    // never declared in this scope -- every other `const now` in this file
    // belongs to a different function -- so the whole function threw
    // "ReferenceError: now is not defined" at that point, silently caught
    // by the surrounding try/catch, leaving macro_regime_history's current
    // row never updated. Must be a Date (not an ISO string): the uses below
    // call .toISOString()/.getUTCFullYear()/.getUTCMonth() on it.
    const now = new Date();
    const gdpRow  = processedRows.find(r => r.name === "Real GDP Growth");
    const cpiRow  = processedRows.find(r => r.name === "CPI (YoY)");
    const breRow  = processedRows.find(r => r.name === "10Y Breakeven Inflation");
    const gdpFastRow = processedRows.find(r => r.name === "GDP Growth (2Q Avg)");
    const gdpSlowRow = processedRows.find(r => r.name === "GDP Growth (4Q Avg)");
    const cpiFastRow = processedRows.find(r => r.name === "CPI Growth (3M Avg)");
    const cpiSlowRow = processedRows.find(r => r.name === "CPI Growth (9M Avg)");
    const payrollsRow    = processedRows.find(r => r.name === "Payrolls (3M Avg)");
    const unrateTrendRow = processedRows.find(r => r.name === "Unemployment Rate Trend");
    const claimsTrendRow = processedRows.find(r => r.name === "Initial Jobless Claims Trend");
    if (!gdpRow || !cpiRow) return;

    // Consumer Inflation Expectations is not in processedRows (it's written by updateConsumerExpectations
    // which runs after this function). Read it from macro_indicators so computeEdgeFwdSignal uses the
    // same value the frontend sees — keeping both numbers in sync.
    const rowsForSignal = [...processedRows];
    if (!rowsForSignal.find(r => r.name === "Consumer Inflation Expectations")) {
      const { data: ceRow } = await supabase
        .from("macro_indicators")
        .select("name, layer, layer_name, description, fred_series_id, unit, data_source, sort_order, current_value, previous_value, change_value, status, last_fetched_at, updated_at, metadata")
        .eq("name", "Consumer Inflation Expectations")
        .single();
      if (ceRow) rowsForSignal.push(ceRow as unknown as ProcessedRow);
    }

    // gdpYoy/cpiYoy (raw single-period readings) are stored for display/history
    // only — the regime CALL itself now comes from the fast/slow MA crossover
    // below, not from comparing the raw reading against a baseline. A single
    // noisy print could flip the old current-vs-baseline test; requiring the
    // fast line to actually cross the slow line demands a real, sustained
    // shift instead.
    const gdpYoy = Number(gdpRow.current_value);
    const cpiYoy = Number(cpiRow.current_value);
    const bre     = breRow     ? Number(breRow.current_value)     : null;
    const gdpFast = gdpFastRow ? Number(gdpFastRow.current_value) : gdpYoy;
    const gdpSlow = gdpSlowRow ? Number(gdpSlowRow.current_value) : 0;
    const cpiFast = cpiFastRow ? Number(cpiFastRow.current_value) : cpiYoy;
    const cpiSlow = cpiSlowRow ? Number(cpiSlowRow.current_value) : cpiYoy;
    const laborInputs = {
      payrolls3mAvg:      payrollsRow?.current_value    != null ? Number(payrollsRow.current_value)    : null,
      unemploymentTrend:  unrateTrendRow?.current_value  != null ? Number(unrateTrendRow.current_value)  : null,
      joblessClaimsTrend: claimsTrendRow?.current_value  != null ? Number(claimsTrendRow.current_value)  : null,
    };

    // periodDate must be the GDP quarter gdpYoy actually describes, not
    // wall-clock "now" -- GDPC1 releases lag ~1 month behind the quarter
    // they report, so during that lag window "now"'s calendar quarter is
    // ahead of the quarter the current reading is still describing (e.g.
    // a run on Oct 29 before Q3's advance estimate lands would stamp
    // "2026-10-01" on what is still Q2's 2.19% reading -- exactly the bug
    // that produced a mislabeled row this session). gdpRow.metadata.
    // reference_period is the real FRED observation date for this exact
    // reading (set in the yoy_quarterly case, same field get-gdp-crossover-
    // history dates its own rows by), so use that instead of deriving a
    // date independently.
    const periodDate = gdpRow.metadata?.reference_period as string | undefined;
    if (!periodDate) {
      console.error("[regime_history] gdpRow.metadata.reference_period missing -- skipping to avoid mis-dating this row");
      return;
    }
    const r2 = (n: number) => Math.round(n * 100) / 100;

    const { nearTerm, mediumTerm } = computeEdgeFwdSignals(rowsForSignal);
    // Growth axis shared by structural_key AND market_key below — both read
    // the identical GDP fast/slow crossover, so both must resolve the SAME
    // dead-band state (Persistence when Stable, not a coin-flipped Down).
    // See the dead-band-persistence spec and its predecessor's carryover-bug
    // fix (Market Expectations never got the fix Structural received).
    const structuralGrowthAxis = resolveAxisState(gdpFast - gdpSlow, GROWTH_MIN_GAP);
    const structuralInflAxis = resolveAxisState(cpiFast - cpiSlow, CPI_MIN_GAP);
    const structGrowthUp = structuralGrowthAxis.up === true
      && !isLaborDeteriorating(laborInputs.payrolls3mAvg, laborInputs.unemploymentTrend, laborInputs.joblessClaimsTrend);

    await supabase.from("macro_regime_history").upsert({
      period_date: periodDate,
      gdp_yoy: r2(gdpYoy), cpi_yoy: r2(cpiYoy),
      breakeven: bre != null ? r2(bre) : null,
      // Columns keep their original names but now hold the slow-line (4Q/9M
      // avg) side of the crossover, not a 3-year average or a single prior
      // period — see detectRegimeKey's call below for the actual fast/slow pair.
      gdp_3y_avg: r2(gdpSlow), cpi_3y_avg: r2(cpiSlow),
      // Structural regime: inlined here rather than calling the shared
      // detectRegimeKey (still used, unchanged, by backfillRegimeHistory's
      // historical reconstruction below) — the growth axis is the SAME
      // gap-vs-dead-band test the Structural Growth panel displays
      // (rateOfChangeLabel === "Accelerating"), not a separately-computed
      // test. This used to also require clearing the potential-GDP floor,
      // which the panel's own label never checked, so the live page's
      // Structural regime read and its own Structural Growth panel could
      // disagree on the identical fast/slow pair. See the regime-table
      // dead-band bug fix and the follow-up request to stop having an
      // independent GDP-state read.
      // Dead-band-persistence spec: null (not a forced quadrant) whenever
      // either axis is Persistence — the fast/slow gap never cleared its
      // dead band, so there's no real Up/Down to report.
      structural_key: (structuralGrowthAxis.persistence || structuralInflAxis.persistence) ? null : (() => {
        return structGrowthUp ? (structuralInflAxis.up ? "rg_ri" : "rg_fi") : (structuralInflAxis.up ? "fg_ri" : "fg_fi");
      })(),
      // Market regime: use breakeven vs the Fed's own FED_INFLATION_TARGET
      // (2%, not an arbitrary 2.5%) — is market pricing sustained inflation
      // above the Fed's real mandate? cpiYoy > breakeven means markets expect
      // disinflation, not that inflation is surprising upside. Growth leg
      // reuses structuralGrowthAxis/structGrowthUp — the IDENTICAL crossover
      // as the structural regime above, not a separately-computed test (see
      // the carryover-bug comment above structGrowthUp's definition). Market's
      // inflation leg is a plain level comparison, not dead-band-gated, so it
      // has no Persistence state of its own — only the growth leg can force
      // market_key to null.
      market_key: structuralGrowthAxis.persistence ? null : (() => {
        const mktInflUp = (bre ?? FED_INFLATION_TARGET) > FED_INFLATION_TARGET;
        return structGrowthUp ? (mktInflUp ? "rg_ri" : "rg_fi") : (mktInflUp ? "fg_ri" : "fg_fi");
      })(),
      forward_key: mediumTerm.forwardKey,
      forward_confidence: mediumTerm.confidence,
      nearterm_forward_key: nearTerm.forwardKey,
      nearterm_forward_confidence: nearTerm.confidence,
      updated_at: new Date().toISOString(),
    }, { onConflict: "period_date", ignoreDuplicates: false });

    // 3-period-forecast follow-up: log today's production forecast for each
    // series at 3 simultaneous horizons (GDP: Q+1/Q+2/Q+3; CPI: M+1/M+2/
    // M+3) — real forecasts only, never backtest replays (those live
    // solely in growth-axis-backtest's stateless reports). All three
    // horizons share the SAME point value (gdpFast/cpiFast, the flat
    // anchor) and the SAME state/confidence (a statement about TODAY's
    // classification, which doesn't change by how far out you're looking)
    // — only target_date and the horizon-matched error band differ.
    // Reuses the SAME structuralGrowthAxis/structuralInflAxis just
    // computed above for the regime classification, so the forecast's
    // state can never drift from what the Structural crossover panel
    // itself shows.
    const issueDate = now.toISOString().slice(0, 10);
    // Anchored to TODAY's calendar month, not cpiFastRow's own (lagged,
    // ~1-2mo behind) reference_period — CPI's reporting lag means "M+1
    // from the data's own vintage" can land BEFORE today's calendar date
    // (confirmed live: 2026-08-01 while today was 2026-09-04), which isn't
    // a future forecast at all. GDP's periodDate below has the same
    // calendar-anchored property already (built from `now`, not from the
    // data's vintage) — this keeps both series' horizons genuinely
    // forward-looking and anchored the same way.
    const cpiPeriodDate = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;

    const gdpState = structuralGrowthAxis.persistence ? "persistence" : structuralGrowthAxis.up ? "accelerating" : "decelerating";
    const gdpConfidence = structuralGrowthAxis.persistence
      ? structuralGrowthAxis.persistenceConfidence
      : axisConviction(gdpFast - gdpSlow, GROWTH_MIN_GAP);
    const cpiState = structuralInflAxis.persistence ? "persistence" : structuralInflAxis.up ? "accelerating" : "decelerating";
    const cpiConfidence = structuralInflAxis.persistence
      ? structuralInflAxis.persistenceConfidence
      : axisConviction(cpiFast - cpiSlow, CPI_MIN_GAP);

    for (const h of [1, 2, 3] as const) {
      await logForecast(
        "gdp", issueDate, addMonths(periodDate, h * 3), `Q+${h}`, h,
        gdpFast, GDP_FORECAST_ERROR_BAND_PP[h - 1], gdpConfidence, gdpState,
      );
      await logForecast(
        "cpi", issueDate, addMonths(cpiPeriodDate, h), `M+${h}`, h,
        cpiFast, CPI_FORECAST_ERROR_BAND_PP[h - 1], cpiConfidence, cpiState,
      );
    }

    // Opt-in only. This walks pending rows one sequential UPDATE at a
    // time, and it is NOT what the `now` bug above was blocking in any
    // way users notice -- the six logForecast upserts just above are.
    // Re-enabling it by default pushed this already-heavy function over
    // the edge worker's compute limit (HTTP 546 on every invocation,
    // where the pre-fix 06:00 run returned 200), so it now runs only when
    // explicitly asked for:
    //   POST /functions/v1/fetch-macro-data?backfillActuals=1
    // Drain the 154-row backlog that accumulated during the Oct 29 - Dec 5
    // outage with a few of those calls, spaced out.
    if (BACKFILL_ACTUALS) await backfillForecastActuals();
  } catch (e) { console.error("[regime_history] current update:", e); }
}

async function updateCurrentYearLongCycle(processedRows: ProcessedRow[]): Promise<void> {
  const currentYear = new Date().getFullYear();
  const priorYear = currentYear - 1;
  const cpiRow = processedRows.find(r => r.name === "CPI (YoY)");
  const m2Row  = processedRows.find(r => r.name === "M2 Growth (YoY)");
  if (!cpiRow || !m2Row) return;
  let nominalGdpYoy: number | null = null;
  try {
    const obs = await fetchFredObs("GDP", 8);
    const yoy = yoyPair(obs);
    if (yoy) nominalGdpYoy = Math.round(yoy.current * 100) / 100;
  } catch (e) { console.error("[macro] nominal GDP fetch:", e); }
  if (nominalGdpYoy === null) return;
  const { data: priorRow } = await supabase.from("macro_debt_cycle").select("debt_to_gdp_pct").eq("year", priorYear).single();
  const priorDebtGdp: number | null = priorRow?.debt_to_gdp_pct ?? null;
  const debtGrowthProxy = m2Row.current_value;
  const estimatedDebtGdp = priorDebtGdp != null
    ? Math.round(priorDebtGdp * ((1 + debtGrowthProxy / 100) / (1 + nominalGdpYoy / 100)) * 10) / 10
    : null;
  const debtUpdate: Record<string, number> = {
    nominal_gdp_yoy: nominalGdpYoy,
    cpi_yoy_annual: Math.round(cpiRow.current_value * 100) / 100,
  };
  if (estimatedDebtGdp !== null) debtUpdate.debt_to_gdp_pct = estimatedDebtGdp;
  const { error: debtErr } = await supabase.from("macro_debt_cycle").upsert({ year: currentYear, ...debtUpdate }, { onConflict: "year", ignoreDuplicates: false });
  if (debtErr) console.error("[macro] debt_cycle upsert:", debtErr);
  const { error: creditErr } = await supabase.from("macro_credit_cycle").upsert({ year: currentYear, total_debt_growth_yoy: Math.round(debtGrowthProxy * 100) / 100 }, { onConflict: "year", ignoreDuplicates: false });
  if (creditErr) console.error("[macro] credit_cycle upsert:", creditErr);
}

async function computeGauge1(): Promise<void> {
  try {
    const [dspicRows, dspicMonthly, gdpObs] = await Promise.all([
      fetchFredAnnual("DSPIC96"), fetchFred("DSPIC96", 1), fetchFred("GDP", 2),
    ]);
    if (!dspicRows.length || !gdpObs.length) return;
    const latestGdpB = gdpObs[0]; const latestDspicB = dspicMonthly[0] ?? null;
    const { data: debtData } = await supabase.from("macro_debt_cycle").select("year, total_nonfinancial_t, debt_to_gdp_pct").not("debt_to_gdp_pct", "is", null).order("year");
    if (!debtData?.length) return;
    const dgAll = debtData.map(r => Number(r.debt_to_gdp_pct));
    const dgMean = dgAll.reduce((s, v) => s + v, 0) / dgAll.length;
    const dgSd = Math.sqrt(dgAll.reduce((s, v) => s + (v - dgMean) ** 2, 0) / dgAll.length) || 1;
    const dspicByYear = Object.fromEntries(dspicRows.map(r => [r.year, r.value])) as Record<number, number>;
    type DiRow = { year: number; ratio: number };
    const diSeries: DiRow[] = debtData
      .filter(r => r.total_nonfinancial_t != null && dspicByYear[r.year] != null)
      .map(r => ({ year: r.year, ratio: (Number(r.total_nonfinancial_t) * 1000) / dspicByYear[r.year] }));
    if (diSeries.length < 10) return;
    const diAll = diSeries.map(r => r.ratio);
    const diMean = diAll.reduce((s, v) => s + v, 0) / diAll.length;
    const diSd = Math.sqrt(diAll.reduce((s, v) => s + (v - diMean) ** 2, 0) / diAll.length) || 1;
    const diByYear = Object.fromEntries(diSeries.map(r => [r.year, r.ratio])) as Record<number, number>;
    const r3 = (n: number) => Math.round(n * 1000) / 1000;
    for (const row of debtData.filter(r => r.year >= 2022)) {
      const dspic = dspicByYear[row.year] ?? latestDspicB;
      if (dspic == null) continue;
      let diRatio = diByYear[row.year];
      if (diRatio == null) {
        const estimatedNtT = (Number(row.debt_to_gdp_pct) / 100) * (latestGdpB / 1000);
        diRatio = (estimatedNtT * 1000) / dspic;
      }
      const z_debt_gdp = r3((Number(row.debt_to_gdp_pct) - dgMean) / dgSd);
      const z_debt_income = r3((diRatio - diMean) / diSd);
      const gauge1 = r3((z_debt_gdp + z_debt_income) / 2);
      const { error } = await supabase.from("dalio_gauge_readings").upsert({ year: row.year, z_debt_gdp, z_debt_income, gauge1 }, { onConflict: "year" });
      if (error) console.error(`[gauge1] ${row.year}:`, error);
    }
  } catch (e) { console.error("[gauge1]", e); }
}

async function computeGauge2(): Promise<void> {
  try {
    const r4 = (n: number) => Math.round(n * 10000) / 10000;
    const avg = (arr: number[]) => arr.reduce((s, v) => s + v, 0) / arr.length;
    const stdev = (arr: number[], mu: number) =>
      Math.sqrt(arr.reduce((s, v) => s + (v - mu) ** 2, 0) / arr.length) || 1;
    const zs = (v: number, mu: number, sd: number) => (v - mu) / sd;
    const [t10y3mObs, dbaaObs, dgs10Obs, cfnaiObs] = await Promise.all([
      fetchFredObsMonthly("T10Y3M", 600),
      fetchFredObsMonthly("DBAA",   800),
      fetchFredObsMonthly("DGS10",  800),
      fetchFredObs("CFNAI",         700),
    ]);
    const [drtscObs, tdspObs] = await Promise.all([
      fetchFredObs("DRTSCILM", 100),
      fetchFredObs("TDSP",     100),
    ]);
    const dgs10Map = new Map(dgs10Obs.map((o: { date: string; value: number }) => [o.date, o.value]));
    const baaSpreadObs = dbaaObs
      .filter((o: { date: string; value: number }) => dgs10Map.has(o.date))
      .map((o: { date: string; value: number }) => ({ date: o.date, value: o.value - (dgs10Map.get(o.date) as number) }));
    if (t10y3mObs.length < 24 || baaSpreadObs.length < 24 || drtscObs.length < 8 || tdspObs.length < 8 || cfnaiObs.length < 24) {
      console.error("[gauge2] insufficient historical data"); return;
    }
    const t10y3mVals = t10y3mObs.map((o: { value: number }) => o.value);
    const baaVals    = baaSpreadObs.map((o: { value: number }) => o.value);
    const drtscVals  = drtscObs.map((o: { value: number }) => o.value);
    const tdspVals   = tdspObs.map((o: { value: number }) => o.value);
    const cfnaiVals  = cfnaiObs.map((o: { value: number }) => o.value);
    const muT = avg(t10y3mVals); const sdT = stdev(t10y3mVals, muT);
    const muB = avg(baaVals);    const sdB = stdev(baaVals,    muB);
    const muD = avg(drtscVals);  const sdD = stdev(drtscVals,  muD);
    const muTD= avg(tdspVals);   const sdTD= stdev(tdspVals,   muTD);
    const muC = avg(cfnaiVals);  const sdC = stdev(cfnaiVals,  muC);
    const zYieldCurve  = r4(-zs(t10y3mVals[0], muT, sdT));
    const zHYSpread    = r4( zs(baaVals[0],     muB, sdB));
    const zLendingStds = r4( zs(drtscVals[0],   muD, sdD));
    const zDebtService = r4( zs(tdspVals[0],   muTD,sdTD));
    const zLEI         = r4(-zs(cfnaiVals[0],   muC, sdC));
    const gauge2 = r4(0.25*zYieldCurve + 0.25*zHYSpread + 0.20*zLendingStds + 0.15*zDebtService + 0.15*zLEI);
    const currentYear = new Date().getFullYear();
    const { error } = await supabase.from("dalio_gauge_readings").upsert(
      { year: currentYear, z_yield_curve: zYieldCurve, z_hy_spread: zHYSpread, z_lending_stds: zLendingStds, z_debt_service: zDebtService, z_lei_momentum: zLEI, gauge2 },
      { onConflict: "year" }
    );
    if (error) console.error("[gauge2] upsert:", error);
  } catch (e) { console.error("[gauge2]", e); }
}

async function computeGauge3(): Promise<void> {
  try {
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const r4 = (n: number) => Math.round(n * 10000) / 10000;
    const currentYear = new Date().getFullYear();
    const [cpiAnnual, coreCpiAnnual, gdpcAnnual] = await Promise.all([
      fetchFredAnnual("CPIAUCSL"), fetchFredAnnual("CPILFESL"), fetchFredAnnual("GDPC1"),
    ]);
    const yoyFromAnnual = (rows: { year: number; value: number }[]): Record<number, number> => {
      const out: Record<number, number> = {};
      for (let i = 1; i < rows.length; i++) {
        if (rows[i - 1].value > 0) out[rows[i].year] = r2((rows[i].value / rows[i - 1].value - 1) * 100);
      }
      return out;
    };
    const cpiHistYoy = yoyFromAnnual(cpiAnnual);
    const coreCpiHistYoy = yoyFromAnnual(coreCpiAnnual);
    const realGdpHistYoy = yoyFromAnnual(gdpcAnnual);
    const histYears = [...new Set([...Object.keys(cpiHistYoy).map(Number), ...Object.keys(realGdpHistYoy).map(Number)])].filter(y => y < currentYear).sort((a, b) => a - b);
    for (const yr of histYears) {
      const upd: Record<string, unknown> = { year: yr };
      if (cpiHistYoy[yr] != null) upd.cpi_yoy_annual = cpiHistYoy[yr];
      if (coreCpiHistYoy[yr] != null) upd.core_cpi_yoy_annual = coreCpiHistYoy[yr];
      if (realGdpHistYoy[yr] != null) upd.real_gdp_yoy = realGdpHistYoy[yr];
      await supabase.from("macro_debt_cycle").upsert(upd, { onConflict: "year", ignoreDuplicates: false });
    }
    try {
      const [cpiObs, coreObs] = await Promise.all([fetchFredObs("CPIAUCSL", 28), fetchFredObs("CPILFESL", 28)]);
      const obsToYoy = (obs: { date: string; value: number }[]): number[] => {
        const byDate = Object.fromEntries(obs.map(o => [o.date, o.value]));
        return obs
          .filter(o => { const d = new Date(o.date); const ya = new Date(Date.UTC(d.getUTCFullYear()-1, d.getUTCMonth(), 1)).toISOString().slice(0,10); return byDate[ya] != null; })
          .map(o => { const d = new Date(o.date); const ya = new Date(Date.UTC(d.getUTCFullYear()-1, d.getUTCMonth(), 1)).toISOString().slice(0,10); return (o.value / byDate[ya] - 1) * 100; });
      };
      const cpiYoys = obsToYoy(cpiObs); const coreYoys = obsToYoy(coreObs);
      if (cpiYoys.length >= 1) {
        const cpiSpot = r2(cpiYoys[0]);
        const coreSpot = coreYoys.length >= 1 ? r2(coreYoys[0]) : null;
        const upd: Record<string, unknown> = { year: currentYear, cpi_yoy_annual: cpiSpot };
        if (coreSpot != null) upd.core_cpi_yoy_annual = coreSpot;
        await supabase.from("macro_debt_cycle").upsert(upd, { onConflict: "year", ignoreDuplicates: false });
      }
    } catch (e) { console.error("[gauge3] CPI 12mo:", e); }
    try {
      const gdpcObs = await fetchFredObs("GDPC1", 10);
      const byDate = Object.fromEntries(gdpcObs.map(o => [o.date, o.value]));
      const gdpcYoys = gdpcObs
        .filter(o => { const d = new Date(o.date); return byDate[new Date(Date.UTC(d.getUTCFullYear()-1,d.getUTCMonth(),1)).toISOString().slice(0,10)] != null; })
        .map(o => { const d = new Date(o.date); const ya = byDate[new Date(Date.UTC(d.getUTCFullYear()-1,d.getUTCMonth(),1)).toISOString().slice(0,10)]; return (o.value/ya-1)*100; });
      if (gdpcYoys.length >= 1) {
        const gdpSpot = r2(gdpcYoys[0]);
        await supabase.from("macro_debt_cycle").upsert({ year: currentYear, real_gdp_yoy: gdpSpot }, { onConflict: "year", ignoreDuplicates: false });
      }
    } catch (e) { console.error("[gauge3] real GDP 4q:", e); }
    const { data: computed, error: viewErr } = await supabase.from("macro_debt_cycle_computed").select("year,avg3_real,avg3_cpi");
    if (viewErr || !computed?.length) { console.error("[gauge3] view:", viewErr); return; }
    const mean  = (arr: number[]) => arr.reduce((s, v) => s + v, 0) / arr.length;
    const stdev = (arr: number[], mu: number) => Math.sqrt(arr.reduce((s, v) => s + (v - mu) ** 2, 0) / arr.length) || 1;
    const rVals = computed.filter(r => r.avg3_real != null).map(r => Number(r.avg3_real));
    const cVals = computed.filter(r => r.avg3_cpi  != null).map(r => Number(r.avg3_cpi));
    const muR = mean(rVals); const sdR = stdev(rVals, muR);
    const muC = mean(cVals); const sdC = stdev(cVals, muC);
    const upserts = computed.filter(r => r.avg3_real != null && r.avg3_cpi != null).map(r => {
      const zReal = r4((Number(r.avg3_real) - muR) / sdR);
      const zCpi  = r4((Number(r.avg3_cpi)  - muC) / sdC);
      return { year: r.year, z_real_growth_3yr: zReal, z_cpi_3yr: zCpi, gauge3: r4((zCpi - zReal) / 2) };
    });
    const { error } = await supabase.from("dalio_gauge_readings").upsert(upserts, { onConflict: "year" });
    if (error) console.error("[gauge3] upsert:", error);
  } catch (e) { console.error("[gauge3]", e); }
}

async function updateIncomeSeries(): Promise<void> {
  try {
    const fredRows = await fetchFredAnnual("MEFAINUSA672N");
    if (fredRows.length < 2) return;
    fredRows.sort((a, b) => a.year - b.year);
    const latestFredYear = fredRows[fredRows.length - 1].year;
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const fredUpserts = [];
    for (let i = 1; i < fredRows.length; i++) {
      const yr = fredRows[i].year; const curr = fredRows[i].value; const prev = fredRows[i-1].value;
      fredUpserts.push({ year: yr, real_median_family_income_2024: Math.round(curr), income_yoy: r2((curr/prev-1)*100) });
    }
    await supabase.from("macro_income").upsert(fredUpserts, { onConflict: "year" });
    const currentYear = new Date().getFullYear();
    if (latestFredYear < currentYear) {
      const { data: hudRows } = await supabase.from("hud_national_mfi").select("fiscal_year, national_mfi").gte("fiscal_year", latestFredYear).order("fiscal_year");
      if (hudRows?.length) {
        const hudByYear = Object.fromEntries(hudRows.map(r => [r.fiscal_year, r.national_mfi]));
        const hudUpserts = [];
        for (let yr = latestFredYear + 1; yr <= currentYear; yr++) {
          const hudCurr = hudByYear[yr]; const hudPrev = hudByYear[yr-1];
          if (!hudCurr || !hudPrev) continue;
          hudUpserts.push({ year: yr, income_yoy: r2((hudCurr/hudPrev-1)*100) });
        }
        if (hudUpserts.length) await supabase.from("macro_income").upsert(hudUpserts, { onConflict: "year" });
      }
    }
    try {
      const tdspRows = await fetchFredAnnual("TDSP");
      if (tdspRows.length) await supabase.from("macro_income").upsert(tdspRows.map(r => ({ year: r.year, debt_service_pct: r2(r.value) })), { onConflict: "year" });
    } catch (e) { console.error("[income] TDSP annual:", e); }
    try {
      const tdspLatest = await fetchFredObs("TDSP", 4);
      if (tdspLatest.length) {
        const latest = tdspLatest[0];
        const obsYear = parseInt(latest.date.slice(0, 4));
        if (obsYear >= currentYear) await supabase.from("macro_income").upsert({ year: obsYear, debt_service_pct: r2(latest.value), debt_service_as_of: latest.date }, { onConflict: "year" });
      }
    } catch (e) { console.error("[income] TDSP latest:", e); }
  } catch (e) { console.error("[income]", e); }
}

async function computeGauge4(): Promise<void> {
  try {
    const [{ data: debtRows, error: dErr }, { data: incomeRows, error: iErr }] = await Promise.all([
      supabase.from("macro_credit_cycle").select("year, total_debt_growth_yoy").not("total_debt_growth_yoy", "is", null).order("year"),
      supabase.from("macro_income").select("year, income_yoy").not("income_yoy", "is", null).order("year"),
    ]);
    if (dErr || iErr || !debtRows?.length || !incomeRows?.length) return;
    const mean  = (arr: number[]) => arr.reduce((s, v) => s + v, 0) / arr.length;
    const stdev = (arr: number[], mu: number) => Math.sqrt(arr.reduce((s, v) => s + (v - mu) ** 2, 0) / (arr.length - 1)) || 1;
    const debtVals = debtRows.map(r => Number(r.total_debt_growth_yoy));
    const incVals  = incomeRows.map(r => Number(r.income_yoy));
    const muD = mean(debtVals); const sdD = stdev(debtVals, muD);
    const muI = mean(incVals);  const sdI = stdev(incVals,  muI);
    const incByYear = Object.fromEntries(incomeRows.map(r => [r.year, Number(r.income_yoy)]));
    const r4 = (n: number) => Math.round(n * 10000) / 10000;
    const upserts = debtRows.map(row => {
      const zDebt = r4((Number(row.total_debt_growth_yoy) - muD) / sdD);
      const incYoy = incByYear[row.year];
      const zIncome = incYoy != null ? r4((incYoy - muI) / sdI) : null;
      return { year: row.year, z_debt_growth_income: zDebt, gauge4: zIncome != null ? r4(zDebt - zIncome) : null };
    });
    const { error } = await supabase.from("dalio_gauge_readings").upsert(upserts, { onConflict: "year" });
    if (error) console.error("[gauge4] upsert:", error);
  } catch (e) { console.error("[gauge4]", e); }
}

// Gauge 5: Reserve Confidence Risk — central bank gold buying (direct substitution
// away from USD reserves) composited with the YoY change in USD's share of global
// FX reserves (IMF COFER). Each series is z-scored against its own full history;
// the USD-share z-score is stored raw (positive = share rising = less risk) and
// subtracted in the composite, mirroring gauge6's z_t30 − z_dxy convention.
async function computeGauge5(): Promise<void> {
  try {
    const r4 = (n: number) => Math.round(n * 10000) / 10000;
    const zScoreEach = (pairs: { year: number; value: number }[]) => {
      const vals = pairs.map((p) => p.value);
      const mu = vals.reduce((s, v) => s + v, 0) / vals.length;
      const sd = Math.sqrt(vals.reduce((s, v) => s + (v - mu) ** 2, 0) / vals.length) || 1;
      return new Map(pairs.map((p) => [p.year, r4((p.value - mu) / sd)]));
    };

    const { data: wgcRows } = await supabase.from("wgc_gold_purchases").select("year, tonnes").order("year");
    const goldPairs = (wgcRows ?? [])
      .filter((r: { tonnes: number | null }) => r.tonnes != null)
      .map((r: { year: number; tonnes: number }) => ({ year: r.year, value: Number(r.tonnes) }));
    if (goldPairs.length < 5) { console.error("[gauge5] insufficient gold data"); return; }
    const zGoldByYear = zScoreEach(goldPairs);

    const { data: fxRows } = await supabase
      .from("fx_reserves_observations")
      .select("period_year, period_quarter, share_pct")
      .eq("currency_code", "USD")
      .order("period_year", { ascending: true })
      .order("period_quarter", { ascending: true });

    // Track by exact (year, quarter) so YoY always compares the same calendar
    // quarter a year apart — comparing "latest reported quarter" across years
    // naively breaks for the current, still-incomplete year (e.g. Q1-2026 vs
    // Q4-2025 is a 3-month change, not a 12-month YoY, and can point the wrong
    // direction relative to the true same-quarter trend).
    const shareByYQ = new Map<string, number>();
    const latestQByYear = new Map<number, number>();
    for (const r of (fxRows ?? []) as { period_year: number; period_quarter: number; share_pct: number | null }[]) {
      if (r.share_pct == null) continue;
      shareByYQ.set(`${r.period_year}-${r.period_quarter}`, Number(r.share_pct));
      latestQByYear.set(r.period_year, r.period_quarter); // rows arrive quarter-ascending, so last write per year wins
    }
    const usdShareYoYPairs: { year: number; value: number }[] = [];
    for (const [year, q] of latestQByYear) {
      const curr = shareByYQ.get(`${year}-${q}`);
      const prev = shareByYQ.get(`${year - 1}-${q}`);
      if (curr != null && prev != null) usdShareYoYPairs.push({ year, value: curr - prev });
    }
    const zUsdShareByYear = usdShareYoYPairs.length >= 5 ? zScoreEach(usdShareYoYPairs) : new Map<number, number>();

    const allYears = new Set<number>([...zGoldByYear.keys(), ...zUsdShareByYear.keys()]);
    const upserts = [...allYears].map((year) => {
      const zGold = zGoldByYear.get(year) ?? null;
      const zUsd = zUsdShareByYear.get(year) ?? null;
      const gauge5 =
        zGold != null && zUsd != null ? r4(0.5 * zGold - 0.5 * zUsd) :
        zGold != null ? zGold :
        zUsd != null ? r4(-zUsd) : null;
      return { year, z_cb_gold: zGold, z_usd_share: zUsd, gauge5 };
    }).filter((r) => r.gauge5 != null);

    const { error } = await supabase.from("dalio_gauge_readings").upsert(upserts, { onConflict: "year" });
    if (error) console.error("[gauge5] upsert:", error);
  } catch (e) { console.error("[gauge5]", e); }
}

// Gauge 6: Dollar Confidence Divergence.
// Rising 30Y yields without commensurate dollar strength can signal eroding
// confidence in USD debt (buyers demand more yield without bidding up the dollar).
async function computeGauge6(): Promise<void> {
  try {
    const r4 = (n: number) => Math.round(n * 10000) / 10000;
    const mean  = (arr: number[]) => arr.reduce((s, v) => s + v, 0) / arr.length;
    const stdev = (arr: number[], mu: number) =>
      Math.sqrt(arr.reduce((s, v) => s + (v - mu) ** 2, 0) / arr.length) || 1;

    const toMonthly = (raw: { date: string; value: number }[]): { date: string; value: number }[] => {
      const byMonth = new Map<string, number[]>();
      for (const o of raw) {
        const m = o.date.slice(0, 7);
        if (!byMonth.has(m)) byMonth.set(m, []);
        byMonth.get(m)!.push(o.value);
      }
      return [...byMonth.entries()]
        .map(([date, vals]) => ({ date: date + "-01", value: vals.reduce((s, v) => s + v, 0) / vals.length }))
        .sort((a, b) => a.date.localeCompare(b.date));
    };

    const [t30Raw, dxyRaw] = await Promise.all([
      fetchYahooTicker("^TYX", "20y"),
      fetchYahooTicker("DX-Y.NYB", "20y"),
    ]);
    const t30Obs = toMonthly(t30Raw);
    const dxyObs = toMonthly(dxyRaw);

    // YoY series per month, keeping year so we can backfill every year, not just the latest.
    const yoySeries = (
      obs: { date: string; value: number }[], asPct: boolean
    ): { date: string; year: number; yoy: number }[] => {
      const byDate = new Map(obs.map(o => [o.date.slice(0, 7), o.value]));
      const out: { date: string; year: number; yoy: number }[] = [];
      for (const o of obs) {
        const d = new Date(o.date);
        const yaKey = `${d.getUTCFullYear() - 1}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
        const ya = byDate.get(yaKey);
        if (ya == null || (asPct && ya === 0)) continue;
        out.push({ date: o.date, year: d.getUTCFullYear(), yoy: asPct ? (o.value / ya - 1) * 100 : o.value - ya });
      }
      return out;
    };

    // 30Y yield: YoY as percentage-point difference (natural for a rate).
    const t30YoY = yoySeries(t30Obs, false);
    // DXY: YoY as relative % change (natural for an index).
    const dxyYoY = yoySeries(dxyObs, true);

    if (t30YoY.length < 24 || dxyYoY.length < 24) {
      console.error("[gauge6] insufficient data"); return;
    }

    // z-score baseline: each series against its own full available YoY history.
    const t30Vals = t30YoY.map(r => r.yoy);
    const dxyVals = dxyYoY.map(r => r.yoy);
    const mT = mean(t30Vals), sT = stdev(t30Vals, mT);
    const mD = mean(dxyVals), sD = stdev(dxyVals, mD);

    // One row per year — last month in that year for which both series have YoY data.
    const dxyByDate = new Map(dxyYoY.map(r => [r.date, r.yoy]));
    const byYear = new Map<number, { zT30: number; zDxy: number }>();
    for (const r of t30YoY) {
      const dYoy = dxyByDate.get(r.date);
      if (dYoy == null) continue;
      byYear.set(r.year, { zT30: r4((r.yoy - mT) / sT), zDxy: r4((dYoy - mD) / sD) });
    }
    if (!byYear.size) { console.error("[gauge6] no overlapping months"); return; }

    const upserts = [...byYear.entries()].map(([year, v]) => ({
      year, z_t30: v.zT30, z_dxy: v.zDxy, gauge6: r4(v.zT30 - v.zDxy),
    }));
    const { error } = await supabase.from("dalio_gauge_readings").upsert(upserts, { onConflict: "year" });
    if (error) console.error("[gauge6] upsert:", error);
  } catch (e) { console.error("[gauge6]", e); }
}

async function updateConsumerExpectations(): Promise<void> {
  try {
    const r2 = (n: number) => Math.round(n * 100) / 100;
    const mean  = (arr: number[]) => arr.reduce((s, v) => s + v, 0) / arr.length;
    const stdev = (arr: number[], mu: number) => Math.sqrt(arr.reduce((s, v) => s + (v - mu) ** 2, 0) / (arr.length - 1)) || 1;
    const pct = (sorted: number[], p: number) => sorted[Math.floor(sorted.length * p)] ?? 0;
    const michUrl = `${FRED}?series_id=MICH&api_key=${apiKey}&sort_order=asc&file_type=json&limit=700`;
    const michRes = await fetch(michUrl);
    if (!michRes.ok) throw new Error(`MICH: HTTP ${michRes.status}`);
    const michJson = await michRes.json();
    const michRows: { date: string; value: number }[] = (michJson.observations as { date: string; value: string }[])
      .filter(o => o.value !== "." && o.value !== "")
      .map(o => ({ date: o.date, value: parseFloat(o.value) }))
      .filter(o => !isNaN(o.value));
    if (michRows.length < 12) return;
    const nyfedInfMap: Record<string, number> = {};
    const nyfedDelinqMap: Record<string, number> = {};
    try {
      const nyfedRes = await fetch(
        "https://www.newyorkfed.org/medialibrary/interactives/sce/sce/downloads/data/FRBNY-SCE-Data.xlsx",
        { headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36", "Referer": "https://www.newyorkfed.org/microeconomics/sce", "Accept": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,*/*" }}
      );
      if (nyfedRes.ok) {
        const buf = await nyfedRes.arrayBuffer();
        const wb = XLSX.read(new Uint8Array(buf), { type: "array" });
        const infWs = wb.Sheets["Inflation expectations"];
        if (infWs) {
          const infData = XLSX.utils.sheet_to_json<unknown[]>(infWs, { header: 1, defval: null });
          for (let i = 4; i < infData.length; i++) {
            const row = infData[i] as unknown[];
            if (row[0] == null || row[1] == null) continue;
            const yyyymm = String(Math.round(Number(row[0])));
            if (yyyymm.length !== 6) continue;
            const date = `${yyyymm.slice(0,4)}-${yyyymm.slice(4,6)}-01`;
            const val = parseFloat(String(row[1]));
            if (!isNaN(val)) nyfedInfMap[date] = Math.round(val * 100) / 100;
          }
        }
        const delinqWs = wb.Sheets["Delinquency expectations"];
        if (delinqWs) {
          const delinqData = XLSX.utils.sheet_to_json<unknown[]>(delinqWs, { header: 1, defval: null });
          for (let i = 4; i < delinqData.length; i++) {
            const row = delinqData[i] as unknown[];
            if (row[0] == null || row[1] == null) continue;
            const yyyymm = String(Math.round(Number(row[0])));
            if (yyyymm.length !== 6) continue;
            const date = `${yyyymm.slice(0,4)}-${yyyymm.slice(4,6)}-01`;
            const val = parseFloat(String(row[1]));
            if (!isNaN(val)) nyfedDelinqMap[date] = Math.round(val * 100) / 100;
          }
        }
      }
    } catch (nyfedErr) { console.error("[consumer_exp] NY Fed:", nyfedErr); }
    const michRefVals  = michRows.filter(r => r.date >= "2013-01-01").map(r => r.value);
    const nyfedInfVals = Object.values(nyfedInfMap);
    const nyfedDVals   = Object.values(nyfedDelinqMap);
    const muM  = mean(michRefVals);  const sdM  = stdev(michRefVals, muM);
    const muNI = nyfedInfVals.length > 1 ? mean(nyfedInfVals) : 0; const sdNI = nyfedInfVals.length > 1 ? stdev(nyfedInfVals, muNI) : 1;
    const muND = nyfedDVals.length   > 1 ? mean(nyfedDVals)   : 0; const sdND = nyfedDVals.length   > 1 ? stdev(nyfedDVals, muND)   : 1;
    const allDates = new Set([...michRows.map(r => r.date), ...Object.keys(nyfedInfMap), ...Object.keys(nyfedDelinqMap)]);
    const michMap = Object.fromEntries(michRows.map(r => [r.date, r.value]));
    const upserts = [...allDates].sort().map(date => {
      const mich = michMap[date] ?? null; const nyfInf = nyfedInfMap[date] ?? null; const nyfD = nyfedDelinqMap[date] ?? null;
      const zM = mich!=null?(mich-muM)/sdM:null; const zNI=nyfInf!=null?(nyfInf-muNI)/sdNI:null; const zND=nyfD!=null?(nyfD-muND)/sdND:null;
      const composite = (zM!=null&&zNI!=null&&zND!=null) ? r2(0.5*zND+0.25*zM+0.25*zNI) : null;
      return { survey_date: date, michigan_inf_exp_1yr: mich, nyfed_inf_exp_1yr: nyfInf, nyfed_delinquency_prob: nyfD, composite_stress_z: composite };
    });
    if (upserts.length) await supabase.from("consumer_expectations").upsert(upserts, { onConflict: "survey_date" });
    const compositeVals = upserts.filter(u=>u.composite_stress_z!=null).map(u=>u.composite_stress_z as number).sort((a,b)=>a-b);
    const p50 = pct(compositeVals, 0.50); const p80 = pct(compositeVals, 0.80);
    const latest = michRows[michRows.length-1]; const prev = michRows[michRows.length-2];
    const latestComposite = upserts.filter(u=>u.composite_stress_z!=null).pop();
    const compositeZ = latestComposite?.composite_stress_z ?? r2((latest.value-muM)/sdM);
    const status: Status = compositeZ > p80 ? "danger" : compositeZ > p50 ? "watch" : "healthy";
    const now = new Date().toISOString();
    // I4 attribution: the displayed figure is composite_stress_z (a blend of
    // Michigan + NY Fed SCE inflation expectations + NY Fed SCE delinquency
    // probability), which the GDP & Inflation Regime Metrics spec flagged as
    // an unattributed "consumer inflation expectations" line — expose the
    // two raw 1yr survey values separately, each dated to its own most
    // recent independent reading (the two surveys don't share a release
    // cadence, so the composite's own "latest" date may only have one of
    // the two).
    const latestNyfedDate = Object.keys(nyfedInfMap).sort().pop() ?? null;
    const latestNyfedVal  = latestNyfedDate != null ? nyfedInfMap[latestNyfedDate] : null;
    await supabase.from("macro_indicators").upsert({
      name: "Consumer Inflation Expectations", layer: 3, layer_name: "Business Cycle",
      description: "Michigan Survey 1-yr ahead inflation expectation · NY Fed SCE consumer stress signals",
      fred_series_id: "MICH", unit: "%", data_source: "fred+nyfed", sort_order: 22,
      current_value: r2(latest.value), previous_value: r2(prev.value), change_value: r2(latest.value-prev.value), status,
      last_fetched_at: now, updated_at: now,
      metadata: {
        composite_stress_z: compositeZ,
        umich_1yr: r2(latest.value), umich_date: latest.date,
        nyfed_1yr: latestNyfedVal != null ? r2(latestNyfedVal) : null, nyfed_date: latestNyfedDate,
      },
    }, { onConflict: "name" });
  } catch (e) { console.error("[consumer_exp]", e); }
}

// Sovereign Risk panel notification rules that need custom logic beyond the
// generic status-band-crossing detector in generateNotifications() (which
// already covers all 5 new indicator cards automatically, since it iterates
// macro_snapshots generically by indicator name).
async function generateSovereignRiskNotifications(): Promise<void> {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const notifs: Record<string, unknown>[] = [];

    // 10Y convenience yield moves >= 5bp in a day -> medium
    {
      const { data: rows } = await supabase.from("convenience_yield_observations")
        .select("obs_date, convenience_bp").eq("tenor_years", 10).order("obs_date", { ascending: false }).limit(2);
      if (rows && rows.length === 2) {
        const delta = Number(rows[0].convenience_bp) - Number(rows[1].convenience_bp);
        if (Math.abs(delta) >= 5) {
          notifs.push({
            category: "indicator", type: "value_change", importance: "medium",
            title: `Treasury Convenience Yield (10Y) moved ${delta >= 0 ? "+" : ""}${delta.toFixed(1)}bp`,
            description: `${Number(rows[1].convenience_bp).toFixed(1)}bp → ${Number(rows[0].convenience_bp).toFixed(1)}bp`,
            metadata: { indicator: "Treasury Convenience Yield (10Y)", delta_bp: delta },
            dedup_key: `cy10_daily_move:${rows[0].obs_date}`,
          });
        }
      }
    }

    // Persistence-based regime-flip triggers: correlation crosses 0 upward
    // and HOLDS for N days. Dedup key is scoped to the date the streak first
    // became eligible, so it fires once per genuine crossing, not once per
    // day the streak continues.
    async function checkCorrCrossing(table: string, label: string, holdDays: number, dedupPrefix: string, extraTitle: string) {
      const { data: rows } = await supabase.from(table).select("obs_date, corr_90d")
        .not("corr_90d", "is", null).order("obs_date", { ascending: false }).limit(holdDays + 1);
      if (!rows || rows.length < holdDays + 1) return;
      const streak = rows.slice(0, holdDays);
      const dayBefore = rows[holdDays];
      const streakAllPositive = streak.every((r) => Number(r.corr_90d) > 0);
      const wasNegativeBefore = Number(dayBefore.corr_90d) <= 0;
      if (streakAllPositive && wasNegativeBefore) {
        const crossingDate = streak[streak.length - 1].obs_date; // the day the streak actually started
        notifs.push({
          category: "indicator", type: "regime_signal", importance: "high",
          title: `${label} turned positive and held ${holdDays} days`,
          description: extraTitle,
          metadata: { table, hold_days: holdDays, latest_corr_90d: Number(rows[0].corr_90d) },
          dedup_key: `${dedupPrefix}_cross:${crossingDate}`,
        });
      }
    }
    await checkCorrCrossing("gold_rate_correlation", "Gold / Real-Yield Correlation (90d)", 5, "gold_real_corr",
      "Gold has stopped trading as a rate-sensitive asset and started trading as a long-bond substitute — a reserve-asset regime signal.");
    await checkCorrCrossing("stock_bond_correlation", "Stock/Bond Correlation (90d)", 10, "stock_bond_corr",
      "Treasuries have stopped hedging equities — any allocation model assuming negative correlation now understates portfolio risk.");

    // Indirect bidder share prints below 50% on a single 10Y/30Y auction
    // (single-auction trigger — the 6-auction average card is too slow for this)
    // v3 Phase 1c: original_tenor + security_type instead of exact-matching
    // security_term, so reopenings are included.
    {
      // TIPS-contamination fix (Scott, 2026-11-20): without this, a TIPS
      // auction's own (structurally different) indirect-bidder share could
      // false-trigger this nominal-market alert.
      const { data: rows } = await supabase.from("treasury_auction_results")
        .select("auction_date, security_term, indirect_share_pct")
        .in("original_tenor", ["10Y", "30Y"]).in("security_type", ["Note", "Bond"]).eq("inflation_indexed", false).not("indirect_share_pct", "is", null)
        .order("auction_date", { ascending: false }).limit(2);
      for (const r of rows ?? []) {
        if (Number(r.indirect_share_pct) < 50) {
          notifs.push({
            category: "indicator", type: "status_change", importance: "high",
            title: `${r.security_term} auction indirect bidder share printed below 50%`,
            description: `${Number(r.indirect_share_pct).toFixed(1)}% on ${r.auction_date}`,
            metadata: { security_term: r.security_term, auction_date: r.auction_date, indirect_share_pct: Number(r.indirect_share_pct) },
            dedup_key: `indirect_bidder_low:${r.security_term}:${r.auction_date}`,
          });
        }
      }
    }

    // Foreign custody holdings fall for 4 consecutive weeks (level, not the
    // 52w-change metric the card itself displays)
    {
      const { data: rows } = await supabase.from("foreign_custody_holdings")
        .select("obs_date, treasury_bn").order("obs_date", { ascending: false }).limit(5);
      if (rows && rows.length === 5) {
        const declining = rows.every((r, i) => i === 0 || Number(r.treasury_bn) < Number(rows[i - 1].treasury_bn));
        if (declining) {
          notifs.push({
            category: "indicator", type: "value_change", importance: "medium",
            title: "Foreign official custody holdings fell for 4 consecutive weeks",
            description: `$${Number(rows[4].treasury_bn).toFixed(0)}B → $${Number(rows[0].treasury_bn).toFixed(0)}B`,
            metadata: { start_bn: Number(rows[4].treasury_bn), end_bn: Number(rows[0].treasury_bn) },
            dedup_key: `custody_4wk_decline:${rows[0].obs_date}`,
          });
        }
      }
    }

    if (notifs.length) {
      const { error } = await supabase.from("notifications").upsert(notifs, { onConflict: "dedup_key", ignoreDuplicates: true });
      if (error) console.error("[sovereign_risk_notify] upsert:", error);
    }
  } catch (e) { console.error("[sovereign_risk_notify]", e); }
}

async function generateNotifications(): Promise<void> {
  try {
    const today = new Date().toISOString().slice(0, 10);
    const currentYear = new Date().getFullYear();
    const { data: gaugeRow } = await supabase.from("dalio_gauge_readings").select("gauge1, gauge2, gauge3, gauge4, gauge5").eq("year", currentYear).single();
    if (gaugeRow) {
      const gaugeSnaps = (["gauge1","gauge2","gauge3","gauge4","gauge5"] as const)
        .filter(k => (gaugeRow as Record<string,unknown>)[k] != null)
        .map(k => ({ snapshot_date: today, gauge_key: k, value: Number((gaugeRow as Record<string,unknown>)[k]) }));
      if (gaugeSnaps.length) await supabase.from("gauge_daily_snapshots").upsert(gaugeSnaps, { onConflict: "snapshot_date,gauge_key", ignoreDuplicates: false });
    }
    const notifs: Record<string, unknown>[] = [];
    const { data: priorIndRow } = await supabase.from("macro_snapshots").select("snapshot_date").lt("snapshot_date", today).order("snapshot_date", { ascending: false }).limit(1).single();
    if (priorIndRow) {
      const priorDate = priorIndRow.snapshot_date;
      const { data: snaps } = await supabase.from("macro_snapshots").select("indicator_name, snapshot_date, value, status").in("snapshot_date", [today, priorDate]);
      if (snaps?.length) {
        type SnapDay = { value: number; status: string };
        const byName: Record<string, Record<string, SnapDay>> = {};
        for (const s of snaps) {
          if (!byName[s.indicator_name]) byName[s.indicator_name] = {};
          byName[s.indicator_name][s.snapshot_date] = { value: Number(s.value), status: s.status };
        }
        for (const [name, days] of Object.entries(byName)) {
          const t = days[today], p = days[priorDate];
          if (!t || !p) continue;
          const statusChanged = t.status !== p.status;
          const valueDiff = Math.abs(t.value - p.value);
          if (!statusChanged && valueDiff < 0.05) continue;
          let importance = "low";
          if (statusChanged && (t.status==="danger"||p.status==="danger")) importance="high";
          else if (statusChanged) importance="medium";
          const dir = t.value > p.value ? "↑" : "↓";
          const title = statusChanged ? `${name}: ${p.status} → ${t.status}` : `${name} ${dir} ${p.value.toFixed(2)} → ${t.value.toFixed(2)}`;
          notifs.push({ category:"indicator", type:statusChanged?"status_change":"value_change", importance, title, description:statusChanged?`${p.value.toFixed(2)} → ${t.value.toFixed(2)}`:null, metadata:{indicator:name,prior_value:p.value,new_value:t.value,prior_status:p.status,new_status:t.status}, dedup_key:`ind_${name.toLowerCase().replace(/\W+/g,"_")}_${statusChanged?"s":"v"}_${today}` });
        }
      }
    }
    if (notifs.length) {
      const { error } = await supabase.from("notifications").upsert(notifs, { onConflict: "dedup_key", ignoreDuplicates: true });
      if (error) console.error("[notify] upsert:", error);
    }
  } catch (e) { console.error("[notify]", e); }
}

// #10 in the regime-calc work order: a CPI discrepancy (3.3% dashboard vs.
// 3.4% reported elsewhere) turned out to be a headline-vs-core mismatch, not
// a data error — but there was no automated check to distinguish the two
// cases. Core inflation running >3pp away from headline is unusual
// historically (core typically tracks close to headline, sometimes above
// it during energy/food-driven headline swings) and worth a flag either way.
async function checkCpiCoreDivergence(rows: ProcessedRow[]): Promise<void> {
  try {
    const headline = rows.find(r => r.name === "CPI (YoY)");
    const core = rows.find(r => r.name === "Core CPI (YoY)");
    if (!headline || !core) return;
    const diff = Number(headline.current_value) - Number(core.current_value);
    if (Math.abs(diff) <= 3.0) return;
    const today = new Date().toISOString().slice(0, 10);
    const { error } = await supabase.from("notifications").upsert({
      category: "indicator", type: "value_change", importance: "medium",
      title: `Headline/Core CPI divergence: ${Math.abs(diff).toFixed(1)}pp apart`,
      description: `Headline CPI ${Number(headline.current_value).toFixed(1)}% vs Core CPI ${Number(core.current_value).toFixed(1)}% — unusually wide for these two series; confirm both are on the same vintage/reference period before treating a card mismatch elsewhere as a bug.`,
      metadata: { headline_cpi: Number(headline.current_value), core_cpi: Number(core.current_value), diff_pp: Math.round(diff * 100) / 100 },
      dedup_key: `cpi_core_divergence:${today}`,
    }, { onConflict: "dedup_key", ignoreDuplicates: true });
    if (error) console.error("[cpi_core_divergence] upsert:", error);
  } catch (e) { console.error("[cpi_core_divergence]", e); }
}

// growth-inflation-indicator-gaps spec, Phase 1: one-time deep backfill of
// macro_snapshots history for the new FRED-sourced indicators (at least 10
// years where available) -- the live per-day snapshot loop at the bottom of
// this function only ever writes TODAY's reading, so a brand-new indicator
// would otherwise have zero history (no trend chart, nothing for Phase 4's
// backtests) until it had been live for years. Self-gated the same way
// backfillRegimeHistory is (skip once we already have old data), so this
// never re-runs its FRED calls on every single invocation.
const INDICATOR_GAPS_PHASE1_NAMES = [
  "Labor Force Participation Rate", "Labor Force Growth (YoY)", "Nonfarm Labor Productivity (YoY)",
  "Real Nonresidential Fixed Investment (YoY)", "Core Capex Orders (3M Annualized)",
  "Real Retail Sales (YoY)", "Import Price Index (YoY)", "5-Year, 5-Year Forward Inflation Expectation",
  "Unemployment Gap (UNRATE − NAIRU)", "Job Openings per Unemployed Worker",
  "Case-Shiller National Home Price Index (YoY)", "Real PCE (YoY)", "Atlanta Fed Wage Growth Tracker",
  "Core PCE (YoY)", "Supercore CPI (3M Annualized)", "Shelter CPI (YoY)", "Sticky-Price Core CPI (YoY)",
  "Employment Cost Index (YoY)",
];

// Walks every historical point an already-built pure point-in-time function
// (yoyPair / annualized3mMonthly, both shaped { current, ... }) can resolve,
// by re-slicing the DESC-sorted series at each offset and re-running the
// SAME function -- the identical "offset walk" pattern computeIndirectBidder
// FullSeries already uses elsewhere in this codebase, reused here instead of
// a parallel historical-math implementation.
function walkPureTransform(
  obsDesc: { date: string; value: number }[],
  computeAt: (windowDesc: { date: string; value: number }[]) => { current: number } | null,
): { date: string; value: number }[] {
  const out: { date: string; value: number }[] = [];
  for (let i = 0; i < obsDesc.length - 1; i++) {
    const r = computeAt(obsDesc.slice(i));
    if (r) out.push({ date: obsDesc[i].date, value: r.current });
  }
  return out;
}

async function computeIndicatorGapsHistoricalSeries(ind: Indicator): Promise<{ date: string; value: number }[]> {
  switch (ind.type) {
    case "level": {
      // 150 covers ~12.5 years for a monthly series, but T5YIFR (5-5 forward
      // inflation) is daily -- 150 obs there is only ~7 months. Over-fetching
      // for a monthly series is harmless (FRED just returns its full history,
      // capped naturally), so use a limit sized for daily data everywhere.
      const obs = await fetchFredObs(ind.series!, 3700); // ~10+ years daily, or full history if shorter
      return obs.map((o) => ({ date: o.date, value: o.value }));
    }
    case "yoy_monthly": {
      const obs = await fetchFredObs(ind.series!, 290); // ~24 years -- 12y of YoY output needs 12y of lookback behind it
      return walkPureTransform(obs, (w) => yoyPair(w));
    }
    case "yoy_quarterly": {
      const obs = await fetchFredObs(ind.series!, 100); // ~25 years quarterly
      return walkPureTransform(obs, (w) => yoyPair(w));
    }
    case "annualized_3m_monthly": {
      const obs = await fetchFredObs(ind.series!, 160); // ~13 years + 3mo lookback headroom
      return walkPureTransform(obs, (w) => annualized3mMonthly(w));
    }
    case "ratio_two_series": {
      const [numObs, denObs] = await Promise.all([fetchFredObs(ind.series!, 150), fetchFredObs(ind.series2!, 150)]);
      const out: { date: string; value: number }[] = [];
      for (let i = 0; i < numObs.length; i++) {
        const r = ratioTwoSeries(numObs.slice(i), denObs);
        if (r) out.push({ date: numObs[i].date, value: r.current });
      }
      return out;
    }
    case "diff_two_series": {
      const today = new Date().toISOString().slice(0, 10);
      const [monthlyObs, quarterlyObs] = await Promise.all([
        fetchFredObs(ind.series!, 150),
        fetch(`${FRED}?series_id=${ind.series2}&api_key=${apiKey}&sort_order=desc&observation_end=${today}&limit=150&file_type=json`)
          .then((r) => r.json())
          .then((j: { observations: { date: string; value: string }[] }) =>
            (j.observations ?? []).filter((o) => o.value !== "." && o.value !== "")
              .map((o) => ({ date: o.date, value: parseFloat(o.value) }))
              .filter((o) => !isNaN(o.value))
          ),
      ]);
      const out: { date: string; value: number }[] = [];
      for (let i = 0; i < monthlyObs.length; i++) {
        const r = diffMonthlyMinusQuarterlyCarryForward(monthlyObs.slice(i), quarterlyObs);
        if (r) out.push({ date: monthlyObs[i].date, value: r.current });
      }
      return out;
    }
    default:
      return [];
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (!apiKey) return new Response(JSON.stringify({ error: "FRED_API_KEY not set" }), { status: 500, headers: { ...CORS, "Content-Type": "application/json" } });
  BACKFILL_ACTUALS = new URL(req.url).searchParams.get("backfillActuals") === "1";
  const backfillName = new URL(req.url).searchParams.get("backfillIndicator");
  if (backfillName) {
    const ind = INDICATORS.find((i) => i.name === backfillName && INDICATOR_GAPS_PHASE1_NAMES.includes(i.name));
    if (!ind) return new Response(JSON.stringify({ error: "unknown backfill indicator" }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
    try {
      const series = await computeIndicatorGapsHistoricalSeries(ind);
      const snapRows = series.map((p) => ({
        indicator_name: ind.name,
        snapshot_date: p.date,
        value: Math.round(p.value * 1000) / 1000,
        status: ind.statusFn(p.value),
      }));
      for (let i = 0; i < snapRows.length; i += 500) {
        await supabase.from("macro_snapshots").upsert(snapRows.slice(i, i + 500), { onConflict: "indicator_name,snapshot_date", ignoreDuplicates: false });
      }
      return new Response(JSON.stringify({ indicator: ind.name, rows: snapRows.length }), { headers: { ...CORS, "Content-Type": "application/json" } });
    } catch (e) {
      return new Response(JSON.stringify({ error: String(e) }), { status: 500, headers: { ...CORS, "Content-Type": "application/json" } });
    }
  }
  // Live-site fix (Scott, 2026-11-20): backfill macro_snapshots for a
  // supabase_paradigm_xref indicator directly from big_cycle_paradigm_
  // raw_series's already-computed history -- no FRED re-fetch, no
  // offset-walk math, deliberately trivial-CPU (same lesson as the Phase
  // 1 backfill-CPU-crash incident: keep any self-triggered backfill out
  // of the automatic hot path and opt-in only).
  const backfillXrefName = new URL(req.url).searchParams.get("backfillParadigmXref");
  if (backfillXrefName) {
    const ind = INDICATORS.find((i) => i.name === backfillXrefName && i.type === "supabase_paradigm_xref");
    if (!ind) return new Response(JSON.stringify({ error: "unknown paradigm xref indicator" }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
    try {
      const { data: rawRows, error: rawErr } = await supabase
        .from("big_cycle_paradigm_raw_series")
        .select("obs_date, value")
        .eq("metric_key", ind.series!)
        .order("obs_date", { ascending: true });
      if (rawErr) throw new Error(rawErr.message);
      const scale = ind.scale ?? 1;
      const snapRows = (rawRows ?? []).map((r) => {
        const scaled = Number(r.value) * scale;
        return {
          indicator_name: ind.name, snapshot_date: r.obs_date,
          value: Math.round(scaled * 1000) / 1000, status: ind.statusFn(scaled),
        };
      });
      for (let i = 0; i < snapRows.length; i += 500) {
        await supabase.from("macro_snapshots").upsert(snapRows.slice(i, i + 500), { onConflict: "indicator_name,snapshot_date", ignoreDuplicates: false });
      }
      return new Response(JSON.stringify({ indicator: ind.name, rows: snapRows.length }), { headers: { ...CORS, "Content-Type": "application/json" } });
    } catch (e) {
      return new Response(JSON.stringify({ error: String(e) }), { status: 500, headers: { ...CORS, "Content-Type": "application/json" } });
    }
  }
  try {
  const fredIndicators = INDICATORS.filter(i => i.type !== "gpr_website");
  const externalIndicators = INDICATORS.filter(i => i.type === "gpr_website");
  const results = await Promise.allSettled(fredIndicators.map(processIndicator));
  const rows: ProcessedRow[] = results.map((r) => (r.status === "fulfilled" ? r.value : null)).filter((r): r is ProcessedRow => r !== null);
  for (const ind of externalIndicators) {
    const row = await processIndicator(ind);
    if (row) rows.push(row);
  }
  const { error: upsertErr } = await supabase.from("macro_indicators").upsert(rows, { onConflict: "name", ignoreDuplicates: false });
  if (upsertErr) {
    return new Response(JSON.stringify({ error: upsertErr.message }), { status: 500, headers: { ...CORS, "Content-Type": "application/json" } });
  }
  const today = new Date().toISOString().slice(0, 10);
  const snapshots = rows.map((r) => ({ indicator_name: r.name, snapshot_date: today, value: r.current_value, status: r.status }));
  await supabase.from("macro_snapshots").upsert(snapshots, { onConflict: "indicator_name,snapshot_date", ignoreDuplicates: false });
  EdgeRuntime.waitUntil((async () => {
    // Gold upsert runs first so it completes before the heavier gauge computations
    if (pendingGoldObs.length > 0) {
      const obsToWrite = pendingGoldObs;
      pendingGoldObs = [];
      const now = new Date().toISOString();
      let runSum = 0;
      const goldRows = obsToWrite.map((o, i) => {
        runSum += o.value;
        if (i >= 90) runSum -= obsToWrite[i - 90].value;
        const winLen = Math.min(i + 1, 90);
        return { date: o.date, close_price: Math.round(o.value * 100) / 100, avg_90d: Math.round(runSum / winLen * 100) / 100, updated_at: now };
      });
      for (let i = 0; i < goldRows.length; i += 100) {
        await supabase.from("gold_daily_prices").upsert(goldRows.slice(i, i + 100), { onConflict: "date", ignoreDuplicates: false });
      }
    }
    await backfillRegimeHistory();
    await updateCurrentRegimeHistory(rows);
    await backfillForwardSignals();
    await updateCurrentYearLongCycle(rows);
    await computeGauge1();
    await computeGauge2();
    await computeGauge3();
    await updateIncomeSeries();
    await computeGauge4();
    await computeGauge5();
    await computeGauge6();
    await updateConsumerExpectations();
    await generateNotifications();
    await generateSovereignRiskNotifications();
    await checkCpiCoreDivergence(rows);
  })());
  return new Response(
    JSON.stringify({
      updated: rows.length,
      skipped: (fredIndicators.length + externalIndicators.length) - rows.length,
      snapshotted: snapshots.length,
      timestamp: new Date().toISOString(),
      errors: Object.keys(fetchErrors).length ? fetchErrors : undefined,
    }),
    { headers: { ...CORS, "Content-Type": "application/json" } }
  );
  } catch (e) {
    console.error("[fetch-macro-data] unhandled:", e);
    return new Response(JSON.stringify({ error: String(e) }), { status: 500, headers: { ...CORS, "Content-Type": "application/json" } });
  }
});

