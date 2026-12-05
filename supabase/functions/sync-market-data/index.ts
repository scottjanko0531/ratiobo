import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const CRYPTO_ID_MAP: Record<string, string> = {
  BTC: "bitcoin", ETH: "ethereum", SOL: "solana", XRP: "ripple",
  ADA: "cardano", DOGE: "dogecoin", DOT: "polkadot", LTC: "litecoin",
  LINK: "chainlink", AVAX: "avalanche-2",
};
const CRYPTO_SYMBOL_BY_ID: Record<string, string> = Object.fromEntries(
  Object.entries(CRYPTO_ID_MAP).map(([sym, id]) => [id, sym]),
);

const METAL_MAP: Record<string, { symbol: string; name: string }> = {
  gold:      { symbol: "XAU", name: "Gold (oz)" },
  silver:    { symbol: "XAG", name: "Silver (oz)" },
  platinum:  { symbol: "XPT", name: "Platinum (oz)" },
  palladium: { symbol: "XPD", name: "Palladium (oz)" },
};

type PriceRow = {
  symbol: string;
  asset_type: string;
  name: string | null;
  price: number;
  currency: string;
  change_24h_pct: number | null;
  dividend_yield: number | null;
  source: string;
  fetched_at: string;
};

async function fetchCrypto(symbols: string[]): Promise<{ rows: PriceRow[]; errors: string[] }> {
  const errors: string[] = [];
  const ids = symbols.map((s) => CRYPTO_ID_MAP[s.toUpperCase()]).filter(Boolean);
  const unmapped = symbols.filter((s) => !CRYPTO_ID_MAP[s.toUpperCase()]);
  if (unmapped.length) errors.push(`crypto: unmapped symbols ${unmapped.join(", ")}`);
  if (!ids.length) return { rows: [], errors };

  const url = `https://api.coingecko.com/api/v3/simple/price?ids=${ids.join(",")}&vs_currencies=usd&include_24hr_change=true`;
  const headers: Record<string, string> = {};
  const cgKey = Deno.env.get("COINGECKO_API_KEY");
  if (cgKey) headers["x-cg-demo-api-key"] = cgKey;

  const res = await fetch(url, { headers });
  if (!res.ok) { errors.push(`crypto: CoinGecko HTTP ${res.status}`); return { rows: [], errors }; }
  const data = await res.json();
  const now = new Date().toISOString();
  const rows: PriceRow[] = [];
  for (const [id, vals] of Object.entries<Record<string, number>>(data)) {
    const symbol = CRYPTO_SYMBOL_BY_ID[id];
    if (!symbol || vals.usd == null) continue;
    rows.push({ symbol, asset_type: "crypto", name: null, price: vals.usd, currency: "USD",
      change_24h_pct: vals.usd_24h_change != null ? Math.round(vals.usd_24h_change * 100) / 100 : null,
      dividend_yield: null, source: "coingecko", fetched_at: now });
  }
  return { rows, errors };
}

// metals.dev is a MONTHLY-quota API, and this function runs every 15 min
// (~2,880 calls/month) -- the quota was exhausted on 2026-12-02 00:45Z,
// after which metals silently froze at that timestamp's prices for days
// (gold stuck at 3587.91 while spot was ~3795). Metals do not need
// 15-minute granularity here, so only re-fetch once the stored rows are
// older than this.
//
// 20h rather than a strict 24h: with a 24h gate the next eligible run
// drifts later every day (fetch at 00:45 -> next allowed 00:45 -> the
// 00:45 run just missed it -> 01:00, and so on), so the fetch time would
// walk around the clock. 20h guarantees one refresh per calendar day with
// slack, which is ~36 calls/month -- comfortably inside the free quota.
const METALS_MAX_AGE_MS = 20 * 60 * 60 * 1000;

