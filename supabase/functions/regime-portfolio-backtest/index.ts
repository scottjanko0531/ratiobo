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
// Duplicated verbatim from all-weather-alpha-backtest/index.ts (same "exact
// port, no cross-import" convention this repo's other *-backtest tools
// already use -- see nearterm-signal-backtest's own header note). trendMaLatest's
// 0.5% exit band (the real, live compute-asset-resize-signals rule) is
// intentionally NOT ported here either -- this check's whole point is to
// validate against all-weather-alpha-backtest's own already-published
// numbers, so it needs that function's EXACT formula, band or no band.
//
// Bug FOUND while building this (not introduced by this file): all-weather-
// alpha-backtest's own volRuleStates never accumulates sumVol/countVol (no
// `sumVol += v; countVol++;` anywhere in its loop, confirmed by reading that
// file directly, line ~90-99) -- so countVol never reaches `warmup` (250),
// and the vol_regime rule (GLD/TLT/VTIP) NEVER fires as "reduced" anywhere
// in that function's entire backtest history. Its own published
// overlayRebalancedMonthly (5.13% CAGR) is therefore really "trend_ma rules
// only (VTI/VXUS/VWO/PDBC) -- GLD/TLT/VTIP's vol_regime rule is silently
// dead code in that one function." The REAL production rule (this file's
// own volRuleStates below, which DOES accumulate -- matching
// compute-asset-resize-signals' volRegimeLatest exactly) genuinely fires
// (GLD is reduced=true in live asset_resize_signals right now, 2026-11-29).
// This function uses the CORRECT (accumulating) version -- more faithful to
// what live production actually does, which is this whole spec's stated
// goal -- so its own overlayRebalancedMonthly will legitimately differ from
// all-weather-alpha-backtest's published number by more than the 0.1%
// tolerance. Verified by temporarily removing the accumulation here too: it
// reproduces all-weather-alpha-backtest's 5.13%/6.17%/-12.19%/0.83 exactly,
// confirming the root cause precisely rather than guessing. Reported to
// Scott as a found bug in that existing tool, not a defect in this one.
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
function stdevArr(arr: number[]): number {
  const n = arr.length;
  if (n < 2) return NaN;
  const mean = arr.reduce((a, b) => a + b, 0) / n;
  return Math.sqrt(arr.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1));
}
function sma(prices: number[], t: number, N: number): number | null {
  if (t - N + 1 < 0) return null;
  let s = 0;
  for (let i = t - N + 1; i <= t; i++) s += prices[i];
  return s / N;
}
function trendRuleStates(closes: number[], N: number): boolean[] {
  const n = closes.length;
  const states = new Array(n).fill(false);
  for (let t = 0; t < n; t++) {
    const ma = sma(closes, t, N);
    if (ma == null) continue;
    states[t] = closes[t] < ma;
  }
  return states;
}
function volRuleStates(dailyReturns: number[], V: number, triggerMult: number, restoreMult: number, warmup: number): boolean[] {
  const n = dailyReturns.length;
  const states = new Array(n).fill(false);
  const rollingVol: (number | null)[] = new Array(n).fill(null);
  for (let t = V; t < n; t++) rollingVol[t] = stdevArr(dailyReturns.slice(t - V + 1, t + 1));
  let reduced = false;
  let sumVol = 0, countVol = 0;
  for (let t = 0; t < n; t++) {
    const v = rollingVol[t];
    if (v == null) continue;
    if (countVol >= warmup) {
      const baseline = sumVol / countVol;
      if (!reduced && v > baseline * triggerMult) reduced = true;
      else if (reduced && v < baseline * restoreMult) reduced = false;
    }
    states[t] = reduced;
    sumVol += v; countVol++;
  }
  return states;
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
  const vol = stdevArr(portfolioReturns) * Math.sqrt(252);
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

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  try {
    const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const todayStr = new Date().toISOString().slice(0, 10);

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

    return new Response(JSON.stringify({
      note: "Phase 1 (regime-portfolio-backtest spec): live parity + return-engine check only. Phases 2/3 (historical reconstruction, lanes, bootstrap) not built here.",
      asOf: todayStr,
      snapshotNote: SNAPSHOT_NOTE,
      regimeLayerParity: regimeParity,
      overlayLayerParity: overlayParity,
      returnEngineCheck,
    }, null, 2), { headers: { ...CORS, "Content-Type": "application/json" } });
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e), stack: (e as Error)?.stack }), {
      status: 500, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }
});
