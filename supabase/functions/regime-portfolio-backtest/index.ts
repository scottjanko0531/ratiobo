import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import {
  resolveBaseKey, computeLambda, capTurnover, canApplyKeyShift, StructuralKeySource,
} from "../_shared/regimeShiftRules.ts";
import { getLegacyWeightSet, WeightSet } from "../_shared/regimeWeights.ts";
import { resolveLegacyWeightsFor } from "../_shared/shadowLanes.ts";
import {
  capexMultipliersBySymbol, resolveCapexOverlayStatus, mergeExposureMultipliers,
  marketOverlayMultipliersBySymbol, combineAllOverlays, applyOverlayToTargets,
} from "../_shared/overlayCombiner.ts";
import { stdev, trendRuleStates, volRuleStates } from "../_shared/resizeRules.ts";

// Regime Portfolio Backtest spec (docs/specs/regime-portfolio-backtest.md),
// Phase 1: standalone diagnostic, same pattern as this repo's other
// *-backtest edge functions -- not wired into production, no writes.
//
// This phase builds and proves LIVE PARITY only (spec §4 Phase 1): the
// engine must reproduce, from the shared pure modules alone (never a
// re-derivation), (a) today's real target_allocations for all three
// regime-driven portfolios, and (b) the overlay-adjusted effective weights
// the /portfolios page shows today -- INCLUDING the AI Capex overlay AS
// ACTUALLY APPLIED right now (the shadow_mode gating bug fixed in
// app/portfolios/page.jsx by Fix A/D-7, committed but NOT YET PUSHED/
// deployed as of this snapshot) -- plus a return-engine sanity check against
// all-weather-alpha-backtest's own already-published static baseline.
// Historical signal reconstruction and the lane/bootstrap results (spec
// Phases 2/3) are NOT built here -- out of scope for this phase.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const SNAPSHOT_NOTE =
  "Live-parity snapshot computed at request time. As of this build (2026-11-29), Fix A " +
  "(app/portfolios/page.jsx's AI Capex shadow_mode gate) is committed locally but NOT pushed/" +
  "deployed -- so the live page, and this snapshot, both still show the PRE-FIX behavior: the " +
  "capex overlay applied despite capex_model_config.shadow_mode=true. overlayAdjustedWeights " +
  "below intentionally reproduces that real, currently-deployed (buggy) gate, not the fixed one " +
  "in resolveCapexOverlayStatus -- this is what 'live parity' must match until Fix A actually " +
  "ships. Once it does, this snapshot's capex-applied numbers become historical only.";

type PortfolioRow = {
  id: string; portfolio_name: string; current_regime_key: string | null;
  regime_confirmed_since: string | null; target_allocations: WeightSet | null;
  regime_blend: { lambda: number; near_key: string | null; near_conf: number | null; struct_key: string | null; struct_source: StructuralKeySource } | null;
  regime_phase3_weights: boolean; use_market_overlay: boolean; use_capex_overlay: boolean; use_bond_lens_overlay: boolean;
};

const MIN_HOLD_DAYS = 21; // update-regime-portfolio-targets/index.ts:60
const NEARTERM_CONFIRMATION_DAYS = 7; // update-regime-portfolio-targets/index.ts:74 (Fix B confirmed this is the ONLY real window)
const SMOOTHING_WINDOW_DAYS = 3; // update-regime-portfolio-targets/index.ts:186
const TURNOVER_CAP_POINTS = 15; // update-regime-portfolio-targets/index.ts:59
const LAMBDA_MAX = 0.5; // update-regime-portfolio-targets/index.ts:61