// Yahoo front-month futures, used as the metals fallback instead of
// gold-api.com. gold-api.com cannot be called from Deno at all: its server
// (nginx @ 137.184.95.73) closes the TLS connection without sending a
// close_notify alert, and Deno's rustls client rejects that as
// "peer closed connection without sending TLS close_notify" -- confirmed
// live from the edge runtime, failing in 4-7ms with and without custom
// headers. curl tolerates the same response, which is why it looks fine
// from a shell. There is no client-side option to relax this in Deno's
// fetch, so the host is unusable here regardless of headers.
//
// Yahoo also covers all four metals (gold-api's fallback only had XAU/XAG,
// leaving platinum/palladium with no fallback at all). These are
// front-month futures rather than spot, so they carry a small basis vs
// spot (measured 2026-12-05: GC=F 3783.3 vs gold-api spot 3795.15, ~0.3%)
// -- a far smaller error than the multi-day staleness it replaces.
const METAL_FUTURES: Record<string, { symbol: string; name: string }> = {
  "GC=F": { symbol: "XAU", name: "Gold (oz)" },
  "SI=F": { symbol: "XAG", name: "Silver (oz)" },
  "PL=F": { symbol: "XPT", name: "Platinum (oz)" },
  "PA=F": { symbol: "XPD", name: "Palladium (oz)" },
};

async function fetchMetals(
  lastFetchedAt: string | null,
): Promise<{ rows: PriceRow[]; errors: string[] }> {
  const errors: string[] = [];

  const ageMs = lastFetchedAt ? Date.now() - Date.parse(lastFetchedAt) : Infinity;
  if (Number.isFinite(ageMs) && ageMs < METALS_MAX_AGE_MS) {
    // Fresh enough -- return no rows so the existing stored prices are left
    // exactly as they are (the upsert only touches symbols it is given).
    return { rows: [], errors: [`metals: skipped, last fetch ${Math.round(ageMs / 3.6e6)}h ago (< ${METALS_MAX_AGE_MS / 3.6e6}h)`] };
  }

  const key = Deno.env.get("METALS_DEV_API_KEY");
  if (key) {
    try {
      const res = await fetch(`https://api.metals.dev/v1/latest?api_key=${key}&currency=USD&unit=toz`);
      const data = await res.json();
      if (res.ok && data.status === "success" && data.metals) {
        const now = new Date().toISOString();
        const rows: PriceRow[] = [];
        for (const [metal, info] of Object.entries(METAL_MAP)) {
          const price = data.metals[metal];
          if (typeof price === "number")
            rows.push({ symbol: info.symbol, asset_type: "metal", name: info.name, price,
              currency: "USD", change_24h_pct: null, dividend_yield: null, source: "metals.dev", fetched_at: now });
        }
        if (rows.length) return { rows, errors };
        errors.push("metals: metals.dev returned no usable prices, trying fallback");
      } else {
        errors.push(`metals: metals.dev failed (${data.error_message ?? `HTTP ${res.status}`}), trying fallback`);
      }
    } catch (e) {
      errors.push(`metals: metals.dev error (${e instanceof Error ? e.message : String(e)}), trying fallback`);
    }
  } else {
    errors.push("metals: METALS_DEV_API_KEY not set, using fallback");
  }

  const now = new Date().toISOString();
  const results = await Promise.all(
    Object.entries(METAL_FUTURES).map(async ([fut, info]) => {
      const r = await fetchYahooChartPrice(fut, "metal", now);
      if (r.row) return { row: { ...r.row, symbol: info.symbol, name: info.name }, error: undefined };
      return { row: undefined, error: `metals fallback: ${info.symbol} (${fut}) ${r.error}` };
    }),
  );
  const rows: PriceRow[] = [];
  for (const r of results) {
    if (r.row) rows.push(r.row);
    else if (r.error) errors.push(r.error);
  }
  // If BOTH providers failed we return zero rows, which leaves the previous
  // prices untouched rather than blanking them.
  return { rows, errors };
}

