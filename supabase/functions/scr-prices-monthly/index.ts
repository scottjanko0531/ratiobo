import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// Phase 2 of docs/specs/rule-breaker-rule-based-universe.md: the minimal
// price/ADV sync rb_build_candidate_universe's rbu_v1 rule needs (market
// cap = price x shares, 63-day average dollar volume) -- NOT a return to
// full daily price sync. Fetches only the trailing ~70 calendar days of
// bars per active company (covers 63 trading days with room for
// holidays/halts) once a month, same Alpaca source/upsert semantics as
// scripts/backfill/load_prices.mjs. Self-resuming via rb_job_runs, same
// pattern as scr-fundamentals-monthly/index.ts -- see that file's header
// comment for why (6,000+ companies is too many for fixed per-cron-time
// offsets the way rb-refresh does it).
const JOB_NAME = "scr_prices_monthly_sync";
// scr-fundamentals-monthly's first live test hit Supabase's CPU-time
// limit well before its wall-clock budget; this job is much lighter
// (no large JSON parsing, just bar-array mapping) but capping by company
// count per invocation as a precaution, same as that function.
const MAX_COMPANIES_PER_RUN = 60;
const TIME_BUDGET_MS = 80_000;
const PAGE_SIZE = 100;
const LOOKBACK_DAYS = 70;
const REQUEST_DELAY_MS = 60; // Alpaca's market-data limit is 10k req/min; this is well under it, just polite spacing

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function currentCycle(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

function currentTicker(tickers: { ticker: string; valid_to?: string | null }[] | null): string | null {
  if (!tickers || tickers.length === 0) return null;
  const active = tickers.find((t) => !t.valid_to);
  return (active ?? tickers[tickers.length - 1])?.ticker ?? null;
}

async function fetchBars(symbol: string, headers: Record<string, string>, start: string, end: string) {
  const bars: { t: string; o: number; h: number; l: number; c: number; v: number; vw?: number }[] = [];
  let pageToken: string | null = null;
  do {
    const url = new URL(`https://data.alpaca.markets/v2/stocks/${encodeURIComponent(symbol)}/bars`);
    url.searchParams.set("start", start);
    url.searchParams.set("end", end);
    url.searchParams.set("timeframe", "1Day");
    url.searchParams.set("adjustment", "raw");
    url.searchParams.set("feed", "sip");
    url.searchParams.set("limit", "10000");
    if (pageToken) url.searchParams.set("page_token", pageToken);
    const res = await fetch(url, { headers });
    if (!res.ok) throw new Error(`Alpaca HTTP ${res.status} for ${symbol}: ${await res.text()}`);
    const json = await res.json();
    bars.push(...(json.bars ?? []));
    pageToken = json.next_page_token ?? null;
    if (pageToken) await sleep(REQUEST_DELAY_MS);
  } while (pageToken);
  return bars;
}

Deno.serve(async (_req: Request) => {
  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const alpacaHeaders = {
    "APCA-API-KEY-ID": Deno.env.get("ALPACA_API_KEY_ID")!,
    "APCA-API-SECRET-KEY": Deno.env.get("ALPACA_API_SECRET_KEY")!,
  };
  const cycle = currentCycle();
  const startedAt = Date.now();
  const end = new Date().toISOString().slice(0, 10);
  const start = new Date(Date.now() - LOOKBACK_DAYS * 86_400_000).toISOString().slice(0, 10);

  const { data: lastRun } = await supabase
    .from("rb_job_runs")
    .select("id, detail")
    .eq("job_name", JOB_NAME)
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();

  const lastDetail = (lastRun?.detail ?? {}) as { cycle?: string; next_offset?: number; status?: string };
  if (lastDetail.cycle === cycle && lastDetail.status === "complete") {
    return new Response(JSON.stringify({ ok: true, skipped: true, reason: "already completed this cycle", cycle }), {
      headers: { "Content-Type": "application/json" },
    });
  }
  const offset = lastDetail.cycle === cycle ? (lastDetail.next_offset ?? 0) : 0;

  const { count: totalActive } = await supabase
    .from("scr_securities")
    .select("id", { count: "exact", head: true })
    .eq("status", "active");

  const { data: jobRow, error: startErr } = await supabase
    .from("rb_job_runs")
    .insert({ job_name: JOB_NAME, status: "running", detail: { cycle, resumed_from_offset: offset } })
    .select("id")
    .single();
  if (startErr) {
    return new Response(JSON.stringify({ ok: false, error: startErr.message }), { status: 500, headers: { "Content-Type": "application/json" } });
  }

  let processed = 0;
  let rowsConsidered = 0;
  let rowsAffectedKnown = 0;
  let zeroBarCount = 0;
  const errors: { cik: string; error: string }[] = [];
  let cursor = offset;

  try {
    while (Date.now() - startedAt < TIME_BUDGET_MS && processed < MAX_COMPANIES_PER_RUN) {
      const { data: page, error: pageErr } = await supabase
        .from("scr_securities")
        .select("id, cik, tickers")
        .eq("status", "active")
        .order("id")
        .range(cursor, cursor + PAGE_SIZE - 1);
      if (pageErr) throw new Error(`scr_securities page read: ${pageErr.message}`);
      if (!page || page.length === 0) break;

      for (const company of page) {
        if (Date.now() - startedAt >= TIME_BUDGET_MS || processed >= MAX_COMPANIES_PER_RUN) break;
        const symbol = currentTicker(company.tickers);
        if (!symbol) { cursor += 1; processed += 1; continue; }
        try {
          const bars = await fetchBars(symbol, alpacaHeaders, start, end);
          await sleep(REQUEST_DELAY_MS);
          if (bars.length === 0) {
            zeroBarCount += 1;
          } else {
            rowsConsidered += bars.length;
            const rows = bars.map((b) => ({
              company_id: company.id, symbol, date: b.t.slice(0, 10),
              open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v, vwap: b.vw ?? null, source: "alpaca_sip",
            }));
            // count is unreliable for upsert+ignoreDuplicates -- see
            // scr-fundamentals-monthly/index.ts's note on the same pattern.
            const { error: upsertErr, count } = await supabase
              .from("scr_prices_daily")
              .upsert(rows, { onConflict: "company_id,date", ignoreDuplicates: true, count: "exact" });
            if (upsertErr) throw new Error(`scr_prices_daily upsert: ${upsertErr.message}`);
            if (typeof count === "number") rowsAffectedKnown += count;
          }
        } catch (e) {
          errors.push({ cik: company.cik, error: String((e as Error).message ?? e) });
        }
        cursor += 1;
        processed += 1;
      }
    }
  } finally {
    const status = cursor >= (totalActive ?? cursor) ? "complete" : "in_progress";
    await supabase
      .from("rb_job_runs")
      .update({
        finished_at: new Date().toISOString(),
        status: errors.length > 0 ? "error" : "ok",
        detail: {
          cycle, next_offset: cursor, total_active: totalActive, processed_this_run: processed,
          rows_considered: rowsConsidered, rows_affected_known: rowsAffectedKnown,
          zero_bar_count: zeroBarCount, error_count: errors.length,
          errors: errors.slice(0, 20), status, lookback_days: LOOKBACK_DAYS,
        },
      })
      .eq("id", jobRow!.id);
  }

  return new Response(
    JSON.stringify({ ok: true, cycle, offset, processed, rowsConsidered, rowsAffectedKnown, zeroBarCount, errorCount: errors.length, totalActive }),
    { headers: { "Content-Type": "application/json" } },
  );
});
