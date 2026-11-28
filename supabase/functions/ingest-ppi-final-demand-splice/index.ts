import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// PPI series investigation, Step 1 (docs/specs/growth-inflation-indicator-gaps-
// decisions.md, "PPI series switch: PPIACO -> PPIFIS"). Builds a SPLICED
// history series for backtests/charts/percentile work -- parallel, additive
// infrastructure. Does not touch macro_indicators' existing "PPI (YoY)" row
// (still PPIACO, still feeds every live composite exactly as before), any
// regime composite, or any live threshold. Not on any cron/schedule -- run
// manually when fresh history is needed.
//
// Splice point: PPIFIS (FRED, SA, "Producer Price Index by Commodity: Final
// Demand" -- the real headline aggregate, confirmed via its own FRED page,
// NOT WPSFD49207 which is actually "...Final Demand: Finished Goods", a
// sub-component) has its base period Nov 2009 -- its first point with a
// real trailing 12-month YoY is Nov 2010. WPSFD49207 (SA, "Final Demand:
// Finished Goods", confirmed real history back to Apr 1947 via FRED's own
// fredgraph.csv) covers every month before that. Every output row is
// stamped with which series it actually came from (splice_source) --
// never silently blended.

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const FRED = "https://api.stlouisfed.org/fred/series/observations";
const FRED_KEY = Deno.env.get("FRED_API_KEY")!;

const SPLICE_DATE = "2010-11-01"; // PPIFIS strictly >= this date; WPSFD49207 strictly before it

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

interface Obs { date: string; value: number; }

async function fredSeries(seriesId: string): Promise<Obs[]> {
  const url = `${FRED}?series_id=${seriesId}&api_key=${FRED_KEY}&file_type=json&sort_order=asc&observation_start=1940-01-01`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`FRED ${seriesId}: HTTP ${res.status}`);
  const j = await res.json();
  const obs = (j.observations ?? []) as { date: string; value: string }[];
  return obs.map((o) => ({ date: o.date, value: parseFloat(o.value) })).filter((o) => !isNaN(o.value));
}

// Same shape as get-ppi-history's yoy() -- year-ago lookup by exact date key
// (first-of-month), not a fixed 12-index offset, so a gap in either series
// never silently misaligns the YoY pairing.
function yoyByDate(obs: Obs[]): Map<string, { yoy: number; value: number }> {
  const byDate = new Map(obs.map((o) => [o.date, o.value]));
  const out = new Map<string, { yoy: number; value: number }>();
  for (const o of obs) {
    const d = new Date(o.date);
    const yearAgoKey = new Date(Date.UTC(d.getUTCFullYear() - 1, d.getUTCMonth(), 1)).toISOString().slice(0, 10);
    const prior = byDate.get(yearAgoKey);
    if (prior != null && prior !== 0) out.set(o.date, { yoy: Math.round((o.value / prior - 1) * 10000) / 100, value: o.value });
  }
  return out;
}

async function logJobRun(sb: ReturnType<typeof createClient>, status: "ok" | "error", detail: Record<string, unknown>, startedAt: string) {
  await sb.from("rb_job_runs").insert({ job_name: "ingest-ppi-final-demand-splice", started_at: startedAt, finished_at: new Date().toISOString(), status, detail });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const startedAt = new Date().toISOString();
  const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);

  try {
    const [ppifisRaw, wpsfdRaw] = await Promise.all([fredSeries("PPIFIS"), fredSeries("WPSFD49207")]);
    if (!ppifisRaw.length) throw new Error("PPIFIS: no observations returned");
    if (!wpsfdRaw.length) throw new Error("WPSFD49207: no observations returned");

    const ppifisYoy = yoyByDate(ppifisRaw);
    const wpsfdYoy = yoyByDate(wpsfdRaw);

    const rows: { period_date: string; yoy_pct: number; index_value: number; splice_source: "ppifis" | "wpsfd49207" }[] = [];
    for (const [date, { yoy, value }] of wpsfdYoy) {
      if (date < SPLICE_DATE) rows.push({ period_date: date, yoy_pct: yoy, index_value: value, splice_source: "wpsfd49207" });
    }
    for (const [date, { yoy, value }] of ppifisYoy) {
      if (date >= SPLICE_DATE) rows.push({ period_date: date, yoy_pct: yoy, index_value: value, splice_source: "ppifis" });
    }
    rows.sort((a, b) => a.period_date.localeCompare(b.period_date));
    if (!rows.length) throw new Error("spliced series produced zero rows");

    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await sb.from("ppi_final_demand_spliced_history").upsert(rows.slice(i, i + 500), { onConflict: "period_date" });
      if (error) throw new Error(`ppi_final_demand_spliced_history upsert failed: ${error.message}`);
    }

    const spliceBoundaryRows = rows.filter((r) => r.period_date >= "2010-09-01" && r.period_date <= "2011-01-01");
    await logJobRun(sb, "ok", { rowsUpserted: rows.length, oldest: rows[0], newest: rows[rows.length - 1], spliceBoundaryRows }, startedAt);
    return json({ rowsUpserted: rows.length, oldest: rows[0], newest: rows[rows.length - 1], spliceBoundaryRows });
  } catch (e) {
    const detail = { error: e instanceof Error ? e.message : String(e) };
    await logJobRun(sb, "error", detail, startedAt);
    console.error("[ingest-ppi-final-demand-splice]", detail.error);
    return json({ error: detail.error }, 500);
  }
});