// Shared Yahoo Finance v8 chart fetch (query1 -> query2 fallback) + parse.
// Used both for mutual funds (which have no real-time-quote provider here)
// and as a fallback for equity/etf symbols where Finnhub's free-tier /quote
// lacks real previous-close coverage — for thin-volume ETFs (bond funds,
// some commodity funds) Finnhub has been observed returning `pc` identical
// to `c`, producing a hard 0.00% change that isn't a real flat day.
async function fetchYahooChartPrice(
  symbol: string,
  assetType: string,
  now: string,
): Promise<{ row?: PriceRow; error?: string }> {
  const headers1 = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
    "Accept": "application/json, */*",
    "Accept-Language": "en-US,en;q=0.9",
    "Referer": "https://finance.yahoo.com/",
    "Origin": "https://finance.yahoo.com",
  };
  const headers2 = { ...headers1 };
  try {
    const res = await fetch(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`,
      { headers: headers1 },
    );
    if (res.ok) {
      const json = await res.json() as Record<string, unknown>;
      return parseYahooChart(symbol, json, now, assetType);
    }
    const res2 = await fetch(
      `https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=5d`,
      { headers: headers2 },
    );
    if (!res2.ok) return { error: `${assetType}: ${symbol} HTTP ${res.status} (query1) and ${res2.status} (query2)` };
    const json2 = await res2.json() as Record<string, unknown>;
    return parseYahooChart(symbol, json2, now, assetType);
  } catch (e) {
    return { error: `${assetType}: ${symbol} fetch error — ${e instanceof Error ? e.message : String(e)}` };
  }
}

// Finnhub's free tier allows 60 requests/minute. The equity list is 96
// symbols and used to be fired as a single Promise.all burst, which
// measured exactly 60x HTTP 200 + 36x HTTP 429 in ~330ms -- a third of the
// book silently fell through to Yahoo every run.
//
// Pacing all 96 under the limit works (measured: 96/96 HTTP 200, zero
// 429s) but takes ~104s, against a current whole-function runtime of
// 2.4-27.3s. That is too close to the edge-function wall-clock limit to be
// safe, so Finnhub also gets a hard time budget: whatever the budget does
// not cover goes straight to Yahoo, which is already this file's trusted
// fallback and has no comparable rate limit.
//
// Budget/pacing below allow ~36 Finnhub calls per run. A clock-derived
// rotation offset moves that window along the symbol list each run, so
// over successive 15-minute runs every symbol gets real-time Finnhub
// quotes instead of the first 36 always winning. Every symbol still gets a
// price every run either way -- only the source rotates.
const FINNHUB_RPM = 55;                      // headroom under the 60/min cap
const FINNHUB_INTERVAL_MS = Math.ceil(60_000 / FINNHUB_RPM);
const FINNHUB_BUDGET_MS = 40_000;
const RUN_BUCKET_MS = 15 * 60 * 1000;        // this function's cron cadence

async function fetchEquities(symbols: string[]): Promise<{ rows: PriceRow[]; errors: string[] }> {
  const key = Deno.env.get("FINNHUB_API_KEY");
  const errors: string[] = [];
  const rows: PriceRow[] = [];
  const now = new Date().toISOString();

  // Rotate the Finnhub window across runs (stateless -- derived from the
  // clock, so no extra storage and no coordination between invocations).
  const nominalPerRun = Math.max(1, Math.floor(FINNHUB_BUDGET_MS / FINNHUB_INTERVAL_MS));
  const offset = symbols.length
    ? (Math.floor(Date.now() / RUN_BUCKET_MS) * nominalPerRun) % symbols.length
    : 0;
  const ordered = [...symbols.slice(offset), ...symbols.slice(0, offset)];

  // Phase 1 -- Finnhub, paced and budget-capped. Sequential by design: the
  // whole point is to not exceed a per-minute request rate.
  const finnhubBySymbol = new Map<string, { row: PriceRow; suspect: boolean }>();
  let finnhubAttempted = 0;
  let finnhubSkipped = 0;

  if (key) {
    const startedAt = Date.now();
    let nextSlot = startedAt;
    for (const symbol of ordered) {
      if (Date.now() - startedAt >= FINNHUB_BUDGET_MS) { finnhubSkipped++; continue; }
      const wait = nextSlot - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      nextSlot = Date.now() + FINNHUB_INTERVAL_MS;
      finnhubAttempted++;
      try {
        const res = await fetch(`https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(symbol)}&token=${key}`);
        if (!res.ok) {
          errors.push(`equities: ${symbol} HTTP ${res.status} from Finnhub`);
        } else {
          const q = await res.json();
          if (q.c && q.c > 0) {
            finnhubBySymbol.set(symbol, {
              row: { symbol, asset_type: "equity", name: null, price: q.c, currency: "USD",
                change_24h_pct: q.dp != null ? Math.round(q.dp * 100) / 100 : null,
                dividend_yield: null, source: "finnhub", fetched_at: now },
              // pc === c is Finnhub's tell for "no real previous-close data" on
              // thin-volume tickers, not a genuine flat day — verify via Yahoo.
              suspect: q.pc != null && q.pc === q.c,
            });
          } else {
            errors.push(`equities: ${symbol} returned no price from Finnhub (c=${q.c ?? "null"})`);
          }
        }
      } catch (e) {
        errors.push(`equities: ${symbol} Finnhub fetch error — ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    if (finnhubSkipped) {
      errors.push(`equities: Finnhub budget reached — ${finnhubAttempted} quoted, ${finnhubSkipped} routed to Yahoo this run (rotates next run)`);
    }
  }

  // Phase 2 -- Yahoo, concurrently, for every symbol Finnhub did not
  // conclusively resolve (no key, skipped by budget, errored, or suspect).
  const needsYahoo = symbols.filter((s) => {
    const f = finnhubBySymbol.get(s);
    return !f || f.suspect;
  });
  for (const s of symbols) {
    const f = finnhubBySymbol.get(s);
    if (f && !f.suspect) rows.push(f.row);
  }

  const yahooResults = await Promise.all(
    needsYahoo.map(async (symbol) => ({ symbol, r: await fetchYahooChartPrice(symbol, "equity", now) })),
  );
  for (const { symbol, r } of yahooResults) {
    const f = finnhubBySymbol.get(symbol);
    if (r.row) {
      rows.push(r.row);
    } else if (f) {
      // Yahoo fallback failed too — a suspect-but-present Finnhub value beats nothing.
      rows.push(f.row);
      errors.push(`equities: ${symbol} — Yahoo fallback failed (${r.error}), used suspect Finnhub value`);
    } else {
      errors.push(r.error ?? `equities: ${symbol} — no price from Finnhub or Yahoo`);
    }
  }

  return { rows, errors };
}

