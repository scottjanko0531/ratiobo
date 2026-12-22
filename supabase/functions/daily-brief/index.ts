import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const RESEND_KEY = Deno.env.get("RESEND_API_KEY")!;
const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
// Recipient and sender come from project secrets only — never hardcode
// addresses in source.
const TO_EMAIL = Deno.env.get("BRIEF_TO_EMAIL") ?? "";
const FROM_EMAIL = Deno.env.get("BRIEF_FROM_EMAIL") ?? "";
const ANTHROPIC_KEY = Deno.env.get("ANTHROPIC_API_KEY");

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const REGIME_LABELS: Record<string, string> = {
  rg_fi: "Disinflationary Boom",
  rg_ri: "Reflation",
  fg_ri: "Stagflation",
  fg_fi: "Deflationary Bust",
};
const REGIME_COLORS: Record<string, string> = {
  rg_fi: "#22c55e",
  rg_ri: "#C9A227",
  fg_ri: "#ef4444",
  fg_fi: "#6b7280",
};
const QUADRANT_TO_REGIME: Record<string, string> = {
  "High Growth / Low Inflation":  "rg_fi",
  "High Growth / High Inflation": "rg_ri",
  "Low Growth / High Inflation":  "fg_ri",
  "Low Growth / Low Inflation":   "fg_fi",
};

function fmt$(n: number): string {
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(n);
}
function fmtPct(n: number, digits = 2): string {
  return (n >= 0 ? "+" : "") + n.toFixed(digits) + "%";
}
function fmtNum(n: number, digits = 2): string {
  return (n >= 0 ? "+" : "") + n.toFixed(digits);
}

// ── Colour helpers for HTML email ──────────────────────────────────────────
function gainColor(n: number): string {
  return n > 0 ? "#22c55e" : n < 0 ? "#ef4444" : "#9ca3af";
}

// ── Fetch macro indicators from DB (already refreshed at 6am) ──────────────
async function getMacro(sb: ReturnType<typeof createClient>) {
  const { data } = await sb.from("macro_indicators").select("name,current_value,status,unit");
  return (data ?? []) as { name: string; current_value: number | null; status: string | null; unit: string }[];
}

// ── Fetch latest regime quadrant ───────────────────────────────────────────
async function getRegime(sb: ReturnType<typeof createClient>) {
  const { data } = await sb
    .from("macro_regime_history")
    .select("structural_key,market_key,forward_key,forward_confidence,period_date")
    .order("period_date", { ascending: false })
    .limit(1)
    .maybeSingle();
  return data ?? null;
}

// ── Portfolio day-over-day ─────────────────────────────────────────────────
// The brief goes to one recipient (TO_EMAIL), so it must only total that
// recipient's holdings. Service-role queries bypass RLS: without a user
// filter every user's snapshots would be summed into this one email.
async function resolveBriefUserId(sb: ReturnType<typeof createClient>): Promise<string | null> {
  const fromEnv = Deno.env.get("BRIEF_USER_ID");
  if (fromEnv) return fromEnv;
  const want = TO_EMAIL.toLowerCase();
  for (let page = 1; page <= 20; page++) {
    const { data, error } = await sb.auth.admin.listUsers({ page, perPage: 200 });
    if (error || !data) return null;
    const hit = data.users.find((u) => (u.email ?? "").toLowerCase() === want);
    if (hit) return hit.id;
    if (data.users.length < 200) return null;
  }
  return null;
}

