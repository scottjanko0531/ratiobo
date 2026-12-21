import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { dailyReturnsSkippingExDates, volRegimeLatest } from "../_shared/resizeRules.ts";

// VAMS-equivalent Bottom-Up overlay spec: daily production computation of
// each held symbol's resize state, per its calibrated rule in
// asset_resize_rule_config (seeded from supabase/functions/equity-resize-
// backtest's real results — see that migration's comments/confidence_notes
// for the backtest evidence behind each symbol's rule choice).
//
// Rule math (trendRuleStates/drawdownRuleStates/volRuleStates) is ported
// VERBATIM from equity-resize-backtest — same formulas, same no-look-ahead
// convention — not redesigned for production. Each rule is replayed over
// the symbol's FULL available asset_price_history every run (cheap at this
// data volume, a few thousand rows per symbol) rather than trying to persist
// and incrementally update hysteresis state — self-healing if a day's run
// is ever missed, and guarantees today's computed state always matches what
// the backtest itself would have produced up to today, not a subtly
// diverged incremental approximation.
//
// Writes one row per symbol into asset_resize_signals for today's date,
// upserting (idempotent — safe to re-run same-day).
//
// vol_regime ignores the one-day return on every known ex-dividend date in
// asset_dividend_events (2026-12-21) -- see dailyReturnsSkippingExDates in
// _shared/resizeRules.ts for why. trend_ma / trailing_drawdown are unchanged.
//
// Replay mode: ?replay_from=YYYY-MM-DD&symbols=VTIP rewrites the signal row
// for every calendar day from replay_from through today, each computed from
// only the prices dated BEFORE that day -- the same information the 05:25
// UTC cron had (it runs after the 05:20 sync of the prior US close). Use it
// after a price-history repair to restate the signal history. symbols is
// required in replay mode so a typo can't restate every symbol at once.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

type PriceRow = { date: string; close: number };
type RuleConfig = { symbol: string; rule_type: string; params: Record<string, number> };

