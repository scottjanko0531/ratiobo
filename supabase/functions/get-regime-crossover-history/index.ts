import "jsr:@supabase/functions-js/edge-runtime.d.ts";

// get-regime-crossover-history
//
// Scenario War-Game Phase 5c (docs/specs/scenario-wargame.md Appendix B.5):
// the time-stepped engine's real regime crossover needs the last 8 actual
// MONTHLY CPI YoY prints and the last 3 actual QUARTERLY GDP YoY prints, to
// seed fast/slow moving-average lines that then extend forward with
// simulated deviations. No table in this project stores raw monthly CPI
// history (macro_regime_history is quarterly-only, and its own cpi_yoy
// column holds a within-quarter average, not individual monthly prints --
// see the decisions log). This function fetches CPIAUCSL/GDPC1 directly
// from FRED -- the SAME series fetch-macro-data already ingests for its own
// "CPI Growth (3M/9M Avg)" / "GDP Growth (2Q/4Q Avg)" crossover indicators
// (fetch-macro-data/index.ts ~l.614-734) -- rather than a new data source.
// Read-only, no auth required (same pattern as macro-calendar), no writes.
const FRED = "https://api.stlouisfed.org/fred/series/observations";
const FRED_KEY = Deno.env.get("FRED_API_KEY")!;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

type Obs = { date: string; value: number };

async function fetchFred(seriesId: string, limit: number): Promise<Obs[]> {
  const url = `${FRED}?series_id=${seriesId}&api_key=${FRED_KEY}&sort_order=desc&limit=${limit}&file_type=json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`FRED ${seriesId}: HTTP ${res.status}`);
  const j = await res.json();
  return (j.observations as { date: string; value: string }[])
    .filter((o) => o.value !== "." && o.value !== "")
    .map((o) => ({ date: o.date, value: parseFloat(o.value) }))
    .filter((o) => !isNaN(o.value))
    .reverse(); // chronological, oldest first
}

// Same YoY-from-levels approach as fetch-macro-data's backfillRegimeHistory
// (index.ts ~l.2501): match each observation to the one ~12 months prior.
function toYoy(obs: Obs[]): { date: string; yoy: number }[] {
  const out: { date: string; yoy: number }[] = [];
  for (const cur of obs) {
    const d = new Date(cur.date);
    const ya = obs.find((o) => {
      const od = new Date(o.date);
      return od.getUTCFullYear() === d.getUTCFullYear() - 1 && od.getUTCMonth() === d.getUTCMonth();
    });
    if (!ya) continue;
    out.push({ date: cur.date, yoy: (cur.value / ya.value - 1) * 100 });
  }
  return out;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  try {
    // CPIAUCSL is monthly -- pull ~2 years so toYoy has a full prior-year
    // match for every point, then keep the last 8 monthly YoY prints
    // EXCLUDING the most recent (the engine's own baseline already covers
    // "the latest" print -- see scenarioEngine.js's computeRegimeCrossover
    // header comment on this exact seeding convention).
    const cpiObs = await fetchFred("CPIAUCSL", 30);
    const cpiYoy = toYoy(cpiObs);
    const cpiMonthlyHistory = cpiYoy.slice(-9, -1).map((r) => r.yoy); // 8 prints before "the latest"

    // GDPC1 is quarterly -- pull ~3 years so toYoy has a full prior-year match.
    const gdpObs = await fetchFred("GDPC1", 16);
    const gdpYoy = toYoy(gdpObs);
    const gdpQuarterlyHistory = gdpYoy.slice(-4, -1).map((r) => r.yoy); // 3 prints before "the latest"

    if (cpiMonthlyHistory.length !== 8 || gdpQuarterlyHistory.length !== 3) {
      return new Response(JSON.stringify({
        error: "insufficient history from FRED",
        cpi_count: cpiMonthlyHistory.length, gdp_count: gdpQuarterlyHistory.length,
      }), { status: 502, headers: { ...CORS, "Content-Type": "application/json" } });
    }

    return new Response(JSON.stringify({
      cpi_yoy_monthly_history: cpiMonthlyHistory,
      gdp_yoy_quarterly_history: gdpQuarterlyHistory,
      cpi_latest_date: cpiYoy[cpiYoy.length - 1]?.date ?? null,
      gdp_latest_date: gdpYoy[gdpYoy.length - 1]?.date ?? null,
    }), { headers: { ...CORS, "Content-Type": "application/json" } });
  } catch (e) {
    return new Response(JSON.stringify({ error: String((e as Error).message ?? e) }), {
      status: 500, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }
});
