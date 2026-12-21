// Yahoo Finance v8 chart fetch for asset_price_history: daily closes plus
// the dividend events Yahoo reports in the same response (events=div).
//
// Why dividends matter here (2026-12-21): `close` stores Yahoo's adjclose,
// and Yahoo REBASES the entire adjclose series every time a fund goes
// ex-dividend (every earlier day is scaled down by the distribution). A
// daily sync that only re-pulls a short recent window therefore leaves the
// older stored rows on the OLD basis, and the join between the two bases
// shows up as a false one-day price drop the size of the distribution:
// VTIP -1.74% on 2026-09-25 (ex 10/01, $0.933), PDBC -25.5% on 2026-12-03
// (ex 12/03, $4.487). Callers use `dividends` to record known ex-dates and
// to detect when a full re-pull is needed (see sync-asset-price-history).

// Ratiobo's holdings.symbol convention (e.g. "BTC") doesn't always match
// Yahoo's chart-endpoint ticker (e.g. "BTC-USD") -- bare "BTC" silently
// resolves to an unrelated ~$35 equity on Yahoo. Rows are still stored under
// the ORIGINAL holdings symbol.
export const YAHOO_SYMBOL_OVERRIDES: Record<string, string> = {
  BTC: "BTC-USD",
  ETH: "ETH-USD",
};

const YAHOO_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36",
  "Accept": "application/json, */*",
  "Accept-Language": "en-US,en;q=0.9",
  "Referer": "https://finance.yahoo.com/",
  "Origin": "https://finance.yahoo.com",
};

export type DailyRow = { symbol: string; date: string; close: number; source: string };
export type DividendEvent = { symbol: string; ex_date: string; amount: number; source: string };

// "recent": range=5d (daily incremental). "full": period1=0..now -- range=max
// silently downgrades long-lived symbols to monthly bars, so the explicit
// epoch window is the only way to force true daily bars over full history
// (see backfill-asset-price-history).
export async function fetchYahooDaily(
  symbol: string,
  mode: "recent" | "full",
): Promise<{ rows: DailyRow[]; dividends: DividendEvent[]; error?: string }> {
  const yahooSymbol = YAHOO_SYMBOL_OVERRIDES[symbol] ?? symbol;
  const window = mode === "full"
    ? `period1=0&period2=${Math.floor(Date.now() / 1000)}`
    : `range=5d`;
  const qs = `interval=1d&${window}&events=div`;
  let json: Record<string, unknown> | null = null;
  let lastErr = "";
  for (const host of ["query1", "query2"]) {
    try {
      const res = await fetch(
        `https://${host}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yahooSymbol)}?${qs}`,
        { headers: YAHOO_HEADERS },
      );
      if (!res.ok) { lastErr = `${host} HTTP ${res.status}`; continue; }
      json = await res.json() as Record<string, unknown>;
      break;
    } catch (e) {
      lastErr = `${host} fetch error — ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  if (!json) return { rows: [], dividends: [], error: `${symbol}: ${lastErr}` };
  return parseYahooChart(symbol, json);
}

export function parseYahooChart(
  symbol: string,
  json: Record<string, unknown>,
): { rows: DailyRow[]; dividends: DividendEvent[]; error?: string } {
  const result = ((json.chart as Record<string, unknown>)?.result) as Record<string, unknown>[] | null;
  if (!Array.isArray(result) || !result[0]) {
    const errMsg = ((json.chart as Record<string, unknown>)?.error as Record<string, string>)?.description ?? "no result";
    return { rows: [], dividends: [], error: `${symbol}: ${errMsg}` };
  }
  const r0 = result[0];
  const timestamps = r0.timestamp as number[] | undefined;
  const indicators = r0.indicators as Record<string, unknown> | undefined;
  const quote = (indicators?.quote as Record<string, unknown>[] | undefined)?.[0];
  const rawClose = quote?.close as (number | null)[] | undefined;
  const adjcloseArr = (indicators?.adjclose as Record<string, unknown>[] | undefined)?.[0];
  const adjClose = adjcloseArr?.adjclose as (number | null)[] | undefined;
  if (!timestamps || !rawClose) {
    return { rows: [], dividends: [], error: `${symbol}: no timestamp/close arrays in response` };
  }

  const rows: DailyRow[] = [];
  for (let i = 0; i < timestamps.length; i++) {
    const c = (adjClose?.[i] ?? rawClose[i]) ?? null;
    if (c == null || c <= 0) continue;
    const date = new Date(timestamps[i] * 1000).toISOString().slice(0, 10);
    rows.push({ symbol, date, close: Math.round(c * 10000) / 10000, source: "yahoo_finance" });
  }

  const divObj = ((r0.events as Record<string, unknown> | undefined)?.dividends ?? {}) as
    Record<string, { amount?: number; date?: number }>;
  const dividends: DividendEvent[] = [];
  for (const ev of Object.values(divObj)) {
    if (ev?.date == null || ev.amount == null) continue;
    dividends.push({
      symbol,
      ex_date: new Date(ev.date * 1000).toISOString().slice(0, 10),
      amount: ev.amount,
      source: "yahoo_finance",
    });
  }
  dividends.sort((a, b) => a.ex_date.localeCompare(b.ex_date));
  return { rows, dividends };
}

// True when Yahoo's current adjclose for any date we already store differs
// from the stored value by more than `tol` (relative) -- i.e. Yahoo has
// rebased the series since we stored it (a new dividend or split), so every
// older stored row is now on a stale basis and the symbol needs a full
// re-pull. Stored closes are rounded to 4dp, so tol must sit well above
// that rounding noise but well below the smallest distribution that would
// matter to a rule (~0.2%+ for the bond/dividend ETFs here).
export function basisDrifted(
  fresh: { date: string; close: number }[],
  stored: Map<string, number>,
  tol = 0.0002,
): boolean {
  for (const r of fresh) {
    const s = stored.get(r.date);
    if (s == null || s <= 0) continue;
    if (Math.abs(r.close / s - 1) > tol) return true;
  }
  return false;
}
