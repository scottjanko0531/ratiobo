import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { extractIndexValue } from "../_shared/ismIndexExtract.ts";

// Mirrors scrape-ism (Manufacturing) almost exactly — see that function for
// the general design rationale. Built for the forward-signal two-horizon
// spec's Near-Term panel ("ISM Services New Orders / Business Activity").

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY  = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

const MONTHS = ["january","february","march","april","may","june","july","august","september","october","november","december"];

const JOB_NAME = "scrape-ism-services";

const LISTING_URL = "https://www.prnewswire.com/news/institute-for-supply-management/";
// e.g. /news-releases/services-pmi-at-54-1-july-2026-ism-services-pmi-report-302843134.html
// The headline PMI value itself is embedded in the slug ("54-1" -> 54.1) —
// reliable and doesn't require parsing the article body.
const RELEASE_LINK_RE = /\/news-releases\/services-pmi-at-([\d-]+)-([a-z]+)-(\d{4})-ism-services-pmi-report-\d+\.html/gi;

function valueFromSlug(slug: string): number | null {
  const s = slug.includes("-") ? slug.replace("-", ".") : slug;
  const v = parseFloat(s);
  return isNaN(v) ? null : v;
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&reg;|&#174;/g, "®")
    .replace(/&nbsp;/g, " ")
    .replace(/&#\d+;/g, " ")
    .replace(/&[a-z]+;/g, " ")
    .replace(/\s{2,}/g, " ");
}

// See scrape-ism for the full note: prnewswire (Akamai) 403s Supabase edge
// IPs regardless of User-Agent (verified 2026-12-05 -- same request returns
// 200 from an ordinary IP). Browser-shaped headers are sent anyway as the
// cheapest possible cause to rule out, not as a defeat for the block.
const BROWSER_HEADERS: Record<string, string> = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, {
    headers: BROWSER_HEADERS,
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.text();
}

// Job-outcome logging -- mirrors scrape-ism and ingest-gscpi. status is
// DB-CHECK-constrained to running/ok/error. A 0-row outcome previously left
// no database trace at all, which is why Services silently stopped at
// 2026-07 for months.
async function logJobRun(status: "ok" | "error", detail: Record<string, unknown>, startedAt: string): Promise<void> {
  try {
    await fetch(`${SUPABASE_URL}/rest/v1/rb_job_runs`, {
      method: "POST",
      headers: {
        "apikey": SERVICE_KEY,
        "Authorization": `Bearer ${SERVICE_KEY}`,
        "Content-Type": "application/json",
        "Prefer": "return=minimal",
      },
      body: JSON.stringify({
        job_name: JOB_NAME,
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        status,
        detail,
      }),
    });
  } catch (e) {
    console.error(`[${JOB_NAME}] rb_job_runs log failed:`, e);
  }
}

// Manual-entry fallback -- see scrape-ism for rationale. Services carries an
// extra business_activity sub-index.
//   { "rows": [ { "period_date": "2026-11-01", "pmi": 55.8,
//                 "business_activity": 59.4, "new_orders": 61.9,
//                 "prices": 68.5, "published_at": "2026-12-03" } ] }
type ManualRow = {
  period_date: string;
  pmi: number;
  business_activity: number | null;
  new_orders: number | null;
  prices: number | null;
  published_at: string | null;
};

function parseManualRows(body: unknown): ManualRow[] {
  const rows = (body as { rows?: unknown })?.rows;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("manual entry requires a non-empty `rows` array");
  }
  return rows.map((raw, i) => {
    const r = raw as Record<string, unknown>;
    const where = `rows[${i}]`;
    const period_date = r.period_date;
    if (typeof period_date !== "string" || !/^\d{4}-\d{2}-01$/.test(period_date)) {
      throw new Error(`${where}.period_date must be YYYY-MM-01 (first of the reported month), got ${JSON.stringify(period_date)}`);
    }
    const pmi = r.pmi;
    if (typeof pmi !== "number" || !isFinite(pmi) || pmi <= 0 || pmi >= 100) {
      throw new Error(`${where}.pmi must be a number in (0, 100), got ${JSON.stringify(pmi)}`);
    }
    const optNum = (key: "business_activity" | "new_orders" | "prices") => {
      const v = r[key];
      if (v == null) return null;
      if (typeof v !== "number" || !isFinite(v) || v <= 0 || v >= 100) {
        throw new Error(`${where}.${key} must be a number in (0, 100) or null, got ${JSON.stringify(v)}`);
      }
      return v;
    };
    const published_at = r.published_at;
    if (published_at != null && (typeof published_at !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(published_at))) {
      throw new Error(`${where}.published_at must be YYYY-MM-DD or null, got ${JSON.stringify(published_at)}`);
    }
    return {
      period_date,
      pmi,
      business_activity: optNum("business_activity"),
      new_orders: optNum("new_orders"),
      prices: optNum("prices"),
      published_at: (published_at as string | undefined) ?? null,
    };
  });
}