// Mutual funds: NAV-priced once daily (Vanguard, Fidelity, etc.). No real-time
// quote provider covers these, so Yahoo's chart endpoint is the primary (not
// fallback) source.
async function fetchMutualFunds(symbols: string[]): Promise<{ rows: PriceRow[]; errors: string[] }> {
  const errors: string[] = [];
  if (!symbols.length) return { rows: [], errors };

  const rows: PriceRow[] = [];
  const now = new Date().toISOString();

  await Promise.all(symbols.map(async (symbol) => {
    const r = await fetchYahooChartPrice(symbol, "mutual_fund", now);
    if (r.row) rows.push(r.row);
    else if (r.error) errors.push(r.error);
  }));

  return { rows, errors };
}

function parseYahooChart(
  symbol: string,
  json: Record<string, unknown>,
  now: string,
  assetType: string,
): { row?: PriceRow; error?: string } {
  const result = ((json?.chart as Record<string, unknown>)?.result) as Record<string, unknown>[] | null;
  if (!Array.isArray(result) || !result[0]) {
    const errMsg = ((json?.chart as Record<string, unknown>)?.error as Record<string, string>)?.description ?? "no result";
    return { error: `${assetType}: ${symbol} — ${errMsg}` };
  }
  const meta = result[0].meta as Record<string, number> | undefined;
  const price = meta?.regularMarketPrice;
  if (!price || price <= 0) {
    return { error: `${assetType}: ${symbol} — no price in meta (got ${price ?? "null"})` };
  }

  // meta.chartPreviousClose is NOT yesterday's close -- it's the close from
  // before the FIRST day of the requested range (range=5d here, so ~5
  // trading days back), confirmed directly against Yahoo's live response
  // (NVDA on 2026-11-11: chartPreviousClose=200.13, the 2026-11-04 close,
  // while the true previous trading day's close was 168.89 on 2026-11-10).
  // Using it as a "24h change" silently computed a multi-day change
  // mislabeled as one day. The chart's own daily close series is reliable
  // instead: find whether the series' last bar is today (by timestamp),
  // then take the last non-null close strictly before that bar.
  const indicators = result[0].indicators as Record<string, unknown> | undefined;
  const quote = (indicators?.quote as Record<string, unknown>[] | undefined)?.[0];
  const closes = (quote?.close as (number | null)[] | undefined) ?? [];
  const timestamps = (result[0].timestamp as number[] | undefined) ?? [];
  const lastTs = timestamps[timestamps.length - 1];
  const lastIsToday = lastTs != null &&
    new Date(lastTs * 1000).toISOString().slice(0, 10) === now.slice(0, 10);
  const searchFrom = lastIsToday ? closes.length - 2 : closes.length - 1;

  let prevClose: number | null = null;
  for (let i = searchFrom; i >= 0; i--) {
    if (closes[i] != null && (closes[i] as number) > 0) { prevClose = closes[i] as number; break; }
  }

  const changePct = prevClose && prevClose > 0
    ? Math.round(((price - prevClose) / prevClose) * 10000) / 100
    : null;
  return {
    row: { symbol, asset_type: assetType, name: null, price, currency: "USD",
      change_24h_pct: changePct, dividend_yield: null, source: "yahoo_finance", fetched_at: now },
  };
}