function addDays(dateStr: string, days: number): string {
  const d = new Date(dateStr + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
function round2(x: number): number { return Math.round(x * 100) / 100; }

// ── Return-engine check (spec §4 Phase 1, item 3) ──────────────────────────
// Item 3 (Scott, 2026-11-29): trendRuleStates/volRuleStates/stdev now
// imported from _shared/resizeRules.ts -- this file's own copy was ALREADY
// the correct, accumulating version (that's how the vol-rule bug in
// all-weather-alpha-backtest/kiss-portfolio-backtest was originally found
// and diagnosed, Phase 1), but keeping a third independent copy around
// after fixing the other two at the shared source would be exactly the
// "second independent fix" Scott asked not to do. One shared copy, three
// consumers now (all-weather-alpha-backtest, kiss-portfolio-backtest, this
// file). trendMaLatest's 0.5% exit band (the real, live
// compute-asset-resize-signals rule) is still intentionally NOT used here
// -- this check's whole point is to validate against
// all-weather-alpha-backtest's own published numbers, which needs that
// function's exact formula, band or no band.
type PriceRow = { date: string; close: number };
async function fetchPrices(supabase: ReturnType<typeof createClient>, symbol: string): Promise<PriceRow[]> {
  let rows: PriceRow[] = [];
  let from = 0;
  const pageSize = 1000;
  while (true) {
    const { data, error } = await supabase
      .from("asset_price_history").select("date, close").eq("symbol", symbol)
      .order("date", { ascending: true }).range(from, from + pageSize - 1);
    if (error) throw new Error(error.message);
    if (!data || data.length === 0) break;
    rows = rows.concat(data.map((r: Record<string, unknown>) => ({ date: r.date as string, close: Number(r.close) })));
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return rows;
}
function computeStats(portfolioReturns: number[]) {
  const n = portfolioReturns.length;
  let value = 1, peak = 1, maxDD = 0;
  for (const r of portfolioReturns) {
    value *= (1 + r);
    peak = Math.max(peak, value);
    maxDD = Math.min(maxDD, value / peak - 1);
  }
  const years = n / 252;
  const cagr = Math.pow(value, 1 / years) - 1;
  const vol = stdev(portfolioReturns) * Math.sqrt(252);
  const sharpe = vol !== 0 ? cagr / vol : NaN;
  return { cagrPct: Math.round(cagr * 10000) / 100, volPct: Math.round(vol * 10000) / 100, maxDrawdownPct: Math.round(maxDD * 10000) / 100, sharpe: Math.round(sharpe * 100) / 100 };
}
const RE_BUCKETS = ["eq", "intl", "em", "nb", "tip", "com", "gld", "cash"] as const;
type ReBucket = typeof RE_BUCKETS[number];
const RE_SYMBOL: Record<Exclude<ReBucket, "cash">, string> = { eq: "VTI", intl: "VXUS", em: "VWO", nb: "TLT", tip: "VTIP", com: "PDBC", gld: "GLD" };
const RE_TARGET: Record<ReBucket, number> = { eq: 0.20, intl: 0.08, em: 0.05, nb: 0.20, tip: 0.20, com: 0.12, gld: 0.12, cash: 0.03 };

async function runReturnEngineCheck(supabase: ReturnType<typeof createClient>) {
  const symbols = [...Object.values(RE_SYMBOL), "USFR"];
  const priceRows = await Promise.all(symbols.map((s) => fetchPrices(supabase, s)));
  const byDate: Record<string, Map<string, number>> = {};
  symbols.forEach((s, i) => { byDate[s] = new Map(priceRows[i].map((r) => [r.date, r.close])); });
  const pdbcRows = priceRows[symbols.indexOf("PDBC")];
  const startDate = pdbcRows[0]?.date;
  const vtiRows = priceRows[symbols.indexOf("VTI")];
  const last: Record<string, number | null> = Object.fromEntries(symbols.map((s) => [s, null]));
  const aligned: { date: string; closes: Record<string, number> }[] = [];
  for (const v of vtiRows) {
    if (!startDate || v.date < startDate) continue;
    const closes: Record<string, number> = {};
    let ok = true;
    for (const s of symbols) {
      const c = byDate[s].get(v.date) ?? last[s];
      if (c == null) { ok = false; break; }
      last[s] = c; closes[s] = c;
    }
    if (!ok) continue;
    aligned.push({ date: v.date, closes });
  }
  const n = aligned.length;
  const dailyRet: Record<string, number[]> = {};
  for (const s of symbols) {
    const arr: number[] = [NaN];
    for (let i = 1; i < n; i++) arr.push(aligned[i].closes[s] / aligned[i - 1].closes[s] - 1);
    dailyRet[s] = arr;
  }
  const reduced: Record<string, boolean[]> = {
    VTI: trendRuleStates(aligned.map((r) => r.closes.VTI), 252),
    VXUS: trendRuleStates(aligned.map((r) => r.closes.VXUS), 100),
    VWO: trendRuleStates(aligned.map((r) => r.closes.VWO), 100),
    PDBC: trendRuleStates(aligned.map((r) => r.closes.PDBC), 50),
    GLD: volRuleStates(dailyRet.GLD, 90, 2.0, 1.1, 250),
    TLT: volRuleStates(dailyRet.TLT, 90, 1.25, 1.1, 250),
    VTIP: volRuleStates(dailyRet.VTIP, 60, 2.0, 1.1, 250),
  };
  const isFirstTradingDayOfMonth = (i: number) => i === 0 || aligned[i].date.slice(0, 7) !== aligned[i - 1].date.slice(0, 7);
  function runRebalanced(useOverlay: boolean) {
    const w: Record<ReBucket, number> = { ...RE_TARGET };
    const rets: number[] = [];
    for (let t = 1; t < n; t++) {
      const total = Object.values(w).reduce((a, b) => a + b, 0);
      let portRet = 0;
      for (const b of RE_BUCKETS) {
        const r = b === "cash" ? dailyRet.USFR[t] : dailyRet[RE_SYMBOL[b]][t];
        portRet += (w[b] / total) * r;
      }
      rets.push(portRet);
      for (const b of RE_BUCKETS) {
        const r = b === "cash" ? dailyRet.USFR[t] : dailyRet[RE_SYMBOL[b]][t];
        w[b] *= (1 + r);
      }
      if (isFirstTradingDayOfMonth(t)) {
        const newTotal = Object.values(w).reduce((a, b) => a + b, 0);
        const t2: Record<ReBucket, number> = { ...RE_TARGET };
        if (useOverlay) {
          let freed = 0;
          for (const b of RE_BUCKETS) {
            if (b === "cash") continue;
            const sym = RE_SYMBOL[b];
            const mult = reduced[sym][t] ? 0 : 1;
            const target = RE_TARGET[b] * mult;
            freed += RE_TARGET[b] - target;
            t2[b] = target;
          }
          t2.cash = RE_TARGET.cash + freed;
        }
        for (const b of RE_BUCKETS) w[b] = t2[b] * newTotal;
      }
    }
    return rets;
  }
  return {
    window: { from: aligned[0]?.date, to: aligned[n - 1]?.date, tradingDays: n },
    staticRebalancedMonthly: computeStats(runRebalanced(false)),
    overlayRebalancedMonthly: computeStats(runRebalanced(true)),
  };
}

// Deep key-insensitive equality for weight-set comparison -- plain
// JSON.stringify is insertion-order-sensitive, and the live DB row's JSONB
// column order doesn't necessarily match the order this engine happens to
// build its own object in, even when every key/value pair is identical.
function weightSetsEqual(a: WeightSet | null | undefined, b: WeightSet | null | undefined): boolean {
  const ak = Object.keys(a ?? {}), bk = Object.keys(b ?? {});
  const keys = new Set([...ak, ...bk]);
  for (const k of keys) if ((a?.[k] ?? 0) !== (b?.[k] ?? 0)) return false;
  return true;
}

// ── Phase 2: Historical signal reconstruction ──────────────────────────────
// Spec §4 Phase 2. Report-only: produces reconstructed series, no writes.

const NEARTERM_THRESH = 0.15; // lib/simulatorKeys.js's own constant, confirmed
const REGIME_META_URL = (base: string) => `${base}/functions/v1/nearterm-signal-backtest`;

type SigDetail = { label: string; w: number; val: number | null; vote: number | null };
type AxisRow = { issueDate: string; score: number | null; confidence: number | null; detail: SigDetail[] };

// Item 2a fix (Scott, 2026-11-29): the reconstruction previously consumed
// nearterm-signal-backtest's step2/step3 arrays, which are capped at a
// hardcoded, stale date (2026-06/2026-07) -- NOT gated by outcome
// resolution as first suspected, just a literal frozen string nobody had
// updated. Fixed at the SOURCE (nearterm-signal-backtest itself, additive --
// new step2b/step3b fields, byte-identical signal definitions, existing
// step2/step3 untouched so nothing already citing their numbers shifts),
// extending real score/confidence computation through today regardless of
// outcome resolution. This fetch now reads step2b/step3b. Inflation is
// monthly from 2000-01; growth is QUARTERLY from 2012-01 (GDPNow's own real
// inception -- before that, growth genuinely has no data, same as live
// production would see). Forward-filling growth's quarterly score/
// confidence across the two intervening months (JC-3, logged) is the only
// way to get a single monthly cadence for both axes to combine. `detail`
// (per-input val/vote) is carried through for item 2c's per-input diagnosis.
async function fetchNearTermAxes(supabaseUrl: string, serviceKey: string): Promise<{ growth: AxisRow[]; inflation: AxisRow[] }> {
  const res = await fetch(REGIME_META_URL(supabaseUrl), { headers: { Authorization: `Bearer ${serviceKey}` } });
  const j = await res.json();
  const mapRow = (r: { issueDate: string; score: number | null; confidence: number | null; detail?: SigDetail[] }): AxisRow =>
    ({ issueDate: r.issueDate, score: r.score, confidence: r.confidence, detail: r.detail ?? [] });
  const growth: AxisRow[] = (j?.step3b_nearTermGrowthRealTimeThroughToday?.results ?? []).map(mapRow);
  const inflation: AxisRow[] = (j?.step2b_nearTermInflationRealTimeThroughToday?.results ?? []).map(mapRow);
  return { growth, inflation };
}

// Mirrors fetch-macro-data/index.ts:2742 (`dir`) and :2750-2755 (`forwardKey`)
// exactly -- a neutral read (inside the dead band) nullifies to "no vote",
// same as the live quadrant combiner, not a silent down/up guess.
function axisDir(score: number | null, thresh = NEARTERM_THRESH): "up" | "down" | null {
  if (score == null) return null;
  if (score > thresh) return "up";
  if (score < -thresh) return "down";
  return null;
}
function quadrantKey(gDir: "up" | "down" | null, iDir: "up" | "down" | null): string | null {
  if (gDir === "up" && iDir === "down") return "rg_fi";
  if (gDir === "up" && iDir === "up") return "rg_ri";
  if (gDir === "down" && iDir === "up") return "fg_ri";
  if (gDir === "down" && iDir === "down") return "fg_fi";
  return null;
}

type MonthRow = { month: string; forwardKey: string | null; confidence: number | null };

function buildMonthlySeries(growth: AxisRow[], inflation: AxisRow[]): MonthRow[] {
  const growthByQuarter = new Map(growth.map((r) => [r.issueDate.slice(0, 7), r]));
  // Forward-fill: for any month not itself a quarter-start, carry the most
  // recent PRIOR quarter's reading forward (never look ahead to a future
  // quarter not yet knowable that month -- real-time honesty).
  let lastGrowth: AxisRow | null = null;
  const out: MonthRow[] = [];
  for (const infl of inflation) {
    const month = infl.issueDate.slice(0, 7);
    if (growthByQuarter.has(month)) lastGrowth = growthByQuarter.get(month)!;
    const gDir = axisDir(lastGrowth?.score ?? null);
    const iDir = axisDir(infl.score);
    const forwardKey = quadrantKey(gDir, iDir);
    const gConf = lastGrowth?.confidence ?? null;
    const iConf = infl.confidence;
    const confidence = forwardKey && gConf != null && iConf != null ? Math.round((gConf + iConf) / 2) : null;
    out.push({ month, forwardKey, confidence });
  }
  return out;
}

// Monthly approximation of update-regime-portfolio-targets/index.ts's own
// daily pending/confirm/smoothing state machine (lines ~178-230): a
// `holdMonths`-month analog of its 7-day NEARTERM_CONFIRMATION_DAYS, and a
// 3-MONTH analog of its 3-day SMOOTHING_WINDOW_DAYS (D-2, logged
// approximation, not the real daily clock). Faithfully replicates one real
// subtlety in the live code rather than "fixing" it: smoothedConfidence is
// always computed for THIS period's own raw reading (liveNearKey), even on
// a day/month where a different key is still the currently-confirmed one --
// reconstructed here exactly that way, not smoothed for whichever key
// happens to be confirmed.
function buildNearTermClock(rows: MonthRow[], holdMonths: number) {
  const out: { month: string; forwardKey: string | null; smoothedConfidence: number | null; pendingKey: string | null; confirmedKey: string | null; active: boolean; lambda: number }[] = [];
  let pendingKey: string | null = null, pendingSinceIdx: number | null = null;
  let confirmedKey: string | null = null, active = false;
  for (let idx = 0; idx < rows.length; idx++) {
    const r = rows[idx];
    let smoothedConfidence: number | null = null;
    if (r.forwardKey) {
      const windowStart = Math.max(0, idx - 2); // 3-month trailing window, this month inclusive
      const vals: number[] = [];
      for (let k = windowStart; k <= idx; k++) {
        if (rows[k].forwardKey === r.forwardKey && rows[k].confidence != null) vals.push(rows[k].confidence as number);
      }
      if (vals.length > 0) smoothedConfidence = Math.round(vals.reduce((a, b) => a + b, 0) / vals.length);
    }
    const meetsFloor = !!r.forwardKey && smoothedConfidence != null && smoothedConfidence >= 60;
    if (meetsFloor) {
      if (!(pendingKey === r.forwardKey && pendingSinceIdx != null)) { pendingKey = r.forwardKey; pendingSinceIdx = idx; }
    } else {
      pendingKey = null; pendingSinceIdx = null;
    }
    const monthsPending = pendingSinceIdx != null ? idx - pendingSinceIdx : 0;
    const justQualifies = pendingKey != null && monthsPending >= holdMonths;
    if (justQualifies && confirmedKey !== pendingKey) { confirmedKey = pendingKey; active = true; }
    else if (!pendingKey) { active = confirmedKey != null ? active : false; } // confirmedKey persists (matches live), active only clears if never set
    const nearActiveKey = active && confirmedKey ? confirmedKey : null;
    const lambda = nearActiveKey ? computeLambda(smoothedConfidence, LAMBDA_MAX) : 0;
    out.push({ month: r.month, forwardKey: r.forwardKey, smoothedConfidence, pendingKey, confirmedKey, active, lambda });
  }
  return out;
}

// Item 2c (Scott, 2026-11-29): the reconstructed growth key was never fg_*
// across ~12 years, including 2020 (COVID) and 2022 (Fed-hiking growth
// scare). This function diagnoses why, using the real per-input `detail`
// nearterm-signal-backtest's growth axis already carries on every row --
// no re-derivation.
async function runGrowthDiagnosis(growth: AxisRow[]) {
  // Per-input vote distribution, full window.
  const labels = new Set<string>();
  for (const r of growth) for (const d of r.detail) labels.add(d.label);
  const voteDistribution: Record<string, { plus1: number; zero: number; minus1: number; nullCount: number; n: number }> = {};
  for (const label of labels) {
    let plus1 = 0, zero = 0, minus1 = 0, nullCount = 0;
    for (const r of growth) {
      const d = r.detail.find((x) => x.label === label);
      if (!d || d.vote == null) nullCount++;
      else if (d.vote > 0) plus1++;
      else if (d.vote < 0) minus1++;
      else zero++;
    }
    voteDistribution[label] = { plus1, zero, minus1, nullCount, n: growth.length - nullCount };
  }

  // ISM New Orders weight-gap check: confirmed present/absent by label, not assumed.
  const hasIsmMfg = labels.has("ISM Mfg New Orders");
  const hasIsmServices = labels.has("ISM Services New Orders");
  const weightSum = growth.length > 0 ? Math.round([...labels].reduce((s, l) => s + (growth.find((r) => r.detail.some((d) => d.label === l))?.detail.find((d) => d.label === l)?.w ?? 0), 0) * 100) / 100 : 0;

  // Per-month, per-input detail for 2020 and 2022, as explicitly requested.
  const yearDetail = (year: number) => growth.filter((r) => r.issueDate.startsWith(String(year)))
    .map((r) => ({ issueDate: r.issueDate, score: r.score, call: axisDir(r.score), detail: r.detail }));

  // ISM New Orders proxy sensitivity: AMTMNO (Census "Manufacturers' New
  // Orders: Total Manufacturing", free, deep FRED history from 1992) -- NOT
  // literally "ISM PMI headline" (confirmed unavailable: FRED's classic
  // NAPM/NAPMNOI tickers are both discontinued, return no data; the live
  // DB's own ism_history/ism_services_history tables only start 2025-12,
  // no deeper than the backtest's own gap) -- the best available free, deep
  // proxy for the same underlying concept (manufacturing new-orders
  // momentum), clearly logged as a substitution, not the real thing.
  const amtmnoCsv = await (await fetch("https://fred.stlouisfed.org/graph/fredgraph.csv?id=AMTMNO&cosd=1992-01-01&coed=" + new Date().toISOString().slice(0, 10))).text();
  const amtmnoByDate = new Map<string, number>();
  for (const line of amtmnoCsv.trim().split("\n").slice(1)) {
    const [date, val] = line.split(",");
    const v = parseFloat(val);
    if (!isNaN(v)) amtmnoByDate.set(date, v);
  }
  // JC-6: a flat +35-day lag approximates Census's own M3 release calendar
  // (~1 month after reference month) -- not ALFRED-vintage precision, a
  // documented simplification for this sensitivity check only.
  function amtmnoYoyAsOfLagged(issueDate: string): number | null {
    const asOfDate = new Date(issueDate + "T00:00:00Z"); asOfDate.setUTCDate(asOfDate.getUTCDate() - 35);
    const dates = [...amtmnoByDate.keys()].filter((d) => d <= asOfDate.toISOString().slice(0, 10)).sort();
    if (dates.length === 0) return null;
    const cur = dates[dates.length - 1];
    const [y, m] = cur.split("-");
    const prevDate = `${Number(y) - 1}-${m}-01`;
    const prevVal = amtmnoByDate.get(prevDate);
    const curVal = amtmnoByDate.get(cur);
    if (prevVal == null || curVal == null || prevVal === 0) return null;
    return (curVal / prevVal - 1) * 100;
  }
  function amtmnoVote(yoy: number | null): number | null {
    if (yoy == null) return null;
    return yoy > 3 ? 1 : yoy >= -3 ? 0 : -1;
  }
  const PROXY_W = 0.25; // combined ISM Mfg (0.15) + ISM Services (0.10) weight, per lib/simulatorKeys.js
  const proxySensitivity = growth.map((r) => {
    const yoy = amtmnoYoyAsOfLagged(r.issueDate);
    const vote = amtmnoVote(yoy);
    const baseWeighted = r.detail.reduce((s, d) => s + (d.vote != null ? d.vote * d.w : 0), 0);
    const baseTotalW = r.detail.reduce((s, d) => s + (d.vote != null ? d.w : 0), 0);
    const withProxyWeighted = baseWeighted + (vote != null ? vote * PROXY_W : 0);
    const withProxyTotalW = baseTotalW + (vote != null ? PROXY_W : 0);
    const scoreWithProxy = withProxyTotalW > 0 ? Math.round((withProxyWeighted / withProxyTotalW) * 1000) / 1000 : null;
    const callWithoutProxy = axisDir(r.score);
    const callWithProxy = axisDir(scoreWithProxy);
    return {
      issueDate: r.issueDate, amtmnoYoyPct: yoy != null ? Math.round(yoy * 100) / 100 : null, proxyVote: vote,
      scoreWithoutProxy: r.score, scoreWithProxy, callWithoutProxy, callWithProxy,
      flipped: callWithoutProxy !== "down" && callWithProxy === "down",
    };
  });
  const flips = proxySensitivity.filter((r) => r.flipped);

  return {
    verdictNote: "See decisions log for the full verdict -- summary: BOTH a genuine property of the live composite AND a reconstruction-specific gap contribute, for different reasons in different years. NOT fixed here (no production thresholds touched; the ISM-proxy sensitivity below is reported as a documented 'what if', not applied to the baseline reconstruction).",
    perInputVoteDistributionFullWindow: voteDistribution,
    ismNewOrdersGap: {
      presentInReconstruction: { ismMfg: hasIsmMfg, ismServices: hasIsmServices },
      reconstructionWeightSum: weightSum,
      liveProductionWeightSum: 1.00,
      note: "ISM Mfg New Orders (0.15) and ISM Services New Orders (0.10) are absent from nearterm-signal-backtest's own NEARTERM_G entirely -- confirmed by label, not assumed -- because the live DB's own ism_history/ism_services_history tables (the only source for the 'new_orders' metadata field) only start 2025-12-01 (confirmed by direct query) -- no historical source exists to backtest against, at any date before this reconstruction's own window even begins in earnest.",
    },
    hySpreadGap: {
      note: "HY Spread (BAMLH0A0HYM2) is null for 48 of 60 growth quarters (80%) -- confirmed via FRED directly (both the keyless CSV and an explicit 1996-2026 date range both return data ONLY from 2023-11-28 onward): this FRED series itself currently has no public distribution before late 2023, a FRED/ICE-side constraint, not a fetch bug in this repo. Affects LIVE PRODUCTION'S own history equally (same series ID, fetch-macro-data/index.ts:515) -- not reconstruction-specific.",
    },
    detail2020: yearDetail(2020),
    detail2022: yearDetail(2022),
    ismProxySensitivity: {
      method: "AMTMNO (Census 'Manufacturers' New Orders: Total Manufacturing', free FRED series from 1992) YoY growth, +35-day fixed lag (JC-6, approximates Census's own ~1-month-after-reference-month M3 release calendar -- not ALFRED-vintage precision), vote: >3%=+1, >=-3%=0, else -1. Added at the combined ISM weight (0.25) the live composite actually assigns ISM Mfg+Services New Orders, renormalized by the same weighted-average-over-available-weight mechanism scoreGroup already uses everywhere else in this codebase.",
      monthsWhereProxyFlipsCallToDown: flips,
      fullSeries: proxySensitivity,
    },
  };
}

async function runHistoricalReconstruction(supabase: ReturnType<typeof createClient>, supabaseUrl: string, serviceKey: string) {
  // 1. Near-term clock -----------------------------------------------------
  const { growth, inflation } = await fetchNearTermAxes(supabaseUrl, serviceKey);
  const growthDiagnosis = await runGrowthDiagnosis(growth);
  const monthlySeries = buildMonthlySeries(growth, inflation);
  const clock1Month = buildNearTermClock(monthlySeries, 1);
  const clock2Month = buildNearTermClock(monthlySeries, 2); // D-2's requested sensitivity

  const keyNonNull = clock1Month.filter((r) => r.confirmedKey != null);
  const timeInKey: Record<string, number> = {};
  for (const r of clock1Month) { const k = r.confirmedKey ?? "none"; timeInKey[k] = (timeInKey[k] ?? 0) + 1; }
  const lambdaValues = clock1Month.map((r) => r.lambda);
  const lambdaGt0Pct = Math.round((lambdaValues.filter((l) => l > 0).length / lambdaValues.length) * 1000) / 10;
  const lambdaAtCap05Pct = Math.round((lambdaValues.filter((l) => l >= 0.5).length / lambdaValues.length) * 1000) / 10;

  // Spot check vs. real nearterm_signal_history (2026-10-18+)
  const { data: realHistory } = await supabase
    .from("nearterm_signal_history").select("snapshot_date, key, confidence").order("snapshot_date", { ascending: true });
  const realByMonth = new Map<string, { key: string | null; confidence: number | null }[]>();
  for (const r of (realHistory ?? []) as { snapshot_date: string; key: string | null; confidence: number | null }[]) {
    const m = r.snapshot_date.slice(0, 7);
    (realByMonth.get(m) ?? realByMonth.set(m, []).get(m)!).push({ key: r.key, confidence: r.confidence });
  }
  const spotCheck = [...realByMonth.entries()].map(([month, realRows]) => {
    const recon = clock1Month.find((r) => r.month === month);
    const realKeysSeen = [...new Set(realRows.map((r) => r.key))];
    const realConfidences = realRows.map((r) => r.confidence).filter((c): c is number => c != null);
    const realConfidenceRange = realConfidences.length ? { min: Math.min(...realConfidences), max: Math.max(...realConfidences), mean: Math.round(realConfidences.reduce((a, b) => a + b, 0) / realConfidences.length) } : null;
    const keyMatches = realKeysSeen.length === 1 && realKeysSeen[0] === recon?.confirmedKey;
    return {
      month,
      reconstructed: { forwardKey: recon?.forwardKey ?? null, confirmedKey: recon?.confirmedKey ?? null, smoothedConfidence: recon?.smoothedConfidence ?? null, lambda: recon?.lambda ?? null },
      real: { keysSeenThatMonth: realKeysSeen, confidenceRange: realConfidenceRange, nDays: realRows.length },
      keyMatches,
    };
  });

  // 2. Structural key series -------------------------------------------------
  const { data: dalioRows } = await supabase
    .from("dalio_regime_analysis").select("analysis_date").order("analysis_date", { ascending: true }).limit(1);
  const { data: macroHistRows } = await supabase
    .from("macro_regime_history").select("period_date, structural_key").not("structural_key", "is", null).order("period_date", { ascending: true });

  // 3. Overlay histories ------------------------------------------------------
  // 3a. Resize -- INTENTIONALLY the current, not-yet-fixed all-weather-alpha-
  // backtest formula (no sumVol/countVol accumulation) per Scott's explicit
  // instruction: the vol-rule fix is a separate, deferred ticket, not part
  // of Phase 2. Duplicated verbatim (same convention as the return-engine
  // check above), not imported from that file.
  const resizeSymbols = ["VTI", "VXUS", "VWO", "PDBC", "GLD", "TLT", "VTIP"];
  const resizePriceRows = await Promise.all(resizeSymbols.map((s) => fetchPrices(supabase, s)));
  const resizeByDate: Record<string, Map<string, number>> = {};
  resizeSymbols.forEach((s, i) => { resizeByDate[s] = new Map(resizePriceRows[i].map((r) => [r.date, r.close])); });
  const pdbcForResize = resizePriceRows[resizeSymbols.indexOf("PDBC")];
  const resizeStart = pdbcForResize[0]?.date;
  const vtiForResize = resizePriceRows[resizeSymbols.indexOf("VTI")];
  const lastClose: Record<string, number | null> = Object.fromEntries(resizeSymbols.map((s) => [s, null]));
  const resizeAligned: { date: string; closes: Record<string, number> }[] = [];
  for (const v of vtiForResize) {
    if (!resizeStart || v.date < resizeStart) continue;
    const closes: Record<string, number> = {};
    let ok = true;
    for (const s of resizeSymbols) {
      const c = resizeByDate[s].get(v.date) ?? lastClose[s];
      if (c == null) { ok = false; break; }
      lastClose[s] = c; closes[s] = c;
    }
    if (!ok) continue;
    resizeAligned.push({ date: v.date, closes });
  }
  const rn = resizeAligned.length;
  const resizeDailyRet: Record<string, number[]> = {};
  for (const s of resizeSymbols) {
    const arr: number[] = [NaN];
    for (let i = 1; i < rn; i++) arr.push(resizeAligned[i].closes[s] / resizeAligned[i - 1].closes[s] - 1);
    resizeDailyRet[s] = arr;
  }
  const resizeReduced: Record<string, boolean[]> = {
    VTI: trendRuleStates(resizeAligned.map((r) => r.closes.VTI), 252),
    VXUS: trendRuleStates(resizeAligned.map((r) => r.closes.VXUS), 100),
    VWO: trendRuleStates(resizeAligned.map((r) => r.closes.VWO), 100),
    PDBC: trendRuleStates(resizeAligned.map((r) => r.closes.PDBC), 50),
    GLD: volRuleStates(resizeDailyRet.GLD, 90, 2.0, 1.1, 250), // Item 3 fix now applied (shared module) -- see the updated note below
    TLT: volRuleStates(resizeDailyRet.TLT, 90, 1.25, 1.1, 250),
    VTIP: volRuleStates(resizeDailyRet.VTIP, 60, 2.0, 1.1, 250),
  };
  const pctReducedBySymbol: Record<string, number> = {};
  for (const s of resizeSymbols) {
    const states = resizeReduced[s];
    pctReducedBySymbol[s] = Math.round((states.filter(Boolean).length / states.length) * 1000) / 10;
  }

  // 3b. Market Conditions tier distribution, full available window (Addition 2)
  // Paginated -- market_conditions_scores has 8000+ rows, well past
  // PostgREST's default 1000-row page (a real bug caught here: the first,
  // unpaginated version of this query silently truncated to 1993-1997 only).
  let marketAll: { date: string; tier: string; exposure_multiplier: number }[] = [];
  {
    let from = 0;
    const pageSize = 1000;
    while (true) {
      const { data } = await supabase.from("market_conditions_scores").select("date, tier, exposure_multiplier")
        .order("date", { ascending: true }).range(from, from + pageSize - 1);
      if (!data || data.length === 0) break;
      marketAll = marketAll.concat(data as { date: string; tier: string; exposure_multiplier: number }[]);
      if (data.length < pageSize) break;
      from += pageSize;
    }
  }
  const marketWindow = { from: marketAll?.[0]?.date ?? null, to: marketAll?.[marketAll.length - 1]?.date ?? null, n: marketAll?.length ?? 0 };
  const tierCounts = new Map<string, { n: number; mult: number }>();
  for (const r of (marketAll ?? []) as { tier: string; exposure_multiplier: number }[]) {
    const cur = tierCounts.get(r.tier) ?? { n: 0, mult: Number(r.exposure_multiplier) };
    cur.n++; tierCounts.set(r.tier, cur);
  }
  const tierDistribution = [...tierCounts.entries()].map(([tier, v]) => ({
    tier, mult: v.mult, n: v.n, pct: Math.round((v.n / (marketAll?.length ?? 1)) * 1000) / 10,
  })).sort((a, b) => b.n - a.n);

  // 3c. Capex walk-forward -- already a real, stored history (compute-capex-
  // cycle writes it daily since 2012); read directly, nothing to recompute.
  const { data: capexAll } = await supabase.from("capex_cycle_readings").select("reading_date, regime_key").order("reading_date", { ascending: true });
  const capexWindow = { from: capexAll?.[0]?.reading_date ?? null, to: capexAll?.[capexAll.length - 1]?.reading_date ?? null, n: capexAll?.length ?? 0 };
  const capexRegimeCounts = new Map<string, number>();
  for (const r of (capexAll ?? []) as { regime_key: string }[]) capexRegimeCounts.set(r.regime_key, (capexRegimeCounts.get(r.regime_key) ?? 0) + 1);
  const capexRegimeDistribution = [...capexRegimeCounts.entries()].map(([regime, n]) => ({ regime, n, pct: Math.round((n / (capexAll?.length ?? 1)) * 1000) / 10 }));

  return {
    nearTermClock: {
      approximation: "Monthly: 3-month trailing confidence smoothing (live: 3-day), 60% floor (same as live), 1-month confirmation hold (live: 7 days). Logged per spec D-2.",
      item2aFix: "Item 2a (Scott, 2026-11-29): the reconstruction previously consumed nearterm-signal-backtest's step2/step3 fields, capped at a hardcoded, stale date (2026-06/2026-07) in that tool's OWN call sites -- not outcome-resolution gating as first suspected (hit/actualDirection already correctly went null for unresolved targets; that was never the bug). Fixed at the source: nearterm-signal-backtest now also exposes step2b/step3b (byte-identical signal definitions, existing step2/step3 untouched), extending real score/confidence computation through today. This reconstruction now reads step2b/step3b.",
      dataSource: "nearterm-signal-backtest's step3b_nearTermGrowthRealTimeThroughToday.results (growth, quarterly, 2012-01+ through today) and step2b_nearTermInflationRealTimeThroughToday.results (inflation, monthly, 2000-01+ through today), both real-time-lag-aligned, fetched live via HTTP -- not re-derived.",
      growthForwardFillNote: "Growth issues quarterly (GDPNow's real inception); forward-filled across the 2 intervening months to combine with inflation's monthly cadence. Before 2012-01, growth has no data at all -- forwardKey is null every month before then, same as live would show with missing data.",
      dailyReplayFeasibility: "Feasible for the daily inputs specifically (GDPNow, jobless claims, HY spread, WTI/copper/DXY, CPI/PPI momentum are all daily-or-better series with real ALFRED/market-data granularity) -- NOT built here, per the spec's explicit 'report feasibility, don't build' instruction. The real constraint is the OUTCOME side: nearterm-signal-backtest's own growth-axis issue dates are quarterly by the validation design (1-quarter-ahead GDP target), so a genuinely daily SCORE could be computed, but there would be no daily-resolution outcome to validate it against without extending that tool's own methodology first -- a real, separate piece of work, not attempted here.",
      growthDiagnosis,
      holdMonths1: {
        timeInKeyMonths: timeInKey,
        timeInKeyPct: Object.fromEntries(Object.entries(timeInKey).map(([k, n]) => [k, Math.round((n / clock1Month.length) * 1000) / 10])),
        lambdaGt0Pct, lambdaAtCap05Pct,
        nMonths: clock1Month.length,
        // Full monthly series (the actual "reconstructed series" the spec's
        // acceptance criterion wants committed as a fixture, not just these
        // summary aggregates) -- month, forwardKey, smoothed confidence,
        // confirmedKey, active, lambda, one row per month.
        series: clock1Month,
      },
      holdMonths2Sensitivity: {
        timeInKeyMonths: (() => { const t: Record<string, number> = {}; for (const r of clock2Month) { const k = r.confirmedKey ?? "none"; t[k] = (t[k] ?? 0) + 1; } return t; })(),
        nMonths: clock2Month.length,
      },
      spotCheckVsRealNearTermSignalHistory: {
        note: "Item 2b (gap closed by the 2a fix): the reconstruction now has real rows for 2026-10 and 2026-11 to compare against. See `results` for the month-by-month comparison -- reconstructed forwardKey/confirmedKey/implied-lambda vs. the actual keys nearterm_signal_history recorded that month, reported as real numbers, not 'close enough'.",
        results: spotCheck,
      },
    },
    structuralKeySeries: {
      liveSource: { table: "dalio_regime_analysis", earliestRealRow: dalioRows?.[0]?.analysis_date ?? null, note: "Re-confirmed per Phase 0/1 -- still accurate." },
      revisedProxy: {
        table: "macro_regime_history (quarterly, same detectRegimeKey classifier, different cadence/writer -- fetch-macro-data, not get-regime-analysis)",
        n: macroHistRows?.length ?? 0,
        from: macroHistRows?.[0]?.period_date ?? null,
        to: macroHistRows?.[macroHistRows.length - 1]?.period_date ?? null,
        series: macroHistRows,
      },
      realTimeRebuildPlan: "NOT built this phase (flagged as a known limitation, not silently skipped). Method: detectRegimeKey's own inputs are quarterly Real GDP (FRED GDPC1, YoY) and headline CPI (FRED CPIAUCSL, YoY), each compared fast (1yr) vs slow (3yr avg). Real-time rebuild would need ALFRED output_type=4 vintage maps for BOTH series (same mechanism as the near-term validation spec's JC-2, extended to these two -- JC-2 itself only covered near-term inputs, so this is a NEW judgment call applying the same ALFRED-first-release convention to GDPC1/CPIAUCSL specifically, not an extension JC-2 already covered). GDPC1's real release lag is BEA's advance-estimate calendar (~1 month after quarter end); CPIAUCSL's is BLS's mid-following-month calendar (already validated in JC-2). Building this is a real, scoped follow-up, not attempted here -- the quarterly, REVISED macro_regime_history series above is used as the proxy in the interim, clearly labeled as revised, not real-time.",
    },
    overlayHistories: {
      resize: {
        note: "Item 3 (2026-11-29) fixed the vol-rule accumulation bug at the shared source (_shared/resizeRules.ts) -- this section now uses the CORRECT, accumulating volRuleStates too (previously it deliberately used the unfixed version, matching all-weather-alpha-backtest's own then-current logic, per Scott's earlier instruction to defer the fix). Numbers below are recomputed post-fix and will differ from Phase 2's originally-reported figures -- see the decisions log's Item 3 section for the full before/after.",
        window: { from: resizeAligned[0]?.date ?? null, to: resizeAligned[rn - 1]?.date ?? null, tradingDays: rn },
        pctOfDaysReducedBySymbol: pctReducedBySymbol,
      },
      marketConditions: {
        fullAvailabilityWindow: marketWindow,
        tierDistribution,
        bindingVsCapexNote: "Today's capex cut (0.8399) would only be the binding constraint (via MIN) on days market conditions reads FULL (mult=1.0, 63.3% of its full history) -- on NORMAL/CAUTIOUS/DEFENSIVE/RISK_OFF days (the other 36.7%), market conditions' own multiplier is already <= 0.8399 and governs regardless of whatever capex says that day. This specific comparison point (0.8399) is today's capex reading only -- capex's own multiplier varies over time too, so this isn't a fixed historical split, just today's.",
      },
      capex: {
        window: capexWindow,
        regimeDistribution: capexRegimeDistribution,
        note: "Read directly from capex_cycle_readings -- already a real, stored daily walk-forward history (compute-capex-cycle writes it since 2012-01-31), nothing recomputed.",
      },
    },
  };
}

// ════════════════════════════════════════════════════════════════════════
// PHASE 3: Lanes and results (Scott, 2026-11-30). Report only, no writes.
// ════════════════════════════════════════════════════════════════════════

const P3_BUCKET_SYMBOL: Record<string, string> = { eq: "VTI", intl: "VXUS", em: "VWO", nb: "TLT", tip: "VTIP", com: "PDBC", gld: "GLD" };
const P3_SYMBOLS = [...Object.values(P3_BUCKET_SYMBOL), "USFR"];
// Same static target all-weather-alpha-backtest uses -- identical, by that
// function's own header note, to the real "Dalio All Weather" portfolio's
// construction (no separate build needed for L0).
const P3_STATIC_TARGET: WeightSet = { eq: 0.20, intl: 0.08, em: 0.05, nb: 0.20, tip: 0.20, com: 0.12, gld: 0.12, cash: 0.03 };
const P3_GROWTH_MIN_GAP = 0.80, P3_CPI_MIN_GAP = 1.00; // lib/simulatorKeys.js's own constants

async function fetchDTB3(): Promise<{ dates: string[]; byDate: Map<string, number> }> {
  const csv = await (await fetch("https://fred.stlouisfed.org/graph/fredgraph.csv?id=DTB3&cosd=2000-01-01&coed=" + new Date().toISOString().slice(0, 10))).text();
  const byDate = new Map<string, number>();
  for (const line of csv.trim().split("\n").slice(1)) {
    const [date, val] = line.split(",");
    const v = parseFloat(val);
    if (!isNaN(v)) byDate.set(date, v / 100); // annualized decimal
  }
  return { dates: [...byDate.keys()].sort(), byDate };
}
function dtb3AsOf(dtb3: { dates: string[]; byDate: Map<string, number> }, date: string): number {
  let best: string | null = null;
  for (const d of dtb3.dates) { if (d <= date) best = d; else break; }
  return best ? dtb3.byDate.get(best)! : 0.04;
}

// Mirrors app/macro/grid/page.jsx's regimeRecon Pass 1 exactly (same
// GROWTH_MIN_GAP/CPI_MIN_GAP dead-band, same carry/leaning/crossover
// classification, same regimeQuadrantKey mapping) -- duplicated, not
// imported (that file is a React page, this is a Deno function), to
// recover `structural_key_source` from macro_regime_history's own raw
// gdp_yoy/gdp_3y_avg/cpi_yoy/cpi_3y_avg columns (that table has no source
// column of its own).
function p3StateOf(gap: number, minGap: number): "persistence" | "accelerating" | "decelerating" {
  return Math.abs(gap) <= minGap ? "persistence" : gap > 0 ? "accelerating" : "decelerating";
}
function p3NearSideOf(gap: number): "accelerating" | "decelerating" { return gap > 0 ? "accelerating" : "decelerating"; }
function p3QuadrantKey(g: string, i: string): string {
  if (g === "accelerating" && i === "accelerating") return "rg_ri";
  if (g === "accelerating" && i === "decelerating") return "rg_fi";
  if (g === "decelerating" && i === "accelerating") return "fg_ri";
  return "fg_fi";
}
type MacroHistRow = { period_date: string; gdp_yoy: number | null; cpi_yoy: number | null; gdp_3y_avg: number | null; cpi_3y_avg: number | null };
function buildStructuralQuarterly(rows: MacroHistRow[]): { date: string; key: string | null; source: StructuralKeySource }[] {
  const out: { date: string; key: string | null; source: StructuralKeySource }[] = [];
  let lastConfirmed: string | null = null;
  for (const r of rows) {
    if (r.gdp_yoy == null || r.gdp_3y_avg == null || r.cpi_yoy == null || r.cpi_3y_avg == null) { out.push({ date: r.period_date, key: null, source: null }); continue; }
    const gGap = r.gdp_yoy - r.gdp_3y_avg, iGap = r.cpi_yoy - r.cpi_3y_avg;
    const gState = p3StateOf(gGap, P3_GROWTH_MIN_GAP), iState = p3StateOf(iGap, P3_CPI_MIN_GAP);
    let key: string, source: StructuralKeySource;
    if (gState !== "persistence" && iState !== "persistence") { key = p3QuadrantKey(gState, iState); lastConfirmed = key; source = "crossover"; }
    else if (gState === "persistence" && iState === "persistence") { key = lastConfirmed ?? ""; source = "carry"; }
    else {
      const gLean = gState === "persistence" ? p3NearSideOf(gGap) : gState;
      const iLean = iState === "persistence" ? p3NearSideOf(iGap) : iState;
      key = p3QuadrantKey(gLean, iLean); source = "leaning";
    }
    out.push({ date: r.period_date, key: key || null, source });
  }
  return out;
}
function structuralToMonthly(quarterly: { date: string; key: string | null; source: StructuralKeySource }[]): Map<string, { key: string | null; source: StructuralKeySource }> {
  const m = new Map<string, { key: string | null; source: StructuralKeySource }>();
  for (const q of quarterly) {
    const d = new Date(q.date + "T00:00:00Z");
    for (let i = 0; i < 3; i++) {
      const month = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + i, 1)).toISOString().slice(0, 7);
      m.set(month, { key: q.key, source: q.source });
    }
  }
  return m;
}

// JC-7: the live 21-day min-hold (canApplyKeyShift) is SUB-monthly -- at
// this engine's monthly sampling resolution, a proposed key change is
// always at least 21 days (0.7mo) old by the time the NEXT month's
// checkpoint is reached, so a month-granularity min-hold check could never
// actually block anything. Not implemented as a no-op blocker; logged here
// instead of silently pretending it does something. capTurnover's 15pt/run
// cap has the identical problem (15pt/day x ~21 trading days in a month is
// nowhere near binding) -- also not applied to the blended target weights
// at this resolution (transaction COSTS from any turnover are still
// charged in the return engine below, just not throttled to a per-run cap).
function buildRegimeBlendMonthly(
  months: string[],
  structuralByMonth: Map<string, { key: string | null; source: StructuralKeySource }>,
  nearTermClock: { month: string; confirmedKey: string | null; smoothedConfidence: number | null }[],
  lambdaMax: number,
): { month: string; baseKey: string | null; source: StructuralKeySource; nearKey: string | null; lambda: number; weights: WeightSet }[] {
  const nearByMonth = new Map(nearTermClock.map((r) => [r.month, r]));
  const out: { month: string; baseKey: string | null; source: StructuralKeySource; nearKey: string | null; lambda: number; weights: WeightSet }[] = [];
  let currentBaseKey: string | null = null;
  for (const month of months) {
    const struct = structuralByMonth.get(month) ?? { key: null, source: null };
    const near = nearByMonth.get(month);
    const nearActiveKey = near && near.confirmedKey ? near.confirmedKey : null;
    currentBaseKey = resolveBaseKey(struct.key, struct.source, currentBaseKey) ?? currentBaseKey;
    const nearKeyForThisRun = nearActiveKey && nearActiveKey !== currentBaseKey ? nearActiveKey : null;
    const lambda = nearKeyForThisRun ? computeLambda(near?.smoothedConfidence ?? null, lambdaMax) : 0;
    const wStruct = currentBaseKey ? (getLegacyWeightSet(currentBaseKey) ?? P3_STATIC_TARGET) : P3_STATIC_TARGET;
    const weights = resolveLegacyWeightsFor(currentBaseKey, nearKeyForThisRun, lambda, wStruct);
    out.push({ month, baseKey: currentBaseKey, source: struct.source, nearKey: nearKeyForThisRun, lambda, weights });
  }
  return out;
}

// Structural-only lane (L2/L3): same carry logic, no near-term blend ever.
function buildStructuralOnlyMonthly(months: string[], structuralByMonth: Map<string, { key: string | null; source: StructuralKeySource }>) {
  const out: { month: string; baseKey: string | null; weights: WeightSet }[] = [];
  let currentBaseKey: string | null = null;
  for (const month of months) {
    const struct = structuralByMonth.get(month) ?? { key: null, source: null };
    currentBaseKey = resolveBaseKey(struct.key, struct.source, currentBaseKey) ?? currentBaseKey;
    const weights = currentBaseKey ? (getLegacyWeightSet(currentBaseKey) ?? P3_STATIC_TARGET) : P3_STATIC_TARGET;
    out.push({ month, baseKey: currentBaseKey, weights });
  }
  return out;
}

type AlignedDay = { date: string; closes: Record<string, number> };
async function p3BuildAligned(supabase: ReturnType<typeof createClient>, symbols: string[]): Promise<AlignedDay[]> {
  const priceRows = await Promise.all(symbols.map((s) => fetchPrices(supabase, s)));
  const byDate: Record<string, Map<string, number>> = {};
  symbols.forEach((s, i) => { byDate[s] = new Map(priceRows[i].map((r) => [r.date, r.close])); });
  const pdbcRows = priceRows[symbols.indexOf("PDBC")];
  const startDate = pdbcRows[0]?.date; // native-window binding constraint, D-3
  const vtiRows = priceRows[symbols.indexOf("VTI")];
  const last: Record<string, number | null> = Object.fromEntries(symbols.map((s) => [s, null]));
  const aligned: AlignedDay[] = [];
  for (const v of vtiRows) {
    if (!startDate || v.date < startDate) continue;
    const closes: Record<string, number> = {};
    let ok = true;
    for (const s of symbols) {
      const c = byDate[s].get(v.date) ?? last[s];
      if (c == null) { ok = false; break; }
      last[s] = c; closes[s] = c;
    }
    if (!ok) continue;
    aligned.push({ date: v.date, closes });
  }
  return aligned;
}

// Item 2c (EXPLORATORY, 2026-11-30): 2004+ proxy-extended window (spec D-3
// secondary window), so 2008/2011/2013 are in-sample. Same Yahoo daily-chart
// mechanism and splice semantics run-backtest already established (fetchMonthly
// at run-backtest/index.ts:19-43, splice at :61-68) -- adapted to daily
// resolution here (interval=1d) because this engine's resize-rule overlays
// need daily closes, not run-backtest's monthly ones. Fetches RETURNS (not
// price levels) so splicing never has to reconcile a mutual fund's NAV scale
// against an ETF's share price -- a synthetic level series is rebuilt from
// the spliced returns afterward, which is all p3BuildReduced/p3RunLane need.
async function fetchYahooDaily(ticker: string): Promise<Map<string, number>> {
  const enc = encodeURIComponent(ticker);
  const ctrl = new AbortController();
  const tid = setTimeout(() => ctrl.abort(), 20000);
  let res: Response;
  try {
    res = await fetch(
      `https://query1.finance.yahoo.com/v8/finance/chart/${enc}?interval=1d&range=max`,
      { headers: { "User-Agent": "Mozilla/5.0 (compatible; ratiobo-backtest/1.0)" }, signal: ctrl.signal },
    );
  } finally { clearTimeout(tid); }
  if (!res.ok) throw new Error(`Yahoo ${ticker}: HTTP ${res.status}`);
  const j = await res.json();
  const result = j?.chart?.result?.[0];
  if (!result) throw new Error(`Yahoo ${ticker}: no result`);
  const timestamps: number[] = result.timestamp ?? [];
  const closes: (number | null)[] = result.indicators?.adjclose?.[0]?.adjclose ?? result.indicators?.quote?.[0]?.close ?? [];
  const priceMap = new Map<string, number>();
  for (let i = 0; i < timestamps.length; i++) {
    const p = closes[i];
    if (p == null || isNaN(p) || p <= 0) continue;
    const d = new Date(timestamps[i] * 1000);
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
    priceMap.set(key, p);
  }
  const dates = [...priceMap.keys()].sort();
  const retMap = new Map<string, number>();
  for (let i = 1; i < dates.length; i++) {
    const p0 = priceMap.get(dates[i - 1])!, p1 = priceMap.get(dates[i])!;
    if (p0 > 0) retMap.set(dates[i], p1 / p0 - 1);
  }
  return retMap;
}
function p3SpliceReturns(proxyRet: Map<string, number>, nativeRet: Map<string, number>): Map<string, number> {
  if (nativeRet.size === 0) return proxyRet;
  const nativeStart = [...nativeRet.keys()].sort()[0];
  const out = new Map<string, number>();
  for (const [d, r] of proxyRet) if (d < nativeStart) out.set(d, r);
  for (const [d, r] of nativeRet) out.set(d, r);
  return out;
}
// Symbol -> which Yahoo proxy ticker fills the gap before native inception.
// VTI/TLT/SHY need no proxy (native coverage already predates extStart).
// USFR's "proxy" is SHY itself (native-to-native splice, no Yahoo fetch) --
// same cash-substitute precedent used for the native window's own pre-USFR
// gap, just extended further back here.
const P3_EXT_PROXY: Record<string, string> = { VXUS: "VGTSX", VWO: "VEIEX", GLD: "GC=F", VTIP: "VIPSX", PDBC: "PCRIX" };
async function p3BuildAlignedExtended(supabase: ReturnType<typeof createClient>, extStart: string): Promise<AlignedDay[]> {
  const nativeSymbols = [...P3_SYMBOLS, "SHY"];
  const priceRows = await Promise.all(nativeSymbols.map((s) => fetchPrices(supabase, s)));
  const nativeCloses: Record<string, Map<string, number>> = {};
  nativeSymbols.forEach((s, i) => { nativeCloses[s] = new Map(priceRows[i].map((r) => [r.date, r.close])); });
  const toReturns = (closes: Map<string, number>): Map<string, number> => {
    const dates = [...closes.keys()].sort();
    const out = new Map<string, number>();
    for (let i = 1; i < dates.length; i++) out.set(dates[i], closes.get(dates[i])! / closes.get(dates[i - 1])! - 1);
    return out;
  };
  const nativeRet: Record<string, Map<string, number>> = {};
  for (const s of nativeSymbols) nativeRet[s] = toReturns(nativeCloses[s]);

  const proxyTickers = Object.values(P3_EXT_PROXY);
  const proxyResults = await Promise.allSettled(proxyTickers.map((t) => fetchYahooDaily(t)));
  const proxyRet: Record<string, Map<string, number>> = {};
  const proxyErrors: string[] = [];
  proxyTickers.forEach((t, i) => {
    const r = proxyResults[i];
    if (r.status === "fulfilled") proxyRet[t] = r.value;
    else { proxyRet[t] = new Map(); proxyErrors.push(`${t}: ${r.reason}`); }
  });
  if (proxyErrors.length) throw new Error(`Yahoo proxy fetch failed for item 2c extended window: ${proxyErrors.join("; ")}`);

  // Splice each symbol's full return series (proxy before native inception,
  // native after). VTI/TLT need no splice (native predates extStart). USFR
  // splices SHY's own native returns in as its pre-2014-02-04 cash proxy.
  const splicedRet: Record<string, Map<string, number>> = {
    VTI: nativeRet.VTI,
    TLT: nativeRet.TLT,
    USFR: p3SpliceReturns(nativeRet.SHY, nativeRet.USFR),
  };
  for (const [sym, proxyTicker] of Object.entries(P3_EXT_PROXY)) splicedRet[sym] = p3SpliceReturns(proxyRet[proxyTicker], nativeRet[sym]);

  // Rebuild a synthetic level series per symbol from the spliced returns
  // (level[0]=1 at extStart) -- p3BuildReduced/p3RunLane only need relative
  // price action (MAs, vol, period returns), never absolute price units.
  const vtiDates = [...nativeRet.VTI.keys()].filter((d) => d >= extStart).sort();
  const levels: Record<string, Map<string, number>> = {};
  for (const sym of P3_SYMBOLS) {
    const allDates = [...splicedRet[sym].keys()].sort();
    const lvl = new Map<string, number>();
    let v = 1;
    for (const d of allDates) { v *= (1 + splicedRet[sym].get(d)!); lvl.set(d, v); }
    levels[sym] = lvl;
  }
  const last: Record<string, number | null> = Object.fromEntries(P3_SYMBOLS.map((s) => [s, null]));
  const aligned: AlignedDay[] = [];
  for (const d of vtiDates) {
    const closes: Record<string, number> = {};
    let ok = true;
    for (const s of P3_SYMBOLS) {
      const c = levels[s].get(d) ?? last[s];
      if (c == null) { ok = false; break; }
      last[s] = c; closes[s] = c;
    }
    if (!ok) continue;
    aligned.push({ date: d, closes });
  }
  return aligned;
}

type ReducedMap = Record<string, boolean[]>; // symbol -> per-trading-day reduced state, aligned to `aligned`
function p3BuildReduced(aligned: AlignedDay[]): ReducedMap {
  const n = aligned.length;
  const dailyRet: Record<string, number[]> = {};
  for (const s of Object.values(P3_BUCKET_SYMBOL)) {
    const arr: number[] = [NaN];
    for (let i = 1; i < n; i++) arr.push(aligned[i].closes[s] / aligned[i - 1].closes[s] - 1);
    dailyRet[s] = arr;
  }
  return {
    VTI: trendRuleStates(aligned.map((r) => r.closes.VTI), 252),
    VXUS: trendRuleStates(aligned.map((r) => r.closes.VXUS), 100),
    VWO: trendRuleStates(aligned.map((r) => r.closes.VWO), 100),
    PDBC: trendRuleStates(aligned.map((r) => r.closes.PDBC), 50),
    GLD: volRuleStates(dailyRet.GLD, 90, 2.0, 1.1, 250), // Item 3 fix: now genuinely fires
    TLT: volRuleStates(dailyRet.TLT, 90, 1.25, 1.1, 250),
    VTIP: volRuleStates(dailyRet.VTIP, 60, 2.0, 1.1, 250),
  };
}

// `weightFn` MUST return fractional bucket weights summing to ~1.0 (eq/intl/
// em/nb/tip/com/gld/cash) -- callers normalize LEGACY_WEIGHTS' 0-100 scale
// down to fractions themselves, so this engine never has to guess units.
type MonthlyWeightFn = (monthIdx: number, month: string) => WeightSet;
const P3_EQUITY_BUCKETS = new Set(["eq", "intl", "em"]);

// Monthly rebalance return engine -- same mechanics as all-weather-alpha-
// backtest's own runRebalanced (dividends reinvested via asset_price_history's
// own close field, same "it's already total-return-adjusted" convention
// every backtest tool in this repo already assumes). `useOverlay` applies
// resize x market only -- NOT capex: no historical capex_overlay_symbol_
// multipliers series exists to replay (confirmed, not assumed -- that table
// only ever holds today's live snapshot). Tracks an explicit `value` scalar
// (not bucket dollar amounts) so a cost drag at rebalance is a clean one-time
// value haircut, not something smeared awkwardly across bucket weights.
function p3RunLane(
  aligned: AlignedDay[], reduced: ReducedMap, marketByDate: Map<string, number>,
  weightFn: MonthlyWeightFn, useOverlay: boolean, costBps: number,
): { date: string; ret: number; turnoverPts: number }[] {
  const n = aligned.length;
  const dailyRet: Record<string, number[]> = {};
  for (const s of P3_SYMBOLS) {
    const arr: number[] = [NaN];
    for (let i = 1; i < n; i++) arr.push(aligned[i].closes[s] / aligned[i - 1].closes[s] - 1);
    dailyRet[s] = arr;
  }
  const marketDatesSorted = [...marketByDate.keys()].sort();
  function marketTierAsOf(date: string): number {
    let best: string | null = null;
    for (const d of marketDatesSorted) { if (d <= date) best = d; else break; }
    return best != null ? marketByDate.get(best)! : 1;
  }
  function effectiveWeights(target: WeightSet, t: number): WeightSet {
    if (!useOverlay) return target;
    const eff: WeightSet = {};
    const mTier = marketTierAsOf(aligned[t].date);
    let freed = 0;
    for (const [b, w0] of Object.entries(target)) {
      if (b === "cash") continue;
      const sym = P3_BUCKET_SYMBOL[b];
      if (!sym) { eff[b] = w0; continue; } // alt_* buckets etc., always 0 here anyway
      const resizeMult = reduced[sym]?.[t] ? 0 : 1;
      const marketMult = P3_EQUITY_BUCKETS.has(b) ? mTier : 1;
      const mult = resizeMult * marketMult;
      eff[b] = w0 * mult;
      freed += w0 * (1 - mult);
    }
    eff.cash = (target.cash ?? 0) + freed;
    return eff;
  }

  const isFirstTradingDayOfMonth = (i: number) => i === 0 || aligned[i].date.slice(0, 7) !== aligned[i - 1].date.slice(0, 7);
  let monthIdx = -1;
  let w: Record<string, number> = {}; // fractional bucket weights, drift daily
  let value = 1;
  const out: { date: string; ret: number; turnoverPts: number }[] = [];
  let prevEff: WeightSet | null = null;

  for (let t = 0; t < n; t++) {
    if (t > 0) {
      const total = Object.values(w).reduce((a, b) => a + b, 0) || 1;
      let portRet = 0;
      for (const [b, bw] of Object.entries(w)) {
        const sym = b === "cash" ? "USFR" : P3_BUCKET_SYMBOL[b];
        if (!sym) continue;
        portRet += (bw / total) * (dailyRet[sym][t] ?? 0);
      }
      value *= (1 + portRet);
      out.push({ date: aligned[t].date, ret: portRet, turnoverPts: 0 });
      for (const b of Object.keys(w)) {
        const sym = b === "cash" ? "USFR" : P3_BUCKET_SYMBOL[b];
        if (!sym) continue;
        w[b] *= (1 + (dailyRet[sym][t] ?? 0));
      }
    }
    if (isFirstTradingDayOfMonth(t)) {
      monthIdx++;
      const month = aligned[t].date.slice(0, 7);
      const target = weightFn(monthIdx, month);
      const eff = effectiveWeights(target, t);

      let turnoverPts = 0;
      if (prevEff) {
        const keys = new Set([...Object.keys(prevEff), ...Object.keys(eff)]);
        let diffSum = 0;
        for (const k of keys) diffSum += Math.abs((eff[k] ?? 0) - (prevEff[k] ?? 0));
        turnoverPts = (diffSum / 2) * 100;
      }
      prevEff = eff;

      if (turnoverPts > 0 && out.length > 0) {
        const costFrac = (turnoverPts / 100) * 2 * (costBps / 10000);
        value *= (1 - costFrac);
        out[out.length - 1].ret -= costFrac;
        out[out.length - 1].turnoverPts = turnoverPts;
      }

      const newTotal = Object.values(w).reduce((a, b) => a + b, 0) || 1; // ~1 always (fractions drift together)
      w = Object.fromEntries(Object.entries(eff).map(([b, frac]) => [b, frac * newTotal]));
    }
  }
  return out;
}

function p3Stats(monthlyReturns: number[], rfMonthlySeries: number[]) {
  const n = monthlyReturns.length;
  let value = 1, peak = 1, maxDD = 0, ddStartIdx = -1, maxDDDurMonths = 0, curDDStart = -1;
  const yearly: Record<string, number> = {};
  for (let i = 0; i < n; i++) {
    value *= (1 + monthlyReturns[i]);
    if (value >= peak) { peak = value; if (curDDStart >= 0) { maxDDDurMonths = Math.max(maxDDDurMonths, i - curDDStart); curDDStart = -1; } }
    else { if (curDDStart < 0) curDDStart = i; const dd = value / peak - 1; if (dd < maxDD) { maxDD = dd; ddStartIdx = curDDStart; } }
  }
  if (curDDStart >= 0) maxDDDurMonths = Math.max(maxDDDurMonths, n - curDDStart);
  const years = n / 12;
  const cagr = years > 0 ? Math.pow(value, 1 / years) - 1 : 0;
  const mean = monthlyReturns.reduce((a, b) => a + b, 0) / n;
  const vol = Math.sqrt(monthlyReturns.reduce((a, r) => a + (r - mean) ** 2, 0) / Math.max(n - 1, 1)) * Math.sqrt(12);
  const excess = monthlyReturns.map((r, i) => r - (rfMonthlySeries[i] ?? 0));
  const meanExcess = excess.reduce((a, b) => a + b, 0) / n;
  const sharpe = vol > 0 ? (meanExcess * 12) / vol : NaN;
  const downside = excess.filter((e) => e < 0);
  const downDev = downside.length ? Math.sqrt(downside.reduce((a, e) => a + e * e, 0) / n) * Math.sqrt(12) : 0;
  const sortino = downDev > 0 ? (meanExcess * 12) / downDev : NaN;
  const calmar = maxDD !== 0 ? cagr / Math.abs(maxDD) : NaN;
  return {
    cagrPct: Math.round(cagr * 10000) / 100, volPct: Math.round(vol * 10000) / 100,
    sharpe: Math.round(sharpe * 100) / 100, sortino: Math.round(sortino * 100) / 100,
    maxDrawdownPct: Math.round(maxDD * 10000) / 100, maxDrawdownDurationMonths: maxDDDurMonths,
    calmar: Math.round(calmar * 100) / 100, n,
  };
}
function p3WorstYear(dates: string[], monthlyReturns: number[]): number {
  const byYear: Record<string, number> = {};
  for (let i = 0; i < dates.length; i++) {
    const y = dates[i].slice(0, 4);
    byYear[y] = (byYear[y] ?? 1) * (1 + monthlyReturns[i]);
  }
  const vals = Object.values(byYear).map((v) => (v - 1) * 100);
  return vals.length ? Math.round(Math.min(...vals) * 100) / 100 : NaN;
}
function p3Slice(dates: string[], arr: number[], fromMonth: string | null, toMonth: string | null): number[] {
  return arr.filter((_, i) => {
    const m = dates[i].slice(0, 7);
    return (fromMonth == null || m >= fromMonth) && (toMonth == null || m <= toMonth);
  });
}

// Stationary block bootstrap, mean block 6 months, geometric block length.
// Resamples the SAME index sequence for both lanes' paired monthly returns
// (preserves the pairing/dependence structure), recomputes CAGR/Sharpe per
// draw on each lane, takes the difference -- not a bootstrap of the raw
// difference series alone, which would lose each lane's own vol structure.
type BootstrapResult = {
  meanSharpeDiff: number; sharpeCi90: [number, number]; sharpeCi95: [number, number];
  meanCagrDiff: number; cagrCi90: [number, number]; cagrCi95: [number, number];
  meanMaxDDDiff: number; maxDDCi90: [number, number]; maxDDCi95: [number, number];
  n: number; tooThinToBootstrap: boolean;
};
// Item 2a/2b/2d (2026-11-30): now also bootstraps the max-drawdown
// difference (2a asked for it explicitly), and flags samples too thin to
// bootstrap meaningfully (n < 12 months -- a block-bootstrap with a 6-month
// mean block on fewer than 2 full blocks' worth of data would just be
// resampling noise, not a real inference) rather than silently returning a
// CI that LOOKS rigorous but isn't backed by enough data (2d's own
// instruction: "flag if any sub-period is too thin ... don't force a CI").
function p3Bootstrap(
  retA: number[], retB: number[], rf: number[], draws: number, meanBlock: number,
): BootstrapResult {
  const n = retA.length;
  if (n < 12) {
    const sa = p3Stats(retA, rf), sb = p3Stats(retB, rf);
    return {
      meanSharpeDiff: Math.round((sa.sharpe - sb.sharpe) * 1000) / 1000, sharpeCi90: [NaN, NaN], sharpeCi95: [NaN, NaN],
      meanCagrDiff: Math.round((sa.cagrPct - sb.cagrPct) * 100) / 100, cagrCi90: [NaN, NaN], cagrCi95: [NaN, NaN],
      meanMaxDDDiff: Math.round((sa.maxDrawdownPct - sb.maxDrawdownPct) * 100) / 100, maxDDCi90: [NaN, NaN], maxDDCi95: [NaN, NaN],
      n, tooThinToBootstrap: true,
    };
  }
  const pStay = 1 - 1 / meanBlock;
  const sharpeDiffs: number[] = [], cagrDiffs: number[] = [], maxDDDiffs: number[] = [];
  let seed = 42;
  function rand() { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; }
  for (let d = 0; d < draws; d++) {
    const idx: number[] = [];
    let cur = Math.floor(rand() * n);
    while (idx.length < n) {
      idx.push(cur);
      cur = rand() < pStay ? (cur + 1) % n : Math.floor(rand() * n);
    }
    const a = idx.map((i) => retA[i]), b = idx.map((i) => retB[i]), r = idx.map((i) => rf[i]);
    const sa = p3Stats(a, r), sb = p3Stats(b, r);
    sharpeDiffs.push(sa.sharpe - sb.sharpe);
    cagrDiffs.push(sa.cagrPct - sb.cagrPct);
    maxDDDiffs.push(sa.maxDrawdownPct - sb.maxDrawdownPct);
  }
  sharpeDiffs.sort((x, y) => x - y); cagrDiffs.sort((x, y) => x - y); maxDDDiffs.sort((x, y) => x - y);
  const pct = (arr: number[], p: number) => arr[Math.min(arr.length - 1, Math.max(0, Math.round(p * (arr.length - 1))))];
  return {
    meanSharpeDiff: Math.round((sharpeDiffs.reduce((a, b) => a + b, 0) / draws) * 1000) / 1000,
    sharpeCi90: [Math.round(pct(sharpeDiffs, 0.05) * 1000) / 1000, Math.round(pct(sharpeDiffs, 0.95) * 1000) / 1000],
    sharpeCi95: [Math.round(pct(sharpeDiffs, 0.025) * 1000) / 1000, Math.round(pct(sharpeDiffs, 0.975) * 1000) / 1000],
    meanCagrDiff: Math.round((cagrDiffs.reduce((a, b) => a + b, 0) / draws) * 100) / 100,
    cagrCi90: [Math.round(pct(cagrDiffs, 0.05) * 100) / 100, Math.round(pct(cagrDiffs, 0.95) * 100) / 100],
    cagrCi95: [Math.round(pct(cagrDiffs, 0.025) * 100) / 100, Math.round(pct(cagrDiffs, 0.975) * 100) / 100],
    meanMaxDDDiff: Math.round((maxDDDiffs.reduce((a, b) => a + b, 0) / draws) * 100) / 100,
    maxDDCi90: [Math.round(pct(maxDDDiffs, 0.05) * 100) / 100, Math.round(pct(maxDDDiffs, 0.95) * 100) / 100],
    maxDDCi95: [Math.round(pct(maxDDDiffs, 0.025) * 100) / 100, Math.round(pct(maxDDDiffs, 0.975) * 100) / 100],
    n, tooThinToBootstrap: false,
  };
}

// Revised (no-lag) near-term axes -- same shape as fetchNearTermAxes, but
// reading phase0_nearTermInflationLongWindow.results (inflation) and
// step3_nearTermGrowthLongWindow.noLagResults (growth), for the real-time-
// vs-revised sensitivity variant. These are capped at the stale ~2026-06/07
// bound (never extended the way step2b/step3b were, since Item 2a only
// needed to fix the REAL-TIME reconstruction's reach) -- fine for this
// variant check, which only needs a like-for-like comparison against the
// SAME window the real-time primary run covers up to that point.
async function fetchRevisedNearTermAxesJson(j: Record<string, unknown>): Promise<{ growth: AxisRow[]; inflation: AxisRow[] }> {
  const mapRow = (r: { issueDate: string; score: number | null; confidence: number | null; detail?: SigDetail[] }): AxisRow =>
    ({ issueDate: r.issueDate, score: r.score, confidence: r.confidence, detail: r.detail ?? [] });
  const step3 = j?.step3_nearTermGrowthLongWindow as { noLagResults?: unknown[] } | undefined;
  const phase0 = j?.phase0_nearTermInflationLongWindow as { results?: unknown[] } | undefined;
  const growth = ((step3?.noLagResults ?? []) as Parameters<typeof mapRow>[0][]).map(mapRow);
  const inflation = ((phase0?.results ?? []) as Parameters<typeof mapRow>[0][]).map(mapRow);
  return { growth, inflation };
}

type LaneReturns = { date: string; ret: number; turnoverPts: number }[];
function laneMetrics(lr: LaneReturns, dtb3: { dates: string[]; byDate: Map<string, number> }) {
  // Monthly returns from the daily series: compound within each calendar
  // month (dividends-reinvested daily compounding already baked into
  // p3RunLane's own daily loop) -- metrics operate monthly per spec.
  const monthlyDates: string[] = [];
  const monthlyRet: number[] = [];
  const monthlyTurnover: number[] = [];
  let curMonth = "", acc = 1, accTurnover = 0;
  for (const r of lr) {
    const m = r.date.slice(0, 7);
    if (m !== curMonth) {
      if (curMonth) { monthlyDates.push(curMonth + "-01"); monthlyRet.push(acc - 1); monthlyTurnover.push(accTurnover); }
      curMonth = m; acc = 1; accTurnover = 0;
    }
    acc *= (1 + r.ret);
    accTurnover += r.turnoverPts;
  }
  if (curMonth) { monthlyDates.push(curMonth + "-01"); monthlyRet.push(acc - 1); monthlyTurnover.push(accTurnover); }
  const rfMonthly = monthlyDates.map((d) => Math.pow(1 + dtb3AsOf(dtb3, d), 1 / 12) - 1);
  const stats = p3Stats(monthlyRet, rfMonthly);
  const worstYear = p3WorstYear(monthlyDates, monthlyRet);
  const avgAnnualTurnover = Math.round((monthlyTurnover.reduce((a, b) => a + b, 0) / (monthlyTurnover.length / 12)) * 10) / 10;
  return { monthlyDates, monthlyRet, rfMonthly, stats, worstYear, avgAnnualTurnover };
}
function subPeriod(m: ReturnType<typeof laneMetrics>, from: string | null, to: string | null) {
  const ret = p3Slice(m.monthlyDates, m.monthlyRet, from, to);
  const rf = p3Slice(m.monthlyDates, m.rfMonthly, from, to);
  return ret.length >= 6 ? p3Stats(ret, rf) : { n: ret.length, note: "too few months in this sub-period" };
}

async function runPhase3(supabase: ReturnType<typeof createClient>, supabaseUrl: string, serviceKey: string) {
  const [dtb3, nearTermJson] = await Promise.all([
    fetchDTB3(),
    fetch(REGIME_META_URL(supabaseUrl), { headers: { Authorization: `Bearer ${serviceKey}` } }).then((r) => r.json()),
  ]);
  const { growth: growthRT, inflation: inflationRT } = await fetchNearTermAxes(supabaseUrl, serviceKey);
  const { growth: growthRevised, inflation: inflationRevised } = await fetchRevisedNearTermAxesJson(nearTermJson);
  const monthlySeriesRT = buildMonthlySeries(growthRT, inflationRT);
  const monthlySeriesRevised = buildMonthlySeries(growthRevised, inflationRevised);
  const clockRT1 = buildNearTermClock(monthlySeriesRT, 1);
  const clockRT2 = buildNearTermClock(monthlySeriesRT, 2);
  const clockRevised1 = buildNearTermClock(monthlySeriesRevised, 1);

  const { data: macroHistRows } = await supabase
    .from("macro_regime_history").select("period_date, gdp_yoy, cpi_yoy, gdp_3y_avg, cpi_3y_avg, forward_key")
    .order("period_date", { ascending: true });
  const structQuarterly = buildStructuralQuarterly((macroHistRows ?? []) as MacroHistRow[]);
  const structuralByMonth = structuralToMonthly(structQuarterly);
  // L6 (medium-term forward_key continuity lane): forward-fill the same
  // table's own forward_key column, no near-term blend, no overlay.
  const forwardKeyByMonth = structuralToMonthly(
    (macroHistRows ?? []).map((r: { period_date: string; forward_key: string | null }) => ({ date: r.period_date, key: r.forward_key, source: "crossover" as StructuralKeySource })),
  );

  const aligned = await p3BuildAligned(supabase, P3_SYMBOLS);
  const reduced = p3BuildReduced(aligned);
  let marketAllP3: { date: string; tier: string; exposure_multiplier: number }[] = [];
  { let from = 0; const pageSize = 1000;
    while (true) {
      const { data } = await supabase.from("market_conditions_scores").select("date, tier, exposure_multiplier").order("date", { ascending: true }).range(from, from + pageSize - 1);
      if (!data || data.length === 0) break;
      marketAllP3 = marketAllP3.concat(data as { date: string; tier: string; exposure_multiplier: number }[]);
      if (data.length < pageSize) break;
      from += pageSize;
    } }
  const marketByDate = new Map(marketAllP3.map((r) => [r.date, Number(r.exposure_multiplier)]));

  const months = [...new Set(aligned.map((r) => r.date.slice(0, 7)))].sort();
  const fullFrom = months[0], fullTo = months[months.length - 1];

  const blendRT05 = buildRegimeBlendMonthly(months, structuralByMonth, clockRT1, 0.5);
  const blendRT025 = buildRegimeBlendMonthly(months, structuralByMonth, clockRT1, 0.25);
  const blendRT05hold2 = buildRegimeBlendMonthly(months, structuralByMonth, clockRT2, 0.5);
  const blendRevised05 = buildRegimeBlendMonthly(months, structuralByMonth, clockRevised1, 0.5);
  const structOnly = buildStructuralOnlyMonthly(months, structuralByMonth);
  const l6Series = buildStructuralOnlyMonthly(months, forwardKeyByMonth);

  const norm = (ws: WeightSet): WeightSet => { const o: WeightSet = {}; for (const [k, v] of Object.entries(ws)) o[k] = v / 100; return o; };
  const byMonth = <T extends { month: string; weights: WeightSet }>(series: T[]) => new Map(series.map((r) => [r.month, r]));

  function laneFn(series: Map<string, { weights: WeightSet }>): MonthlyWeightFn {
    return (_idx, month) => norm(series.get(month)?.weights ?? P3_STATIC_TARGET);
  }
  const fnL0: MonthlyWeightFn = () => P3_STATIC_TARGET;
  const fnStruct = laneFn(byMonth(structOnly));
  const fnBlendRT05 = laneFn(byMonth(blendRT05));
  const fnBlendRT025 = laneFn(byMonth(blendRT025));
  const fnBlendRT05hold2 = laneFn(byMonth(blendRT05hold2));
  const fnBlendRevised05 = laneFn(byMonth(blendRevised05));
  const fnL6 = laneFn(byMonth(l6Series));

  // Primary config: real-time signals, 5bp costs, 1-month hold.
  const L0 = p3RunLane(aligned, reduced, marketByDate, fnL0, false, 5);
  const L1 = p3RunLane(aligned, reduced, marketByDate, fnL0, true, 5);
  const L2 = p3RunLane(aligned, reduced, marketByDate, fnStruct, false, 5);
  const L3 = p3RunLane(aligned, reduced, marketByDate, fnStruct, true, 5);
  const L4 = p3RunLane(aligned, reduced, marketByDate, fnBlendRT05, false, 5);
  const L5 = p3RunLane(aligned, reduced, marketByDate, fnBlendRT05, true, 5); // = L5' (no historical capex series to distinguish them, see note)
  const L5a = p3RunLane(aligned, reduced, marketByDate, fnBlendRT025, true, 5);
  const L6 = p3RunLane(aligned, reduced, marketByDate, fnL6, false, 5);

  const mL0 = laneMetrics(L0, dtb3), mL1 = laneMetrics(L1, dtb3), mL2 = laneMetrics(L2, dtb3), mL3 = laneMetrics(L3, dtb3);
  const mL4 = laneMetrics(L4, dtb3), mL5 = laneMetrics(L5, dtb3), mL5a = laneMetrics(L5a, dtb3), mL6 = laneMetrics(L6, dtb3);

  const SUBPERIODS: [string, string | null, string | null][] = [
    ["full", fullFrom, fullTo], ["2010s", fullFrom, "2019-12"], ["2020+", "2020-01", fullTo], ["2022", "2022-01", "2022-12"],
  ];
  function laneReport(name: string, m: ReturnType<typeof laneMetrics>, structuralKeyUsed: boolean) {
    return {
      lane: name,
      structuralKeyLabel: structuralKeyUsed ? "structural key: revised-data proxy (real-time rebuild not yet built)" : undefined,
      primary: m.stats,
      worstYearPct: m.worstYear,
      avgAnnualTurnoverPts: m.avgAnnualTurnover,
      subPeriods: Object.fromEntries(SUBPERIODS.map(([label, f, t]) => [label, subPeriod(m, f, t)])),
    };
  }
  const laneResults = {
    L0: laneReport("L0 Static All Weather (no overlay)", mL0, false),
    L1: laneReport("L1 Static + live overlays", mL1, false),
    L2: laneReport("L2 Structural only (lambda=0), no overlay", mL2, true),
    L3: laneReport("L3 Structural only + live overlays", mL3, true),
    L4: laneReport("L4 Structural + near-term blend, no overlay", mL4, true),
    L5: laneReport("L5 = L5' Structural + near-term blend + live overlays (capex excluded -- no historical series to replay, see note)", mL5, true),
    L5a: laneReport("L5a = L5 with lambda cap 0.25", mL5a, true),
    L6: laneReport("L6 Medium-term forward_key continuity (no blend, no overlay)", mL6, true),
  };
  const l5bNote = "L5b (capex intentionally ON) CANNOT be historically replayed -- confirmed, not assumed: capex_overlay_symbol_multipliers only ever holds today's live snapshot (no historical table exists). The only capex-on-vs-off comparison that exists is Phase 1's live snapshot (today, 2026-11-29/30), already reported there -- not a historical lane with its own CAGR/Sharpe here.";
  const l5PrimeNote = "L5 and L5' (capex shadow-respected) are IDENTICAL in every historical lane above, by construction -- the same reason L5b can't be built: there's no historical capex multiplier series to apply OR shadow in the first place. The L5/L5' distinction only has real content in Phase 1's live, today-only snapshot.";

  // Cost sensitivity (0bp / 15bp) on the near-term-tilt-relevant lanes.
  const costSensitivity: Record<string, unknown> = {};
  for (const [label, fn, overlay] of [["L2", fnStruct, false], ["L3", fnStruct, true], ["L4", fnBlendRT05, false], ["L5", fnBlendRT05, true]] as [string, MonthlyWeightFn, boolean][]) {
    const r0 = laneMetrics(p3RunLane(aligned, reduced, marketByDate, fn, overlay, 0), dtb3).stats;
    const r15 = laneMetrics(p3RunLane(aligned, reduced, marketByDate, fn, overlay, 15), dtb3).stats;
    costSensitivity[label] = { cost0bp: r0, cost5bp: (laneResults as Record<string, { primary: unknown }>)[label].primary, cost15bp: r15 };
  }

  // Hold (2-month) and signal-revision sensitivity, headline pairs only.
  const L4hold2 = laneMetrics(p3RunLane(aligned, reduced, marketByDate, fnBlendRT05hold2, false, 5), dtb3).stats;
  const L5hold2 = laneMetrics(p3RunLane(aligned, reduced, marketByDate, fnBlendRT05hold2, true, 5), dtb3).stats;
  const L4revised = laneMetrics(p3RunLane(aligned, reduced, marketByDate, fnBlendRevised05, false, 5), dtb3).stats;
  const L5revised = laneMetrics(p3RunLane(aligned, reduced, marketByDate, fnBlendRevised05, true, 5), dtb3).stats;
  const variantSensitivity = {
    note: "Applied to the headline near-term-tilt lanes only (L4, L5), not every lane under every combination -- a full lane x variant matrix would be combinatorially enormous for marginal value; the headline Sharpe/CAGR shift under each variant is what actually matters for the pre-registered verdict's robustness.",
    confirmationHold2Month: { L4: L4hold2, L5: L5hold2 },
    revisedNoLagSignal: { L4: L4revised, L5: L5revised, caveat: "Revised axes are capped at nearterm-signal-backtest's own stale ~2026-06/07 bound (not extended by Item 2a, which only fixed the real-time reconstruction) -- this comparison covers a slightly shorter tail than the real-time primary run, immaterial given monthly granularity over a 12-year window." },
  };

  // Bootstrap: paired monthly return differences, stationary block
  // bootstrap, mean block 6 months, 10,000 draws, on the primary
  // (real-time, 5bp, 1-month hold) monthly series.
  function alignMonthly(a: ReturnType<typeof laneMetrics>, b: ReturnType<typeof laneMetrics>) {
    const n = Math.min(a.monthlyRet.length, b.monthlyRet.length);
    return { a: a.monthlyRet.slice(0, n), b: b.monthlyRet.slice(0, n), rf: a.rfMonthly.slice(0, n) };
  }
  const DRAWS = 10000, MEAN_BLOCK = 6;
  // Item 2a/2b (2026-11-30): L5-L0 was pre-registered (spec Sec5's own
  // pairing list) but only reported as an aside last round -- reported in
  // full here, same methodology. L5-L1/L3-L1 are NEW, EXPLORATORY pairs
  // (not in the original Sec5 pre-registration) -- labeled as such in the
  // output, per Scott's explicit instruction that only 2a is pre-registered.
  const pairs: [string, ReturnType<typeof laneMetrics>, ReturnType<typeof laneMetrics>, "pre-registered" | "EXPLORATORY"][] = [
    ["L5-L3 (near-term tilt, as actually run)", mL5, mL3, "pre-registered"],
    ["L4-L2 (near-term tilt, no overlays)", mL4, mL2, "pre-registered"],
    ["L2-L0 (regime switching)", mL2, mL0, "pre-registered"],
    ["L1-L0 (overlays on static)", mL1, mL0, "pre-registered"],
    ["L3-L2 (overlays on structural)", mL3, mL2, "pre-registered"],
    ["L5-L4 (overlays on top of the blend)", mL5, mL4, "pre-registered"],
    ["L5-L0 (whole live stack)", mL5, mL0, "pre-registered"],
    ["L5-L1 (EXPLORATORY: live stack vs static+overlays -- isolates regime-switching+tilt once overlays are already credited)", mL5, mL1, "EXPLORATORY"],
    ["L3-L1 (EXPLORATORY: structural+overlays vs static+overlays -- isolates regime-switching value with overlays already present on both sides)", mL3, mL1, "EXPLORATORY"],
  ];
  const bootstrap: Record<string, unknown> = {};
  for (const [label, a, b, status] of pairs) {
    const { a: ra, b: rb, rf } = alignMonthly(a, b);
    bootstrap[label] = { ...p3Bootstrap(ra, rb, rf, DRAWS, MEAN_BLOCK), status };
  }
  bootstrap._note = "L5'-L3/L4-L2 pairings are identical to L5-L3/L4-L2 above, since L5=L5' historically (no capex history to distinguish them) -- not computed twice.";

  // Verdicts, near-term tilt first, per spec Sec5 (updated for L5').
  function sharpeDiff(a: { sharpe: number }, b: { sharpe: number }) { return Math.round((a.sharpe - b.sharpe) * 100) / 100; }
  const d_L5_L3 = sharpeDiff(mL5.stats, mL3.stats), d_L4_L2 = sharpeDiff(mL4.stats, mL2.stats);
  const d_L2_L0 = sharpeDiff(mL2.stats, mL0.stats), d_L3_L2 = sharpeDiff(mL3.stats, mL2.stats), d_L1_L0 = sharpeDiff(mL1.stats, mL0.stats);
  const ciExcludesZero = (ci: [number, number]) => ci[0] > 0 || ci[1] < 0;
  const bsL5L3 = bootstrap["L5-L3 (near-term tilt, as actually run)"] as ReturnType<typeof p3Bootstrap>;
  const bsL4L2 = bootstrap["L4-L2 (near-term tilt, no overlays)"] as ReturnType<typeof p3Bootstrap>;
  const bsL2L0 = bootstrap["L2-L0 (regime switching)"] as ReturnType<typeof p3Bootstrap>;
  const bsL3L2 = bootstrap["L3-L2 (overlays on structural)"] as ReturnType<typeof p3Bootstrap>;
  const bsL1L0 = bootstrap["L1-L0 (overlays on static)"] as ReturnType<typeof p3Bootstrap>;
  const subPeriodSharpes = SUBPERIODS.map(([label]) => {
    const l5sp = mL5.monthlyRet.length ? subPeriod(mL5, SUBPERIODS.find((s) => s[0] === label)![1], SUBPERIODS.find((s) => s[0] === label)![2]) : null;
    const l3sp = subPeriod(mL3, SUBPERIODS.find((s) => s[0] === label)![1], SUBPERIODS.find((s) => s[0] === label)![2]);
    const sh = (l5sp as { sharpe?: number })?.sharpe, sh3 = (l3sp as { sharpe?: number })?.sharpe;
    return { label, diff: sh != null && sh3 != null ? Math.round((sh - sh3) * 100) / 100 : null };
  });
  const worstSubPeriodDiff = Math.min(...subPeriodSharpes.map((s) => s.diff ?? 0));

  let nearTermVerdict: string;
  if (d_L5_L3 > 0 && d_L4_L2 > 0 && (ciExcludesZero(bsL5L3.sharpeCi90) || ciExcludesZero(bsL4L2.sharpeCi90)) && worstSubPeriodDiff >= -0.15) {
    nearTermVerdict = "Near-term tilt adds value -- criteria met.";
  } else if (d_L5_L3 < 0 && ciExcludesZero(bsL5L3.sharpeCi90)) {
    nearTermVerdict = "Near-term tilt hurts -- criteria met.";
  } else {
    nearTermVerdict = "Not distinguishable from zero over this window.";
  }
  const regimeSwitchingVerdict = d_L2_L0 > 0 && ciExcludesZero(bsL2L0.sharpeCi90) ? "Regime switching adds value -- criteria met." : "Not distinguishable from zero over this window.";
  const overlaysVerdict = (d_L3_L2 > 0 && ciExcludesZero(bsL3L2.sharpeCi90)) || (d_L1_L0 > 0 && ciExcludesZero(bsL1L0.sharpeCi90))
    || (mL3.stats.maxDrawdownPct - mL2.stats.maxDrawdownPct >= 3 && d_L3_L2 >= -0.05)
    ? "Overlays add value -- criteria met." : "Not distinguishable from zero over this window.";

  const verdicts = {
    order: "Near-term tilt FIRST, per Scott's explicit instruction -- this is the lambda question the whole investigation arc has been building toward.",
    nearTermTilt: { verdict: nearTermVerdict, sharpeDiff_L5_L3: d_L5_L3, sharpeDiff_L4_L2: d_L4_L2, bootstrap90CI_L5_L3: bsL5L3.sharpeCi90, bootstrap90CI_L4_L2: bsL4L2.sharpeCi90, worstSubPeriodDiff, subPeriodSharpes },
    regimeSwitching: { verdict: regimeSwitchingVerdict, sharpeDiff_L2_L0: d_L2_L0, bootstrap90CI: bsL2L0.sharpeCi90 },
    overlays: { verdict: overlaysVerdict, sharpeDiff_L3_L2: d_L3_L2, sharpeDiff_L1_L0: d_L1_L0, maxDDImprovementPts: Math.round((mL3.stats.maxDrawdownPct - mL2.stats.maxDrawdownPct) * 100) / 100 },
  };

  // L4/L5 tilt-direction-over-time diagnostic.
  const tiltDirectionOverTime = blendRT05.map((r) => ({ month: r.month, baseKey: r.baseKey, nearKey: r.nearKey, lambda: r.lambda }));
  // Isolated to nearKey specifically, not baseKey-or-nearKey combined --
  // the diagnostic point is the NEAR-TERM composite's own never-falling-
  // growth bias (structural, a different classifier using real GDP
  // crossover data, does read fg_* sometimes -- conflating the two would
  // have hidden the exact finding this table exists to surface).
  const nearKeysSeen = new Set(tiltDirectionOverTime.map((r) => r.nearKey).filter((k): k is string => k != null));
  const baseKeysSeen = new Set(tiltDirectionOverTime.map((r) => r.baseKey).filter((k): k is string => k != null));
  const tiltKeyNeverSeen = {
    nearKey: ["fg_ri", "fg_fi"].filter((k) => !nearKeysSeen.has(k)),
    baseKey: ["fg_ri", "fg_fi"].filter((k) => !baseKeysSeen.has(k)),
    note: "near-term-only-never-falling-growth check: nearKey is the near-term composite's own confirmed override (what the signal-level diagnosis was about); baseKey is the SEPARATE structural classifier (real GDP/CPI crossover), which is not expected to share the same bias and is reported here only for contrast.",
  };

  // Item 2e (EXPLORATORY, 2026-11-30): months where the near-term override
  // actively fought the structural classifier's own falling-growth read --
  // nearKey says rising growth ("rg_*") while baseKey (same month, same
  // underlying carry-state progression, so directly comparable) says
  // falling growth ("fg_*"). For those months, the eq-bucket weight under
  // the blend (actual L4/L5 target) vs. what it would have been under
  // structural alone (L2/L3's own weights that same month) -- the most
  // concrete, portfolio-level size of the growth-composite blind spot.
  const structOnlyByMonth = new Map(structOnly.map((r) => [r.month, r]));
  const fightingMonths = blendRT05.filter((r) => r.nearKey?.startsWith("rg_") && r.baseKey?.startsWith("fg_"));
  const eqDeltas = fightingMonths.map((r) => {
    const structEq = structOnlyByMonth.get(r.month)?.weights.eq ?? 0;
    const blendEq = r.weights.eq ?? 0;
    return { month: r.month, baseKey: r.baseKey, nearKey: r.nearKey, lambda: r.lambda, structOnlyEqPct: structEq, blendedEqPct: blendEq, eqDeltaPts: Math.round((blendEq - structEq) * 100) / 100 };
  });
  const overrideFightingStructural = {
    note: "EXPLORATORY (item 2e) -- months where the near-term override pulled toward rising growth while the structural classifier read falling growth, and the resulting eq-bucket weight change. Not in the original Sec5 pre-registration.",
    nMonths: fightingMonths.length,
    pctOfWindow: Math.round((fightingMonths.length / blendRT05.length) * 1000) / 10,
    avgEqDeltaPts: eqDeltas.length ? Math.round((eqDeltas.reduce((a, d) => a + d.eqDeltaPts, 0) / eqDeltas.length) * 100) / 100 : null,
    maxEqDeltaPts: eqDeltas.length ? Math.round(Math.max(...eqDeltas.map((d) => d.eqDeltaPts)) * 100) / 100 : null,
    months: eqDeltas,
  };

  // Item 2d (EXPLORATORY, 2026-11-30): sub-period table for L2-L0 and
  // L5-L1 specifically, cut as requested. Bootstrap flags itself as
  // tooThinToBootstrap below n=12 rather than forcing a CI on a sample
  // that can't support a 6-month-block resample meaningfully.
  const P2D_CUTS: [string, string, string][] = [["2014-2019", fullFrom, "2019-12"], ["2020-2021", "2020-01", "2021-12"], ["2022", "2022-01", "2022-12"], ["2023+", "2023-01", fullTo]];
  function subPeriodBootstrap(a: ReturnType<typeof laneMetrics>, b: ReturnType<typeof laneMetrics>, from: string, to: string) {
    const ra = p3Slice(a.monthlyDates, a.monthlyRet, from, to), rb = p3Slice(b.monthlyDates, b.monthlyRet, from, to), rf = p3Slice(a.monthlyDates, a.rfMonthly, from, to);
    const n = Math.min(ra.length, rb.length);
    return p3Bootstrap(ra.slice(0, n), rb.slice(0, n), rf.slice(0, n), DRAWS, MEAN_BLOCK);
  }
  const subPeriodPairs = {
    note: "EXPLORATORY (item 2d). tooThinToBootstrap=true means the CI fields are NaN by design -- the sub-period had fewer than 12 months, too few for a 6-month-block resample to mean anything; meanSharpeDiff/meanCagrDiff/meanMaxDDDiff are still the real point estimates (computed directly, not bootstrapped) in that case.",
    "L2-L0": Object.fromEntries(P2D_CUTS.map(([label, f, t]) => [label, subPeriodBootstrap(mL2, mL0, f, t)])),
    "L5-L1": Object.fromEntries(P2D_CUTS.map(([label, f, t]) => [label, subPeriodBootstrap(mL5, mL1, f, t)])),
  };

  // Item 2c (EXPLORATORY, 2026-11-30) lives in its own ?phase=3c endpoint
  // (runPhase3c below) -- combining it into this same invocation hit the
  // platform's CPU-time budget (confirmed via function_logs: "CPU Time
  // exceeded", not a wall-clock timeout) once the extended daily lane-engine
  // runs and the extra bootstrap pairs were added on top of everything else
  // phase=3 already computes. Same query-param-phase-splitting convention
  // already used to separate Phase 3 from Phase 1+2 for exactly this reason.
  const extended = { note: "EXPLORATORY (item 2c) moved to its own endpoint: GET ?phase=3c. Combining it with phase=3's own computation exceeded the platform's CPU-time budget." };

  // Ref lanes: cited directly from already-deployed tools, not recomputed.
  const [kissRes, runBacktestRes] = await Promise.all([
    fetch(`${supabaseUrl}/functions/v1/kiss-portfolio-backtest`, { headers: { Authorization: `Bearer ${serviceKey}` } }).then((r) => r.json()).catch(() => null),
    fetch(`${supabaseUrl}/functions/v1/run-backtest`, { headers: { Authorization: `Bearer ${serviceKey}` } }).then((r) => r.json()).catch(() => null),
  ]);
  const rbPortfolios = (runBacktestRes?.portfolios ?? []) as { key: string; metrics?: Record<string, unknown> }[];
  const findRb = (key: string) => rbPortfolios.find((p) => p.key === key)?.metrics ?? null;
  const refLanes = {
    note: "Cited directly from already-deployed tools (kiss-portfolio-backtest, run-backtest), NOT recomputed by this engine, NOT on the same window/RF as the lanes above -- context only, per spec's own 'as on /backtesting' framing.",
    kiss_overlayRebalancedMonthly: kissRes?.variants?.overlayRebalancedMonthly ?? null,
    standardGB: findRb("standard_gb"),
    hedgedGB: findRb("hedged_gb"),
    oldMediumTermRegimeDrivenLane: findRb("regime_driven"),
    oldMediumTermLaneNote: "This is /backtesting's EXISTING 'Regime-Driven' lane -- the one this whole spec exists to replace, already flagged validation-failure (see the medium-term diagnosis). Cited directly for a sense of scale against this round's L5/L6, not because it's trustworthy.",
  };

  return {
    laneResults, l5bNote, l5PrimeNote, costSensitivity, variantSensitivity, bootstrap, verdicts, tiltDirectionOverTime, tiltKeyNeverSeen, refLanes,
    window: { from: fullFrom, to: fullTo, nMonths: months.length },
    subPeriodPairs, overrideFightingStructural, extended,
  };
}

// Item 2c (EXPLORATORY, 2026-11-30): 2004+ proxy-extended window (spec D-3
// secondary window), its own endpoint (?phase=3c) because combining it with
// runPhase3's own computation in one invocation hit the platform's CPU-time
// budget (confirmed via function_logs: "CPU Time exceeded"). Re-runs every
// lane (L0-L5) and every bootstrap pair from runPhase3's `pairs` list on the
// extended series, reported SIDE BY SIDE with the native 2014+ window (not
// a replacement). IMPORTANT CAVEAT, confirmed by checking nearterm-signal-
// backtest's own data source (not assumed): the near-term growth axis
// (step3b_nearTermGrowthRealTimeThroughToday) only starts 2012-01 --
// buildRegimeBlendMonthly degrades gracefully to structural-only (lambda=0)
// for any month with no clock entry, so L4/L5 on this window are
// mechanically IDENTICAL to L2/L3 for 2004-01 through 2011-12 and only
// reflect the real blend from 2012-01 on. This is NOT a true 2004+ read of
// the near-term tilt's own value -- flagged in the output, not silently
// computed as if it were (also why bootstrap draws are reduced to 2,000
// here, not 10,000 -- still a dependence-preserving block bootstrap, just
// a smaller one, to fit this endpoint's own CPU-time budget alongside the
// 14 pairs x 2 windows it now has to cover).
async function runPhase3c(supabase: ReturnType<typeof createClient>, supabaseUrl: string, serviceKey: string) {
  const EXT_DRAWS = 2000, MEAN_BLOCK = 6;
  const [dtb3, nearTermJson] = await Promise.all([
    fetchDTB3(),
    fetch(REGIME_META_URL(supabaseUrl), { headers: { Authorization: `Bearer ${serviceKey}` } }).then((r) => r.json()),
  ]);
  const { growth: growthRT, inflation: inflationRT } = await fetchNearTermAxes(supabaseUrl, serviceKey);
  const clockRT1 = buildNearTermClock(buildMonthlySeries(growthRT, inflationRT), 1);

  const { data: macroHistRows } = await supabase
    .from("macro_regime_history").select("period_date, gdp_yoy, cpi_yoy, gdp_3y_avg, cpi_3y_avg, forward_key")
    .order("period_date", { ascending: true });
  const structuralByMonth = structuralToMonthly(buildStructuralQuarterly((macroHistRows ?? []) as MacroHistRow[]));

  let marketAllP3: { date: string; tier: string; exposure_multiplier: number }[] = [];
  { let from = 0; const pageSize = 1000;
    while (true) {
      const { data } = await supabase.from("market_conditions_scores").select("date, tier, exposure_multiplier").order("date", { ascending: true }).range(from, from + pageSize - 1);
      if (!data || data.length === 0) break;
      marketAllP3 = marketAllP3.concat(data as { date: string; tier: string; exposure_multiplier: number }[]);
      if (data.length < pageSize) break;
      from += pageSize;
    } }
  const marketByDate = new Map(marketAllP3.map((r) => [r.date, Number(r.exposure_multiplier)]));

  const norm = (ws: WeightSet): WeightSet => { const o: WeightSet = {}; for (const [k, v] of Object.entries(ws)) o[k] = v / 100; return o; };
  const byMonth = <T extends { month: string; weights: WeightSet }>(series: T[]) => new Map(series.map((r) => [r.month, r]));
  function laneFn(series: Map<string, { weights: WeightSet }>): MonthlyWeightFn {
    return (_idx, month) => norm(series.get(month)?.weights ?? P3_STATIC_TARGET);
  }
  const fnL0: MonthlyWeightFn = () => P3_STATIC_TARGET;
  function alignMonthly(a: ReturnType<typeof laneMetrics>, b: ReturnType<typeof laneMetrics>) {
    const n = Math.min(a.monthlyRet.length, b.monthlyRet.length);
    return { a: a.monthlyRet.slice(0, n), b: b.monthlyRet.slice(0, n), rf: a.rfMonthly.slice(0, n) };
  }

  const EXT_START = "2004-01-01";
  const alignedExt = await p3BuildAlignedExtended(supabase, EXT_START);
  const reducedExt = p3BuildReduced(alignedExt);
  const monthsExt = [...new Set(alignedExt.map((r) => r.date.slice(0, 7)))].sort();
  const extFrom = monthsExt[0], extTo = monthsExt[monthsExt.length - 1];
  const structOnlyExt = buildStructuralOnlyMonthly(monthsExt, structuralByMonth);
  const blendRT05Ext = buildRegimeBlendMonthly(monthsExt, structuralByMonth, clockRT1, 0.5);
  const fnStructExt = laneFn(byMonth(structOnlyExt));
  const fnBlendExt = laneFn(byMonth(blendRT05Ext));

  const L0e = p3RunLane(alignedExt, reducedExt, marketByDate, fnL0, false, 5);
  const L1e = p3RunLane(alignedExt, reducedExt, marketByDate, fnL0, true, 5);
  const L2e = p3RunLane(alignedExt, reducedExt, marketByDate, fnStructExt, false, 5);
  const L3e = p3RunLane(alignedExt, reducedExt, marketByDate, fnStructExt, true, 5);
  const L4e = p3RunLane(alignedExt, reducedExt, marketByDate, fnBlendExt, false, 5);
  const L5e = p3RunLane(alignedExt, reducedExt, marketByDate, fnBlendExt, true, 5);

  const mL0e = laneMetrics(L0e, dtb3), mL1e = laneMetrics(L1e, dtb3), mL2e = laneMetrics(L2e, dtb3);
  const mL3e = laneMetrics(L3e, dtb3), mL4e = laneMetrics(L4e, dtb3), mL5e = laneMetrics(L5e, dtb3);

  const extPairs: [string, ReturnType<typeof laneMetrics>, ReturnType<typeof laneMetrics>, "pre-registered" | "EXPLORATORY", boolean][] = [
    ["L5-L3 (near-term tilt, as actually run)", mL5e, mL3e, "pre-registered", true],
    ["L4-L2 (near-term tilt, no overlays)", mL4e, mL2e, "pre-registered", true],
    ["L2-L0 (regime switching)", mL2e, mL0e, "pre-registered", false],
    ["L1-L0 (overlays on static)", mL1e, mL0e, "pre-registered", false],
    ["L3-L2 (overlays on structural)", mL3e, mL2e, "pre-registered", false],
    ["L5-L4 (overlays on top of the blend)", mL5e, mL4e, "pre-registered", true],
    ["L5-L0 (whole live stack)", mL5e, mL0e, "pre-registered", true],
    ["L5-L1 (EXPLORATORY: live stack vs static+overlays)", mL5e, mL1e, "EXPLORATORY", true],
    ["L3-L1 (EXPLORATORY: structural+overlays vs static+overlays)", mL3e, mL1e, "EXPLORATORY", false],
  ];
  const extBootstrapFull: Record<string, unknown> = {};
  const extBootstrap2012: Record<string, unknown> = {};
  for (const [label, a, b, status, nearTermDependent] of extPairs) {
    const { a: ra, b: rb, rf } = alignMonthly(a, b);
    extBootstrapFull[label] = { ...p3Bootstrap(ra, rb, rf, EXT_DRAWS, MEAN_BLOCK), status, nearTermDependent };
    if (nearTermDependent) {
      const ra12 = p3Slice(a.monthlyDates, a.monthlyRet, "2012-01", null);
      const rb12 = p3Slice(b.monthlyDates, b.monthlyRet, "2012-01", null);
      const rf12 = p3Slice(a.monthlyDates, a.rfMonthly, "2012-01", null);
      const n12 = Math.min(ra12.length, rb12.length);
      extBootstrap2012[label] = { ...p3Bootstrap(ra12.slice(0, n12), rb12.slice(0, n12), rf12.slice(0, n12), EXT_DRAWS, MEAN_BLOCK), status };
    }
  }

  return {
    note: "EXPLORATORY (item 2c). Window: " + extFrom + " to " + extTo + " (proxy-spliced -- GC=F->GLD, VGTSX->VXUS, VEIEX->VWO, PCRIX->PDBC, VIPSX->VTIP via Yahoo daily chart data; USFR's own pre-2014-02-04 cash proxy is SHY, native-to-native, same as the primary window already uses). Includes 2008 GFC, 2011 debt-ceiling/EU crisis, 2013 taper tantrum. Bootstrap draws reduced to 2,000 (not phase=3's 10,000) to fit this endpoint's own CPU-time budget -- still block-bootstrapped with the same mean-6-month block, just fewer draws. Report these numbers SIDE BY SIDE with phase=3's own laneResults/bootstrap (native 2014+), not as a replacement.",
    nearTermCaveat: "L4/L5 and any pair naming them (nearTermDependent:true below) are mechanically identical to L2/L3 for 2004-01 through 2011-12 -- the near-term growth axis has no data before 2012-01, so buildRegimeBlendMonthly silently falls back to structural-only for those months. bootstrap2012PlusBoundedForNearTermPairs re-runs those same pairs bounded to 2012-01+ only, for a read that isn't diluted by 8 years of a blend that mechanically couldn't activate.",
    window: { from: extFrom, to: extTo },
    laneStats: { L0: mL0e.stats, L1: mL1e.stats, L2: mL2e.stats, L3: mL3e.stats, L4: mL4e.stats, L5: mL5e.stats },
    bootstrapFullWindow: extBootstrapFull,
    bootstrap2012PlusBoundedForNearTermPairs: extBootstrap2012,
  };
}

// D-4 preview (Scott, 2026-11-30): STEP 1 ONLY, report-only, no writes. Shows
// what moving all three regime-driven portfolios to a single static All
// Weather target (+ live overlays, lane L1) would look like -- NOT yet
// applied anywhere. Reuses Phase 1's own live-overlay computation
// (computeTrueWeights's logic, same resize_signals/capex/market tables,
// same _shared/overlayCombiner.ts functions) with the new static target
// substituted for each portfolio's live (regime-driven) target_allocations.
// Capex: shadow-respected (resolveCapexOverlayStatus), i.e. whatever capex
// is actually doing live today -- "stays shadow, unchanged" per instruction,
// not the pre-Fix-A behavior. Bond Lens: confirmed by reading
// lib/bondLensPortfolio.js (v3 scope, Phase E decision) that it is a
// WITHIN-bucket (nb/tip sleeve) duration-tilt only -- it never moves the
// nb or tip bucket's own top-level weight (combined sleeve weight is a
// fixed input to it, by design), so it has no effect on the bucket-level
// weights this preview reports. Included in the sense that it's still the
// same real pipeline -- it just structurally can't change these numbers.
const D4_NEW_STATIC_TARGET: WeightSet = { em: 5, eq: 20, nb: 20, com: 12, gld: 12, tip: 20, cash: 3, intl: 8 };
async function runD4Preview(supabase: ReturnType<typeof createClient>) {
  const { data: portfolios } = await supabase
    .from("portfolios")
    .select("id,portfolio_name,target_allocations,use_market_overlay,use_capex_overlay,use_bond_lens_overlay")
    .eq("strategy_framework", "regime_driven");

  const [{ data: capexRows }, { data: marketRows }] = await Promise.all([
    supabase.from("capex_overlay_symbol_multipliers").select("symbol, exposure_multiplier, shadow_mode"),
    supabase.from("market_conditions_scores").select("date, exposure_multiplier").order("date", { ascending: false }).limit(1),
  ]);
  const capexOverlay = capexMultipliersBySymbol(capexRows ?? []);
  const latestMarket = marketRows?.[0] as { exposure_multiplier: number } | undefined;
  const EQUITY_KEYS = new Set(["eq", "intl", "em"]);
  const resolveSimKey = (h: { simulator_key: string | null }) => h.simulator_key;

  const out: Record<string, unknown>[] = [];
  for (const pf of (portfolios ?? []) as PortfolioRow[]) {
    const { data: linkRows } = await supabase.from("portfolio_holdings").select("holding_id").eq("portfolio_id", pf.id);
    const holdingIds = (linkRows ?? []).map((r: { holding_id: string }) => r.holding_id);
    const { data: holdRows } = holdingIds.length
      ? await supabase.from("holdings_valued").select("id, symbol, simulator_key, current_value").in("id", holdingIds)
      : { data: [] };
    const holdings = (holdRows ?? []) as { symbol: string; simulator_key: string | null; current_value: number | null }[];

    // Actual current holdings today, by bucket -- the real numbers fresh,
    // not the old regime-driven targets, per instruction. Item 2 (Scott,
    // 2026-11-30, after the BDC reclassification fix): any bucket that
    // isn't one of the new static target's own 8 keys (e.g. alt_loan,
    // now correctly holding ARCC/BXSL post-fix) is held OUTSIDE this
    // target-allocation framework entirely -- reported separately, never
    // folded into actualHoldingsTodayPct/gapNewTargetVsActual, so a real
    // position never silently shows up as a "gap" against a target bucket
    // it was never part of.
    const totalValue = holdings.reduce((s, h) => s + Number(h.current_value ?? 0), 0);
    const targetBucketKeys = new Set(Object.keys(D4_NEW_STATIC_TARGET));
    const actualByBucket: Record<string, number> = {};
    const outsideTargetByBucket: Record<string, { value: number; symbols: string[] }> = {};
    for (const h of holdings) {
      const k = h.simulator_key ?? "unclassified";
      const val = Number(h.current_value ?? 0);
      if (targetBucketKeys.has(k)) {
        actualByBucket[k] = (actualByBucket[k] ?? 0) + val;
      } else {
        const bucket = (outsideTargetByBucket[k] ??= { value: 0, symbols: [] });
        bucket.value += val;
        if (!bucket.symbols.includes(h.symbol)) bucket.symbols.push(h.symbol);
      }
    }
    const actualHoldingsTodayPct: WeightSet = {};
    for (const [k, v] of Object.entries(actualByBucket)) actualHoldingsTodayPct[k] = totalValue > 0 ? round2((v / totalValue) * 100) : 0;
    const heldOutsideTargetAllocation: Record<string, { symbols: string[]; valueUsd: number; pctOfPortfolio: number }> = {};
    for (const [k, b] of Object.entries(outsideTargetByBucket)) {
      heldOutsideTargetAllocation[k] = { symbols: b.symbols, valueUsd: round2(b.value), pctOfPortfolio: totalValue > 0 ? round2((b.value / totalValue) * 100) : 0 };
    }

    const { data: resizeRows } = await supabase
      .from("asset_resize_signals").select("symbol, date, exposure_multiplier")
      .in("symbol", holdings.map((h) => h.symbol)).order("date", { ascending: false });
    const latestResizeBySymbol: Record<string, number> = {};
    for (const r of resizeRows ?? []) if (latestResizeBySymbol[r.symbol] === undefined) latestResizeBySymbol[r.symbol] = Number(r.exposure_multiplier);

    const byBucket: Record<string, string[]> = {};
    for (const h of holdings) { if (h.simulator_key) (byBucket[h.simulator_key] ??= []).push(h.symbol); }

    const capexApplied = resolveCapexOverlayStatus(pf.use_capex_overlay, capexOverlay).applied; // shadow-respected, unchanged
    const effectiveMultipliers = pf.use_market_overlay && latestMarket
      ? combineAllOverlays(
          latestResizeBySymbol, capexOverlay.bySymbol,
          marketOverlayMultipliersBySymbol(holdings, Number(latestMarket!.exposure_multiplier), EQUITY_KEYS, resolveSimKey),
          capexApplied,
        ).multipliers
      : (capexApplied ? mergeExposureMultipliers(latestResizeBySymbol, capexOverlay.bySymbol) : latestResizeBySymbol);
    const { effectiveTargets } = applyOverlayToTargets(D4_NEW_STATIC_TARGET, holdings, effectiveMultipliers);
    const overlayAdjustedNewStaticTarget: WeightSet = {};
    for (const [k, v] of Object.entries(effectiveTargets)) {
      if (k === "cash") { overlayAdjustedNewStaticTarget[k] = round2(v); continue; }
      const syms = byBucket[k] ?? [];
      if (syms.length === 0) { overlayAdjustedNewStaticTarget[k] = round2(v); continue; }
      const avg = syms.reduce((s, sym) => s + (effectiveMultipliers[sym] ?? 1), 0) / syms.length;
      overlayAdjustedNewStaticTarget[k] = round2(v * avg);
    }

    const gapKeys = new Set([...Object.keys(overlayAdjustedNewStaticTarget), ...Object.keys(actualHoldingsTodayPct)]);
    const gapNewTargetVsActual: Record<string, number> = {};
    for (const k of gapKeys) gapNewTargetVsActual[k] = round2((overlayAdjustedNewStaticTarget[k] ?? 0) - (actualHoldingsTodayPct[k] ?? 0));

    out.push({
      portfolio: pf.portfolio_name,
      currentTargetAllocations: pf.target_allocations,
      newStaticTarget: D4_NEW_STATIC_TARGET,
      overlayInputsToday: {
        marketExposureMultiplier: latestMarket ? Number(latestMarket.exposure_multiplier) : null,
        capexApplied,
        resizedSymbolsCount: Object.values(latestResizeBySymbol).filter((m) => m !== 1).length,
      },
      overlayAdjustedNewStaticTarget,
      actualHoldingsTodayPct,
      heldOutsideTargetAllocation,
      gapNewTargetVsActual,
    });
  }

  return {
    note: "D-4 STEP 1 PREVIEW ONLY -- no writes, no trades, nothing applied. Awaiting Scott's explicit OK before step 2 (actual config changes + shadow-lane setup). Re-run (item 2, 2026-11-30) after the BDC classification fix (item 1): ARCC and the two BXSL holding rows were reclassified holdings.simulator_key 'nb' -> 'alt_loan' live -- any bucket outside the new static target's own 8 keys is reported in heldOutsideTargetAllocation per portfolio, never folded into actualHoldingsTodayPct/gapNewTargetVsActual.",
    newStaticTarget: D4_NEW_STATIC_TARGET,
    bondLensCaveat: "Bond Lens (lib/bondLensPortfolio.js, v3/Phase E scope) only tilts duration WITHIN the nb/tip sleeve among existing in-scope bond holdings -- it never changes the nb or tip bucket's own top-level weight (the sleeve's combined weight is a fixed input to it). It has no effect on the bucket-level weights reported here, by design, not by omission.",
    portfolios: out,
  };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  try {
    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const todayStr = new Date().toISOString().slice(0, 10);
    // ?phase=1 | 2 | 3 | 3c | 12 (default, Phase 1+2 as before) -- Phase 3 is
    // its own heavy, multi-lane + 10,000-draw-bootstrap computation;
    // splitting it out avoids a combined timeout and lets it be invoked/
    // iterated on independently of Phase 1/2. 3c (item 2c, EXPLORATORY
    // 2004+ proxy-extended window) is split out further still, for the same
    // reason -- combining it with phase=3 hit the platform's CPU-time budget.
    const phaseParam = new URL(req.url).searchParams.get("phase") ?? "12";
    if (phaseParam === "3") {
      const phase3 = await runPhase3(supabase, Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
      return new Response(JSON.stringify({ note: "Phase 3 only (?phase=3).", asOf: todayStr, phase3 }, null, 2), { headers: { ...CORS, "Content-Type": "application/json" } });
    }
    if (phaseParam === "3c") {
      const phase3c = await runPhase3c(supabase, Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
      return new Response(JSON.stringify({ note: "Phase 3c only (?phase=3c) -- item 2c, EXPLORATORY 2004+ proxy-extended window.", asOf: todayStr, phase3c }, null, 2), { headers: { ...CORS, "Content-Type": "application/json" } });
    }
    if (phaseParam === "d4preview") {
      const d4preview = await runD4Preview(supabase);
      return new Response(JSON.stringify({ note: "D-4 STEP 1 PREVIEW (?phase=d4preview) -- report only, no writes.", asOf: todayStr, d4preview }, null, 2), { headers: { ...CORS, "Content-Type": "application/json" } });
    }

    // ── 1. Regime layer: reproduce today's live inputs, exactly as ──────────
    // update-regime-portfolio-targets/index.ts reads them (same tables, same
    // columns, same query shape -- imported pure decision functions, not a
    // re-derivation of the decision logic itself).
    const { data: regimeRow } = await supabase
      .from("dalio_regime_analysis")
      .select("analysis_date,structural_key,structural_key_source")
      .order("analysis_date", { ascending: false }).limit(1).maybeSingle();
    const structuralKey = (regimeRow?.structural_key as string | null) ?? null;
    const structuralKeySource = (regimeRow?.structural_key_source as StructuralKeySource) ?? null;

    const { data: sigRow } = await supabase
      .from("nearterm_signal_state")
      .select("pending_key,pending_since,confirmed_key,confirmed_since,active")
      .eq("id", true).maybeSingle();
    const confirmedKey = (sigRow?.confirmed_key as string | null) ?? null;
    const active = Boolean(sigRow?.active);
    const nearActiveKey = active && confirmedKey ? confirmedKey : null;

    let smoothedConfidence: number | null = null;
    if (nearActiveKey) {
      const windowStart = addDays(todayStr, -(SMOOTHING_WINDOW_DAYS - 1));
      const { data: histRows } = await supabase
        .from("nearterm_signal_history")
        .select("confidence")
        .eq("key", nearActiveKey)
        .gte("snapshot_date", windowStart).lte("snapshot_date", todayStr)
        .not("confidence", "is", null).eq("stale_inputs", false);
      const vals = (histRows ?? []).map((r: { confidence: number }) => Number(r.confidence));
      if (vals.length > 0) smoothedConfidence = Math.round(vals.reduce((a: number, b: number) => a + b, 0) / vals.length);
    }

    const { data: portfolios } = await supabase
      .from("portfolios")
      .select("id,portfolio_name,current_regime_key,regime_confirmed_since,target_allocations,regime_blend,regime_phase3_weights,use_market_overlay,use_capex_overlay,use_bond_lens_overlay")
      .eq("strategy_framework", "regime_driven");

    const regimeParity: Record<string, unknown>[] = [];
    const recomputedTargets: Record<string, WeightSet> = {};
    for (const pf of (portfolios ?? []) as PortfolioRow[]) {
      const currentBaseKey = pf.current_regime_key;
      const proposedBaseKey = resolveBaseKey(structuralKey, structuralKeySource, currentBaseKey);
      const prevNearKey = pf.regime_blend?.near_key ?? null;
      const baseChanging = proposedBaseKey !== null && proposedBaseKey !== currentBaseKey;
      const nearKeyForThisRun = nearActiveKey && nearActiveKey !== proposedBaseKey ? nearActiveKey : null;
      const nearChanging = nearKeyForThisRun !== prevNearKey;
      const isKeyLevelEvent = baseChanging || nearChanging;

      let finalBaseKey = proposedBaseKey ?? currentBaseKey;
      let finalNearKey = nearKeyForThisRun;
      if (isKeyLevelEvent) {
        const agreement = structuralKeySource === "crossover" && nearActiveKey != null
          && structuralKey === nearActiveKey && structuralKey !== currentBaseKey;
        const allowed = canApplyKeyShift(pf.regime_confirmed_since, new Date(), MIN_HOLD_DAYS, agreement);
        if (!allowed) { finalBaseKey = currentBaseKey; finalNearKey = prevNearKey; }
      }

      const lambda = finalNearKey ? computeLambda(smoothedConfidence, LAMBDA_MAX) : 0;
      // All three live portfolios have regime_phase3_weights=false today
      // (Phase 0, DB-confirmed) -- this engine only reproduces that path;
      // the regime_phase3_weights=true path (getWeightSet/resolveWeightsFor)
      // is already covered by tests/shadowLanes.test.ts and isn't exercised
      // by any real portfolio right now, so it's out of scope for THIS
      // parity check (no live state to reproduce it against).
      const wStruct = getLegacyWeightSet(finalBaseKey ?? "") ?? {};
      const wDesired = resolveLegacyWeightsFor(finalBaseKey, finalNearKey, lambda, wStruct);
      const wCurrent = pf.target_allocations && Object.keys(pf.target_allocations).length > 0 ? pf.target_allocations : wStruct;
      const wWritten = capTurnover(wCurrent, wDesired, TURNOVER_CAP_POINTS);

      recomputedTargets[pf.id] = wWritten;
      const matches = weightSetsEqual(wWritten, pf.target_allocations);
      regimeParity.push({
        portfolio: pf.portfolio_name,
        liveTargetAllocations: pf.target_allocations,
        recomputedTargetAllocations: wWritten,
        matches,
        inputs: { structuralKey, structuralKeySource, finalBaseKey, finalNearKey, lambda, smoothedConfidence },
      });
    }

    // ── 2. Overlay layer: today's effective (overlay-adjusted) weights, ─────
    // reproducing the live /portfolios page's ACTUAL current behavior
    // (pre-Fix-A, capex applied regardless of shadow_mode -- see SNAPSHOT_NOTE).
    const [{ data: capexRows }, { data: marketRows }] = await Promise.all([
      supabase.from("capex_overlay_symbol_multipliers").select("symbol, exposure_multiplier, shadow_mode"),
      supabase.from("market_conditions_scores").select("date, exposure_multiplier").order("date", { ascending: false }).limit(1),
    ]);
    const capexOverlay = capexMultipliersBySymbol(capexRows ?? []);
    const latestMarket = marketRows?.[0] as { exposure_multiplier: number } | undefined;

    const EQUITY_KEYS = new Set(["eq", "intl", "em"]);
    const resolveSimKey = (h: { simulator_key: string | null }) => h.simulator_key;

    const overlayParity: Record<string, unknown>[] = [];
    for (const pf of (portfolios ?? []) as PortfolioRow[]) {
      const { data: linkRows } = await supabase
        .from("portfolio_holdings")
        .select("holding_id")
        .eq("portfolio_id", pf.id);
      const holdingIds = (linkRows ?? []).map((r: { holding_id: string }) => r.holding_id);
      const { data: holdRows } = holdingIds.length
        ? await supabase.from("holdings_valued").select("id, symbol, simulator_key, current_value").in("id", holdingIds)
        : { data: [] };
      const holdings = (holdRows ?? []) as { symbol: string; simulator_key: string | null; current_value: number | null }[];

      const { data: resizeRows } = await supabase
        .from("asset_resize_signals")
        .select("symbol, date, exposure_multiplier")
        .in("symbol", holdings.map((h) => h.symbol))
        .order("date", { ascending: false });
      const latestResizeBySymbol: Record<string, number> = {};
      for (const r of resizeRows ?? []) {
        if (latestResizeBySymbol[r.symbol] === undefined) latestResizeBySymbol[r.symbol] = Number(r.exposure_multiplier);
      }

      const rawTargets = recomputedTargets[pf.id] ?? pf.target_allocations ?? {};
      const byBucket: Record<string, string[]> = {};
      for (const h of holdings) { if (h.simulator_key) (byBucket[h.simulator_key] ??= []).push(h.symbol); }

      function computeTrueWeights(capexApplied: boolean): WeightSet {
        const effectiveMultipliers = pf.use_market_overlay && latestMarket
          ? combineAllOverlays(
              latestResizeBySymbol, capexOverlay.bySymbol,
              marketOverlayMultipliersBySymbol(holdings, Number(latestMarket!.exposure_multiplier), EQUITY_KEYS, resolveSimKey),
              capexApplied,
            ).multipliers
          : (capexApplied ? mergeExposureMultipliers(latestResizeBySymbol, capexOverlay.bySymbol) : latestResizeBySymbol);
        const { effectiveTargets } = applyOverlayToTargets(rawTargets, holdings, effectiveMultipliers);
        const trueWeights: WeightSet = {};
        for (const [k, v] of Object.entries(effectiveTargets)) {
          if (k === "cash") { trueWeights[k] = round2(v); continue; }
          const syms = byBucket[k] ?? [];
          if (syms.length === 0) { trueWeights[k] = round2(v); continue; }
          const avg = syms.reduce((s, sym) => s + (effectiveMultipliers[sym] ?? 1), 0) / syms.length;
          trueWeights[k] = round2(v * avg);
        }
        return trueWeights;
      }

      // Pre-Fix-A gate (deliberately NOT resolveCapexOverlayStatus): matches
      // what's actually deployed right now. See SNAPSHOT_NOTE above.
      const preFixACapexApplied = Boolean(pf.use_capex_overlay) && Object.keys(capexOverlay.bySymbol).length > 0;
      const todayWeights = computeTrueWeights(preFixACapexApplied);
      // Post-Fix-A: capex shadow-respected (capexOverlay.applied already
      // reflects shadow_mode -- shadow_mode=true today means this is always
      // false right now, i.e. capex never applies post-fix).
      const postFixWeights = computeTrueWeights(resolveCapexOverlayStatus(pf.use_capex_overlay, capexOverlay).applied);

      overlayParity.push({
        portfolio: pf.portfolio_name,
        capexAppliedTodayPreFixA: preFixACapexApplied,
        overlayAdjustedWeightsTodayPreFixA: todayWeights,
        overlayAdjustedWeightsPostFixA: postFixWeights,
        changedByFixA: !weightSetsEqual(todayWeights, postFixWeights),
      });
    }

    // ── 3. Return-engine check (spec §4 Phase 1, item 3) ────────────────────
    const engineCheck = await runReturnEngineCheck(supabase);
    const REFERENCE = { staticRebalancedMonthlyCagrPct: 5.99, overlayRebalancedMonthlyCagrPct: 5.13 }; // all-weather-alpha-backtest, fetched 2026-11-29
    const returnEngineCheck = {
      reference: { source: "all-weather-alpha-backtest (live-fetched 2026-11-29)", ...REFERENCE },
      computed: engineCheck,
      staticWithinTolerance: Math.abs(engineCheck.staticRebalancedMonthly.cagrPct - REFERENCE.staticRebalancedMonthlyCagrPct) <= 0.1,
      overlayWithinTolerance: Math.abs(engineCheck.overlayRebalancedMonthly.cagrPct - REFERENCE.overlayRebalancedMonthlyCagrPct) <= 0.1,
      overlayMismatchExplained:
        "NOT a defect in this engine -- all-weather-alpha-backtest's own volRuleStates never " +
        "accumulates sumVol/countVol, so its GLD/TLT/VTIP vol_regime rule never fires anywhere " +
        "in its history; this engine's volRuleStates is the correct, accumulating version " +
        "(matching live compute-asset-resize-signals exactly). Verified: removing the " +
        "accumulation here reproduces all-weather-alpha-backtest's 5.13%/6.17%/-12.19%/0.83 " +
        "exactly. See this file's own header comment for the full diagnosis.",
    };

    // ── 4. Phase 2: historical signal reconstruction ────────────────────────
    const historicalReconstruction = await runHistoricalReconstruction(
      supabase, Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    return new Response(JSON.stringify({
      note: "Phase 1 (live parity + return-engine check) + Phase 2 (historical signal reconstruction) of the regime-portfolio-backtest spec. Phase 3 (lanes, bootstrap) not built here.",
      asOf: todayStr,
      snapshotNote: SNAPSHOT_NOTE,
      regimeLayerParity: regimeParity,
      overlayLayerParity: overlayParity,
      returnEngineCheck,
      historicalReconstruction,
    }, null, 2), { headers: { ...CORS, "Content-Type": "application/json" } });
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e), stack: (e as Error)?.stack }), {
      status: 500, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }
});