async function getPortfolio(sb: ReturnType<typeof createClient>) {
  const userId = await resolveBriefUserId(sb);
  if (!userId) {
    console.warn("daily-brief: no user matches the brief recipient; skipping portfolio section");
    return null;
  }
  // Must use two separate queries to get distinct dates — a single .limit(2)
  // returns 2 rows that share today's date (one per holding).
  const { data: todayData } = await sb
    .from("portfolio_snapshots")
    .select("snapshot_date")
    .eq("user_id", userId)
    .order("snapshot_date", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!todayData) return null;
  const todayDate = todayData.snapshot_date;

  const { data: yestData } = await sb
    .from("portfolio_snapshots")
    .select("snapshot_date")
    .eq("user_id", userId)
    .lt("snapshot_date", todayDate)
    .order("snapshot_date", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!yestData) return null;
  const yesterdayDate = yestData.snapshot_date;

  const [{ data: todayRows }, { data: yestRows }, { data: holdings }] = await Promise.all([
    sb.from("portfolio_snapshots").select("holding_id,market_value,net_gain").eq("user_id", userId).eq("snapshot_date", todayDate),
    sb.from("portfolio_snapshots").select("holding_id,market_value").eq("user_id", userId).eq("snapshot_date", yesterdayDate),
    sb.from("holdings").select("id,symbol,name,asset_type").eq("user_id", userId),
  ]);

  if (!todayRows || !yestRows || !holdings) return null;

  const yestMap = Object.fromEntries(yestRows.map((r: { holding_id: string; market_value: number }) => [r.holding_id, Number(r.market_value)]));
  const holdMap = Object.fromEntries(holdings.map((h: { id: string; symbol: string; name: string; asset_type: string }) => [h.id, h]));

  // Full portfolio totals (all non-cash holdings with a value today)
  const totalValue = todayRows.reduce((s: number, r: { holding_id: string; market_value: number; net_gain: number }) => {
    const h = holdMap[r.holding_id];
    if (!h || h.asset_type === "cash") return s;
    return s + Number(r.market_value);
  }, 0);
  const totalGain = todayRows.reduce((s: number, r: { holding_id: string; market_value: number; net_gain: number }) => {
    const h = holdMap[r.holding_id];
    if (!h || h.asset_type === "cash") return s;
    return s + Number(r.net_gain);
  }, 0);

  // Filtered rows for day-change and movers (price-driven moves only)
  const rows: BriefRow[] = todayRows
    .filter((r: { holding_id: string; market_value: number }) => {
      const prev = yestMap[r.holding_id];
      const h = holdMap[r.holding_id];
      if (prev == null || h == null) return false;
      if (h.asset_type === "cash") return false;
      const curr = Number(r.market_value);
      if (prev === 0 || curr === 0) return false;
      const pct = Math.abs((curr - prev) / prev) * 100;
      if (pct > 50) return false; // likely a transfer, not a price move
      return true;
    })
    .map((r: { holding_id: string; market_value: number; net_gain: number }) => {
      const prev = yestMap[r.holding_id];
      const curr = Number(r.market_value);
      const h = holdMap[r.holding_id];
      return {
        symbol: h.symbol,
        name: h.name,
        market_value: curr,
        net_gain: Number(r.net_gain),
        day_change: curr - prev,
        day_pct: ((curr - prev) / prev) * 100,
      };
    });

  return { rows, totalValue, totalGain, today: todayDate, yesterday: yesterdayDate };
}

interface BriefRow {
  symbol: string;
  name: string;
  market_value: number;
  net_gain: number;
  day_change: number;
  day_pct: number;
}

interface PortfolioResult {
  rows: BriefRow[];
  totalValue: number;
  totalGain: number;
  today: string;
  yesterday: string;
}

// ── Market snapshot (previous close via Yahoo Finance) ─────────────────────
interface MarketTick { name: string; price: number; changePct: number; }

async function getMarketSnapshot(): Promise<MarketTick[]> {
  const tickers = [
    { key: "SPY",     name: "S&P 500"         },
    { key: "QQQ",     name: "Nasdaq 100"       },
    { key: "IWM",     name: "Russell 2000"     },
    { key: "GLD",     name: "Gold"             },
    { key: "CL%3DF",  name: "WTI Oil"          },
    { key: "TLT",     name: "20Y Treasuries"   },
    { key: "%5EVIX",  name: "VIX"              },
  ];
  const results = await Promise.all(tickers.map(async ({ key, name }) => {
    try {
      const res = await fetch(
        `https://query1.finance.yahoo.com/v8/finance/chart/${key}?interval=1d&range=5d`,
        { headers: { "User-Agent": "Mozilla/5.0 (compatible; macro-dashboard/1.0)" } }
      );
      if (!res.ok) return null;
      const j = await res.json();
      const r = j?.chart?.result?.[0];
      const closes: (number | null)[] = r?.indicators?.quote?.[0]?.close ?? [];
      const valid = closes.filter((v): v is number => v != null);
      if (valid.length < 2) return null;
      const price = valid[valid.length - 1];
      const prev  = valid[valid.length - 2];
      return { name, price, changePct: ((price - prev) / prev) * 100 } satisfies MarketTick;
    } catch { return null; }
  }));
  return results.filter((r): r is MarketTick => r !== null);
}

