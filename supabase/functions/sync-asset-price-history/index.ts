import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { basisDrifted, type DailyRow, fetchYahooDaily } from "../_shared/yahooDaily.ts";

// VAMS-equivalent Bottom-Up overlay spec: daily incremental companion to
// backfill-asset-price-history (which always re-pulls FULL history via
// period1=0 — fine for a one-time/manual backfill, wasteful and slow to run
// daily on a growing multi-thousand-row series). This uses a short range
// (range=5d, same style as sync-market-data's existing spot-price fallback)
// and upserts — idempotent on asset_price_history's (symbol,date) unique
// constraint, so re-running never duplicates.
//
// Symbol list defaults to every symbol in asset_resize_rule_config (the set
// this whole overlay actually needs price history for), not a hardcoded
// list — adding a new symbol to that config table is enough to pull it in
// here too, no redeploy needed.
//
// Dividend-adjusted basis (2026-12-21): `close` is Yahoo's adjclose, which
// Yahoo rebases across the WHOLE history on every ex-dividend date. The 5d
// upsert alone used to re-adjust only the last few rows, leaving a false
// one-day drop at the seam (VTIP -1.74% on 9/25, PDBC -25.5% on 12/03) that
// tripped the vol/trend rules. Now, per symbol, the sync re-pulls FULL
// history (same period1=0 fetch as the backfill) whenever either:
//   - Yahoo reports a dividend ex-date we haven't stored yet, or
//   - Yahoo's adjclose for a date we already store no longer matches it
//     (the series was rebased -- this also catches a dividend Yahoo posts
//     days late, after its ex-date has left the 5d window).
// Dividend events are upserted into asset_dividend_events either way, which
// is also where compute-asset-resize-signals reads known ex-dates from.
//
// ?full=1 forces the full re-pull for every requested symbol (manual repair).

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

type Supabase = ReturnType<typeof createClient>;

async function upsertPrices(supabase: Supabase, rows: DailyRow[]): Promise<string | null> {
  // fetched_at is set explicitly: its column default only fires on insert,
  // so without it a rewritten (re-adjusted) row keeps its original timestamp.
  const fetchedAt = new Date().toISOString();
  const stamped = rows.map((r) => ({ ...r, fetched_at: fetchedAt }));
  const chunkSize = 1000;
  for (let i = 0; i < stamped.length; i += chunkSize) {
    const { error } = await supabase
      .from("asset_price_history")
      .upsert(stamped.slice(i, i + chunkSize), { onConflict: "symbol,date" });
    if (error) return error.message;
  }
  return null;
}

// Stored closes for the dates in `fresh`, EXCLUDING the latest stored date:
// that row can be a partial bar (crypto trades through the 05:20 UTC sync),
// so it legitimately changes day to day and must not read as a rebase.
async function storedClosesForCompare(supabase: Supabase, symbol: string, fresh: DailyRow[]): Promise<Map<string, number>> {
  const map = new Map<string, number>();
  if (fresh.length === 0) return map;
  const { data, error } = await supabase
    .from("asset_price_history")
    .select("date, close")
    .eq("symbol", symbol)
    .gte("date", fresh[0].date)
    .order("date", { ascending: true });
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as { date: string; close: number }[];
  const { data: last, error: lastErr } = await supabase
    .from("asset_price_history")
    .select("date")
    .eq("symbol", symbol)
    .order("date", { ascending: false })
    .limit(1);
  if (lastErr) throw new Error(lastErr.message);
  const latest = (last?.[0] as { date: string } | undefined)?.date;
  for (const r of rows) if (r.date !== latest) map.set(r.date, Number(r.close));
  return map;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  try {
    const url = new URL(req.url);
    const symbolsParam = url.searchParams.get("symbols");
    const forceFull = url.searchParams.get("full") === "1";

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    let symbols: string[];
    if (symbolsParam) {
      symbols = symbolsParam.split(",").map((s) => s.trim().toUpperCase());
    } else {
      const { data, error } = await supabase.from("asset_resize_rule_config").select("symbol");
      if (error) throw new Error(error.message);
      symbols = (data ?? []).map((r: Record<string, unknown>) => r.symbol as string);
    }

    const report: Record<string, unknown> = { symbols, results: {} as Record<string, unknown> };
    const results = report.results as Record<string, unknown>;

    for (const symbol of symbols) {
      try {
        let fetched = await fetchYahooDaily(symbol, forceFull ? "full" : "recent");
        if (fetched.error || fetched.rows.length === 0) {
          results[symbol] = { ok: false, error: fetched.error ?? "no rows parsed" };
          continue;
        }

        let reason: string | null = forceFull ? "forced" : null;
        if (!reason) {
          const { data: known, error: kErr } = await supabase
            .from("asset_dividend_events")
            .select("ex_date")
            .eq("symbol", symbol)
            .eq("source", "yahoo_finance");
          if (kErr) throw new Error(kErr.message);
          const knownDates = new Set((known ?? []).map((r: Record<string, unknown>) => r.ex_date as string));
          const newDiv = fetched.dividends.find((d) => !knownDates.has(d.ex_date));
          if (newDiv) reason = `new dividend ex ${newDiv.ex_date} (${newDiv.amount})`;
          else if (basisDrifted(fetched.rows, await storedClosesForCompare(supabase, symbol, fetched.rows))) {
            reason = "adjclose basis changed";
          }
          if (reason) {
            fetched = await fetchYahooDaily(symbol, "full");
            if (fetched.error || fetched.rows.length === 0) {
              results[symbol] = { ok: false, error: `full re-pull (${reason}) failed: ${fetched.error ?? "no rows"}` };
              continue;
            }
          }
        }

        const upErr = await upsertPrices(supabase, fetched.rows);
        if (upErr) { results[symbol] = { ok: false, error: upErr }; continue; }
        if (fetched.dividends.length > 0) {
          const { error: dErr } = await supabase
            .from("asset_dividend_events")
            .upsert(fetched.dividends, { onConflict: "symbol,ex_date" });
          if (dErr) { results[symbol] = { ok: false, error: `dividends: ${dErr.message}` }; continue; }
        }
        results[symbol] = {
          ok: true,
          rowCount: fetched.rows.length,
          latestDate: fetched.rows[fetched.rows.length - 1].date,
          fullRepull: reason,
          dividends: fetched.dividends.length,
        };
      } catch (e) {
        results[symbol] = { ok: false, error: String(e) };
      }
    }

    return new Response(JSON.stringify(report, null, 2), {
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e) }), {
      status: 500, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }
});
