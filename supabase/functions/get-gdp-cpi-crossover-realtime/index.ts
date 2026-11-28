import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// /macro/grid Scorecard, item 6 (real-time scoring): same fast/slow
// crossover math as get-gdp-crossover-history / get-cpi-crossover-history,
// but sourced from FRED/ALFRED's FIRST-RELEASE vintage (output_type=4) for
// every observation, not today's current/latest-revision value -- "what was
// actually knowable at the time," reusing the exact release-lag convention
// already pre-registered in docs/specs/nearterm-inflation-signal-
// validation-decisions.md JC-2 (real ALFRED calendars where gettable).
// Scoped deliberately like JC-2: this only swaps the VALUE vintage, it does
// not re-gate timing/availability on top of that -- at this page's 3-month
// (CPI) / 1-quarter (GDP) horizon, real release lag (CPI ~2-3wk, GDP's
// advance estimate ~1mo) is comfortably inside the horizon either way, so
// the vintage-value difference (first-release vs. later-revised numbers)
// is where a real difference would actually show up, not availability
// timing -- logged here rather than building a second, likely-no-op gate.

const FRED = "https://api.stlouisfed.org/fred/series/observations";
const apiKey = Deno.env.get("FRED_API_KEY")!;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

interface Obs { date: string; value: number; realtimeStart: string }

async function fetchFirstRelease(seriesId: string): Promise<Obs[]> {
  const url = `${FRED}?series_id=${seriesId}&api_key=${apiKey}&output_type=4&realtime_start=1900-01-01&realtime_end=9999-12-31&file_type=json&sort_order=asc`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`FRED ${seriesId} (first release): HTTP ${res.status}`);
  const j = await res.json();
  const obs = (j.observations ?? []) as { date: string; value: string; realtime_start: string }[];
  return obs
    .filter((o) => o.value !== "." && o.value !== "")
    .map((o) => ({ date: o.date, value: parseFloat(o.value), realtimeStart: o.realtime_start }))
    .filter((o) => !isNaN(o.value));
}

function addMonths(dateStr: string, n: number): string {
  const d = new Date(dateStr + "T00:00:00Z");
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1)).toISOString().slice(0, 10);
}

function yoySeriesOf(obs: Obs[]): { date: string; yoy: number; realtimeStart: string }[] {
  const byDate = new Map(obs.map((o) => [o.date, o.value]));
  const out: { date: string; yoy: number; realtimeStart: string }[] = [];
  for (const curr of obs) {
    const ya = byDate.get(addMonths(curr.date, -12));
    if (ya == null) continue;
    out.push({ date: curr.date, yoy: (curr.value / ya - 1) * 100, realtimeStart: curr.realtimeStart });
  }
  return out;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  try {
    const [gdpObs, cpiObs] = await Promise.all([
      fetchFirstRelease("GDPC1"),
      fetchFirstRelease("CPIAUCSL"),
    ]);

    const gdpYoy = yoySeriesOf(gdpObs);
    const gdpRows: { date: string; fast: number; slow: number; actual: number; realtimeStart: string }[] = [];
    for (let i = 3; i < gdpYoy.length; i++) {
      const fast = (gdpYoy[i].yoy + gdpYoy[i - 1].yoy) / 2;
      const slow = (gdpYoy[i].yoy + gdpYoy[i - 1].yoy + gdpYoy[i - 2].yoy + gdpYoy[i - 3].yoy) / 4;
      gdpRows.push({
        date: gdpYoy[i].date,
        fast: Math.round(fast * 100) / 100,
        slow: Math.round(slow * 100) / 100,
        actual: Math.round(gdpYoy[i].yoy * 100) / 100,
        realtimeStart: gdpYoy[i].realtimeStart, // GDP's advance-estimate release date for this quarter
      });
    }

    const cpiYoy = yoySeriesOf(cpiObs);
    const cpiRows: { date: string; fast: number; slow: number; actual: number; realtimeStart: string }[] = [];
    for (let i = 8; i < cpiYoy.length; i++) {
      const last3 = cpiYoy.slice(i - 2, i + 1);
      const last9 = cpiYoy.slice(i - 8, i + 1);
      const fast = last3.reduce((s, r) => s + r.yoy, 0) / last3.length;
      const slow = last9.reduce((s, r) => s + r.yoy, 0) / last9.length;
      cpiRows.push({
        date: cpiYoy[i].date,
        fast: Math.round(fast * 100) / 100,
        slow: Math.round(slow * 100) / 100,
        actual: Math.round(cpiYoy[i].yoy * 100) / 100,
        realtimeStart: cpiYoy[i].realtimeStart,
      });
    }

    return new Response(JSON.stringify({ gdp: gdpRows, cpi: cpiRows }), {
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: String(e) }), {
      status: 500,
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  }
});