// ── Claude regime vs. market analysis ─────────────────────────────────────
async function generateRegimeAnalysis(params: {
  regimeLabel: string;
  marketLabel: string | null;
  fwdLabel: string | null;
  fwdConf: number | null;
  divergence: boolean;
  gdp: number | null; cpi: number | null; ppi: number | null; t10y2y: number | null;
  marketSnapshot: MarketTick[];
}): Promise<string | null> {
  if (!ANTHROPIC_KEY) return null;
  try {
    const { regimeLabel, marketLabel, fwdLabel, fwdConf, divergence, gdp, cpi, ppi, t10y2y, marketSnapshot } = params;
    const mktLines = marketSnapshot
      .map(m => `${m.name}: ${m.changePct >= 0 ? "+" : ""}${m.changePct.toFixed(1)}%`)
      .join(" | ");
    const n = (v: number | null, digits = 1, plus = false) =>
      v != null ? `${plus && v >= 0 ? "+" : ""}${v.toFixed(digits)}%` : "n/a";

    const prompt = `You are a macro analyst at RatioBo using the Dalio/Bridgewater four-quadrant framework. Write direct, sharp analysis — no hedging, no fluff, no headers, no bullet points. Plain prose, 3–4 paragraphs, under 230 words.

Framework reading:
  Structural regime: ${regimeLabel}
  Market-implied regime: ${marketLabel ?? "unknown"}
  Forward signal: ${fwdLabel ?? "none"}${fwdConf != null ? ` (${fwdConf}% confidence)` : ""}
  ${divergence ? `⚑ Divergence: structural (${regimeLabel}) vs market-implied (${marketLabel})` : `Regimes aligned: ${regimeLabel}`}

Macro data: GDP ${n(gdp, 1, true)} | CPI ${n(cpi)} | PPI ${n(ppi, 1, true)} | 2/10 spread ${n(t10y2y, 2, true)}

Yesterday's market: ${mktLines}

Assess in 3–4 paragraphs: Is yesterday's market action consistent with ${regimeLabel}, or does it signal regime stress? What might the market be pricing that this structural framework doesn't yet reflect? What does this mean for an investor positioned for ${regimeLabel}?`;

    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": ANTHROPIC_KEY,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "claude-haiku-4-5-20251001",
        max_tokens: 500,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!res.ok) return null;
    const j = await res.json();
    return (j.content?.[0]?.text as string | undefined) ?? null;
  } catch { return null; }
}