Deno.serve(async (_req: Request) => {
  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  const { data: heldRows, error: heldErr } = await supabase.from("holdings").select("symbol, asset_type");
  // fetched_at comes along so fetchMetals can tell how stale the stored
  // metal prices are without a second round trip or any new state.
  const { data: mdRows,   error: mdErr   } = await supabase.from("market_data").select("symbol, asset_type, fetched_at");
  const { data: watchRows, error: watchErr } = await supabase.from("watch_list_items").select("symbol, asset_type");

  if (heldErr || mdErr || watchErr) {
    return new Response(
      JSON.stringify({ ok: false, error: heldErr?.message ?? mdErr?.message ?? watchErr?.message }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    );
  }

  const wanted = new Map<string, { symbol: string; asset_type: string }>();
  for (const r of [...(heldRows ?? []), ...(mdRows ?? []), ...(watchRows ?? [])]) {
    wanted.set(`${r.symbol}|${r.asset_type}`, r);
  }

  const cryptoSymbols     = [...wanted.values()].filter((r) => r.asset_type === "crypto").map((r) => r.symbol);
  const equityEtfSymbols  = [...wanted.values()].filter((r) => ["equity","etf"].includes(r.asset_type)).map((r) => r.symbol);
  const mutualFundSymbols = [...wanted.values()].filter((r) => r.asset_type === "mutual_fund").map((r) => r.symbol);

  // Newest fetched_at across the stored metal rows = when metals were last
  // successfully refreshed.
  const metalsLastFetchedAt = (mdRows ?? [])
    .filter((r) => r.asset_type === "metal" && r.fetched_at)
    .map((r) => r.fetched_at as string)
    .sort()
    .pop() ?? null;

  const [crypto, metals, equities, mutualFunds] = await Promise.all([
    cryptoSymbols.length     ? fetchCrypto(cryptoSymbols)         : Promise.resolve({ rows: [], errors: [] }),
    fetchMetals(metalsLastFetchedAt),
    equityEtfSymbols.length  ? fetchEquities(equityEtfSymbols)    : Promise.resolve({ rows: [], errors: [] }),
    mutualFundSymbols.length ? fetchMutualFunds(mutualFundSymbols) : Promise.resolve({ rows: [], errors: [] }),
  ]);

  for (const row of equities.rows) {
    const match = [...wanted.values()].find((w) => w.symbol === row.symbol && ["equity","etf"].includes(w.asset_type));
    if (match) row.asset_type = match.asset_type;
  }

  const allRows   = [...crypto.rows, ...metals.rows, ...equities.rows, ...mutualFunds.rows];
  const allErrors = [...crypto.errors, ...metals.errors, ...equities.errors, ...mutualFunds.errors];

  let upserted = 0;
  if (allRows.length) {
    const { error: upErr, count } = await supabase
      .from("market_data")
      .upsert(allRows, { onConflict: "symbol,asset_type", count: "exact" });
    if (upErr) allErrors.push(`upsert: ${upErr.message}`);
    else upserted = count ?? allRows.length;
  }

  return new Response(
    JSON.stringify({ ok: true, upserted, notes: allErrors }),
    { headers: { "Content-Type": "application/json" } },
  );
});