async function upsertRows(rows: {
  period_date: string;
  pmi: number;
  business_activity: number | null;
  new_orders: number | null;
  prices: number | null;
  published_at: string | null;
  scraped_at: string;
}[]): Promise<void> {
  if (!rows.length) return;
  const res = await fetch(`${SUPABASE_URL}/rest/v1/ism_services_history`, {
    method: "POST",
    headers: {
      "apikey": SERVICE_KEY,
      "Authorization": `Bearer ${SERVICE_KEY}`,
      "Content-Type": "application/json",
      "Prefer": "resolution=merge-duplicates,return=minimal",
    },
    body: JSON.stringify(rows),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Supabase upsert failed: ${res.status} ${text}`);
  }
}

// Best-effort extras from the article body — Business Activity, New
// Orders and Prices sub-indices, plus publish date. The headline PMI
// (from the URL slug) is what matters most; this is non-fatal on
// failure, same as scrape-ism. extractIndexValue is now shared
// (_shared/ismIndexExtract.ts) with scrape-ism's own New Orders/Prices
// extraction — see that module for the (?!age) false-match note.
function parseReportExtras(text: string): { businessActivity: number | null; newOrders: number | null; prices: number | null; publishedAt: string | null } {
  const anchorIdx = text.search(/SERVICES INDEX SUMMARIES/i);
  const from = anchorIdx !== -1 ? anchorIdx : 0;
  const businessActivity = extractIndexValue(text, "Business Activity Index", from);
  const newOrders = extractIndexValue(text, "New Orders Index", from);
  const prices = extractIndexValue(text, "Prices Index", from);

  // Dateline sits right before the "/PRNewswire/" wire marker, e.g. "Aug. 5, 2026 /PRNewswire/ --"
  let publishedAt: string | null = null;
  const dateM = text.match(/([A-Za-z]+\.?\s+\d{1,2},\s+\d{4})\s*\/?PRNewswire/i);
  if (dateM) {
    const d = new Date(dateM[1].replace(".", ""));
    if (!isNaN(d.getTime())) {
      publishedAt = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    }
  }

  return { businessActivity, newOrders, prices, publishedAt };
}

function periodDateFromSlug(monthSlug: string, yearSlug: string): string | null {
  const idx = MONTHS.indexOf(monthSlug.toLowerCase());
  if (idx === -1) return null;
  return `${yearSlug}-${String(idx + 1).padStart(2, "0")}-01`;
}

// Find Services PMI report links on the ISM newsroom listing page, most recent first.
async function findReleaseLinks(): Promise<{ url: string; period_date: string; pmi: number }[]> {
  const html = await fetchText(LISTING_URL);
  const seen = new Set<string>();
  const out: { url: string; period_date: string; pmi: number }[] = [];
  for (const m of html.matchAll(RELEASE_LINK_RE)) {
    const pmi = valueFromSlug(m[1]);
    const period_date = periodDateFromSlug(m[2], m[3]);
    if (!period_date || pmi == null || seen.has(period_date)) continue;
    seen.add(period_date);
    out.push({ url: `https://www.prnewswire.com${m[0]}`, period_date, pmi });
  }
  return out.sort((a, b) => b.period_date.localeCompare(a.period_date));
}

async function scrapeOne(url: string, period_date: string, pmi: number, now: string) {
  let businessActivity: number | null = null;
  let newOrders: number | null = null;
  let prices: number | null = null;
  let publishedAt: string | null = null;
  try {
    const html = await fetchText(url);
    const extras = parseReportExtras(stripHtml(html));
    businessActivity = extras.businessActivity;
    newOrders = extras.newOrders;
    prices = extras.prices;
    publishedAt = extras.publishedAt;
  } catch {
    // Non-fatal — the headline PMI (from the URL slug) is what matters most.
  }
  return { period_date, pmi, business_activity: businessActivity, new_orders: newOrders, prices, published_at: publishedAt, scraped_at: now };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const url = new URL(req.url);
  const backfill = url.searchParams.get("backfill") === "true";
  const startedAt = new Date().toISOString();
  const now = new Date().toISOString();

  // Manual-entry path: any POST carrying a JSON body with `rows`.
  if (req.method === "POST") {
    let body: unknown = null;
    try {
      const text = await req.text();
      if (text.trim()) body = JSON.parse(text);
    } catch (e) {
      const msg = `manual entry: invalid JSON body (${e instanceof Error ? e.message : String(e)})`;
      await logJobRun("error", { mode: "manual", error: msg }, startedAt);
      return new Response(JSON.stringify({ error: msg }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
    }
    if (body && typeof body === "object" && "rows" in (body as Record<string, unknown>)) {
      try {
        const manual = parseManualRows(body);
        await upsertRows(manual.map(r => ({ ...r, scraped_at: now })));
        const periods = manual.map(r => r.period_date);
        await logJobRun("ok", { mode: "manual", rowsUpserted: manual.length, periods }, startedAt);
        return new Response(JSON.stringify({ mode: "manual", upserted: manual.length, periods }), {
          headers: { ...CORS, "Content-Type": "application/json" },
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        await logJobRun("error", { mode: "manual", error: msg }, startedAt);
        return new Response(JSON.stringify({ error: msg }), { status: 400, headers: { ...CORS, "Content-Type": "application/json" } });
      }
    }
  }

  const errors: string[] = [];
  try {
    const links = await findReleaseLinks();
    if (!links.length) throw new Error("No Services PMI release links found on listing page");

    const targets = backfill ? links : links.slice(0, 1);

    const rows = [];
    for (const { url: reportUrl, period_date, pmi } of targets) {
      try {
        rows.push(await scrapeOne(reportUrl, period_date, pmi, now));
      } catch (e) {
        errors.push(`${period_date}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    // A 0-row outcome is a FAILURE, not a quiet success -- see logJobRun.
    if (!rows.length) throw new Error(`No reports parsed. Errors: ${errors.join("; ")}`);

    await upsertRows(rows);

    const periods = rows.map(r => r.period_date);
    await logJobRun("ok", { mode: "scrape", source: LISTING_URL, rowsUpserted: rows.length, periods, parseErrors: errors.length ? errors : undefined }, startedAt);
    return new Response(
      JSON.stringify({ scraped: rows.length, periods, errors: errors.length ? errors : undefined }),
      { headers: { ...CORS, "Content-Type": "application/json" } }
    );
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await logJobRun("error", {
      mode: "scrape",
      source: LISTING_URL,
      rowsUpserted: 0,
      error: msg,
      parseErrors: errors.length ? errors : undefined,
      hint: "prnewswire 403s Supabase edge IPs; POST {\"rows\":[...]} to this function to enter values manually",
    }, startedAt);
    console.error("[scrape-ism-services]", msg);
    return new Response(JSON.stringify({ error: msg }), {
      status: 500,
      headers: { ...CORS, "Content-Type": "application/json" },
    });
  }
});