// ── Macro narrative (mirrors MacroSummary in macro/page.jsx) ──────────────
function buildNarrative(params: {
  gdp: number | null; gdp3yAvg: number | null; cpi: number | null; coreCpi: number | null;
  ppi: number | null; breakeven: number | null; t10y2y: number | null; t10y3m: number | null;
  hySpread: number | null; lei: number | null; sloos: number | null; inflExp: number | null;
  unrate: number | null; debtGdp: number | null;
  regimeLabel: string; fwdLabel: string | null; fwdConf: number | null;
  fwdKey: string | null;
}): string {
  const { gdp, gdp3yAvg, cpi, coreCpi, ppi, breakeven, t10y2y, t10y3m,
          hySpread, lei, sloos, inflExp, unrate, debtGdp,
          regimeLabel, fwdLabel, fwdConf, fwdKey } = params;

  // FED_INFLATION_TARGET (2%) — the Fed's actual mandate, not the old
  // arbitrary 2.5% round number. Kept in sync with lib/simulatorKeys.js.
  const bkv = breakeven ?? 2.0;
  const g3  = gdp3yAvg ?? 0;

  const growthStr =
    gdp == null ? "Growth data unavailable." :
    gdp > 2.5   ? `Growth is strong — Real GDP at +${gdp.toFixed(1)}% YoY${g3 ? `, above the ${g3.toFixed(1)}% trend` : ""}.` :
    gdp > 0.5   ? `Growth is modest — Real GDP at +${gdp.toFixed(1)}% YoY${gdp != null && g3 ? (gdp > g3 ? ", above trend" : ", below trend") : ""}.` :
    gdp > 0     ? `Growth is stalling — Real GDP at +${gdp.toFixed(1)}% YoY.` :
                  `Economy is contracting — Real GDP at ${gdp.toFixed(1)}% YoY.`;

  const inflStr =
    cpi == null ? "Inflation data unavailable." :
    cpi > 5     ? `Inflation is elevated — CPI at ${cpi.toFixed(1)}%${coreCpi != null ? `, core at ${coreCpi.toFixed(1)}%` : ""}. Well above the ${bkv.toFixed(1)}% market breakeven.` :
    cpi > 3     ? `Inflation is running hot — CPI at ${cpi.toFixed(1)}%${coreCpi != null ? `, core ${coreCpi.toFixed(1)}%` : ""}${cpi > bkv ? `, surprising markets above the ${bkv.toFixed(1)}% breakeven` : ""}.` :
    cpi > 2     ? `Inflation is near target — CPI at ${cpi.toFixed(1)}%${coreCpi != null ? `, core ${coreCpi.toFixed(1)}%` : ""}${cpi > bkv ? `, modestly above the ${bkv.toFixed(1)}% breakeven` : ""}.` :
    cpi > 0     ? `Inflation is contained — CPI at ${cpi.toFixed(1)}%, below the ${bkv.toFixed(1)}% market expectation.` :
                  `Deflationary pressure — CPI at ${cpi.toFixed(1)}%.`;

  const ppiStr = ppi != null
    ? ` PPI is ${ppi > 3 ? "elevated" : ppi > 0 ? "positive" : "negative"} at ${ppi > 0 ? "+" : ""}${ppi.toFixed(1)}% YoY, ${ppi > (cpi ?? 0) ? "running ahead of consumer prices — upstream pressure remains" : "running below CPI — pipeline easing"}.`
    : "";

  const yieldCurveStr =
    t10y2y == null ? null :
    t10y2y > 1    ? `Yield curve is steep (+${t10y2y.toFixed(2)}%), signaling growth optimism.` :
    t10y2y > 0    ? `Yield curve is normalizing (+${t10y2y.toFixed(2)}%), cautiously positive.` :
    t10y2y > -0.5 ? `Yield curve is flat (${t10y2y.toFixed(2)}%), near inversion.` :
                    `Yield curve is inverted (${t10y2y.toFixed(2)}%), a historical recession signal.`;

  const creditStr =
    hySpread == null ? null :
    hySpread < 3.5  ? ` HY credit spreads are tight at ${hySpread.toFixed(1)}% — markets pricing low default risk.` :
    hySpread < 6    ? ` HY credit spreads at ${hySpread.toFixed(1)}% — contained but worth watching.` :
                      ` HY credit spreads are wide at ${hySpread.toFixed(1)}% — elevated distress risk.`;

  const leadStr =
    lei == null ? null :
    lei > 0.5   ? `LEI is positive at +${lei.toFixed(1)}%, consistent with expansion.` :
    lei > -0.3  ? `LEI is flat at ${lei.toFixed(1)}% — neither expanding nor contracting.` :
                  `LEI is negative at ${lei.toFixed(1)}% — leading indicators point to slowdown.`;

  const gDir = fwdKey?.startsWith("rg") ? "building" : "fading";
  const iDir = fwdKey?.endsWith("ri")   ? "rising"   : "easing";
  const fwdStr = fwdLabel && fwdConf != null
    ? `Forward signals (${fwdConf}% confidence) point toward ${fwdLabel} — growth momentum is ${gDir}, inflation pressure is ${iDir}.`
    : null;

  const debtStr = debtGdp != null
    ? `Total debt at ${debtGdp.toFixed(0)}% of GDP — ${debtGdp > 120 ? "structurally elevated, limiting policy flexibility" : debtGdp > 90 ? "high but manageable" : "within historical norms"}.`
    : null;

  const watches: string[] = [];
  if (sloos != null && sloos > 40) watches.push("Bank lending standards are tightening sharply");
  if (t10y3m != null && t10y3m < 0) watches.push(`3m/10y curve inverted at ${t10y3m.toFixed(2)}%`);
  if (inflExp != null && inflExp > 4.5) watches.push(`Consumer inflation expectations elevated at ${inflExp.toFixed(1)}%`);
  if (unrate != null && unrate > 5.5) watches.push(`Unemployment rising at ${unrate.toFixed(1)}%`);
  if (hySpread != null && hySpread > 6) watches.push("Credit spreads signaling stress");

  const row = (label: string, text: string | null) =>
    text ? `<p style="margin:0 0 6px;font-size:12px;line-height:1.6;color:#9ca3af;"><span style="color:#f1f5f9;font-weight:600;">${label} — </span>${text}</p>` : "";

  return `
    ${row("Growth", growthStr)}
    ${row("Inflation", inflStr + ppiStr)}
    ${yieldCurveStr ? row("Credit", yieldCurveStr + (creditStr ?? "")) : ""}
    ${leadStr ? row("Leading", leadStr) : ""}
    ${fwdStr ? row("Outlook", fwdStr) : ""}
    ${debtStr ? row("Debt", debtStr) : ""}
    ${watches.length > 0 ? `<p style="margin:8px 0 0;font-size:12px;color:#C9A227;"><span style="font-weight:600;">⚑ Watch: </span>${watches.join("; ")}.</p>` : ""}
  `.trim();
}