async function fetchPrices(supabase: ReturnType<typeof createClient>, symbol: string): Promise<PriceRow[]> {
  let rows: PriceRow[] = [];
  let from = 0;
  const pageSize = 1000;
  while (true) {
    const { data, error } = await supabase
      .from("asset_price_history")
      .select("date, close")
      .eq("symbol", symbol)
      .order("date", { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw new Error(error.message);
    if (!data || data.length === 0) break;
    rows = rows.concat(data.map((r: Record<string, unknown>) => ({ date: r.date as string, close: Number(r.close) })));
    if (data.length < pageSize) break;
    from += pageSize;
  }
  return rows;
}

async function fetchExDates(supabase: ReturnType<typeof createClient>, symbol: string): Promise<Set<string>> {
  const { data, error } = await supabase
    .from("asset_dividend_events")
    .select("ex_date")
    .eq("symbol", symbol);
  if (error) throw new Error(error.message);
  return new Set((data ?? []).map((r: Record<string, unknown>) => r.ex_date as string));
}

function computeState(
  cfg: RuleConfig,
  rows: PriceRow[],
  exDates: Set<string>,
): { reduced: boolean; indicatorValue: number | null } | { error: string } {
  const closes = rows.map((r) => r.close);
  const p = cfg.params;
  if (cfg.rule_type === "trend_ma") {
    return trendMaLatest(closes, Number(p.N), Number(p.bandPct ?? 0));
  } else if (cfg.rule_type === "trailing_drawdown") {
    return trailingDrawdownLatest(closes, Number(p.dCut), Number(p.dRestore));
  } else if (cfg.rule_type === "vol_regime") {
    const dailyReturns = dailyReturnsSkippingExDates(rows.map((r) => r.date), closes, exDates);
    return volRegimeLatest(dailyReturns, Number(p.V), Number(p.triggerMult), Number(p.restoreMult), Number(p.warmup));
  }
  return { error: `unknown rule_type ${cfg.rule_type}` };
}

function addDays(d: string, n: number): string {
  const t = new Date(d + "T00:00:00Z");
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

function sma(prices: number[], t: number, N: number): number | null {
  if (t - N + 1 < 0) return null;
  let s = 0;
  for (let i = t - N + 1; i <= t; i++) s += prices[i];
  return s / N;
}

// Each returns { reduced, indicatorValue } for the LAST day only (index n-1)
// — production only needs "today's" state, unlike the backtest which needed
// the full walk-forward array to score forward returns.

// Exit-side hysteresis band, ported verbatim from equity-resize-backtest's
// trendRuleStatesBand: enter reduced the instant price < MA (unchanged),
// but only EXIT reduced once price clears MA by bandPct. Added after a live
// whipsaw on VWO -- its 100-day MA sat essentially flat for a week while
// price ticked back and forth across it by <0.1%, flipping "reduced" (and
// therefore the live portfolio's target allocation) twice in 48 hours with
// zero real move. Unlike trailingDrawdownLatest below (and volRegimeLatest,
// now in _shared/resizeRules.ts), this
// now needs the full walk-forward loop (not just today's instantaneous
// check) to know whether "reduced" was already true going into today.
function trendMaLatest(closes: number[], N: number, bandPct: number): { reduced: boolean; indicatorValue: number | null } {
  const t = closes.length - 1;
  const ma = sma(closes, t, N);
  if (ma == null) return { reduced: false, indicatorValue: null };
  let reduced = false;
  for (let i = 0; i <= t; i++) {
    const iMa = sma(closes, i, N);
    if (iMa == null) continue;
    if (!reduced && closes[i] < iMa) reduced = true;
    else if (reduced && closes[i] > iMa * (1 + bandPct)) reduced = false;
  }
  return { reduced, indicatorValue: Math.round(ma * 10000) / 10000 };
}

function trailingDrawdownLatest(closes: number[], dCut: number, dRestore: number): { reduced: boolean; indicatorValue: number } {
  let peak = closes[0];
  let reduced = false;
  let dd = 0;
  for (let t = 0; t < closes.length; t++) {
    peak = Math.max(peak, closes[t]);
    dd = closes[t] / peak - 1;
    if (!reduced && dd <= dCut) reduced = true;
    else if (reduced && dd >= dRestore) reduced = false;
  }
  return { reduced, indicatorValue: Math.round(dd * 10000) / 100 }; // pp
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const url = new URL(req.url);
    const replayFrom = url.searchParams.get("replay_from");
    const symbolsParam = url.searchParams.get("symbols");
    const onlySymbols = symbolsParam ? new Set(symbolsParam.split(",").map((s) => s.trim().toUpperCase())) : null;
    if (replayFrom && !onlySymbols) throw new Error("replay_from requires symbols=");
    if (replayFrom && !/^\d{4}-\d{2}-\d{2}$/.test(replayFrom)) throw new Error("replay_from must be YYYY-MM-DD");

    const { data: configs, error: cfgErr } = await supabase
      .from("asset_resize_rule_config")
      .select("symbol, rule_type, params");
    if (cfgErr) throw new Error(cfgErr.message);

    const today = new Date().toISOString().slice(0, 10);
    const results: Record<string, unknown> = {};

    for (const cfg of (configs ?? []) as RuleConfig[]) {
      if (onlySymbols && !onlySymbols.has(cfg.symbol)) continue;
      const rows = await fetchPrices(supabase, cfg.symbol);
      const exDates = await fetchExDates(supabase, cfg.symbol);
      const exposureWhenReduced = Number(cfg.params.exposureWhenReduced ?? 0);

      if (replayFrom) {
        const out: Record<string, unknown>[] = [];
        let failed: string | null = null;
        for (let d = replayFrom; d <= today; d = addDays(d, 1)) {
          const asOf = rows.filter((r) => r.date < d);
          if (asOf.length < 30) continue;
          const st = computeState(cfg, asOf, exDates);
          if ("error" in st) { failed = st.error; break; }
          out.push({
            symbol: cfg.symbol, date: d, rule_type: cfg.rule_type,
            reduced: st.reduced, exposure_multiplier: st.reduced ? exposureWhenReduced : 1,
            indicator_value: st.indicatorValue,
          });
        }
        if (failed) { results[cfg.symbol] = { ok: false, error: failed }; continue; }
        const { error: upErr } = await supabase.from("asset_resize_signals").upsert(out, { onConflict: "symbol,date" });
        results[cfg.symbol] = upErr
          ? { ok: false, error: upErr.message }
          : {
            ok: true, replayed: out.length, from: replayFrom, to: today,
            reducedDays: out.filter((r) => r.reduced).length,
            maxIndicator: Math.max(...out.map((r) => Number(r.indicator_value ?? -Infinity))),
            latest: out[out.length - 1],
          };
        continue;
      }

      if (rows.length < 30) {
        results[cfg.symbol] = { ok: false, error: `not enough price history (${rows.length} rows)` };
        continue;
      }
      const st = computeState(cfg, rows, exDates);
      if ("error" in st) { results[cfg.symbol] = { ok: false, error: st.error }; continue; }
      const { reduced, indicatorValue } = st;

      const exposureMultiplier = reduced ? exposureWhenReduced : 1;
      const { error: upErr } = await supabase.from("asset_resize_signals").upsert({
        symbol: cfg.symbol, date: today, rule_type: cfg.rule_type,
        reduced, exposure_multiplier: exposureMultiplier, indicator_value: indicatorValue,
      }, { onConflict: "symbol,date" });

      results[cfg.symbol] = upErr
        ? { ok: false, error: upErr.message }
        : { ok: true, reduced, exposureMultiplier, indicatorValue, priceLatestDate: rows[rows.length - 1].date };
    }

    return new Response(JSON.stringify({ date: today, results }, null, 2), {
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e) }), {
      status: 500, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }
});