// ── Build HTML email ───────────────────────────────────────────────────────
function buildEmail(params: {
  macro: { name: string; current_value: number | null; status: string | null; unit: string }[];
  regime: { structural_key: string; market_key: string; forward_key: string | null; forward_confidence: number | null; period_date: string } | null;
  portfolio: PortfolioResult | null;
  marketSnapshot: MarketTick[];
  analysis: string | null;
  date: string;
}): { subject: string; html: string } {
  const { macro, regime, portfolio, marketSnapshot, analysis, date } = params;
  const get = (name: string) => { const i = macro.find(x => x.name === name); return i?.current_value != null ? Number(i.current_value) : null; };

  const gdp      = get("Real GDP Growth");
  const gdp3yAvg = get("GDP Growth (3Y Avg)");
  const cpi      = get("CPI (YoY)");
  const coreCpi  = get("Core CPI (YoY)");
  const ppi      = get("PPI (YoY)");
  const breakeven = get("10Y Breakeven Inflation");
  const t10y2y   = get("2yr/10yr Yield Spread");
  const t10y3m   = get("3mo/10yr Yield Spread");
  const hySpread = get("HY Credit Spread (OAS)");
  const lei      = get("Conference Board LEI");
  const inflExp  = get("Consumer Inflation Expectations");
  const sloos    = get("Sr Loan Officer Survey");
  const unrate   = get("Unemployment Rate");
  const debtGdp  = get("Total Debt / GDP");

  // Regime
  const regimeKey = regime?.structural_key ?? null;
  const regimeLabel = regimeKey ? (REGIME_LABELS[regimeKey] ?? regimeKey) : "Unknown";
  const regimeColor = regimeKey ? (REGIME_COLORS[regimeKey] ?? "#9ca3af") : "#9ca3af";
  const fwdLabel = regime?.forward_key ? (REGIME_LABELS[regime.forward_key] ?? regime.forward_key) : null;
  const fwdConf = regime?.forward_confidence ?? null;
  const marketKey = regime?.market_key ?? null;
  const marketLabel = marketKey ? (REGIME_LABELS[marketKey] ?? marketKey) : null;
  const divergence = regimeKey && marketKey && regimeKey !== marketKey;

  // Portfolio totals (totalValue/totalGain cover all non-cash holdings; dayChange from filtered rows)
  const totalValue = portfolio?.totalValue ?? 0;
  const totalGain  = portfolio?.totalGain ?? 0;
  const dayChange  = portfolio?.rows.reduce((s, r) => s + r.day_change, 0) ?? 0;
  const dayPct     = totalValue > 0 ? (dayChange / (totalValue - dayChange)) * 100 : 0;

  // Top movers (by absolute $ change, min $100 move to filter noise)
  const movers = portfolio
    ? [...portfolio.rows]
        .filter(r => Math.abs(r.day_change) >= 100)
        .sort((a, b) => Math.abs(b.day_change) - Math.abs(a.day_change))
        .slice(0, 8)
    : [];
  const gainers = movers.filter(r => r.day_change > 0).slice(0, 4);
  const losers  = movers.filter(r => r.day_change < 0).slice(0, 4);

  // Narrative prose
  const narrative = buildNarrative({
    gdp, gdp3yAvg, cpi, coreCpi, ppi, breakeven, t10y2y, t10y3m,
    hySpread, lei, sloos, inflExp, unrate, debtGdp,
    regimeLabel, fwdLabel, fwdConf, fwdKey: regime?.forward_key ?? null,
  });

  // Watches (for subject line + divergence flag only)
  const watches: string[] = [];
  if (divergence) watches.push(`Regime divergence: ${REGIME_LABELS[regimeKey!]} vs ${REGIME_LABELS[marketKey!]}`);

  const subject = `RatioBo Brief · ${regimeLabel} · Portfolio ${dayChange >= 0 ? "+" : ""}${fmt$(dayChange)} · ${date}`;

  const moverRow = (r: BriefRow) => `
    <tr>
      <td style="padding:4px 8px 4px 0;font-weight:600;color:#f1f5f9;">${r.symbol}</td>
      <td style="padding:4px 8px;color:#9ca3af;font-size:11px;">${r.name.length > 28 ? r.name.slice(0, 28) + "…" : r.name}</td>
      <td style="padding:4px 0 4px 8px;text-align:right;font-family:monospace;color:${gainColor(r.day_change)};">${r.day_change >= 0 ? "+" : ""}${fmt$(r.day_change)}</td>
      <td style="padding:4px 0 4px 8px;text-align:right;font-family:monospace;color:${gainColor(r.day_change)};font-size:11px;">${fmtPct(r.day_pct, 1)}</td>
    </tr>`;

  const html = `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#0f1117;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#e2e8f0;">
<table width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;padding:24px 16px;">
  <tr><td>

    <!-- Header -->
    <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:24px;">
      <tr>
        <td>
          <p style="margin:0;font-size:20px;font-weight:700;color:#f1f5f9;">RatioBo</p>
          <p style="margin:4px 0 0;font-size:12px;color:#6b7280;">Daily Macro Brief · ${date}</p>
        </td>
        <td style="text-align:right;vertical-align:top;">
          <span style="display:inline-block;padding:4px 12px;border-radius:999px;background:${regimeColor}22;border:1px solid ${regimeColor}44;color:${regimeColor};font-size:12px;font-weight:600;">${regimeLabel}</span>
        </td>
      </tr>
    </table>

    <!-- Macro Summary -->
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#1a1f2e;border-radius:8px;border:1px solid #2a3240;padding:0;margin-bottom:16px;">
      <tr><td style="padding:16px 20px;">
        <p style="margin:0 0 12px;font-size:11px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:#6b7280;">Macro Regime</p>

        ${fwdLabel && fwdLabel !== regimeLabel ? `
        <p style="margin:0 0 10px;font-size:12px;color:#9ca3af;">
          Forward signal → <strong style="color:#C9A227;">${fwdLabel}</strong>${fwdConf != null ? ` <span style="color:#6b7280;">(${fwdConf}% confidence)</span>` : ""}
        </p>` : ""}

        <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:12px;">
          <tr>
            ${gdp != null ? `<td style="padding:4px 12px 4px 0;">
              <p style="margin:0;font-size:10px;color:#6b7280;text-transform:uppercase;letter-spacing:0.06em;">Real GDP</p>
              <p style="margin:2px 0 0;font-size:16px;font-weight:700;font-family:monospace;color:${gainColor(gdp)};">${fmtNum(gdp, 1)}%</p>
            </td>` : ""}
            ${cpi != null ? `<td style="padding:4px 12px;">
              <p style="margin:0;font-size:10px;color:#6b7280;text-transform:uppercase;letter-spacing:0.06em;">CPI</p>
              <p style="margin:2px 0 0;font-size:16px;font-weight:700;font-family:monospace;color:${cpi > 3 ? "#ef4444" : cpi > 2 ? "#C9A227" : "#22c55e"};">${cpi.toFixed(1)}%</p>
            </td>` : ""}
            ${coreCpi != null ? `<td style="padding:4px 12px;">
              <p style="margin:0;font-size:10px;color:#6b7280;text-transform:uppercase;letter-spacing:0.06em;">Core CPI</p>
              <p style="margin:2px 0 0;font-size:16px;font-weight:700;font-family:monospace;color:${coreCpi > 3 ? "#ef4444" : coreCpi > 2 ? "#C9A227" : "#22c55e"};">${coreCpi.toFixed(1)}%</p>
            </td>` : ""}
            ${ppi != null ? `<td style="padding:4px 0;">
              <p style="margin:0;font-size:10px;color:#6b7280;text-transform:uppercase;letter-spacing:0.06em;">PPI</p>
              <p style="margin:2px 0 0;font-size:16px;font-weight:700;font-family:monospace;color:${ppi > 3 ? "#ef4444" : ppi > 0 ? "#C9A227" : "#22c55e"};">${ppi >= 0 ? "+" : ""}${ppi.toFixed(1)}%</p>
            </td>` : ""}
          </tr>
        </table>

        <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:12px;">
          <tr>
            ${t10y2y != null ? `<td style="padding:4px 12px 4px 0;">
              <p style="margin:0;font-size:10px;color:#6b7280;text-transform:uppercase;letter-spacing:0.06em;">2/10 Curve</p>
              <p style="margin:2px 0 0;font-size:14px;font-weight:600;font-family:monospace;color:${t10y2y < 0 ? "#ef4444" : t10y2y < 0.5 ? "#C9A227" : "#22c55e"};">${fmtNum(t10y2y, 2)}%</p>
            </td>` : ""}
            ${hySpread != null ? `<td style="padding:4px 12px;">
              <p style="margin:0;font-size:10px;color:#6b7280;text-transform:uppercase;letter-spacing:0.06em;">HY Spread</p>
              <p style="margin:2px 0 0;font-size:14px;font-weight:600;font-family:monospace;color:${hySpread > 6 ? "#ef4444" : hySpread > 4 ? "#C9A227" : "#22c55e"};">${hySpread.toFixed(1)}%</p>
            </td>` : ""}
            ${lei != null ? `<td style="padding:4px 12px;">
              <p style="margin:0;font-size:10px;color:#6b7280;text-transform:uppercase;letter-spacing:0.06em;">LEI</p>
              <p style="margin:2px 0 0;font-size:14px;font-weight:600;font-family:monospace;color:${gainColor(lei)};">${fmtNum(lei, 1)}%</p>
            </td>` : ""}
            ${breakeven != null ? `<td style="padding:4px 0;">
              <p style="margin:0;font-size:10px;color:#6b7280;text-transform:uppercase;letter-spacing:0.06em;">10Y BE</p>
              <p style="margin:2px 0 0;font-size:14px;font-weight:600;font-family:monospace;color:#9ca3af;">${breakeven.toFixed(2)}%</p>
            </td>` : ""}
          </tr>
        </table>

        ${watches.length > 0 ? `
        <div style="border-top:1px solid #2a3240;padding-top:10px;margin-top:2px;">
          <p style="margin:0;font-size:11px;color:#C9A227;">⚑ ${watches.join(" · ")}</p>
        </div>` : ""}
      </td></tr>
    </table>

    <!-- Macro Narrative -->
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#1a1f2e;border-radius:8px;border:1px solid #2a3240;padding:0;margin-bottom:16px;">
      <tr><td style="padding:16px 20px;">
        <p style="margin:0 0 12px;font-size:11px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:#6b7280;">Daily Macro Summary</p>
        ${narrative}
      </td></tr>
    </table>

    <!-- Market Snapshot -->
    ${marketSnapshot.length > 0 ? `
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#1a1f2e;border-radius:8px;border:1px solid #2a3240;padding:0;margin-bottom:16px;">
      <tr><td style="padding:16px 20px;">
        <p style="margin:0 0 12px;font-size:11px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:#6b7280;">Yesterday's Market</p>
        <table width="100%" cellpadding="0" cellspacing="0">
          ${marketSnapshot.map(m => `
          <tr>
            <td style="padding:3px 0;font-size:12px;color:#9ca3af;">${m.name}</td>
            <td style="padding:3px 0;text-align:right;font-family:monospace;font-size:12px;font-weight:600;color:${m.changePct >= 0 ? "#22c55e" : "#ef4444"};">${m.changePct >= 0 ? "+" : ""}${m.changePct.toFixed(1)}%</td>
            <td style="padding:3px 0 3px 16px;text-align:right;font-family:monospace;font-size:11px;color:#6b7280;">${m.price.toFixed(m.name === "VIX" ? 1 : 2)}</td>
          </tr>`).join("")}
        </table>
      </td></tr>
    </table>` : ""}

    <!-- Regime vs. Market Analysis -->
    ${analysis ? `
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#1a1f2e;border-radius:8px;border:1px solid ${divergence ? "#C9A22744" : "#2a3240"};padding:0;margin-bottom:16px;">
      <tr><td style="padding:16px 20px;">
        <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:12px;">
          <tr>
            <td><p style="margin:0;font-size:11px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:#6b7280;">Regime vs. Market</p></td>
            <td style="text-align:right;vertical-align:middle;">
              <span style="font-size:10px;font-weight:600;color:${divergence ? "#C9A227" : "#22c55e"};">
                ${divergence ? `⚑ Divergence · ${regimeLabel} vs ${marketLabel}` : `✓ Aligned · ${regimeLabel}`}
              </span>
            </td>
          </tr>
        </table>
        ${analysis.split(/\n\n+/).map(p => `<p style="margin:0 0 10px;font-size:12px;line-height:1.7;color:#9ca3af;">${p.trim()}</p>`).join("")}
        <p style="margin:8px 0 0;font-size:10px;color:#374151;">Analysis by Claude · claude-haiku-4-5</p>
      </td></tr>
    </table>` : ""}

    <!-- Portfolio -->
    ${portfolio ? `
    <table width="100%" cellpadding="0" cellspacing="0" style="background:#1a1f2e;border-radius:8px;border:1px solid #2a3240;margin-bottom:16px;">
      <tr><td style="padding:16px 20px;">
        <p style="margin:0 0 12px;font-size:11px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:#6b7280;">Portfolio · ${portfolio.yesterday}</p>

        <table width="100%" cellpadding="0" cellspacing="0" style="margin-bottom:14px;">
          <tr>
            <td style="padding-right:20px;">
              <p style="margin:0;font-size:10px;color:#6b7280;text-transform:uppercase;letter-spacing:0.06em;">Total Value</p>
              <p style="margin:2px 0 0;font-size:20px;font-weight:700;color:#f1f5f9;">${fmt$(totalValue)}</p>
            </td>
            <td style="padding-right:20px;">
              <p style="margin:0;font-size:10px;color:#6b7280;text-transform:uppercase;letter-spacing:0.06em;">Day P&amp;L</p>
              <p style="margin:2px 0 0;font-size:20px;font-weight:700;color:${gainColor(dayChange)};">${dayChange >= 0 ? "+" : ""}${fmt$(dayChange)}</p>
              <p style="margin:2px 0 0;font-size:11px;font-family:monospace;color:${gainColor(dayChange)};">${fmtPct(dayPct, 2)}</p>
            </td>
            <td>
              <p style="margin:0;font-size:10px;color:#6b7280;text-transform:uppercase;letter-spacing:0.06em;">Unrealized G/L</p>
              <p style="margin:2px 0 0;font-size:20px;font-weight:700;color:${gainColor(totalGain)};">${totalGain >= 0 ? "+" : ""}${fmt$(totalGain)}</p>
            </td>
          </tr>
        </table>

        ${movers.length > 0 ? `
        <div style="border-top:1px solid #2a3240;padding-top:12px;">
          <p style="margin:0 0 8px;font-size:11px;color:#6b7280;text-transform:uppercase;letter-spacing:0.06em;">Top Movers</p>
          <table width="100%" cellpadding="0" cellspacing="0">
            ${gainers.map(moverRow).join("")}
            ${gainers.length > 0 && losers.length > 0 ? `<tr><td colspan="4" style="height:4px;"></td></tr>` : ""}
            ${losers.map(moverRow).join("")}
          </table>
        </div>` : ""}
      </td></tr>
    </table>` : ""}

    <!-- Footer -->
    <p style="margin:16px 0 0;font-size:10px;color:#374151;text-align:center;">
      RatioBo · Macro data refreshed 6am UTC · Portfolio as of prior close ·
      <a href="https://www.ratiobo.com/macro" style="color:#4b5563;text-decoration:none;">View dashboard →</a>
    </p>

  </td></tr>
</table>
</body>
</html>`;

  return { subject, html };
}

// ── Main handler ───────────────────────────────────────────────────────────
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });

  try {
    if (!TO_EMAIL || !FROM_EMAIL) {
      throw new Error("BRIEF_TO_EMAIL and BRIEF_FROM_EMAIL secrets must be set");
    }
    const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
    const date = new Date().toLocaleDateString("en-US", { weekday: "short", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });

    const [macro, regime, portfolio, marketSnapshot] = await Promise.all([
      getMacro(sb),
      getRegime(sb),
      getPortfolio(sb),
      getMarketSnapshot(),
    ]);

    const get = (name: string) => {
      const i = macro.find(x => x.name === name);
      return i?.current_value != null ? Number(i.current_value) : null;
    };
    const analysis = await generateRegimeAnalysis({
      regimeLabel: regime?.structural_key ? (REGIME_LABELS[regime.structural_key] ?? regime.structural_key) : "Unknown",
      marketLabel: regime?.market_key ? (REGIME_LABELS[regime.market_key] ?? regime.market_key) : null,
      fwdLabel: regime?.forward_key ? (REGIME_LABELS[regime.forward_key] ?? regime.forward_key) : null,
      fwdConf: regime?.forward_confidence ?? null,
      divergence: !!(regime?.structural_key && regime?.market_key && regime.structural_key !== regime.market_key),
      gdp: get("Real GDP Growth"),
      cpi: get("CPI (YoY)"),
      ppi: get("PPI (YoY)"),
      t10y2y: get("2yr/10yr Yield Spread"),
      marketSnapshot,
    });

    // Persist analysis to DB so the dashboard can read it without re-calling Claude
    if (analysis) {
      const today = new Date().toISOString().slice(0, 10);
      const regimeKey = regime?.structural_key ?? null;
      const marketKey = regime?.market_key ?? null;
      await sb.from("dalio_regime_analysis").upsert({
        analysis_date: today,
        analysis,
        alignment: (regimeKey && marketKey && regimeKey !== marketKey) ? "divergent" : "aligned",
        structural_regime: regimeKey ? (REGIME_LABELS[regimeKey] ?? regimeKey) : null,
        market_regime: marketKey ? (REGIME_LABELS[marketKey] ?? marketKey) : null,
        market_snapshot: marketSnapshot,
        generated_at: new Date().toISOString(),
      }, { onConflict: "analysis_date" });
    }

    const { subject, html } = buildEmail({ macro, regime, portfolio, marketSnapshot, analysis, date });

    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { "Authorization": `Bearer ${RESEND_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: FROM_EMAIL, to: TO_EMAIL, subject, html }),
    });

    if (!res.ok) {
      const err = await res.text();
      throw new Error(`Resend error ${res.status}: ${err}`);
    }

    const result = await res.json();
    return new Response(JSON.stringify({ ok: true, id: result.id, subject }), {
      headers: { ...CORS, "Content-Type": "application/json" },
    });

  } catch (e) {
    console.error("[daily-brief]", e);
    return new Response(JSON.stringify({ error: String(e) }), {
      status: 500, headers: { ...CORS, "Content-Type": "application/json" },
    });
  }
});
