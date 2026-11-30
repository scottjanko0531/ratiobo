"use client";
import { useEffect, useState, useCallback, useMemo } from "react";
import {
  ResponsiveContainer, Cell, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip,
  LineChart, Line, Legend,
} from "recharts";
import Shell from "../../components/Shell";
import { supabase } from "../../lib/supabase";
import { SIMULATOR_KEYS, resolveSimulatorKey, REGIME_META, ILLIQUID_KEYS, EQUITY_KEYS, computeAllocationDeltas } from "../../lib/simulatorKeys";
import { capexMultipliersBySymbol, mergeExposureMultipliers, resolveCapexOverlayStatus, CAPEX_REGIME_META } from "../../lib/capexOverlay";
import { marketOverlayMultipliersBySymbol, combineAllOverlays, applyOverlayToTargets, shouldProposeRebalance } from "../../lib/marketOverlayPortfolio";
import { computeBondLensSectorTargets, classifyBondSleeve, DEFAULT_ELIGIBLE_INSTRUMENTS } from "../../lib/bondLensPortfolio";
import { TIER_META } from "../../lib/marketConditionsMeta";
import HoldingDetailDrawer from "../../components/HoldingDetailDrawer";
import StageInfoIcon from "../../components/StageInfoIcon";

const usd = (v) => {
  if (v == null || isNaN(Number(v))) return "—";
  return Number(v).toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

const fmtPct = (v, digits = 2) => {
  if (v == null || isNaN(Number(v))) return "—";
  const n = Number(v);
  return `${n > 0 ? "+" : ""}${n.toFixed(digits)}%`;
};

// Same compact $ formatting Portfolio Actions already uses for its own trade
// labels ("Add $X"/"Sell $X" at lines ~1552/1555/1574/1594 below) -- centralized
// here as a named helper (it was inlined three times already) rather than
// reinvented for Bond Lens's own action list.
const fmtTradeAmt = (v) => {
  const abs = Math.abs(Number(v) || 0);
  return abs < 1000 ? `$${abs.toFixed(0)}` : `$${(abs / 1000).toFixed(1)}k`;
};

const gainCls = (v) =>
  v == null ? "text-paper-dim" : Number(v) > 0 ? "text-gain" : Number(v) < 0 ? "text-loss" : "text-paper-dim";

// Regime Tilt Recalibration Phase 3 §5.3 — "base" renders nothing (the
// common case); only a non-base variant gets called out.
const VARIANT_LABELS = { high: "high-inflation", high_accel: "high-inflation, accelerating", high_decel: "high-inflation, decelerating" };

// Mirrors supabase/functions/_shared/shadowLanes.ts's blendSectorTargets
// exactly (a Deno module can't be imported into this bundle) — Regime
// Tilt Recalibration Phase 2 §4.2 / Shadow Targets Log §4.2.
function blendSectorTargets(structRows, nearRows, lambda) {
  if (!nearRows || lambda <= 0) return { ...structRows };
  const symbols = new Set([...Object.keys(structRows), ...Object.keys(nearRows)]);
  const blended = {};
  for (const sym of symbols) {
    const s = structRows[sym] ?? 0;
    const n = nearRows[sym] ?? 0;
    blended[sym] = s + lambda * (n - s);
  }
  return blended;
}

function MonthlyGainTooltip({ active, payload }) {
  if (!active || !payload?.length) return null;
  const entry = payload[0]?.payload;
  if (entry?.gain == null) return null;
  const color = entry.gain >= 0 ? "#3FB984" : "#E0635C";
  return (
    <div className="bg-[#1B212B] border border-[#2A3240] rounded-lg px-3 py-2 text-xs shadow-lg space-y-1">
      <div className="text-[#A8ADB8] mb-0.5">{entry.label}</div>
      <div className="flex items-center justify-between gap-4">
        <span className="text-[#A8ADB8]">Gain/Loss</span>
        <span className="font-medium" style={{ color }}>{entry.gain > 0 ? "+" : ""}{usd(entry.gain)}</span>
      </div>
      <div className="flex items-center justify-between gap-4">
        <span className="text-[#A8ADB8]">Value</span>
        <span className="text-[#F6F4EE] font-medium">{usd(entry.value)}</span>
      </div>
      <div className="flex items-center justify-between gap-4">
        <span className="text-[#A8ADB8]">Cost Basis</span>
        <span className="text-[#F6F4EE] font-medium">{usd(entry.costBasis)}</span>
      </div>
    </div>
  );
}

// Turns a computeBondLensSectorTargets `result` (sectorTargets, proposedNewHoldings,
// inScope) into a readable Sell/Buy action list, one bucket at a time. Pure
// function of `result` -- used both by BondLensSleeveDetail (to render the list)
// and, at the top of the component below, to derive exactly which symbols get the
// "BL" badge in Portfolio Actions (same pairs, same definition of "changed").
//
// Pairing: within each bucket, sort real sells/substitute-or-real buys each by
// size descending, then walk both lists taking min(remaining sell, remaining buy)
// per step. A bucket with one seller and one buyer (the common case) pairs in a
// single line; sizes that don't match exactly just produce a few more lines --
// not a perfect matching algorithm, just a readable one, per spec. Since each
// bucket's own total weight is fixed (v3; see computeBondLensSectorTargets's own
// comment), sum(sells) ≈ sum(buys) within a bucket, so nothing is left over
// beyond floating-point dust.
function buildBondLensActions(result) {
  if (!result) return [];
  const inScope = result.inScope ?? [];
  const sectorTargets = result.sectorTargets ?? {};
  const proposedNewHoldings = result.proposedNewHoldings ?? [];
  const substituteBuckets = new Set(proposedNewHoldings.map((p) => p.key));

  const byBucket = {};
  for (const e of inScope) (byBucket[e.key] ??= []).push(e);

  const EPS = 1; // dollars -- ignore floating-point dust, not a real action
  const pairs = [];

  for (const [bucketKey, entries] of Object.entries(byBucket)) {
    const bucketTotal = entries.reduce((s, e) => s + Number(e.holding.current_value ?? 0), 0);
    const sells = [], buys = [];
    for (const e of entries) {
      const cur = Number(e.holding.current_value ?? 0);
      const pct = sectorTargets[e.holding.symbol];
      const target = pct != null && bucketTotal > 0 ? (pct / 100) * bucketTotal : cur;
      const delta = target - cur;
      if (delta <= -EPS) sells.push({ symbol: e.holding.symbol, amount: -delta });
      else if (delta >= EPS) buys.push({ symbol: e.holding.symbol, amount: delta, substitute: false });
    }
    for (const p of proposedNewHoldings) {
      if (p.key !== bucketKey) continue;
      const amt = Number(p.targetVal ?? 0);
      if (amt >= EPS) buys.push({ symbol: p.symbol, amount: amt, substitute: true });
    }
    if (sells.length === 0 && buys.length === 0) continue;

    sells.sort((a, b) => b.amount - a.amount);
    buys.sort((a, b) => b.amount - a.amount);
    const sRemain = sells.map((s) => s.amount);
    const bRemain = buys.map((b) => b.amount);
    const isSubstituteBucket = substituteBuckets.has(bucketKey);
    let si = 0, bi = 0;
    while (si < sells.length && bi < buys.length) {
      const amt = Math.min(sRemain[si], bRemain[bi]);
      pairs.push({ bucketKey, isSubstituteBucket, sellSymbol: sells[si].symbol, buySymbol: buys[bi].symbol, buySubstitute: buys[bi].substitute, amount: amt });
      sRemain[si] -= amt; bRemain[bi] -= amt;
      if (sRemain[si] <= EPS) si++;
      if (bRemain[bi] <= EPS) bi++;
    }
    while (si < sells.length) { pairs.push({ bucketKey, isSubstituteBucket, sellSymbol: sells[si].symbol, buySymbol: null, amount: sRemain[si] }); si++; }
    while (bi < buys.length) { pairs.push({ bucketKey, isSubstituteBucket, sellSymbol: null, buySymbol: buys[bi].symbol, buySubstitute: buys[bi].substitute, amount: bRemain[bi] }); bi++; }
  }

  return pairs;
}

// Bond Lens (Phase D, lib/bondLensPortfolio.js) sleeve-stats/excluded-holdings/
// gap-notes rendering, shared between the always-on Bond Lens card and the
// preview-before-enable confirmation modal (§6.6) -- both show the exact same
// computeBondLensSectorTargets output, just computed against a different source
// for `use_bond_lens_overlay` (the portfolio's saved flag vs. the pending form
// value), so the rendering itself has one definition instead of two.
function BondLensSleeveDetail({ result, signalRow }) {
  // EDV (zero-coupon strips, ~23.9y effective duration -- a bond_instrument_meta
  // reference row, deliberately excluded from DEFAULT_ELIGIBLE_INSTRUMENTS) only
  // ever appears here via an explicit bond_lens_portfolio_settings.eligible_instruments
  // override (no settings editor yet, but the data layer already honors one if set
  // directly) -- as an existing held position (sectorTargets) or a proposed
  // substitute (proposedNewHoldings). Its duration risk is easy to underestimate
  // next to the more familiar TLT, so it gets its own explicit warning, distinct
  // from the stale/gap-note warnings above.
  const edvPresent = Number(result.sectorTargets?.EDV ?? 0) > 0
    || (result.proposedNewHoldings ?? []).some((p) => p.symbol === "EDV" && Number(p.targetVal) > 0);

  const bondLensActionPairs = buildBondLensActions(result);
  const hasBondLensAction = bondLensActionPairs.length > 0;

  return (
    <>
      {edvPresent && (
        <p className="text-xs text-loss font-medium mb-3 px-2.5 py-1.5 rounded-lg border border-loss/40 bg-loss/10">
          EDV — Zero-coupon strips: roughly 1.6× TLT's rate sensitivity.
        </p>
      )}

      {result.sleeveBefore.weight <= 0 ? (
        <p className="text-xs text-paper-dim italic mb-3">
          {result.excluded.length > 0
            ? "No in-scope bond holdings — all bond-like holdings in this portfolio are excluded (see below)."
            : "No bond holdings in scope for this portfolio."}
        </p>
      ) : (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-[11px] mb-3">
            <div>
              <p className="text-[10px] text-paper-dim">Instrument pref <span className="text-paper-dim/50">(display-only)</span></p>
              <p className="text-paper font-medium">{signalRow?.instrument_pref ?? "—"}</p>
            </div>
            <div>
              <p className="text-[10px] text-paper-dim">Maturity pref <span className="text-paper-dim/50">(display-only)</span></p>
              <p className="text-paper font-medium">{signalRow?.maturity_pref ?? "—"}</p>
            </div>
            <div>
              <p className="text-[10px] text-paper-dim">Hedge reliable</p>
              <p className={signalRow?.hedge_reliable === true ? "text-gain font-medium" : signalRow?.hedge_reliable === false ? "text-loss font-medium" : "text-paper-dim font-medium"}>
                {signalRow?.hedge_reliable === true ? "Yes" : signalRow?.hedge_reliable === false ? "No" : "Unknown"}
              </p>
            </div>
            <div>
              <p className="text-[10px] text-paper-dim">Curve regime</p>
              <p className="text-paper font-medium">{signalRow?.curve_regime ?? "—"}</p>
            </div>
          </div>

          <div className="border border-ink-line rounded-lg overflow-hidden text-[11px] mb-3">
            <div className="grid grid-cols-[1fr_auto_auto] gap-x-3 px-3 py-1.5 bg-ink-soft/50 border-b border-ink-line text-[10px] text-paper-dim">
              <span>Sleeve</span>
              <span className="text-right">Before</span>
              <span className="text-right">After</span>
            </div>
            {[
              { label: "Weight", before: usd(result.sleeveBefore.weight), after: usd(result.sleeveAfter.weight) },
              {
                label: "Weighted duration",
                before: result.sleeveBefore.weightedDuration != null ? `${result.sleeveBefore.weightedDuration.toFixed(2)}y` : "—",
                after: result.sleeveAfter.weightedDuration != null ? `${result.sleeveAfter.weightedDuration.toFixed(2)}y` : "—",
              },
              ...["nominal", "tips", "bills", "credit"].map((m) => ({
                label: `Mix — ${m}`,
                before: result.sleeveBefore.weight > 0 ? `${((result.sleeveBefore.mix[m] / result.sleeveBefore.weight) * 100).toFixed(0)}%` : "—",
                after: result.sleeveAfter.weight > 0 ? `${((result.sleeveAfter.mix[m] / result.sleeveAfter.weight) * 100).toFixed(0)}%` : "—",
              })),
            ].map((row) => (
              <div key={row.label} className="grid grid-cols-[1fr_auto_auto] gap-x-3 px-3 py-1.5 border-b border-ink-line/50 last:border-0">
                <span className="text-paper-dim">{row.label}</span>
                <span className="num text-right text-paper-dim">{row.before}</span>
                <span className="num text-right text-paper font-medium">{row.after}</span>
              </div>
            ))}
          </div>
        </>
      )}

      {hasBondLensAction ? (
        <div className="mb-3">
          <p className="text-[10px] text-paper-dim mb-1">Action</p>
          <p className="text-[11px] text-paper-dim mb-1.5">
            duration {result.sleeveBefore.weightedDuration != null ? `${result.sleeveBefore.weightedDuration.toFixed(1)}y` : "—"}
            {" → "}
            {result.sleeveAfter.weightedDuration != null ? `${result.sleeveAfter.weightedDuration.toFixed(1)}y` : "—"}
          </p>
          <ul className="space-y-1">
            {bondLensActionPairs.map((p, i) => (
              <li key={i} className="text-[11px]">
                {p.sellSymbol && (
                  <span className="text-loss font-medium">Sell {p.sellSymbol} {fmtTradeAmt(p.amount)}</span>
                )}
                {p.sellSymbol && p.buySymbol && <span className="text-paper-dim"> → </span>}
                {p.buySymbol && (
                  <span className="text-gain font-medium">
                    Buy {p.buySymbol} {fmtTradeAmt(p.amount)}
                    {p.buySubstitute && <span className="text-paper-dim font-normal"> (not currently held)</span>}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p className="text-xs text-paper-dim italic mb-3">
          {result.gapNotes?.[0] && /already at the (long|short) end/.test(result.gapNotes[0])
            ? result.gapNotes[0]
            : "No action needed — already at target."}
        </p>
      )}

      {result.excluded.length > 0 && (
        <div className="mb-3">
          <p className="text-[10px] text-paper-dim mb-1">Excluded holdings</p>
          <ul className="space-y-0.5">
            {result.excluded.map((e) => (
              <li key={e.holding.id} className="text-[11px] text-paper-dim">
                <span className="text-paper">{e.holding.symbol}</span> — {e.reason}
              </li>
            ))}
          </ul>
        </div>
      )}

      {hasBondLensAction && !result.targetReachable && result.gapNotes.length > 0 && (
        <div className="mb-3">
          <p className="text-[10px] text-brass-soft mb-1">Target not fully reachable</p>
          <ul className="space-y-0.5">
            {result.gapNotes.map((note, i) => (
              <li key={i} className="text-[11px] text-brass-soft/90">{note}</li>
            ))}
          </ul>
        </div>
      )}

      {signalRow?.explanation?.text && (
        <p className="text-[10px] text-paper-dim/60 leading-relaxed">{signalRow.explanation.text}</p>
      )}
    </>
  );
}

export default function PortfoliosPage() {
  const [portfolios, setPortfolios]           = useState([]);
  const [phMap, setPhMap]                     = useState({}); // portfolio_id -> [holding_id]
  const [holdings, setHoldings]               = useState([]);
  const [accountMap, setAccountMap]           = useState({});
  const [snapMap, setSnapMap]                 = useState({});
  const [snapPriceMap, setSnapPriceMap]       = useState({}); // holding_id -> start-of-day price
  const [periodSnaps, setPeriodSnaps]         = useState({ month: {}, qtr: {}, year: {} });
  const [allTransactions, setAllTransactions] = useState([]);
  const [assetTypes, setAssetTypes]           = useState([]);
  const [txnTypes, setTxnTypes]               = useState([]);
  const [busy, setBusy]                       = useState(true);
  const [analysisMap, setAnalysisMap]         = useState({}); // portfolio_id -> latest analysis row
  const [analysisRunningId, setAnalysisRunningId] = useState(null);
  const [bondInstrumentMetaByHoldingId, setBondInstrumentMetaByHoldingId] = useState({}); // holding_id -> bond_instrument_meta row
  const [bondInstrumentMetaBySymbol, setBondInstrumentMetaBySymbol]       = useState({}); // symbol -> bond_instrument_meta row (held + reference-only substitutes, §6.3)
  const [latestBondLensSignal, setLatestBondLensSignal]                   = useState(null); // global, computed once (bond_lens_signal)
  const [latestBondSignalFlags, setLatestBondSignalFlags]                 = useState(null); // global, computed once (bond_signals.flags)
  const [bondLensPreview, setBondLensPreview]                             = useState(null); // computeBondLensSectorTargets result awaiting Confirm/Cancel (§6.6)
  const [bondLensInfoOpen, setBondLensInfoOpen]                           = useState(false); // honest-framing tooltip toggle

  // Bond Lens settings editor (Phase D, Step 3, §8) -- a separate little form/save
  // action from the main portfolio edit form below, since it writes a different
  // table (bond_lens_portfolio_settings) on its own upsert, not the portfolios
  // update. min_trade_threshold is edited here as a PERCENTAGE (e.g. "0.5" meaning
  // 0.5%, stored as the fraction 0.005) rather than the raw fraction -- matches
  // this form's own existing convention of percentage-style numbers (Rebalance
  // Band is entered as "5" meaning 5 points, not 0.05), which is less surprising
  // here than switching to a bare-fraction field just for this one setting.
  const [blSettingsExpanded, setBlSettingsExpanded] = useState(false);
  const [blForm, setBlForm] = useState({
    benchmark_duration: "", include_credit: false, eligible_nb: [], eligible_tip: [], min_trade_threshold_pct: "0.5",
  });
  const [blSettingsBusy, setBlSettingsBusy]   = useState(false);
  const [blSettingsError, setBlSettingsError] = useState("");
  const [blSettingsSaved, setBlSettingsSaved] = useState(false); // brief "Saved" confirmation after a successful upsert

  const [detailHolding, setDetailHolding]     = useState(null);

  const [viewingPortfolio, setViewingPortfolio] = useState(null);
  const [expandedBuckets, setExpandedBuckets]   = useState(new Set()); // empty = all collapsed
  const [editingPortfolio, setEditingPortfolio] = useState(null); // "new" | portfolio obj
  const [form, setForm]     = useState({ portfolio_name: "", description: "", strategy_detail: "", target_allocations: {}, rebalance_band_pct: 5, strategy_framework: "", use_market_overlay: false, use_capex_overlay: false, use_bond_lens_overlay: false });
  const [formBusy, setFormBusy] = useState(false);
  const [formError, setFormError] = useState("");

  // ── Data load ────────────────────────────────────────────────────────────────
  async function load() {
    setBusy(true);
    const now   = new Date();
    const today = now.toISOString().slice(0, 10);
    const ds    = (d) => d.toISOString().slice(0, 10);
    const sub   = (d, n) => { const r = new Date(d); r.setDate(r.getDate() - n); return r; };
    const monthSnap = ds(sub(new Date(now.getFullYear(), now.getMonth(), 1), 1));
    const qtrSnap   = ds(sub(new Date(now.getFullYear(), Math.floor(now.getMonth() / 3) * 3, 1), 1));
    const yearSnap  = `${now.getFullYear() - 1}-12-31`;
    const toMap     = (rows) => { const m = {}; for (const r of rows ?? []) m[r.holding_id] = Number(r.market_value ?? 0); return m; };

    const [
      { data: pfData },
      { data: phData },
      { data: hvData },
      { data: acData },
      { data: snaps },
      { data: txns },
      { data: mo },
      { data: qtr },
      { data: yr },
      { data: atData },
      { data: ttData },
      { data: bimData },
      { data: blsData },
      { data: bsData },
    ] = await Promise.all([
      supabase.from("portfolios").select("*").order("portfolio_name"),
      supabase.from("portfolio_holdings").select("portfolio_id, holding_id"),
      supabase.from("holdings_valued").select("*"),
      supabase.from("accounts").select("id, name"),
      supabase.from("portfolio_snapshots").select("holding_id, market_value, price").eq("snapshot_date", today),
      supabase.from("transactions").select("holding_id, txn_type, txn_date, amount, is_reinvested"),
      supabase.rpc("snapshot_at", { snap_date: monthSnap }),
      supabase.rpc("snapshot_at", { snap_date: qtrSnap }),
      supabase.rpc("snapshot_at", { snap_date: yearSnap }),
      supabase.from("asset_types").select("code, label").eq("is_active", true).order("sort_order"),
      supabase.from("transaction_types").select("code, label, affects_quantity").eq("is_active", true).order("sort_order"),
      // Bond Lens (Phase D, lib/bondLensPortfolio.js): bond_instrument_meta is a small
      // (31-row) global reference table, fetched once here same as asset_types/
      // transaction_types above rather than per-portfolio. bond_lens_signal's latest
      // row is likewise global and "computed once" (spec §1) -- fetched here instead
      // of per-viewingPortfolio-open (unlike latestMarketScore below) so it's a single
      // shared query across every portfolio view in this session.
      supabase.from("bond_instrument_meta").select("*"),
      supabase.from("bond_lens_signal").select("*").order("as_of_date", { ascending: false }).limit(1),
      // bond_signals.flags.term_premium_degraded is already computed server-side
      // whenever ACM term premium was more than 10 BUSINESS days old at compute
      // time (falls back to THREEFYTP10) -- the ACM-specific staleness check, on
      // top of (not a replacement for) the generic >10-CALENDAR-day signal-stale
      // check against bond_lens_signal.as_of_date above.
      supabase.from("bond_signals").select("as_of_date, flags").order("as_of_date", { ascending: false }).limit(1),
    ]);

    setPortfolios(pfData ?? []);

    const pm = {};
    for (const ph of phData ?? []) {
      if (!pm[ph.portfolio_id]) pm[ph.portfolio_id] = [];
      pm[ph.portfolio_id].push(ph.holding_id);
    }
    setPhMap(pm);
    setHoldings(hvData ?? []);

    const am = {};
    for (const a of acData ?? []) am[a.id] = a.name;
    setAccountMap(am);

    const sm = {}, sp = {};
    for (const s of snaps ?? []) {
      sm[s.holding_id] = Number(s.market_value ?? 0);
      if (s.price != null) sp[s.holding_id] = Number(s.price);
    }
    setSnapMap(sm);
    setSnapPriceMap(sp);

    setPeriodSnaps({ month: toMap(mo), qtr: toMap(qtr), year: toMap(yr) });
    setAllTransactions(txns ?? []);
    setAssetTypes(atData ?? []);
    setTxnTypes(ttData ?? []);

    const bim = {};
    for (const r of bimData ?? []) bim[r.holding_id] = r;
    setBondInstrumentMetaByHoldingId(bim);

    // bondInstrumentMetaBySymbol (§6.3 eligible-instrument substitutes, lib/bondLensPortfolio.js):
    // the same bond_instrument_meta rows already fetched above as `bimData`, re-keyed by SYMBOL
    // instead of holding_id -- no second query needed since bimData is already a `select("*")`
    // over the whole (small, 31+-row) table. Held rows (holding_id set) resolve their symbol via
    // holdings_valued (hvData, already fetched above); reference-only substitute rows (holding_id
    // null, e.g. BIL/IEF) carry their own `symbol` column directly -- equivalent to the suggested
    // `coalesce(holdings.symbol, bond_instrument_meta.symbol)` join, done client-side against data
    // already in hand rather than as a separate query.
    const holdingSymbolById = {};
    for (const h of hvData ?? []) holdingSymbolById[h.id] = h.symbol;
    const bimBySymbol = {};
    for (const r of bimData ?? []) {
      const symbol = r.holding_id != null ? holdingSymbolById[r.holding_id] : r.symbol;
      if (symbol) bimBySymbol[symbol] = r;
    }
    setBondInstrumentMetaBySymbol(bimBySymbol);

    setLatestBondLensSignal(blsData?.[0] ?? null);
    setLatestBondSignalFlags(bsData?.[0]?.flags ?? null);

    setBusy(false);
    loadAnalyses();
  }

  // Latest analysis row per portfolio — ordered desc and reduced in JS since we only
  // need the newest row per portfolio_id, not a full history.
  async function loadAnalyses() {
    const { data } = await supabase
      .from("portfolio_daily_analysis")
      .select("*")
      .order("analysis_date", { ascending: false });
    const map = {};
    for (const row of data ?? []) {
      if (!map[row.portfolio_id]) map[row.portfolio_id] = row;
    }
    setAnalysisMap(map);
  }

  async function runPortfolioAnalysis(portfolioId) {
    setAnalysisRunningId(portfolioId);
    try {
      const res = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/analyze-portfolio-health`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ portfolio_id: portfolioId }),
      });
      const row = await res.json();
      if (res.ok && row?.id) {
        setAnalysisMap((prev) => ({ ...prev, [portfolioId]: row }));
      }
    } catch (_) { /* best-effort */ }
    setAnalysisRunningId(null);
  }

  useEffect(() => { load(); }, []);
  // Reset bucket expansion whenever a different portfolio is opened
  useEffect(() => { setExpandedBuckets(new Set()); }, [viewingPortfolio?.id]);

  const [regimeShifts, setRegimeShifts] = useState([]);
  useEffect(() => {
    if (!viewingPortfolio || viewingPortfolio.strategy_framework !== "regime_driven") { setRegimeShifts([]); return; }
    supabase
      .from("portfolio_regime_shifts")
      .select("*")
      .eq("portfolio_id", viewingPortfolio.id)
      .order("shifted_at", { ascending: false })
      .then(({ data }) => setRegimeShifts(data ?? []));
  }, [viewingPortfolio?.id, viewingPortfolio?.strategy_framework]);

  // VAMS-equivalent Bottom-Up resize overlay (same fetch pattern as
  // app/macro/page.jsx's QuadrantCard — duplicated per-page rather than
  // shared, matching this codebase's existing style): per-symbol risk-state
  // signal scales a portfolio's target allocations on top of its own bucket
  // targets. Fetched for both "resize_overlay" (KISS) and "regime_driven"
  // portfolios — asset_resize_rule_config/asset_resize_signals are global,
  // per-symbol tables, so any regime_driven portfolio holding a symbol that
  // already has a backtested rule (e.g. All Weather Alpha's VTI/GLD) picks
  // it up automatically; symbols with no rule just get multiplier 1 (no
  // effect), the same safe fallback used everywhere else this table is read.
  const [resizeSignals, setResizeSignals] = useState({});
  useEffect(() => {
    if (!viewingPortfolio || (viewingPortfolio.strategy_framework !== "resize_overlay" && viewingPortfolio.strategy_framework !== "regime_driven")) { setResizeSignals({}); return; }
    Promise.all([
      supabase.from("asset_resize_rule_config").select("symbol, rule_type, confidence_note"),
      supabase.from("asset_resize_signals").select("symbol, date, reduced, exposure_multiplier, indicator_value").order("date", { ascending: false }),
    ]).then(([{ data: configs }, { data: signals }]) => {
      const configBySymbol = new Map((configs ?? []).map((c) => [c.symbol, c]));
      const latestBySymbol = {};
      for (const s of signals ?? []) {
        if (latestBySymbol[s.symbol]) continue;
        latestBySymbol[s.symbol] = { ...s, ...configBySymbol.get(s.symbol) };
      }
      setResizeSignals(latestBySymbol);
    }).catch(() => setResizeSignals({}));
  }, [viewingPortfolio?.id, viewingPortfolio?.strategy_framework]);
  const resizeExposureMultipliers = useMemo(
    () => Object.fromEntries(Object.entries(resizeSignals).map(([sym, s]) => [sym, Number(s.exposure_multiplier)])),
    [resizeSignals]
  );

  // AI Capex Cycle overlay (see lib/capexOverlay.js, /ai-capex): a second, top-down
  // multiplier per symbol from capex_overlay_symbol_multipliers, merged multiplicatively
  // with the per-symbol resize overlay above. Downside-only (capped at 1). Fetched
  // whenever the portfolio's own framework already surfaces Portfolio Actions, OR it
  // has explicitly opted in via use_capex_overlay (a portfolio outside those two
  // frameworks that turns the flag on still gets the data fetched, even though there's
  // currently no Portfolio Actions block for it to feed).
  const [capexRows, setCapexRows] = useState([]);
  useEffect(() => {
    const framework = viewingPortfolio?.strategy_framework;
    const relevant = viewingPortfolio && (framework === "resize_overlay" || framework === "regime_driven" || viewingPortfolio.use_capex_overlay);
    if (!relevant) { setCapexRows([]); return; }
    supabase.from("capex_overlay_symbol_multipliers")
      .select("symbol, bucket, exposure_multiplier, regime_key, ccsi, shadow_mode, reading_date")
      .then(({ data }) => setCapexRows(data ?? []), () => setCapexRows([]));
  }, [viewingPortfolio?.id, viewingPortfolio?.strategy_framework, viewingPortfolio?.use_capex_overlay]);
  const capexOverlay = useMemo(() => capexMultipliersBySymbol(capexRows), [capexRows]);
  // Fix A (regime-portfolio-backtest spec, D-7, 2026-11-29): this used to ignore
  // capexOverlay.applied entirely and only check the portfolio's own
  // use_capex_overlay toggle -- meaning a portfolio that opted in got capex
  // applied regardless of capex_model_config.shadow_mode, contradicting both
  // shadow mode's own documented meaning ("computed and logged, never applied")
  // and /ai-capex's own status line, which DOES gate on shadow_mode. Gating
  // logic extracted to lib/capexOverlay.js's resolveCapexOverlayStatus so it's
  // unit-testable (this page can't be imported into vitest).
  const { applied: capexOverlayApplied, shadowBlocked: capexShadowBlocked } = resolveCapexOverlayStatus(viewingPortfolio?.use_capex_overlay, capexOverlay);
  const exposureMultipliers = useMemo(
    () => (capexOverlayApplied ? mergeExposureMultipliers(resizeExposureMultipliers, capexOverlay.bySymbol) : resizeExposureMultipliers),
    [resizeExposureMultipliers, capexOverlay, capexOverlayApplied]
  );

  // Regime-driven equity-sector tilt (e.g. "All Weather With Equity
  // Tilting"): a static per-regime weight table, not a live signal like the
  // resize overlay above — just looked up by whichever regime is currently
  // confirmed on the portfolio. Empty for any portfolio with no rows in
  // portfolio_sector_targets (the common case), so this is safe to always
  // query rather than gating on a specific portfolio name.
  const [sectorTargets, setSectorTargets] = useState({});
  const blendLambda = viewingPortfolio?.regime_blend?.lambda ?? 0;
  const blendNearKey = viewingPortfolio?.regime_blend?.near_key ?? null;
  // Regime Tilt Recalibration Phase 4 fix (2026-10-31): `variant` was
  // being overloaded to also mean "pre-D-5 vs D-5 table" -- D-5
  // revised fg_ri's own base row, so every lane reading "base" leaked
  // the new (XLP-included) table regardless of regime_phase4_sectors,
  // the same base-variant leak Phase 3's D-1 weights had before the
  // phase2 fix. `table_version` is a separate axis now: with the flag
  // off, this ALWAYS reads the frozen `v1` table (no variant concept,
  // exactly as before Phase 4 existed -- byte-identical to the
  // phase2/phase3 shadow lanes' own sector lookup). Only with the flag
  // on does it read `d5`, following the portfolio's own real computed
  // variant (regime_blend.variant, already stored regardless of the
  // flag per Phase 3).
  const sectorTableVersion = viewingPortfolio?.regime_phase4_sectors ? "d5" : "v1";
  const effectiveSectorVariant = viewingPortfolio?.regime_phase4_sectors
    ? (viewingPortfolio?.regime_blend?.variant ?? "base")
    : "base";
  useEffect(() => {
    if (!viewingPortfolio || viewingPortfolio.strategy_framework !== "regime_driven" || !viewingPortfolio.current_regime_key) {
      setSectorTargets({});
      return;
    }
    const structKey = viewingPortfolio.current_regime_key;
    const tableVersion = sectorTableVersion;
    const variant = effectiveSectorVariant;
    // §6.1's lookup: exact (regime_key, variant) first, else fall back
    // to (regime_key, "base") -- a regime/variant pair with no row of
    // its own (e.g. rg_fi, which never got Phase 4 sector tables)
    // reuses the base table rather than coming back empty. Always
    // scoped to a single table_version -- v1's "base" never falls back
    // into d5 or vice versa.
    const fetchFor = (regimeKey) =>
      supabase
        .from("portfolio_sector_targets")
        .select("symbol, target_pct_of_bucket, variant")
        .eq("portfolio_id", viewingPortfolio.id)
        .eq("bucket", "eq")
        .eq("regime_key", regimeKey)
        .eq("table_version", tableVersion)
        .in("variant", variant === "base" ? ["base"] : [variant, "base"])
        .then(({ data }) => {
          const rows = data ?? [];
          const exact = rows.filter((r) => r.variant === variant);
          const chosen = exact.length > 0 ? exact : rows.filter((r) => r.variant === "base");
          return Object.fromEntries(chosen.map((r) => [r.symbol, Number(r.target_pct_of_bucket)]));
        });

    // Regime Tilt Recalibration Phase 2 §4.2: Equity Tilting's sector
    // tilts follow the same lambda as the sleeve-level blend — a blend
    // of the structural and near-term sector tables, not just the
    // structural one. Missing symbols on either side default to 0.
    // Mirrors supabase/functions/_shared/shadowLanes.ts's
    // blendSectorTargets (a Deno module can't be imported into this
    // bundle) — tests/shadowLanes.test.ts checks the two stay in sync.
    if (blendLambda > 0 && blendNearKey && blendNearKey !== structKey) {
      Promise.all([fetchFor(structKey), fetchFor(blendNearKey)])
        .then(([structRows, nearRows]) => setSectorTargets(blendSectorTargets(structRows, nearRows, blendLambda)))
        .catch(() => setSectorTargets({}));
    } else {
      fetchFor(structKey).then(setSectorTargets).catch(() => setSectorTargets({}));
    }
  }, [viewingPortfolio?.id, viewingPortfolio?.strategy_framework, viewingPortfolio?.current_regime_key, blendLambda, blendNearKey, sectorTableVersion, effectiveSectorVariant]);

  // Regime Shadow Targets Log (docs/specs/regime-shadow-targets.md §5.3)
  // — read-only comparison panel, never writes anything. shadowSummary
  // comes from the regime_shadow_summary view (per-lane aggregates);
  // shadowHistory is the raw last-30-days rows, used both for each
  // lane's latest event/blocked_reason and the sparkline.
  const [shadowExpanded, setShadowExpanded] = useState(false);
  const [shadowSummary, setShadowSummary] = useState([]);
  const [shadowHistory, setShadowHistory] = useState([]);
  useEffect(() => {
    if (!viewingPortfolio || viewingPortfolio.strategy_framework !== "regime_driven") {
      setShadowSummary([]); setShadowHistory([]);
      return;
    }
    supabase.from("regime_shadow_summary").select("*").eq("portfolio_id", viewingPortfolio.id)
      .then(({ data }) => setShadowSummary(data ?? []))
      .catch(() => setShadowSummary([]));
    const since = new Date();
    since.setUTCDate(since.getUTCDate() - 30);
    supabase.from("regime_shadow_targets")
      .select("snapshot_date, lane, regime_key, near_key, lambda, variant, target_allocations, sector_targets, event, blocked_reason")
      .eq("portfolio_id", viewingPortfolio.id)
      .gte("snapshot_date", since.toISOString().slice(0, 10))
      .order("snapshot_date")
      .then(({ data }) => setShadowHistory(data ?? []))
      .catch(() => setShadowHistory([]));
  }, [viewingPortfolio?.id, viewingPortfolio?.strategy_framework]);

  const SHADOW_LANE_IDS = ["live", "legacy", "phase2", "phase3", "phase4"];
  const SHADOW_LANE_LABELS = { live: "Live", legacy: "Legacy (pre-Phase 2)", phase2: "Phase 2", phase3: "Phase 3", phase4: "Phase 4" };
  const SHADOW_LANE_COLORS = { live: "#A8ADB8", legacy: "#E0635C", phase2: "#3FB984", phase3: "#4C9FE0", phase4: "#C77DE0" };

  const shadowLatestByLane = useMemo(() => {
    const byLane = {};
    for (const row of shadowHistory) byLane[row.lane] = row; // ascending order -> last write per lane is the latest date
    return byLane;
  }, [shadowHistory]);
  const shadowSummaryByLane = useMemo(
    () => Object.fromEntries(shadowSummary.map((s) => [s.lane, s])),
    [shadowSummary],
  );
  // Phase 4 §6.1 fix: a dedicated sector-targets comparison, since
  // phase4 is now the only lane whose sector table can ever differ
  // from the others (legacy/phase2/phase3 are all pinned to the frozen
  // v1 table; live follows regime_phase4_sectors). Symbol columns are
  // the union across every lane's latest sector_targets, so a symbol
  // that's only in phase4's d5 table (e.g. XLP) still gets its own
  // column rather than silently not appearing.
  const shadowSectorSymbols = useMemo(() => {
    const syms = new Set();
    for (const lane of SHADOW_LANE_IDS) {
      for (const sym of Object.keys(shadowLatestByLane[lane]?.sector_targets || {})) syms.add(sym);
    }
    return [...syms].sort();
  }, [shadowLatestByLane]);
  const shadowSparkData = useMemo(() => {
    const dates = [...new Set(shadowHistory.map((r) => r.snapshot_date))].sort();
    return dates.map((d) => {
      const point = { date: d.slice(5) };
      for (const lane of SHADOW_LANE_IDS) {
        const row = shadowHistory.find((r) => r.snapshot_date === d && r.lane === lane);
        if (row) {
          const w = row.target_allocations || {};
          point[lane] = (w.eq ?? 0) + (w.intl ?? 0) + (w.em ?? 0);
        }
      }
      return point;
    });
  }, [shadowHistory]);

  // Market Conditions overlay (Phase 6) — latest daily tier/exposure_multiplier
  // row, independent of strategy_framework. Fetched whenever a portfolio is
  // open (not gated on use_market_overlay) so the tier/multiplier can be shown
  // even while the flag is off, letting the user decide whether to turn it on.
  const [latestMarketScore, setLatestMarketScore] = useState(null);
  useEffect(() => {
    if (!viewingPortfolio) { setLatestMarketScore(null); return; }
    supabase
      .from("market_conditions_scores")
      .select("date, tier, exposure_multiplier")
      .order("date", { ascending: false })
      .limit(1)
      .then(({ data }) => setLatestMarketScore(data?.[0] ?? null), () => setLatestMarketScore(null));
  }, [viewingPortfolio?.id]);

  // Bond Lens per-portfolio settings (Phase D, lib/bondLensPortfolio.js) --
  // bond_lens_portfolio_settings has no rows yet for any portfolio, so a missing
  // row (maybeSingle returns null, not an error) falls back to the column
  // defaults inside bondLensSettings below rather than being treated as a fetch
  // failure. Fetched per-viewingPortfolio since, unlike the signal row above,
  // this table IS keyed by portfolio_id.
  const [bondLensSettings, setBondLensSettings] = useState(null);
  useEffect(() => {
    if (!viewingPortfolio) { setBondLensSettings(null); return; }
    supabase
      .from("bond_lens_portfolio_settings")
      .select("*")
      .eq("portfolio_id", viewingPortfolio.id)
      .maybeSingle()
      .then(({ data }) => setBondLensSettings(data ?? null), () => setBondLensSettings(null));
  }, [viewingPortfolio?.id]);

  // Seeds blForm whenever a different portfolio's edit form opens, or once
  // bondLensSettings' async fetch above lands (it may still be in flight the
  // instant openEdit runs, since Edit is only reachable from an already-open
  // viewingPortfolio -- so this re-seeds again when the real row arrives rather
  // than openEdit alone trying to read a maybe-stale bondLensSettings value).
  // Skipped for a brand-new portfolio: there's no portfolio_id yet to upsert
  // bond_lens_portfolio_settings against, so the editor stays at its defaults
  // and is hidden (see the expandable section below).
  useEffect(() => {
    if (!editingPortfolio || editingPortfolio === "new") return;
    const s = bondLensSettings;
    setBlForm({
      benchmark_duration: s?.benchmark_duration != null ? String(s.benchmark_duration) : "",
      include_credit: s?.include_credit ?? false,
      eligible_nb: s?.eligible_instruments?.nb ?? DEFAULT_ELIGIBLE_INSTRUMENTS.nb,
      eligible_tip: s?.eligible_instruments?.tip ?? DEFAULT_ELIGIBLE_INSTRUMENTS.tip,
      min_trade_threshold_pct: String((s?.min_trade_threshold ?? 0.005) * 100),
    });
  }, [editingPortfolio, bondLensSettings]);

  // Eligible-instrument options pool (§8): bond_instrument_meta rows with
  // is_bond=true AND in_scope=true, deduped by symbol -- filtered client-side
  // from bondInstrumentMetaBySymbol (already the full table, fetched once in
  // load()) rather than a second query, same reuse-what's-already-fetched
  // pattern used to build bondInstrumentMetaBySymbol itself. Grouped into the
  // nb/tip multi-selects by bond_type, same bucket split §6.1 already uses.
  const eligibleInstrumentOptions = useMemo(() => {
    const nb = [], tip = [];
    for (const [symbol, meta] of Object.entries(bondInstrumentMetaBySymbol)) {
      if (!meta?.is_bond || !meta?.in_scope) continue;
      if (meta.bond_type === "tips") tip.push(symbol);
      else if (["treasury_nominal", "bills_cash_like", "aggregate"].includes(meta.bond_type)) nb.push(symbol);
    }
    nb.sort(); tip.sort();
    return { nb, tip };
  }, [bondInstrumentMetaBySymbol]);

  async function saveBondLensSettings() {
    if (!editingPortfolio || editingPortfolio === "new") return;
    setBlSettingsError(""); setBlSettingsSaved(false);

    const benchStr = blForm.benchmark_duration.trim();
    const benchmarkDuration = benchStr === "" ? null : Number(benchStr);
    if (benchStr !== "" && (!Number.isFinite(benchmarkDuration) || benchmarkDuration <= 0)) {
      setBlSettingsError("Benchmark duration must be a positive number of years, or blank.");
      return;
    }
    const minTradePct = blForm.min_trade_threshold_pct.trim();
    const minTradeThreshold = minTradePct === "" ? 0.005 : Number(minTradePct) / 100;
    if (!Number.isFinite(minTradeThreshold) || minTradeThreshold < 0) {
      setBlSettingsError("No-trade band must be a non-negative percentage.");
      return;
    }

    setBlSettingsBusy(true);
    const { data: { user } } = await supabase.auth.getUser();
    const oldValue = bondLensSettings ?? {};
    const newRow = {
      portfolio_id: editingPortfolio.id,
      benchmark_duration: benchmarkDuration,
      include_credit: Boolean(blForm.include_credit),
      eligible_instruments: { nb: blForm.eligible_nb, tip: blForm.eligible_tip },
      min_trade_threshold: minTradeThreshold,
      updated_at: new Date().toISOString(),
      updated_by: user?.id ?? null,
    };
    const { error } = await supabase.from("bond_lens_portfolio_settings").upsert(newRow, { onConflict: "portfolio_id" });
    setBlSettingsBusy(false);
    if (error) { setBlSettingsError(error.message); return; }

    // Toggle log (§6.6/§8) -- fire-and-forget, same pattern as the enable/disable
    // insert in savePortfolio: never blocks or fails this save on a logging error.
    supabase.from("bond_lens_toggle_log").insert({
      portfolio_id: editingPortfolio.id,
      action: "settings_changed",
      old_value: oldValue,
      new_value: newRow,
    }).then(() => {}, () => {});

    // Recompute preview/card immediately: set bondLensSettings directly from what
    // was just written rather than re-fetching, so bondLensSettingsForCompute (and
    // everything derived from it) reflects the new settings on this same render.
    setBondLensSettings(newRow);
    setBlSettingsSaved(true);
  }

  // Overlay only proposes a rebalance on a tier change, so acknowledging it
  // is an explicit write (button click), not something that happens automatically.
  async function markOverlayRebalanced(portfolioId, tier) {
    const { error } = await supabase.from("portfolios").update({ last_rebalanced_tier: tier }).eq("id", portfolioId);
    if (error) return;
    setPortfolios((prev) => prev.map((p) => (p.id === portfolioId ? { ...p, last_rebalanced_tier: tier } : p)));
    setViewingPortfolio((prev) => (prev && prev.id === portfolioId ? { ...prev, last_rebalanced_tier: tier } : prev));
  }

  // Full per-holding snapshot history for the open portfolio, fetched on demand
  // (not part of the page's initial load, which only pulls today's row) — feeds
  // the monthly gain/loss chart below. cost_basis is pulled alongside market_value
  // so contributions/withdrawals can be netted out (see monthlyGainLoss).
  const [monthlySnapHistory, setMonthlySnapHistory] = useState([]);
  useEffect(() => {
    const ids = viewingPortfolio ? (phMap[viewingPortfolio.id] ?? []) : [];
    if (ids.length === 0) { setMonthlySnapHistory([]); return; }
    supabase
      .from("portfolio_snapshots")
      .select("holding_id, snapshot_date, market_value, cost_basis")
      .in("holding_id", ids)
      .order("snapshot_date")
      .then(({ data }) => setMonthlySnapHistory(data ?? []));
  }, [viewingPortfolio?.id, phMap]);

  // Month-end (or as-of-today for the current in-progress month) investment gain
  // checkpoints, diffed month over month for a gain/loss series. Investment gain
  // at a checkpoint = value - cost basis (unrealized P&L), not raw value — since
  // cost basis moves in lockstep with value on a pure contribution/withdrawal
  // (same $ added/removed from both), diffing this nets deposits/transfers out of
  // the bar, leaving only actual investment performance for that month.
  const monthlyGainLoss = useMemo(() => {
    if (monthlySnapHistory.length === 0) return [];
    const byHolding = {};
    for (const r of monthlySnapHistory) (byHolding[r.holding_id] ??= []).push(r);
    for (const arr of Object.values(byHolding)) arr.sort((a, b) => a.snapshot_date.localeCompare(b.snapshot_date));

    const sumFieldAt = (field, asOf) => {
      let total = 0, found = 0;
      for (const arr of Object.values(byHolding)) {
        let v = null;
        for (const r of arr) { if (r.snapshot_date <= asOf) v = Number(r[field] ?? 0); else break; }
        if (v != null) { total += v; found++; }
      }
      return found > 0 ? total : null;
    };
    const netAt = (asOf) => {
      const value = sumFieldAt("market_value", asOf);
      const costBasis = sumFieldAt("cost_basis", asOf);
      return { value, costBasis, net: value != null && costBasis != null ? value - costBasis : null };
    };

    const minDate = new Date(monthlySnapHistory.reduce((min, r) => r.snapshot_date < min ? r.snapshot_date : min, monthlySnapHistory[0].snapshot_date));
    const today = new Date();
    const checkpoints = [];
    let cursor = new Date(minDate.getFullYear(), minDate.getMonth(), 1);
    const lastMonth = new Date(today.getFullYear(), today.getMonth(), 1);
    while (cursor <= lastMonth) {
      const y = cursor.getFullYear(), m = cursor.getMonth();
      const isCurrentMonth = y === today.getFullYear() && m === today.getMonth();
      const asOf = isCurrentMonth
        ? today.toISOString().slice(0, 10)
        : new Date(y, m + 1, 0).toISOString().slice(0, 10);
      checkpoints.push({ label: cursor.toLocaleDateString("en-US", { month: "short", year: "2-digit" }), asOf });
      cursor = new Date(y, m + 1, 1);
    }

    return checkpoints.map((c, i) => {
      const cur = netAt(c.asOf);
      const prev = i === 0 ? null : netAt(checkpoints[i - 1].asOf);
      const gain = cur.net != null && prev?.net != null ? cur.net - prev.net : null;
      return { label: c.label, value: cur.value, costBasis: cur.costBasis, gain };
    });
  }, [monthlySnapHistory]);

  // ── Helpers ──────────────────────────────────────────────────────────────────
  const holdingsFor = useCallback((pfId) => {
    const ids = new Set(phMap[pfId] ?? []);
    return holdings.filter((h) => ids.has(h.id));
  }, [phMap, holdings]);

  // Bond Lens overlay (Phase D, lib/bondLensPortfolio.js) -- per-portfolio bond-sleeve
  // duration tilt driven by the global bond_lens_signal row fetched once in load()
  // above. computeBondLensSectorTargets is only ever CALLED when this portfolio's own
  // use_bond_lens_overlay flag is true -- when it's false, bondLensResult is simply
  // `null`, never "a no-op call that happens to return {}" -- so an off portfolio's
  // computeAllocationDeltas call site further below passes the exact same
  // `sectorTargets` object it always did, preserving the required "off == identical
  // to a build without Bond Lens" property (docs/specs/bond-lens.md §6.7 acceptance).
  const bondLensStale = useMemo(() => {
    const asOf = latestBondLensSignal?.as_of_date;
    if (!asOf) return false;
    const days = (Date.now() - new Date(asOf).getTime()) / 86400000;
    return days > 10;
  }, [latestBondLensSignal]);
  // ACM-specific staleness (on top of the generic >10-calendar-day check above):
  // bond_signals.flags.term_premium_degraded is already computed server-side
  // whenever ACM term premium was more than 10 BUSINESS days old at compute time
  // (falls back to THREEFYTP10) -- surfaced as its own warning, doesn't gate
  // bondLensApplied since the signal itself already degraded gracefully server-side.
  const bondLensTermPremiumDegraded = Boolean(latestBondSignalFlags?.term_premium_degraded);
  // Settings object construction factored out so the preview-before-enable flow
  // (savePortfolio, §6.6) can call computeBondLensSectorTargets the exact same way
  // the card below does, against the PENDING form value, without duplicating this.
  const bondLensSettingsForCompute = useMemo(() => ({
    benchmark_duration: bondLensSettings?.benchmark_duration ?? null,
    include_credit: bondLensSettings?.include_credit ?? false,
    min_trade_threshold: bondLensSettings?.min_trade_threshold ?? 0.005,
  }), [bondLensSettings]);
  const bondLensResult = useMemo(() => {
    if (!viewingPortfolio?.use_bond_lens_overlay) return null;
    const hs = holdingsFor(viewingPortfolio.id);
    const base = computeBondLensSectorTargets(hs, bondInstrumentMetaByHoldingId, latestBondLensSignal, bondLensSettingsForCompute, bondInstrumentMetaBySymbol);
    // `inScope` (holding/meta/bucket-key triples) isn't part of computeBondLensSectorTargets's
    // own return value -- it only returns aggregated sleeveBefore/After stats -- but the
    // per-holding action list (BondLensSleeveDetail, below) needs each holding's own current
    // $ value to turn `sectorTargets` percentages into Sell/Buy dollar amounts. Re-deriving via
    // the already-exported classifyBondSleeve (same inputs, same pure function the lib itself
    // calls internally) is cheap and avoids changing computeBondLensSectorTargets's own
    // contract/tests just to thread this through.
    const inScope = classifyBondSleeve(hs, bondInstrumentMetaByHoldingId, bondLensSettingsForCompute.include_credit).inScope;
    return { ...base, inScope };
  }, [viewingPortfolio?.id, viewingPortfolio?.use_bond_lens_overlay, holdingsFor, bondInstrumentMetaByHoldingId, latestBondLensSignal, bondLensSettingsForCompute, bondInstrumentMetaBySymbol]);
  // Stale signal (§6.7): hold the last targets and show a warning instead of applying a
  // possibly-stale tilt -- treated as "off" for the sectorTargets merge below, but the
  // card still renders (with the warning) rather than disappearing.
  const bondLensApplied = Boolean(viewingPortfolio?.use_bond_lens_overlay) && !bondLensStale;

  // Bond Lens -> Portfolio Actions bridge (bug fix, 2026-10-03): a substitute
  // instrument (e.g. SCHP) is never a real holding, so computeAllocationDeltas
  // can NEVER produce a buy row for it -- it only ever iterates `holdings`. Merging
  // that bucket's sectorTargets into Portfolio Actions would show a real holding's
  // sell with NO matching buy anywhere in the table ("not acceptable" per Scott,
  // confirmed root cause: All Weather Alpha's tip bucket, VTIP sold with SCHP's buy
  // nowhere to be seen). Fix: exclude an ENTIRE bucket's sectorTargets overrides from
  // Portfolio Actions whenever that bucket has a proposedNewHoldings entry -- that
  // bucket falls back to plain pro-rata there (no visible Bond Lens effect for it),
  // while the full real recommendation (sell+buy together) still shows correctly on
  // the card via BondLensSleeveDetail's action list below. Buckets with no substitute
  // (e.g. Golden Butterfly's SHY<->TLT, both already held) are unaffected and still
  // flow through to Portfolio Actions normally, tagged with the "BL" badge.
  const bondLensSubstituteBuckets = useMemo(
    () => new Set((bondLensResult?.proposedNewHoldings ?? []).map((p) => p.key)),
    [bondLensResult]
  );
  const bondLensBucketBySymbol = useMemo(
    () => new Map((bondLensResult?.inScope ?? []).map((e) => [e.holding.symbol, e.key])),
    [bondLensResult]
  );
  const bondLensSectorTargetsForPortfolioActions = useMemo(() => {
    if (!bondLensResult) return {};
    const out = {};
    for (const [sym, pct] of Object.entries(bondLensResult.sectorTargets ?? {})) {
      const bucket = bondLensBucketBySymbol.get(sym);
      if (bucket && bondLensSubstituteBuckets.has(bucket)) continue; // substitute bucket -- card-only
      out[sym] = pct;
    }
    return out;
  }, [bondLensResult, bondLensBucketBySymbol, bondLensSubstituteBuckets]);
  // Symbols that actually get the "BL" badge in Portfolio Actions below -- exactly
  // the real-holding legs of the card's own action list (buildBondLensActions,
  // module scope), restricted to buckets that still flow through to Portfolio
  // Actions at all (i.e. the same restriction as the filtered map just above).
  const bondLensBadgeSymbols = useMemo(() => {
    const syms = new Set();
    for (const p of buildBondLensActions(bondLensResult)) {
      if (p.isSubstituteBucket) continue;
      if (p.sellSymbol) syms.add(p.sellSymbol);
      if (p.buySymbol) syms.add(p.buySymbol);
    }
    return syms;
  }, [bondLensResult]);

  // Bond Lens preview-before-enable (§6.6): closing the preview without confirming
  // discards the WHOLE pending edit's bond-lens intent, not just this field -- the
  // user re-opens Edit and tries again rather than ending up in a partially-applied
  // state. Doesn't touch editingPortfolio/formBusy -- the edit form itself stays open.
  function cancelBondLensPreview() {
    setBondLensPreview(null);
    setForm((f) => ({ ...f, use_bond_lens_overlay: false }));
  }

  function summary(pfId) {
    const hs = holdingsFor(pfId);
    if (hs.length === 0) return { totalValue: 0, costBasis: 0, totalGain: 0, returnPct: null, dayChg: null, monthChg: null, qtrChg: null, ytdChg: null, count: 0 };

    const totalValue = hs.reduce((s, h) => s + Number(h.current_value ?? 0), 0);
    const costBasis  = hs.reduce((s, h) => s + Number(h.cost_basis  ?? 0), 0);
    // Lifetime capital deployed, not the current-lot-only cost_basis sum —
    // totalGain below already folds in realized gains from any
    // fully-closed-and-reopened lots, so the % denominator has to match.
    const lifetimeCostBasis = hs.reduce((s, h) => s + Number(h.total_buy_cost ?? 0), 0);

    // Use pre-aggregated view columns — same formula as group rows
    const totalGain = hs.reduce((s, h) =>
      s + Number(h.net_gain ?? 0) + Number(h.total_dividends ?? 0) + Number(h.total_interest ?? 0) - Number(h.total_fees ?? 0), 0);
    const returnPct = lifetimeCostBasis > 0 ? (totalGain / lifetimeCostBasis) * 100 : null;

    const periodChg = (snap) => {
      let prev = 0, found = 0;
      for (const h of hs) { if (snap[h.id] != null) { prev += snap[h.id]; found++; } }
      return found > 0 ? totalValue - prev : null;
    };

    const dayChg = (() => {
      let prev = 0, found = 0;
      for (const h of hs) { if (snapMap[h.id] != null) { prev += snapMap[h.id]; found++; } }
      return found > 0 ? totalValue - prev : null;
    })();
    const dayChgPrev = dayChg != null ? totalValue - dayChg : null;
    const dayChgPct = dayChg != null && dayChgPrev > 0 ? (dayChg / dayChgPrev) * 100 : null;

    // ROI: gain on current value, distinct from returnPct (gain on cost basis) —
    // same convention as app/holdings/page.jsx's "Gain %" vs "ROI %" split.
    const roiPct = totalValue > 0 ? (totalGain / totalValue) * 100 : null;

    return {
      totalValue, costBasis, totalGain, returnPct, roiPct, count: hs.length,
      dayChg, dayChgPct, monthChg: periodChg(periodSnaps.month), qtrChg: periodChg(periodSnaps.qtr), ytdChg: periodChg(periodSnaps.year),
    };
  }

  // ── CRUD ─────────────────────────────────────────────────────────────────────
  function openNew() {
    setForm({ portfolio_name: "", description: "", strategy_detail: "", target_allocations: {}, rebalance_band_pct: 5, strategy_framework: "", use_market_overlay: false, use_capex_overlay: false, use_bond_lens_overlay: false });
    setFormError("");
    setBlSettingsExpanded(false); setBlSettingsError(""); setBlSettingsSaved(false);
    setEditingPortfolio("new");
  }

  function openEdit(pf) {
    setForm({
      portfolio_name:     pf.portfolio_name,
      description:        pf.description        ?? "",
      strategy_detail:    pf.strategy_detail    ?? "",
      target_allocations: pf.target_allocations ?? {},
      rebalance_band_pct: pf.rebalance_band_pct ?? 5,
      strategy_framework: pf.strategy_framework ?? "",
      use_market_overlay: pf.use_market_overlay ?? false,
      use_capex_overlay:  pf.use_capex_overlay ?? false,
      use_bond_lens_overlay: pf.use_bond_lens_overlay ?? false,
    });
    setFormError("");
    setBlSettingsExpanded(false); setBlSettingsError(""); setBlSettingsSaved(false);
    setEditingPortfolio(pf);
  }

  async function savePortfolio(opts) {
    // `opts` is the click event when called directly from the Save button's
    // onClick -- destructuring a non-matching object just falls through to the
    // default, so this stays safe called either way.
    const { bondLensConfirmed = false } = opts ?? {};
    if (!form.portfolio_name.trim()) { setFormError("Name is required."); return; }

    // Bond Lens preview-before-enable (§6.6): turning the flag ON (specifically
    // false -> true on an EXISTING portfolio -- a brand-new portfolio has no
    // holdings yet to preview, so it saves immediately like every other field)
    // blocks the save and shows a confirmation preview of the computed per-holding
    // changes instead of writing anything. Turning off, leaving it unchanged, or
    // having already confirmed this exact save (bondLensConfirmed) proceed as normal.
    const bondLensTurningOn = editingPortfolio !== "new"
      && !Boolean(editingPortfolio.use_bond_lens_overlay)
      && Boolean(form.use_bond_lens_overlay);
    if (bondLensTurningOn && !bondLensConfirmed) {
      const hs = holdingsFor(editingPortfolio.id);
      const preview = computeBondLensSectorTargets(hs, bondInstrumentMetaByHoldingId, latestBondLensSignal, bondLensSettingsForCompute, bondInstrumentMetaBySymbol);
      // Same inScope attachment as bondLensResult above, so the preview modal's
      // BondLensSleeveDetail can render the same per-holding action list.
      const inScope = classifyBondSleeve(hs, bondInstrumentMetaByHoldingId, bondLensSettingsForCompute.include_credit).inScope;
      setBondLensPreview({ ...preview, inScope });
      return;
    }

    setFormBusy(true); setFormError("");
    const { data: { user } } = await supabase.auth.getUser();
    const wasRegimeDriven = editingPortfolio !== "new" && editingPortfolio.strategy_framework === "regime_driven";
    const nowRegimeDriven = form.strategy_framework === "regime_driven";
    const payload = {
      portfolio_name:     form.portfolio_name.trim(),
      description:        form.description.trim()  || null,
      strategy_detail:    form.strategy_detail.trim() || null,
      target_allocations: form.target_allocations,
      rebalance_band_pct: form.rebalance_band_pct === "" || form.rebalance_band_pct == null ? 5 : Number(form.rebalance_band_pct),
      strategy_framework: form.strategy_framework || null,
      use_market_overlay: Boolean(form.use_market_overlay),
      use_capex_overlay:  Boolean(form.use_capex_overlay),
      use_bond_lens_overlay: Boolean(form.use_bond_lens_overlay),
      updated_at:         new Date().toISOString(),
      // Turning regime-driven off releases manual control of target_allocations again;
      // turning it on (or switching regimes) resets tracking so the next daily cron
      // treats it as a fresh activation rather than resuming stale state.
      ...(wasRegimeDriven && !nowRegimeDriven ? { current_regime_key: null, regime_confirmed_since: null, pending_regime_key: null, pending_regime_since: null } : {}),
    };
    let error;
    if (editingPortfolio === "new") {
      ({ error } = await supabase.from("portfolios").insert({ ...payload, user_id: user.id }));
    } else {
      ({ error } = await supabase.from("portfolios").update(payload).eq("id", editingPortfolio.id));
      if (!error && viewingPortfolio?.id === editingPortfolio.id) {
        setViewingPortfolio((p) => ({ ...p, ...payload }));
      }
      // Bond Lens toggle log (§6.6) -- only on an actual flip of the flag, compared
      // against the pre-edit portfolio object (not the just-written payload). Fire-
      // and-forget: never blocks or fails the main portfolio save, same as every
      // other read in this file that just swallows a failure (.catch(() => {})).
      if (!error) {
        const oldValue = Boolean(editingPortfolio.use_bond_lens_overlay);
        const newValue = Boolean(form.use_bond_lens_overlay);
        if (oldValue !== newValue) {
          supabase.from("bond_lens_toggle_log").insert({
            portfolio_id: editingPortfolio.id,
            action: newValue ? "enabled" : "disabled",
            old_value: { use_bond_lens_overlay: oldValue },
            new_value: { use_bond_lens_overlay: newValue },
          }).then(() => {}, () => {});
        }
      }
    }
    setFormBusy(false);
    if (error) { setFormError(error.message); return; }
    setBondLensPreview(null);
    setEditingPortfolio(null);
    await load();
  }

  async function deletePortfolio(pf) {
    if (!confirm(`Delete "${pf.portfolio_name}"? Holdings will not be deleted.`)) return;
    await supabase.from("portfolios").delete().eq("id", pf.id);
    if (viewingPortfolio?.id === pf.id) setViewingPortfolio(null);
    load();
  }

  // ── Render ───────────────────────────────────────────────────────────────────
  return (
    <Shell>
      <div className="px-4 sm:px-6 py-6 max-w-6xl mx-auto">

        {/* Header */}
        <div className="flex items-center justify-between mb-6">
          <div>
            <h1 className="text-xl font-semibold">Strategy Portfolios</h1>
            <p className="text-xs text-paper-dim mt-0.5">Group holdings into named strategies for focused tracking</p>
          </div>
          <button onClick={openNew} className="btn text-sm">+ New Portfolio</button>
        </div>

        {/* List */}
        {busy ? (
          <p className="text-paper-dim text-sm">Loading…</p>
        ) : portfolios.length === 0 ? (
          <div className="card p-10 text-center">
            <p className="text-paper-dim text-sm mb-4">No portfolios yet.</p>
            <button onClick={openNew} className="btn text-sm">Create your first portfolio</button>
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {portfolios.map((pf) => {
              const s = summary(pf.id);
              return (
                <button
                  key={pf.id}
                  onClick={() => setViewingPortfolio(pf)}
                  className="card p-4 text-left hover:border-brass/40 transition-colors w-full"
                >
                  <div className="flex items-start justify-between gap-2 mb-1">
                    <p className="font-semibold text-sm leading-tight">{pf.portfolio_name}</p>
                    <span className="label text-[10px] shrink-0 mt-0.5">{s.count} holdings</span>
                  </div>
                  {pf.description && (
                    <p className="text-xs text-paper-dim mb-3 line-clamp-2 leading-relaxed">{pf.description}</p>
                  )}
                  <div className="grid grid-cols-2 gap-x-4 gap-y-1 mt-3">
                    <div>
                      <p className="label text-[10px]">Total Value</p>
                      <p className="num text-sm font-medium">{s.count > 0 ? usd(s.totalValue) : "—"}</p>
                    </div>
                    <div>
                      <p className="label text-[10px]">Total Gain</p>
                      <p className={`num text-sm font-medium ${s.count > 0 ? gainCls(s.totalGain) : "text-paper-dim"}`}>
                        {s.count > 0 ? `${s.totalGain > 0 ? "+" : ""}${usd(s.totalGain)}` : "—"}
                        {s.count > 0 && s.returnPct != null && (
                          <span className="text-[10px] font-normal ml-1">({fmtPct(s.returnPct)})</span>
                        )}
                      </p>
                    </div>
                    <div>
                      <p className="label text-[10px]">ROI</p>
                      <p className={`num text-sm font-medium ${s.count > 0 ? gainCls(s.roiPct) : "text-paper-dim"}`}>
                        {s.count > 0 ? fmtPct(s.roiPct) : "—"}
                      </p>
                    </div>
                    {s.dayChg != null && (
                      <div>
                        <p className="label text-[10px]">Day Chg</p>
                        <p className={`num text-xs ${gainCls(s.dayChg)}`}>
                          {s.dayChg > 0 ? "+" : ""}{usd(s.dayChg)}
                          {s.dayChgPct != null && (
                            <span className="text-[10px] ml-1">({fmtPct(s.dayChgPct)})</span>
                          )}
                        </p>
                      </div>
                    )}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* ── Detail drawer ──────────────────────────────────────────────────── */}
      <div className={`fixed inset-0 z-30 ${viewingPortfolio ? "" : "pointer-events-none"}`}>
        <div
          className={`absolute inset-0 bg-ink/70 transition-opacity ${viewingPortfolio ? "opacity-100" : "opacity-0"}`}
          onClick={() => setViewingPortfolio(null)}
        />
        <div className={`absolute right-0 top-0 h-full w-full max-w-[1400px] bg-ink-soft border-l border-ink-line overflow-y-auto transition-transform duration-300 ${viewingPortfolio ? "translate-x-0" : "translate-x-full"}`}>
          {viewingPortfolio && (() => {
            const pf = viewingPortfolio;
            const hs = holdingsFor(pf.id);
            const s  = summary(pf.id);

            const periodPct = (chg) => {
              if (chg == null) return null;
              const base = s.totalValue - chg;
              return base > 0 ? (chg / base) * 100 : null;
            };

            return (
              <>
                {/* Header */}
                <div className="flex items-start justify-between px-5 py-4 border-b border-ink-line">
                  <div className="flex-1 min-w-0 pr-4">
                    <p className="font-semibold text-base">{pf.portfolio_name}</p>
                    {pf.description && <p className="text-xs text-paper-dim mt-0.5">{pf.description}</p>}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <button onClick={() => openEdit(pf)} className="px-3 py-1.5 rounded-lg text-xs border border-ink-line text-paper-dim hover:text-paper transition-colors">Edit</button>
                    <button onClick={() => setViewingPortfolio(null)} className="text-paper-dim hover:text-paper ml-1" aria-label="Close">✕</button>
                  </div>
                </div>

                {/* Strategy detail */}
                {pf.strategy_detail && (
                  <div className="px-5 py-3 border-b border-ink-line bg-ink/30">
                    <p className="label text-[10px] mb-1">Strategy</p>
                    <p className="text-xs text-paper-dim leading-relaxed whitespace-pre-wrap">{pf.strategy_detail}</p>
                  </div>
                )}

                {/* Regime-driven status */}
                {pf.strategy_framework === "regime_driven" && (() => {
                  // Fix B (regime-portfolio-backtest spec, Phase 0 finding, 2026-11-29):
                  // this used to branch on pf.regime_signal_horizon ("near_term" vs
                  // "medium_term") to pick both the label and confirmDays (7 vs 30).
                  // Phase 0 confirmed regime_signal_horizon is read NOWHERE in the
                  // actual target-setting pipeline (update-regime-portfolio-targets,
                  // update-regime-shadow-targets, get-regime-analysis, _shared/*) --
                  // every regime-driven portfolio, Dalio All Weather included, gets
                  // the identical structural-base + near-term-blend mechanism with
                  // the same real NEARTERM_CONFIRMATION_DAYS=7 window
                  // (update-regime-portfolio-targets/index.ts:74), confirmed by their
                  // byte-identical regime_blend objects. regime_signal_horizon is
                  // DEPRECATED -- kept on the portfolios table (not removed, this is
                  // a display-only fix) but no longer read here; this label now
                  // always describes the real, single mechanism instead of a
                  // per-portfolio field that never actually changed it.
                  const confirmDays = 7;
                  const horizonLabel = "Near-Term Forward Signal (2-3mo)";
                  const toggleAutoShift = async () => {
                    const next = !pf.regime_auto_shift;
                    const { error } = await supabase.from("portfolios").update({ regime_auto_shift: next }).eq("id", pf.id);
                    if (error) return;
                    setViewingPortfolio((prev) => (prev ? { ...prev, regime_auto_shift: next } : prev));
                    setPortfolios((prev) => prev.map((p) => (p.id === pf.id ? { ...p, regime_auto_shift: next } : p)));
                  };
                  return (
                  <div className="px-5 py-3 border-b border-ink-line bg-ink/30">
                    <div className="flex items-center justify-between mb-1">
                      <p className="label text-[10px]">Regime-Driven Targets <span className="text-paper-dim/50 normal-case">· driven by {horizonLabel}</span></p>
                      <label className="flex items-center gap-1.5 cursor-pointer shrink-0" title="When off, the daily job keeps tracking the signal but won't change this portfolio's targets until turned back on.">
                        <input
                          type="checkbox"
                          checked={pf.regime_auto_shift ?? true}
                          onChange={toggleAutoShift}
                          className="cursor-pointer"
                        />
                        <span className="text-[10px] text-paper-dim">Auto-shift</span>
                      </label>
                    </div>
                    {pf.regime_auto_shift === false && (
                      <p className="text-[10px] text-brass-soft mb-1">Auto-shift is paused — targets won't change until you turn it back on.</p>
                    )}
                    {pf.current_regime_key ? (
                      <p className="text-xs text-paper-dim leading-relaxed">
                        Currently targeting <span className="text-paper font-medium">{REGIME_META[pf.current_regime_key]?.label ?? pf.current_regime_key}</span>
                        {VARIANT_LABELS[pf.regime_blend?.variant] && <> · <span className="text-paper">{VARIANT_LABELS[pf.regime_blend.variant]}</span></>} weights
                        {pf.regime_confirmed_since && `, confirmed since ${pf.regime_confirmed_since}`}.
                        {pf.regime_blend?.lambda > 0 && pf.regime_blend?.near_key && (
                          <span className="block mt-1 text-paper">
                            {Math.round(pf.regime_blend.lambda * 100)}% blended toward {REGIME_META[pf.regime_blend.near_key]?.label ?? pf.regime_blend.near_key}
                            {pf.regime_blend.near_conf != null && ` (near-term ${pf.regime_blend.near_conf}%)`}.
                          </span>
                        )}
                        {pf.pending_regime_key && pf.pending_regime_key !== pf.current_regime_key && (
                          <span className="block mt-1 text-brass-soft">
                            Watching a shift to {REGIME_META[pf.pending_regime_key]?.label ?? pf.pending_regime_key} — confirms after {confirmDays} days if it persists (since {pf.pending_regime_since}).
                          </span>
                        )}
                      </p>
                    ) : (pf.target_allocations && Object.keys(pf.target_allocations).length > 0) ? (
                      <p className="text-xs text-paper-dim italic">Holding a neutral starting baseline — not yet tilted to a specific regime. Waiting for the Forward Signal to clear the 60% confidence floor before adopting regime-specific weights. Can sit here a while if the signal stays low-conviction.</p>
                    ) : (
                      <p className="text-xs text-paper-dim italic">Not yet activated — waiting for the Forward Signal to clear the 60% confidence floor before adopting a starting target. Can sit here a while if the signal stays low-conviction.</p>
                    )}
                    {regimeShifts.length > 0 && (
                      <div className="mt-2 pt-2 border-t border-ink-line/50 space-y-1">
                        {regimeShifts.slice(0, 5).map((r) => (
                          <p key={r.id} className={`text-[10px] ${r.applied === false || r.reverted_at ? "text-paper-dim/40 italic" : "text-paper-dim/70"}`}>
                            {r.shifted_at?.slice(0, 10)} — {r.from_label ? `${r.from_label} → ${r.to_label}` : `Activated at ${r.to_label}`}
                            {r.applied === false && " (suppressed — auto-shift was off)"}
                            {r.reverted_at && " (reverted — corrected to reflect the Phase 2 rules)"}
                          </p>
                        ))}
                      </div>
                    )}
                  </div>
                  );
                })()}

                {/* Shadow lanes — docs/specs/regime-shadow-targets.md §5.3.
                    Read-only comparison; never applies a lane's targets. */}
                {pf.strategy_framework === "regime_driven" && (
                  <div className="border-b border-ink-line">
                    <button
                      type="button"
                      onClick={() => setShadowExpanded((v) => !v)}
                      className="w-full flex items-center justify-between px-5 py-3 text-left"
                    >
                      <span className="label text-[10px]">Shadow lanes <span className="text-paper-dim/50 normal-case">· side-by-side rule-set comparison, never applied live</span></span>
                      <span className="text-paper-dim text-xs">{shadowExpanded ? "▾" : "▸"}</span>
                    </button>
                    {shadowExpanded && (
                      <div className="px-5 pb-4 space-y-3">
                        <div className="overflow-x-auto">
                          <table className="w-full text-[11px] whitespace-nowrap">
                            <thead>
                              <tr className="text-paper-dim/60 text-left">
                                <th className="py-1 pr-3">Lane</th>
                                <th className="pr-3">Regime</th>
                                <th className="pr-3">λ</th>
                                <th className="pr-3">Variant</th>
                                <th className="pr-3 text-right">eq</th>
                                <th className="pr-3 text-right">intl</th>
                                <th className="pr-3 text-right">em</th>
                                <th className="pr-3 text-right">nb</th>
                                <th className="pr-3 text-right">tip</th>
                                <th className="pr-3 text-right">com</th>
                                <th className="pr-3 text-right">gld</th>
                                <th className="pr-3 text-right">cash</th>
                                <th className="text-right">Days since shift</th>
                              </tr>
                            </thead>
                            <tbody>
                              {SHADOW_LANE_IDS.map((lane) => {
                                const row = shadowLatestByLane[lane];
                                const summary = shadowSummaryByLane[lane];
                                const w = row?.target_allocations || {};
                                return (
                                  <tr key={lane} className="border-t border-ink-line/50">
                                    <td className="py-1 pr-3 text-paper">{SHADOW_LANE_LABELS[lane]}</td>
                                    <td className="pr-3 text-paper-dim">{row?.regime_key ? (REGIME_META[row.regime_key]?.label ?? row.regime_key) : "—"}</td>
                                    <td className="pr-3 text-paper-dim num">{row?.lambda ? `${Math.round(row.lambda * 100)}%` : "—"}</td>
                                    <td className="pr-3 text-paper-dim">{row?.variant ?? "—"}</td>
                                    <td className="pr-3 text-right num text-paper-dim">{w.eq ?? "—"}</td>
                                    <td className="pr-3 text-right num text-paper-dim">{w.intl ?? "—"}</td>
                                    <td className="pr-3 text-right num text-paper-dim">{w.em ?? "—"}</td>
                                    <td className="pr-3 text-right num text-paper-dim">{w.nb ?? "—"}</td>
                                    <td className="pr-3 text-right num text-paper-dim">{w.tip ?? "—"}</td>
                                    <td className="pr-3 text-right num text-paper-dim">{w.com ?? "—"}</td>
                                    <td className="pr-3 text-right num text-paper-dim">{w.gld ?? "—"}</td>
                                    <td className="pr-3 text-right num text-paper-dim">{w.cash ?? "—"}</td>
                                    <td className="text-right num text-paper-dim">{summary?.days_since_last_shift ?? "—"}</td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>

                        {shadowSectorSymbols.length > 0 && (
                          <div className="overflow-x-auto">
                            <p className="text-[10px] text-paper-dim/60 mb-1">
                              Sector targets (% of eq) <span className="text-paper-dim/40">· legacy/phase2/phase3 pinned to the frozen pre-D-5 table; phase4 is the only lane reading the new variant-aware one</span>
                            </p>
                            <table className="w-full text-[11px] whitespace-nowrap">
                              <thead>
                                <tr className="text-paper-dim/60 text-left">
                                  <th className="py-1 pr-3">Lane</th>
                                  {shadowSectorSymbols.map((sym) => (
                                    <th key={sym} className="pr-3 text-right">{sym}</th>
                                  ))}
                                </tr>
                              </thead>
                              <tbody>
                                {SHADOW_LANE_IDS.map((lane) => {
                                  const row = shadowLatestByLane[lane];
                                  const sectors = row?.sector_targets || {};
                                  if (!row || Object.keys(sectors).length === 0) return null;
                                  return (
                                    <tr key={lane} className="border-t border-ink-line/50">
                                      <td className="py-1 pr-3 text-paper">{SHADOW_LANE_LABELS[lane]}</td>
                                      {shadowSectorSymbols.map((sym) => (
                                        <td key={sym} className={`pr-3 text-right num ${sym === "XLP" && sectors[sym] != null ? "text-brass-soft" : "text-paper-dim"}`}>
                                          {sectors[sym] ?? "—"}
                                        </td>
                                      ))}
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        )}

                        <div className="space-y-0.5">
                          {SHADOW_LANE_IDS.map((lane) => {
                            const row = shadowLatestByLane[lane];
                            if (!row) return null;
                            return (
                              <p key={lane} className="text-[10px] text-paper-dim">
                                <span className="text-paper">{SHADOW_LANE_LABELS[lane]}:</span> {row.event}
                                {row.blocked_reason && ` · blocked: ${row.blocked_reason}`}
                              </p>
                            );
                          })}
                        </div>

                        {shadowSparkData.length > 1 && (
                          <ResponsiveContainer width="100%" height={120}>
                            <LineChart data={shadowSparkData} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
                              <CartesianGrid stroke="#2A3240" strokeDasharray="3 3" vertical={false} />
                              <XAxis dataKey="date" tick={{ fill: "#A8ADB8", fontSize: 10 }} axisLine={false} tickLine={false} />
                              <YAxis tick={{ fill: "#A8ADB8", fontSize: 10 }} axisLine={false} tickLine={false} width={32} />
                              <Tooltip contentStyle={{ background: "#171C26", border: "1px solid #2A3240", fontSize: 11 }} />
                              <Legend wrapperStyle={{ fontSize: 10 }} />
                              {SHADOW_LANE_IDS.map((lane) => (
                                <Line key={lane} type="monotone" dataKey={lane} name={SHADOW_LANE_LABELS[lane]} stroke={SHADOW_LANE_COLORS[lane]} dot={false} strokeWidth={1.5} />
                              ))}
                            </LineChart>
                          </ResponsiveContainer>
                        )}
                        <p className="text-[10px] text-paper-dim/50">Growth exposure (eq+intl+em) over the last 30 days, per lane.</p>
                      </div>
                    )}
                  </div>
                )}

                {/* Summary metrics */}
                <div className="grid grid-cols-4 sm:grid-cols-8 gap-px border-b border-ink-line">
                  {[
                    { label: "Total Value", val: usd(s.totalValue), cls: "" },
                    { label: "Cost Basis",  val: usd(s.costBasis),  cls: "" },
                    { label: "Total Gain",  val: `${s.totalGain > 0 ? "+" : ""}${usd(s.totalGain)}`, cls: gainCls(s.totalGain) },
                    { label: "Return",      val: fmtPct(s.returnPct), cls: gainCls(s.returnPct) },
                  ].map(({ label, val, cls }) => (
                    <div key={label} className="px-3 py-3">
                      <p className="text-[10px] uppercase tracking-wide text-paper-dim mb-0.5">{label}</p>
                      <p className={`num text-sm font-medium ${cls}`}>{val}</p>
                    </div>
                  ))}
                  {[
                    { label: "Day Chg",  chg: s.dayChg },
                    { label: "Mo Chg",   chg: s.monthChg },
                    { label: "Qtr Chg",  chg: s.qtrChg },
                    { label: "YTD Chg",  chg: s.ytdChg },
                  ].map(({ label, chg }) => (
                    <div key={label} className="px-3 py-3">
                      <p className="text-[10px] uppercase tracking-wide text-paper-dim mb-0.5">{label}</p>
                      <p className={`num text-sm font-medium ${gainCls(chg)}`}>
                        {chg == null ? "—" : `${chg > 0 ? "+" : ""}${usd(chg)}`}
                      </p>
                      {chg != null && periodPct(chg) != null && (
                        <p className={`num text-[10px] ${gainCls(chg)}`}>{fmtPct(periodPct(chg))}</p>
                      )}
                    </div>
                  ))}
                </div>

                {/* Gains/Losses by Month */}
                <div className="px-5 py-4 border-b border-ink-line">
                  <p className="label text-[10px] mb-3">Investment Gains / Losses by Month</p>
                  {monthlyGainLoss.filter((m) => m.gain != null).length === 0 ? (
                    <div className="flex items-center justify-center h-[160px]">
                      <p className="text-paper-dim text-sm text-center">
                        {monthlySnapHistory.length === 0 ? "No snapshot history yet." : "Collecting data — check back next month."}
                      </p>
                    </div>
                  ) : (
                    <ResponsiveContainer width="100%" height={180}>
                      <BarChart data={monthlyGainLoss} margin={{ top: 4, right: 8, left: 0, bottom: 0 }}>
                        <CartesianGrid stroke="#2A3240" strokeDasharray="3 3" vertical={false} />
                        <XAxis
                          dataKey="label"
                          tick={{ fill: "#A8ADB8", fontSize: 11 }}
                          axisLine={false}
                          tickLine={false}
                        />
                        <YAxis
                          tick={{ fill: "#A8ADB8", fontSize: 11 }}
                          axisLine={false}
                          tickLine={false}
                          width={68}
                          tickFormatter={(v) => {
                            const abs = Math.abs(v);
                            const sign = v > 0 ? "+" : v < 0 ? "-" : "";
                            if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(1)}M`;
                            if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(0)}K`;
                            return `${sign}$${abs.toFixed(0)}`;
                          }}
                        />
                        <Tooltip content={<MonthlyGainTooltip />} cursor={{ fill: "rgba(255,255,255,0.04)" }} />
                        <Bar dataKey="gain" maxBarSize={40} radius={[2, 2, 0, 0]}>
                          {monthlyGainLoss.map((entry, i) => (
                            <Cell
                              key={i}
                              fill={entry.gain == null ? "transparent" : entry.gain >= 0 ? "#3FB984" : "#E0635C"}
                              fillOpacity={0.7}
                            />
                          ))}
                        </Bar>
                      </BarChart>
                    </ResponsiveContainer>
                  )}
                </div>

                {/* Daily Analysis */}
                <div className="px-5 py-4 border-b border-ink-line">
                  {(() => {
                    const a = analysisMap[pf.id];
                    const running = analysisRunningId === pf.id;
                    const isStale = a && a.analysis_date !== new Date().toISOString().slice(0, 10);
                    return (
                      <>
                        <div className="flex items-center justify-between mb-3">
                          <div>
                            <p className="label text-[10px]">Daily Analysis</p>
                            {a && (
                              <p className="text-[10px] text-paper-dim/60 mt-0.5">
                                {isStale ? `Last run ${a.analysis_date}` : "Updated today"}
                                {a.structural_regime && ` · ${a.structural_regime}${a.market_regime && a.market_regime !== a.structural_regime ? ` / ${a.market_regime}` : ""}`}
                                {a.nearterm_forward_confidence != null && ` · ${a.nearterm_forward_confidence}% near-term forward confidence`}
                                {a.rebalance_band_pct != null && ` · ±${a.rebalance_band_pct}pt rebalance band`}
                              </p>
                            )}
                          </div>
                          <button
                            onClick={() => runPortfolioAnalysis(pf.id)}
                            disabled={running}
                            className="px-3 py-1.5 rounded-lg text-xs border border-brass/40 text-brass-soft hover:bg-brass/10 disabled:opacity-50 transition-colors shrink-0"
                          >
                            {running ? "Running…" : a ? "Run Analysis" : "Run Analysis"}
                          </button>
                        </div>
                        {a ? (
                          <div className="space-y-2.5">
                            {a.analysis.split(/\n\n+/).map((block, i) => {
                              const lines = block.trim().split("\n").map((l) => l.trim()).filter(Boolean);
                              const bulletLines = lines.filter((l) => /^[-*]\s+/.test(l));
                              const isBulletBlock = bulletLines.length >= 2 && bulletLines.length >= lines.length - 1;
                              if (!isBulletBlock) {
                                return <p key={i} className="text-xs text-paper-dim leading-relaxed">{block.trim()}</p>;
                              }
                              const leadIn = lines.filter((l) => !/^[-*]\s+/.test(l));
                              return (
                                <div key={i}>
                                  {leadIn.map((l, j) => (
                                    <p key={`lead-${j}`} className="text-xs text-paper-dim leading-relaxed mb-1.5">{l}</p>
                                  ))}
                                  <ul className="list-disc pl-4 space-y-1">
                                    {bulletLines.map((l, j) => (
                                      <li key={j} className="text-xs text-paper-dim leading-relaxed">{l.replace(/^[-*]\s+/, "")}</li>
                                    ))}
                                  </ul>
                                </div>
                              );
                            })}
                          </div>
                        ) : (
                          <p className="text-xs text-paper-dim italic">
                            {running ? "Generating…" : "No analysis yet — runs automatically each morning, or click Run Analysis."}
                          </p>
                        )}
                      </>
                    );
                  })()}
                </div>

                {/* Market Conditions overlay (Phase 6) — per-portfolio opt-in
                   equity-exposure dial driven by market_conditions_scores'
                   daily tier/exposure_multiplier. Deliberately kept separate
                   from the resize/capex overlay below: an independent boolean
                   (use_market_overlay), shown regardless of strategy_framework.
                   The MARKET multiplier itself only ever applies to EQUITY_KEYS
                   (lib/marketOverlayPortfolio.js) — but the freed-weight-to-cash
                   total is NOT equity-scoped: it sums every bucket via
                   applyOverlayToTargets, so a capex or resize cut landing on a
                   bond or gold holding also grows the cash figure. The row
                   filter below shows that holding whenever it has a material
                   trade, so the cash number always has a visible source rather
                   than including a cut no row explains. A recommendation
                   only — the only write on this page is "Mark rebalanced",
                   an explicit acknowledgment that gates the next proposal to
                   the NEXT tier change rather than every daily score move. */}
                {latestMarketScore && (() => {
                  const tier = latestMarketScore.tier;
                  const meta = TIER_META[tier] ?? TIER_META.NORMAL;
                  const mult = Number(latestMarketScore.exposure_multiplier);
                  const rebalanceDue = pf.use_market_overlay && shouldProposeRebalance(tier, pf.last_rebalanced_tier);

                  // Stack with the EXISTING resize overlay (per-symbol technical
                  // rules, e.g. GLDM's live vol-regime cut) and the AI Capex
                  // Cycle overlay (when actually applied, not shadow-mode).
                  // Resize is orthogonal to the other two -- always multiplies
                  // on top (same independent-signal relationship it already has
                  // with capex, mergeExposureMultipliers). Capex and market
                  // overlap (both broad-drawdown reads), so MIN governs there
                  // instead of multiplying -- see combineAllOverlays's own
                  // comment. Both "without" and "with" below include the live
                  // resize/capex state; "without" is what the portfolio already
                  // looks like today without the market-conditions overlay
                  // specifically, not a hypothetical zero-signal baseline --
                  // that distinction is what a portfolio with an ACTIVE
                  // resize cut on a non-equity bucket (KISS's GLDM) needs to
                  // avoid the market overlay looking like it wants the freed
                  // cash sold back into equity.
                  const capexApplied = capexOverlayApplied;
                  let rows = [];
                  if (pf.use_market_overlay) {
                    const rawTargets = pf.target_allocations || {};
                    const marketMultipliers = marketOverlayMultipliersBySymbol(hs, mult, EQUITY_KEYS);
                    const { multipliers: combinedMultipliers, binding } = combineAllOverlays(
                      resizeExposureMultipliers, capexOverlay.bySymbol, marketMultipliers, capexApplied
                    );
                    // "without" = resize x capex only (exactly today's existing
                    // Portfolio Actions state, the outer-scope exposureMultipliers
                    // used there too) -- not a bare resize-only baseline, so capex
                    // (when actually applied) is credited on both sides equally.
                    const { effectiveTargets: withoutTargets } = applyOverlayToTargets(rawTargets, hs, exposureMultipliers);
                    const { effectiveTargets: withTargets } = applyOverlayToTargets(rawTargets, hs, combinedMultipliers);

                    const without = computeAllocationDeltas(hs, withoutTargets, { illiquidKeys: ILLIQUID_KEYS, exposureMultipliers, includeZeroValueHoldings: true });
                    const withOv  = computeAllocationDeltas(hs, withTargets, { illiquidKeys: ILLIQUID_KEYS, exposureMultipliers: combinedMultipliers, includeZeroValueHoldings: true });
                    const withoutBySymbol = Object.fromEntries(without.actionRows.map((r) => [r.symbol, r]));
                    const holdingBySymbol = Object.fromEntries(hs.map((h) => [h.symbol, h]));

                    // Equity-key rows and cash always show (even at "Hold") so the
                    // dial's baseline state is visible; any OTHER bucket (bonds,
                    // gold) only shows up when it actually has a material trade --
                    // this is what surfaces a capex/resize cut landing outside
                    // equity (e.g. a bond sleeve's AI Capex cut) as its own row,
                    // instead of silently vanishing into the cash total with no
                    // visible source (the bug this filter used to cause).
                    rows = withOv.actionRows
                      .filter((r) => EQUITY_KEYS.has(r.key) || r.key === "cash" || Math.abs(r.deltaVal) >= 1)
                      .map((r) => {
                        const wo = withoutBySymbol[r.symbol];
                        const h = holdingBySymbol[r.symbol];
                        const costBasis = Number(h?.cost_basis ?? 0);
                        const netGain = Number(h?.net_gain ?? 0);
                        const estGain = r.deltaVal < 0 && r.currentVal > 0 && costBasis > 0
                          ? (-r.deltaVal) * (netGain / r.currentVal)
                          : null;
                        return {
                          symbol: r.symbol, currentPct: r.currentPct,
                          withoutPct: wo?.newPct ?? r.currentPct, withPct: r.newPct,
                          tradeVal: r.deltaVal, estGain,
                          binding: binding[r.symbol] ?? null,
                        };
                      });

                    // No current cash holding — Portfolio Actions' existing pattern
                    // for "create a sleeve": surfaced as a recommendation, not a write.
                    const cashBuyWith = withOv.buyRows.find((b) => b.key === "cash");
                    if (cashBuyWith) {
                      const cashBuyWithout = without.buyRows.find((b) => b.key === "cash");
                      rows.push({
                        symbol: "Cash (new)",
                        currentPct: 0,
                        withoutPct: cashBuyWithout?.targetPct ?? (rawTargets.cash ?? 0),
                        withPct: cashBuyWith.targetPct,
                        tradeVal: cashBuyWith.targetVal,
                        estGain: null,
                        binding: null,
                      });
                    }
                  }

                  return (
                    <div className="px-5 py-4 border-b border-ink-line">
                      <div className="flex items-center justify-between mb-3 gap-3">
                        <div>
                          <p className="label text-[10px]">Market Conditions Overlay</p>
                          <p className="text-[10px] text-paper-dim/60 mt-0.5">
                            <a href="/market-conditions" className="hover:text-brass-soft">Tier</a>
                            {" "}<span className={meta.tone}>{meta.label}</span>
                            {" · "}exposure ×{isFinite(mult) ? mult.toFixed(2) : "—"}
                            {" · "}<span className={pf.use_market_overlay ? "text-gain" : "text-paper-dim"}>{pf.use_market_overlay ? "overlay on" : "overlay off"}</span>
                            {pf.use_market_overlay && capexApplied && (
                              <>{" · "}stacked with <a href="/ai-capex" className="hover:text-brass-soft">AI Capex overlay</a> (min of the two, per holding)</>
                            )}
                          </p>
                        </div>
                        {rebalanceDue && (
                          <button
                            onClick={() => markOverlayRebalanced(pf.id, tier)}
                            className="px-3 py-1.5 rounded-lg text-xs border border-brass/40 text-brass-soft hover:bg-brass/10 transition-colors shrink-0"
                          >
                            Mark rebalanced to {meta.label}
                          </button>
                        )}
                      </div>

                      {!pf.use_market_overlay ? (
                        <p className="text-xs text-paper-dim italic">Off — enable in portfolio settings to scale equity exposure with this tier.</p>
                      ) : rows.length === 0 ? (
                        <p className="text-xs text-paper-dim italic">No change at the current multiplier.</p>
                      ) : (
                        <>
                          <div className="border border-ink-line rounded-lg overflow-hidden text-[11px]">
                            <div className="grid grid-cols-[1fr_auto_auto_auto_auto_auto] gap-x-3 px-3 py-1.5 bg-ink-soft/50 border-b border-ink-line text-[10px] text-paper-dim">
                              <span>Holding</span>
                              <span className="text-right">Current</span>
                              <span className="text-right">No overlay</span>
                              <span className="text-right">With overlay</span>
                              <span>Trade</span>
                              <span className="text-right">Est. gain/loss</span>
                            </div>
                            {rows.map((r) => {
                              const absD = Math.abs(r.tradeVal);
                              // isNoop still dims the styling for immaterial moves
                              // (<0.5% of the portfolio), but the label always shows
                              // the real direction + dollar amount rather than a bare
                              // "Hold" -- a small amount below the materiality bar
                              // (e.g. cash absorbing a few hundred dollars from a
                              // resize cut elsewhere) should still be visible, not
                              // read as "nothing is happening here."
                              const isNoop = absD < s.totalValue * 0.005;
                              const tradeLabel = absD < 1
                                ? "Hold"
                                : `${r.tradeVal > 0 ? "Add" : "Sell"} $${absD < 1000 ? absD.toFixed(0) : (absD / 1000).toFixed(1) + "k"}`;
                              const tradeClass = isNoop ? "text-paper-dim" : r.tradeVal > 0 ? "text-gain" : "text-loss";
                              return (
                                <div key={r.symbol} className="grid grid-cols-[1fr_auto_auto_auto_auto_auto] gap-x-3 px-3 py-2 border-b border-ink-line/50 last:border-0 items-center">
                                  <span className="min-w-0">
                                    <span className="font-medium text-paper truncate block">{r.symbol}</span>
                                    {r.binding === "capex" && (
                                      <span className="text-[9px] text-brass-soft/80 block truncate">AI Capex overlay binding — tighter than the market-conditions cut</span>
                                    )}
                                  </span>
                                  <span className="num text-paper-dim text-right">{r.currentPct.toFixed(1)}%</span>
                                  <span className="num text-paper-dim text-right">{r.withoutPct.toFixed(1)}%</span>
                                  <span className={`num text-right font-medium ${isNoop ? "text-paper" : tradeClass}`}>{r.withPct.toFixed(1)}%</span>
                                  <span className={`${tradeClass} font-medium`}>{tradeLabel}</span>
                                  <span className="num text-right text-paper-dim">{r.estGain != null ? usd(r.estGain) : "—"}</span>
                                </div>
                              );
                            })}
                          </div>
                          <p className="text-[10px] text-paper-dim/60 mt-2 leading-relaxed">
                            Recommendation only — not an order. Overlay validated on broad U.S. and developed-market indexes; untested on concentrated sleeves.
                          </p>
                        </>
                      )}
                    </div>
                  );
                })()}

                {/* Bond Lens overlay (Phase D, lib/bondLensPortfolio.js) — per-portfolio
                   bond-sleeve duration tilt driven by the global weekly bond_lens_signal
                   row. v3 scope (docs/specs/bond-lens.md §0b): duration-multiplier only —
                   instrument_pref/maturity_pref are display-only here, never applied to a
                   holding. bondLensResult/bondLensApplied/bondLensStale are computed once
                   above (near holdingsFor) and shared with the Portfolio Actions
                   sectorTargets merge further below. */}
                <div className="px-5 py-4 border-b border-ink-line">
                  <div className="flex items-center justify-between mb-3 gap-3">
                    <div>
                      <div className="flex items-center gap-1.5">
                        <p className="label text-[10px]">Bond Lens Overlay</p>
                        <StageInfoIcon
                          active={bondLensInfoOpen}
                          onClick={() => setBondLensInfoOpen((v) => !v)}
                          label="About this signal's evidence"
                        />
                      </div>
                      {latestBondLensSignal && (
                        <p className="text-[10px] text-paper-dim/60 mt-0.5">
                          Stance <span className="text-paper font-medium">{latestBondLensSignal.duration_stance ?? "—"}</span>
                          {" · "}duration ×{isFinite(Number(latestBondLensSignal.duration_multiplier)) ? Number(latestBondLensSignal.duration_multiplier).toFixed(2) : "—"}
                          {" · "}<span className={pf.use_bond_lens_overlay ? "text-gain" : "text-paper-dim"}>{pf.use_bond_lens_overlay ? "overlay on" : "overlay off"}</span>
                        </p>
                      )}
                    </div>
                  </div>

                  {/* Honest-framing tooltip (click-to-reveal, same StageInfoIcon pattern as
                     app/big-cycle/page.jsx's stage definitions) -- Phase E's own verdict on
                     the duration-score edge, verbatim. */}
                  {bondLensInfoOpen && (
                    <div className="mb-3 p-3 rounded-lg border border-ink-line bg-ink text-[11px] leading-relaxed text-paper-dim">
                      No variant beats constant duration by more than about 0.1 Sharpe; differences are within
                      noise. Valuation-only is adopted as a modest, economically grounded tilt, not a proven edge.
                    </div>
                  )}

                  {!pf.use_bond_lens_overlay ? (
                    <p className="text-xs text-paper-dim italic">Off — enable in portfolio settings to tilt bond-sleeve duration with this signal.</p>
                  ) : !latestBondLensSignal ? (
                    <p className="text-xs text-paper-dim italic">No Bond Lens signal available yet.</p>
                  ) : !bondLensResult ? null : (
                    <>
                      {bondLensStale && (
                        <p className="text-xs text-brass-soft mb-3 leading-relaxed">
                          Signal stale — as of {latestBondLensSignal.as_of_date}, more than 10 days old. Holding last targets; duration tilt not applied.
                        </p>
                      )}
                      {bondLensTermPremiumDegraded && (
                        <p className="text-xs text-brass-soft mb-3 leading-relaxed">
                          ACM term premium is stale (&gt;10 business days) — valuation is now the sole driver of
                          duration_score, so a stale ACM reading means a stale stance. Falling back to THREEFYTP10.
                        </p>
                      )}

                      <BondLensSleeveDetail result={bondLensResult} signalRow={latestBondLensSignal} />
                    </>
                  )}
                </div>

                {/* Portfolio Actions — resize_overlay and regime_driven
                   portfolios. Same computeAllocationDeltas call + row/badge
                   rendering already shipped on /macro's QuadrantCard, scoped
                   here to this portfolio's own holdings/target_allocations
                   instead of the global combined set. Both exposureMultipliers
                   (per-symbol resize overlay, e.g. VTI/GLD's already-backtested
                   trend/vol-regime rules) and sectorTargets (the static
                   regime-keyed equity-sector tilt for "All Weather With
                   Equity Tilting", see portfolio_sector_targets) are applied
                   unconditionally now, not gated by strategy_framework —
                   each is independently a no-op when its data is empty
                   (exposureMultipliers is only ever populated for symbols
                   with a real backtested rule; sectorTargets only for the
                   one portfolio with rows in that table), so a regime_driven
                   portfolio like All Weather Alpha correctly gets its VTI/GLD
                   resize overlay without needing its own separate framework.

                   Weight freed up by a resized leg (e.g. Gold cut to 0% of
                   its 12% target) doesn't just vanish — it needs somewhere
                   to sit, same as the kiss-portfolio-backtest's own design
                   (freed weight parks in the liquidity sleeve). Computed
                   here as each bucket's target times (1 - its holdings'
                   average exposure multiplier), summed and added to the
                   "cash" bucket target before the real computeAllocationDeltas
                   call — cash's own holdings (e.g. USFR) aren't themselves
                   resize-monitored so they keep multiplier 1 and absorb the
                   full top-up.

                   byKeyTotals intentionally includes zero-value holdings
                   (no val>0 filter) — a bucket like Gold can be entirely
                   unheld right now (GLDM already sold to $0, matching its
                   own live "Reduced" signal) while still needing its
                   multiplier known for the freed-weight sum above.

                   computeAllocationDeltas is called here with
                   includeZeroValueHoldings — a symbol linked to this
                   portfolio but currently at $0 (e.g. GLDM, resized to 0% by
                   its own live signal) still shows up as its own actionRow
                   (Reduced badge, $0/0% Hold) instead of silently vanishing.
                   buyRows is then only buckets with NO linked holding at
                   all, so there's no double-counting against the specific
                   per-symbol row above. */}
                {(pf.strategy_framework === "resize_overlay" || pf.strategy_framework === "regime_driven") && (() => {
                  const rawTargets = pf.target_allocations || {};

                  // Portfolio Actions is the single actionable recommendation for
                  // this portfolio — when the Market Conditions overlay is on for
                  // it, its equity-only cut has to be folded in here too (via the
                  // same combineAllOverlays used by the Market Conditions Overlay
                  // card above), not just resize x capex. Otherwise this table
                  // silently disagrees with what that card says the portfolio
                  // should look like, and — critically — turning the flag OFF
                  // doesn't change this table at all, so it has to be correct on
                  // its own regardless of the flag.
                  const capexAppliedHere = capexOverlayApplied;
                  const portfolioActionsMultipliers = pf.use_market_overlay && latestMarketScore
                    ? combineAllOverlays(
                        resizeExposureMultipliers, capexOverlay.bySymbol,
                        marketOverlayMultipliersBySymbol(hs, Number(latestMarketScore.exposure_multiplier), EQUITY_KEYS),
                        capexAppliedHere
                      ).multipliers
                    : exposureMultipliers;

                  const byKeyTotals = {};
                  for (const h of hs) {
                    const key = resolveSimulatorKey(h);
                    if (!key) continue;
                    const val = Number(h.current_value ?? 0);
                    const mult = portfolioActionsMultipliers[h.symbol] ?? 1;
                    if (!byKeyTotals[key]) byKeyTotals[key] = { total: 0, weightedMultSum: 0, count: 0, multSum: 0 };
                    byKeyTotals[key].total += val;
                    byKeyTotals[key].weightedMultSum += val * mult;
                    byKeyTotals[key].count += 1;
                    byKeyTotals[key].multSum += mult;
                  }
                  const avgMultFor = (key) => {
                    const bt = byKeyTotals[key];
                    if (!bt) return 1;
                    return bt.total > 0 ? bt.weightedMultSum / bt.total : (bt.count > 0 ? bt.multSum / bt.count : 1);
                  };
                  let freedPct = 0;
                  for (const [key, pct] of Object.entries(rawTargets)) {
                    if (key === "cash" || !byKeyTotals[key]) continue;
                    freedPct += pct * (1 - avgMultFor(key));
                  }
                  const effectiveTargets = freedPct > 0 ? { ...rawTargets, cash: (rawTargets.cash ?? 0) + freedPct } : rawTargets;

                  // Bond Lens (Phase D) — only merged in when ON and not stale
                  // (bondLensApplied, computed above near holdingsFor); otherwise this is
                  // the exact same `sectorTargets` object/reference as before, so an
                  // off (or stale) portfolio's action rows are byte-identical to a build
                  // without Bond Lens (docs/specs/bond-lens.md §6.7 acceptance test).
                  const sectorTargetsWithBondLens = bondLensApplied && bondLensResult
                    ? { ...sectorTargets, ...bondLensSectorTargetsForPortfolioActions }
                    : sectorTargets;

                  const { actionRows, buyRows: rawBuyRows, unheldSectorTargets } = computeAllocationDeltas(
                    hs, effectiveTargets,
                    { illiquidKeys: ILLIQUID_KEYS, exposureMultipliers: portfolioActionsMultipliers, sectorTargets: sectorTargetsWithBondLens, includeZeroValueHoldings: true }
                  );
                  // No per-row exposure-multiplier scaling needed here anymore:
                  // with includeZeroValueHoldings, buyRows only contains
                  // buckets with NO linked holding at all (a resized-to-zero
                  // bucket like Gold now surfaces as its own actionRow via
                  // GLDM instead), so avgMultFor(r.key) would always be 1.
                  const buyRows = rawBuyRows.filter((r) => r.targetPct >= 0.05);
                  if (actionRows.length === 0 && buyRows.length === 0 && unheldSectorTargets.length === 0) return null;
                  return (
                    <div className="px-5 py-4 border-b border-ink-line">
                      <p className="label mb-3">Portfolio Actions</p>
                      {pf.use_market_overlay && latestMarketScore && (() => {
                        const meta = TIER_META[latestMarketScore.tier] ?? TIER_META.NORMAL;
                        return (
                          <p className="text-[11px] text-paper-dim mb-3 leading-relaxed">
                            <a href="/market-conditions" className="text-brass-soft hover:text-brass">Market Conditions overlay</a>
                            {" · "}<span className={meta.tone}>{meta.label}</span> (×{Number(latestMarketScore.exposure_multiplier).toFixed(2)})
                            {" · included below"}
                          </p>
                        );
                      })()}
                      {capexRows.length > 0 && (() => {
                        const held = new Set(hs.map((h) => h.symbol));
                        const cuts = capexRows.filter((r) => held.has(r.symbol) && Number(r.exposure_multiplier) < 0.995);
                        const r0 = capexRows[0];
                        const meta = CAPEX_REGIME_META[r0.regime_key] ?? CAPEX_REGIME_META.boom;
                        return (
                          <p className="text-[11px] text-paper-dim mb-3 leading-relaxed">
                            <a href="/ai-capex" className="text-brass-soft hover:text-brass">AI Capex overlay</a>
                            {" · "}<span className={meta.tone}>{meta.label}</span> (CCSI {Number(r0.ccsi).toFixed(2)})
                            {" · "}{capexOverlayApplied
                              ? "applied"
                              : capexShadowBlocked
                                ? <span className="text-brass-soft">Shadow — not applied</span>
                                : <span className="text-brass-soft">off for this portfolio</span>}
                            {" · "}{cuts.length === 0
                              ? "no cuts to this portfolio's holdings"
                              : `${capexOverlayApplied ? "cutting" : "would cut"} ${cuts.map((c) => `${c.symbol} ×${Number(c.exposure_multiplier).toFixed(2)}`).join(", ")}`}
                          </p>
                        );
                      })()}
                      {bondLensApplied && bondLensResult && (bondLensBadgeSymbols.size > 0 || bondLensSubstituteBuckets.size > 0) && (
                        <p className="text-[11px] text-paper-dim mb-3 leading-relaxed">
                          <a href="/bond-lens" className="text-brass-soft hover:text-brass">Bond Lens overlay</a>
                          {" · "}
                          <span className={latestBondLensSignal?.duration_stance === "Extend" ? "text-gain" : latestBondLensSignal?.duration_stance === "Short" ? "text-loss" : "text-paper-dim"}>
                            {latestBondLensSignal?.duration_stance ?? bondLensResult.stance ?? "—"}
                          </span>
                          {" ×"}{Number(latestBondLensSignal?.duration_multiplier ?? bondLensResult.multiplier ?? 1).toFixed(2)}
                          {" · included below"}
                        </p>
                      )}
                      <div className="border border-ink-line rounded-lg overflow-hidden text-[11px]">
                        <div className="grid grid-cols-[1fr_auto_auto_auto_auto] gap-x-3 px-3 py-1.5 bg-ink-soft/50 border-b border-ink-line text-[10px] text-paper-dim">
                          <span>Holding</span>
                          <span className="text-right">Current</span>
                          <span className="text-right">Cur %</span>
                          <span>Action</span>
                          <span className="text-right">New %</span>
                        </div>
                        {actionRows.map((r) => {
                          const delta = r.deltaVal;
                          const absD = Math.abs(delta);
                          // isNoop still dims the styling for immaterial moves
                          // (<0.5% of the portfolio); the label itself always
                          // shows the real direction + dollar amount down to $1
                          // rather than a bare "Hold" that hides where a small
                          // freed/displaced amount actually landed.
                          const isNoop = absD < s.totalValue * 0.005;
                          let actionLabel, actionClass;
                          if (r.isIlliquid && delta < 0) {
                            actionLabel = "Illiquid — hold";
                            actionClass = "text-paper-dim italic";
                          } else if (absD < 1) {
                            actionLabel = "Hold";
                            actionClass = "text-paper-dim";
                          } else if (delta > 0) {
                            actionLabel = `Add $${absD < 1000 ? absD.toFixed(0) : (absD / 1000).toFixed(1) + "k"}`;
                            actionClass = isNoop ? "text-paper-dim" : "text-gain";
                          } else {
                            actionLabel = `Sell $${absD < 1000 ? absD.toFixed(0) : (absD / 1000).toFixed(1) + "k"}`;
                            actionClass = isNoop ? "text-paper-dim" : "text-loss";
                          }
                          const resize = resizeSignals[r.symbol];
                          const isResized = resize && resize.reduced;
                          const hasBondLensBadge = bondLensBadgeSymbols.has(r.symbol);
                          return (
                            <div key={`${r.symbol}-${r.key}`} className="grid grid-cols-[1fr_auto_auto_auto_auto] gap-x-3 px-3 py-2 border-b border-ink-line/50 items-center">
                              <span className="min-w-0">
                                <span className="font-medium text-paper truncate block">
                                  {r.symbol}
                                  {hasBondLensBadge && (
                                    <span
                                      className="ml-1.5 text-[8px] font-bold uppercase tracking-wide text-brass-soft border border-brass/40 rounded px-1 py-0.5 align-middle"
                                      title="Target changed by the Bond Lens overlay"
                                    >
                                      BL
                                    </span>
                                  )}
                                </span>
                                {isResized && (
                                  <span
                                    className="text-[9px] text-brass-soft/80 block truncate"
                                    title={resize.confidence_note ?? undefined}
                                  >
                                    Reduced — {resize.rule_type === "trend_ma" ? "trend" : resize.rule_type === "vol_regime" ? "vol regime" : "drawdown"} · {(r.exposureMultiplier * 100).toFixed(0)}% of target
                                  </span>
                                )}
                              </span>
                              <span className="num text-paper-dim text-right">
                                {r.currentVal < 1000 ? `$${r.currentVal.toFixed(0)}` : `$${(r.currentVal / 1000).toFixed(1)}k`}
                              </span>
                              <span className="num text-paper-dim text-right">{r.currentPct.toFixed(1)}%</span>
                              <span className={`${actionClass} font-medium`}>{actionLabel}</span>
                              <span className={`num text-right ${isNoop || (r.isIlliquid && delta < 0) ? "text-paper-dim" : delta > 0 ? "text-gain" : "text-loss"}`}>
                                {(r.isIlliquid && delta < 0 ? r.currentPct : r.newPct).toFixed(1)}%
                              </span>
                            </div>
                          );
                        })}
                        {buyRows.length > 0 && (
                          <>
                            <div className="px-3 py-1.5 bg-ink-soft/30 border-b border-ink-line text-[10px] text-paper-dim font-medium">
                              Recommendations — no current holding
                            </div>
                            {buyRows.map((r) => (
                              <div key={r.key} className="grid grid-cols-[1fr_auto_auto_auto_auto] gap-x-3 px-3 py-2 border-b border-ink-line/50 last:border-0 items-center">
                                <span className="font-medium text-paper truncate">{r.label}</span>
                                <span className="num text-paper-dim text-right">—</span>
                                <span className="num text-paper-dim text-right">0.0%</span>
                                <span className="text-gain font-medium">Add ${r.targetVal < 1000 ? r.targetVal.toFixed(0) : (r.targetVal / 1000).toFixed(1) + "k"}</span>
                                <span className="num text-right text-gain">{r.targetPct.toFixed(1)}%</span>
                              </div>
                            ))}
                          </>
                        )}
                        {unheldSectorTargets.length > 0 && (
                          <>
                            <div className="px-3 py-1.5 bg-ink-soft/30 border-b border-ink-line text-[10px] text-paper-dim font-medium">
                              Sector targets — not yet held
                            </div>
                            {unheldSectorTargets.map((r) => (
                              <div key={r.symbol} className="grid grid-cols-[1fr_auto_auto_auto_auto] gap-x-3 px-3 py-2 border-b border-ink-line/50 last:border-0 items-center">
                                <span className="font-medium text-paper truncate">{r.symbol}</span>
                                <span className="num text-paper-dim text-right">—</span>
                                <span className="num text-paper-dim text-right">0.0%</span>
                                <span className="text-paper-dim font-medium">unheld target</span>
                                <span className="num text-right text-paper-dim">{r.targetPct.toFixed(1)}%</span>
                              </div>
                            ))}
                          </>
                        )}
                      </div>
                    </div>
                  );
                })()}

                {/* Holdings grouped by simulator bucket */}
                <div className="px-5 py-4">
                  <p className="label mb-3">Holdings ({hs.length})</p>
                  {hs.length === 0 ? (
                    <div className="card p-6 text-center">
                      <p className="text-paper-dim text-sm">No holdings assigned yet.</p>
                      <p className="text-xs text-paper-dim mt-1">Open a holding from the Holdings page and assign it to this portfolio.</p>
                    </div>
                  ) : (() => {
                    // Group by BW simulator bucket in canonical order
                    const byKey = {};
                    for (const h of hs) {
                      const key = resolveSimulatorKey(h) ?? "unassigned";
                      if (!byKey[key]) byKey[key] = [];
                      byKey[key].push(h);
                    }
                    const groups = [
                      ...SIMULATOR_KEYS.map(({ key, label }) => ({ key, label, items: byKey[key] ?? [] })).filter(g => g.items.length > 0),
                      ...(byKey.unassigned?.length ? [{ key: "unassigned", label: "Unassigned", items: byKey.unassigned }] : []),
                    ];

                    // Total gain per holding = cap gain + dividends + interest - fees
                    const holdingTotalGain = (h) =>
                      Number(h.net_gain ?? 0) + Number(h.total_dividends ?? 0) + Number(h.total_interest ?? 0) - Number(h.total_fees ?? 0);
                    const holdingReturnPct = (h) => {
                      // Lifetime capital deployed, not the current-lot-only
                      // cost_basis — holdingTotalGain already folds in
                      // realized gains from closed-and-reopened lots.
                      const cb = Number(h.total_buy_cost ?? 0);
                      return cb > 0 ? (holdingTotalGain(h) / cb) * 100 : null;
                    };

                    return (
                      <div className="overflow-x-auto">
                        <table className="w-full text-xs">
                          <thead>
                            <tr className="border-b border-ink-line">
                              <th className="label text-left font-medium py-2 pr-3">Symbol</th>
                              <th className="label text-left font-medium py-2 pr-3">Account</th>
                              <th className="label text-right font-medium py-2 pr-2">Value</th>
                              <th className="label text-right font-medium py-2 pr-2">Cost Basis</th>
                              <th className="label text-right font-medium py-2 pr-2">Total Gain</th>
                              <th className="label text-right font-medium py-2 pr-2">Return %</th>
                              <th className="label text-right font-medium py-2 pr-2">Exp. Income</th>
                              <th className="label text-right font-medium py-2 pr-2">Day Chg</th>
                              <th className="label text-right font-medium py-2">Day Chg %</th>
                            </tr>
                          </thead>
                          <tbody>
                            {groups.map(({ key, label, items }) => {
                              const groupValue     = items.reduce((sum, h) => sum + Number(h.current_value ?? 0), 0);
                              const groupCost      = items.reduce((sum, h) => sum + Number(h.cost_basis ?? 0), 0);
                              // Lifetime capital deployed — see holdingReturnPct.
                              const groupLifetimeCost = items.reduce((sum, h) => sum + Number(h.total_buy_cost ?? 0), 0);
                              const groupPct       = s.totalValue > 0 ? (groupValue / s.totalValue) * 100 : 0;
                              const groupTotalGain = items.reduce((sum, h) => sum + holdingTotalGain(h), 0);
                              const groupReturnPct = groupLifetimeCost > 0 ? (groupTotalGain / groupLifetimeCost) * 100 : null;
                              const groupDayChgItems = items.filter(h => snapMap[h.id] != null);
                              const groupDayChg = groupDayChgItems.length > 0
                                ? groupDayChgItems.reduce((sum, h) => sum + Number(h.current_value ?? 0) - snapMap[h.id], 0)
                                : null;
                              const groupPrevValue = groupDayChgItems.reduce((sum, h) => sum + snapMap[h.id], 0);
                              const groupDayChgPct = groupDayChg != null && groupPrevValue > 0
                                ? (groupDayChg / groupPrevValue) * 100
                                : null;
                              const groupExpIncome = items.reduce((sum, h) => {
                                const y = h.dividend_yield ?? h.interest_rate;
                                return y != null ? sum + Number(h.current_value ?? 0) * Number(y) / 100 : sum;
                              }, 0);
                              const groupHasYield = items.some(h => h.dividend_yield != null || h.interest_rate != null);
                              const isExpanded     = expandedBuckets.has(key);
                              const toggle = () => setExpandedBuckets((prev) => {
                                const next = new Set(prev);
                                if (next.has(key)) next.delete(key); else next.add(key);
                                return next;
                              });
                              const hasTargets = pf.target_allocations && Object.keys(pf.target_allocations).length > 0;
                              const targetPct  = hasTargets ? (Number(pf.target_allocations[key]) || 0) : null;
                              const diffPct    = targetPct != null ? groupPct - targetPct : null;
                              return [
                                /* Group header — clickable to expand/collapse */
                                <tr
                                  key={`g-${key}`}
                                  className="bg-ink/40 border-y border-ink-line cursor-pointer select-none hover:bg-ink/60 transition-colors"
                                  onClick={toggle}
                                >
                                  <td colSpan={2} className="py-1.5 pr-3">
                                    <div className="flex items-center gap-2.5">
                                      <svg
                                        className={`w-3 h-3 text-paper-dim shrink-0 transition-transform duration-150 ${isExpanded ? "rotate-90" : ""}`}
                                        viewBox="0 0 12 12" fill="none"
                                      >
                                        <path d="M4 2l4 4-4 4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
                                      </svg>
                                      <span className="label text-[11px] font-semibold text-brass-soft">{label}</span>
                                      <div className="relative flex-1 max-w-[100px] h-1.5 bg-ink-line rounded-full overflow-hidden">
                                        <div className="h-full bg-brass/60 rounded-full" style={{ width: `${Math.min(groupPct, 100)}%` }} />
                                        {targetPct != null && targetPct > 0 && (
                                          <div className="absolute inset-y-0 w-px bg-white/60" style={{ left: `${Math.min(targetPct, 100)}%` }} />
                                        )}
                                      </div>
                                      <span className="num text-[11px] font-semibold text-paper">{groupPct.toFixed(1)}%</span>
                                      {targetPct != null && (
                                        <span className={`text-[10px] tabular-nums ${
                                          diffPct >  2 ? "text-loss" :
                                          diffPct < -2 ? "text-gain" :
                                          "text-paper-dim"
                                        }`}>
                                          / {targetPct}% tgt
                                        </span>
                                      )}
                                      <span className="label text-[10px] text-paper-dim">{items.length} holding{items.length !== 1 ? "s" : ""}</span>
                                    </div>
                                  </td>
                                  <td className="num text-right py-1.5 pr-2 text-[11px] font-semibold">{usd(groupValue)}</td>
                                  <td className="num text-right py-1.5 pr-2 text-[11px] text-paper-dim">{usd(groupCost)}</td>
                                  <td className={`num text-right py-1.5 pr-2 text-[11px] font-semibold ${gainCls(groupTotalGain)}`}>
                                    {groupTotalGain > 0 ? "+" : ""}{usd(groupTotalGain)}
                                  </td>
                                  <td className={`num text-right py-1.5 pr-2 text-[11px] font-semibold ${gainCls(groupReturnPct)}`}>
                                    {fmtPct(groupReturnPct)}
                                  </td>
                                  <td className="num text-right py-1.5 pr-2 text-[11px] font-semibold text-brass-soft">
                                    {groupHasYield ? usd(groupExpIncome) : "—"}
                                  </td>
                                  <td className={`num text-right py-1.5 pr-2 text-[11px] font-semibold ${gainCls(groupDayChg)}`}>
                                    {groupDayChg == null ? "—" : `${groupDayChg > 0 ? "+" : ""}${usd(groupDayChg)}`}
                                  </td>
                                  <td className={`num text-right py-1.5 text-[11px] font-semibold ${gainCls(groupDayChgPct)}`}>
                                    {groupDayChgPct == null ? "—" : `${groupDayChgPct > 0 ? "+" : ""}${groupDayChgPct.toFixed(2)}%`}
                                  </td>
                                </tr>,
                                /* Holding rows — only rendered when expanded */
                                ...(isExpanded ? items.map((h) => {
                                  const dayChg    = snapMap[h.id] != null ? Number(h.current_value ?? 0) - snapMap[h.id] : null;
                                  const snapPrice = snapPriceMap[h.id];
                                  const dayChgPct = dayChg != null && snapMap[h.id] > 0 ? (dayChg / snapMap[h.id]) * 100 : null;
                                  const tGain  = holdingTotalGain(h);
                                  const retPct = holdingReturnPct(h);
                                  const hYield = h.dividend_yield ?? h.interest_rate;
                                  const expIncome = hYield != null ? Number(h.current_value ?? 0) * Number(hYield) / 100 : null;
                                  return (
                                    <tr key={h.id} className="border-b border-ink-line/40 last:border-0 hover:bg-ink-soft/40 transition-colors cursor-pointer" onClick={() => setDetailHolding(h)}>
                                      <td className="py-2 pr-3 pl-5">
                                        <span className="font-medium">{h.symbol}</span>
                                        {h.name && <span className="block text-[10px] text-paper-dim leading-tight">{h.name}</span>}
                                      </td>
                                      <td className="py-2 pr-3 pl-3 text-paper-dim">{h.account_id ? (accountMap[h.account_id] ?? "—") : "—"}</td>
                                      <td className="num text-right py-2 pr-2">{usd(h.current_value)}</td>
                                      <td className="num text-right py-2 pr-2 text-paper-dim">{usd(h.cost_basis)}</td>
                                      <td className={`num text-right py-2 pr-2 ${gainCls(tGain)}`}>{tGain > 0 ? "+" : ""}{usd(tGain)}</td>
                                      <td className={`num text-right py-2 pr-2 ${gainCls(retPct)}`}>{fmtPct(retPct)}</td>
                                      <td className="num text-right py-2 pr-2 text-brass-soft">
                                        {expIncome != null ? usd(expIncome) : "—"}
                                      </td>
                                      <td className={`num text-right py-2 pr-2 ${gainCls(dayChg)}`}>
                                        {dayChg == null ? "—" : `${dayChg > 0 ? "+" : ""}${usd(dayChg)}`}
                                      </td>
                                      <td className={`num text-right py-2 ${gainCls(dayChgPct)}`}>
                                        {dayChgPct == null ? "—" : `${dayChgPct > 0 ? "+" : ""}${dayChgPct.toFixed(2)}%`}
                                      </td>
                                    </tr>
                                  );
                                }) : []),
                              ];
                            })}
                          </tbody>
                          <tfoot className="border-t-2 border-ink-line">
                            <tr>
                              <td colSpan={2} className="py-2 label text-[10px]">Total ({hs.length} holdings)</td>
                              <td className="num text-right py-2 pr-2 font-medium">{usd(s.totalValue)}</td>
                              <td className="num text-right py-2 pr-2 text-paper-dim">{usd(s.costBasis)}</td>
                              <td className={`num text-right py-2 pr-2 font-medium ${gainCls(s.totalGain)}`}>
                                {s.totalGain > 0 ? "+" : ""}{usd(s.totalGain)}
                              </td>
                              <td className={`num text-right py-2 pr-2 font-medium ${gainCls(s.returnPct)}`}>
                                {fmtPct(s.returnPct)}
                              </td>
                              <td className="num text-right py-2 pr-2 font-medium text-brass-soft">
                                {(() => {
                                  const total = hs.reduce((sum, h) => {
                                    const y = h.dividend_yield ?? h.interest_rate;
                                    return y != null ? sum + Number(h.current_value ?? 0) * Number(y) / 100 : sum;
                                  }, 0);
                                  return hs.some(h => h.dividend_yield != null || h.interest_rate != null) ? usd(total) : "—";
                                })()}
                              </td>
                              <td className={`num text-right py-2 pr-2 font-medium ${gainCls(s.dayChg)}`}>
                                {s.dayChg == null ? "—" : `${s.dayChg > 0 ? "+" : ""}${usd(s.dayChg)}`}
                              </td>
                              <td className={`num text-right py-2 font-medium ${gainCls(s.dayChg)}`}>
                                {(() => {
                                  const prevTotal = hs.reduce((sum, h) => snapMap[h.id] != null ? sum + snapMap[h.id] : sum, 0);
                                  const pct = s.dayChg != null && prevTotal > 0 ? (s.dayChg / prevTotal) * 100 : null;
                                  return pct == null ? "—" : `${pct > 0 ? "+" : ""}${pct.toFixed(2)}%`;
                                })()}
                              </td>
                            </tr>
                          </tfoot>
                        </table>
                      </div>
                    );
                  })()}
                </div>
              </>
            );
          })()}
        </div>
      </div>

      {/* ── Create / Edit drawer ───────────────────────────────────────────── */}
      <div className={`fixed inset-0 z-40 ${editingPortfolio ? "" : "pointer-events-none"}`}>
        <div
          className={`absolute inset-0 bg-ink/70 transition-opacity ${editingPortfolio ? "opacity-100" : "opacity-0"}`}
          onClick={() => setEditingPortfolio(null)}
        />
        <div className={`absolute right-0 top-0 h-full w-full max-w-sm bg-ink-soft border-l border-ink-line p-5 space-y-4 overflow-y-auto transition-transform duration-300 ${editingPortfolio ? "translate-x-0" : "translate-x-full"}`}>
          {editingPortfolio && (
            <>
              <div className="flex items-center justify-between">
                <p className="font-medium">{editingPortfolio === "new" ? "New portfolio" : "Edit portfolio"}</p>
                <button onClick={() => setEditingPortfolio(null)} className="text-paper-dim hover:text-paper" aria-label="Close">✕</button>
              </div>

              <div>
                <label className="label block mb-1.5">Portfolio name</label>
                <input
                  className="field"
                  placeholder="e.g. Dalio All Weather"
                  value={form.portfolio_name}
                  onChange={(e) => setForm((f) => ({ ...f, portfolio_name: e.target.value }))}
                />
              </div>

              <div>
                <label className="label block mb-1.5">Description</label>
                <input
                  className="field"
                  placeholder="Short one-line summary"
                  value={form.description}
                  onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
                />
              </div>

              <div>
                <label className="label block mb-1.5">Strategy detail</label>
                <textarea
                  className="field min-h-[140px] resize-y"
                  placeholder="Describe the investment thesis, allocation rules, or target weights…"
                  value={form.strategy_detail}
                  onChange={(e) => setForm((f) => ({ ...f, strategy_detail: e.target.value }))}
                />
              </div>

              <div>
                <label className="label block mb-1.5">Strategy Framework</label>
                <select
                  className="field"
                  value={form.strategy_framework}
                  onChange={(e) => setForm((f) => ({ ...f, strategy_framework: e.target.value }))}
                >
                  <option value="">Auto-detect from strategy text (default)</option>
                  <option value="static">Static — regime-agnostic (e.g. All Weather, risk parity)</option>
                  <option value="tactical">Tactical — discretionary regime-responsive tilts</option>
                  <option value="regime_driven">Regime-driven — target allocations auto-follow the Forward Signal</option>
                  <option value="resize_overlay">Resize overlay — per-holding VAMS-style risk signal scales target allocations</option>
                </select>
                <p className="text-[10px] text-paper-dim/60 mt-1">
                  {form.strategy_framework === "regime_driven"
                    ? "Target Allocations below are managed automatically once saved — a daily job tracks the Forward Signal (6-18mo leading-indicator composite) and shifts targets only once a new regime has held 30 consecutive days AND Forward Signal confidence is at least 60% (avoids both whipsaw and low-conviction commitments). Manual edits below will be overwritten."
                    : form.strategy_framework === "resize_overlay"
                    ? "Target Allocations below are set manually (same as Static/Tactical — not auto-managed). Once saved, a Portfolio Actions section appears below showing each holding's target scaled down by its own calibrated risk-state signal (asset_resize_rule_config) when one exists for that symbol — e.g. a holding currently flagged \"Reduced\" gets a smaller effective target than the raw bucket %. Mutually exclusive with Regime-driven under the current single-framework field — a portfolio can't be both at once yet."
                    : "Determines how Daily Analysis reasons about rebalancing vs. tactical tilts. Leave on auto-detect unless you want it locked explicitly."}
                </p>
              </div>

              <div>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.use_market_overlay}
                    onChange={(e) => setForm((f) => ({ ...f, use_market_overlay: e.target.checked }))}
                  />
                  <span className="label">Market Conditions overlay</span>
                </label>
                <p className="text-[10px] text-paper-dim/60 mt-1">
                  Independent of Strategy Framework — works alongside any of the above. When on, the risk-parity
                  solver runs unchanged first, then every holding classified as equity (US, international, EM) is
                  multiplied by the latest daily exposure multiplier from the Market Conditions dashboard, and the
                  freed weight is added to cash. A recommendation only — never an order. Overlay validated on broad
                  U.S. and developed-market indexes; untested on concentrated sleeves.
                </p>
              </div>

              <div>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.use_capex_overlay}
                    onChange={(e) => setForm((f) => ({ ...f, use_capex_overlay: e.target.checked }))}
                  />
                  <span className="label">AI Capex Cycle overlay</span>
                </label>
                <p className="text-[10px] text-paper-dim/60 mt-1">
                  Per-portfolio, independent of the site-wide shadow-mode setting on{" "}
                  <a href="/ai-capex" className="text-brass-soft hover:text-brass">/ai-capex</a> — turning this on
                  applies that overlay's per-symbol cuts to THIS portfolio's own Portfolio Actions and Market
                  Conditions Overlay math regardless of whether it's globally applied yet. Downside-only (never
                  raises a target above its base) and combines multiplicatively with the resize overlay, same as
                  everywhere else it's used.
                </p>
              </div>

              <div>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={form.use_bond_lens_overlay}
                    onChange={(e) => setForm((f) => ({ ...f, use_bond_lens_overlay: e.target.checked }))}
                  />
                  <span className="label">Bond Lens overlay</span>
                </label>
                <p className="text-[10px] text-paper-dim/60 mt-1">
                  Tilts bond-sleeve duration based on valuation; display-only instrument/maturity signals — see{" "}
                  docs/specs/bond-lens.md.
                </p>
              </div>

              {/* Bond Lens settings (Phase D, Step 3, §8) -- expandable, visible only
                 while the overlay checkbox above is on (settings are moot otherwise),
                 hidden entirely for a brand-new portfolio (no portfolio_id yet to
                 upsert bond_lens_portfolio_settings against). Its own separate save
                 action/table from the main portfolio Save below -- clearer than
                 folding a second upsert into that button, and lets settings be saved
                 (and the card/preview recomputed) without going through the
                 preview-before-enable flow, which only concerns the on/off flag. */}
              {form.use_bond_lens_overlay && editingPortfolio !== "new" && (
                <div className="border border-ink-line rounded-lg">
                  <button
                    type="button"
                    onClick={() => setBlSettingsExpanded((v) => !v)}
                    className="w-full flex items-center justify-between px-3 py-2 text-left"
                  >
                    <span className="label text-[10px]">Bond Lens settings</span>
                    <span className="text-paper-dim text-xs">{blSettingsExpanded ? "▾" : "▸"}</span>
                  </button>

                  {blSettingsExpanded && (
                    <div className="px-3 pb-3 space-y-3 border-t border-ink-line pt-3">
                      <div>
                        <label className="label block mb-1.5 text-[10px]">Benchmark duration</label>
                        <div className="flex items-center gap-2">
                          <input
                            type="number" min="0" step="0.1"
                            className="field w-20 py-1.5 px-2 text-xs"
                            placeholder="auto"
                            value={blForm.benchmark_duration}
                            onChange={(e) => setBlForm((f) => ({ ...f, benchmark_duration: e.target.value }))}
                          />
                          <span className="text-xs text-paper-dim">years</span>
                        </div>
                        <p className="text-[10px] text-paper-dim/60 mt-1">
                          Blank uses the sleeve's own duration under the portfolio's strategic allocation as the
                          benchmark — "Neutral" then leaves the sleeve exactly where it already sits.
                        </p>
                      </div>

                      <div>
                        <label className="flex items-center gap-2 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={blForm.include_credit}
                            onChange={(e) => setBlForm((f) => ({ ...f, include_credit: e.target.checked }))}
                          />
                          <span className="label text-[10px]">Include credit</span>
                        </label>
                        <p className="text-[10px] text-paper-dim/60 mt-1">
                          Brings agency MBS/IG corporate/munis into the sleeve (duration only adjusted, credit
                          exposure untouched). Off by default — Phase E found the overlay is a wash on Treasury+TIPS
                          and harmful on a high-yield-proxy sleeve.
                        </p>
                      </div>

                      <div>
                        <label className="label block mb-1.5 text-[10px]">Eligible instruments — nb bucket</label>
                        <div className="flex flex-wrap gap-2">
                          {eligibleInstrumentOptions.nb.map((sym) => (
                            <label key={sym} className="flex items-center gap-1 text-xs text-paper-dim cursor-pointer">
                              <input
                                type="checkbox"
                                checked={blForm.eligible_nb.includes(sym)}
                                onChange={(e) => setBlForm((f) => ({
                                  ...f,
                                  eligible_nb: e.target.checked ? [...f.eligible_nb, sym] : f.eligible_nb.filter((s) => s !== sym),
                                }))}
                              />
                              {sym}
                            </label>
                          ))}
                        </div>
                        {blForm.eligible_nb.includes("EDV") && (
                          <p className="text-[11px] text-loss font-medium mt-1.5 px-2 py-1 rounded border border-loss/40 bg-loss/10">
                            EDV — Zero-coupon strips: roughly 1.6× TLT's rate sensitivity.
                          </p>
                        )}
                        <p className="text-[10px] text-paper-dim/60 mt-1">
                          Substitute instruments the solver may introduce to reach a target duration within the nb
                          (nominal/bills/aggregate) bucket, beyond what's currently held.
                        </p>
                      </div>

                      <div>
                        <label className="label block mb-1.5 text-[10px]">Eligible instruments — tip bucket</label>
                        <div className="flex flex-wrap gap-2">
                          {eligibleInstrumentOptions.tip.map((sym) => (
                            <label key={sym} className="flex items-center gap-1 text-xs text-paper-dim cursor-pointer">
                              <input
                                type="checkbox"
                                checked={blForm.eligible_tip.includes(sym)}
                                onChange={(e) => setBlForm((f) => ({
                                  ...f,
                                  eligible_tip: e.target.checked ? [...f.eligible_tip, sym] : f.eligible_tip.filter((s) => s !== sym),
                                }))}
                              />
                              {sym}
                            </label>
                          ))}
                        </div>
                        <p className="text-[10px] text-paper-dim/60 mt-1">
                          Same, for the TIPS bucket.
                        </p>
                      </div>

                      <div>
                        <label className="label block mb-1.5 text-[10px]">No-trade band</label>
                        <div className="flex items-center gap-2">
                          <input
                            type="number" min="0" step="0.1"
                            className="field w-20 py-1.5 px-2 text-xs"
                            value={blForm.min_trade_threshold_pct}
                            onChange={(e) => setBlForm((f) => ({ ...f, min_trade_threshold_pct: e.target.value }))}
                          />
                          <span className="text-xs text-paper-dim">% of sleeve</span>
                        </div>
                        <p className="text-[10px] text-paper-dim/60 mt-1">
                          Skip any per-holding change smaller than this share of the sleeve — avoids churn from
                          immaterial rebalances. Stored as a fraction (e.g. 0.5% here is saved as 0.005).
                        </p>
                      </div>

                      {blSettingsError && <p className="text-loss text-xs">{blSettingsError}</p>}

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={saveBondLensSettings}
                          disabled={blSettingsBusy}
                          className="px-3 py-1.5 rounded-lg text-xs border border-brass/40 text-brass-soft hover:bg-brass/10 disabled:opacity-50 transition-colors"
                        >
                          {blSettingsBusy ? "Saving…" : "Save Bond Lens settings"}
                        </button>
                        {blSettingsSaved && !blSettingsBusy && <span className="text-[11px] text-gain">Saved</span>}
                      </div>
                      <p className="text-[10px] text-paper-dim/60">
                        Saved immediately on its own — independent of the main "Save changes" button below.
                      </p>
                    </div>
                  )}
                </div>
              )}

              <div>
                <label className="label block mb-2">Target Allocations</label>
                {form.strategy_framework === "regime_driven" ? (
                  <div className="space-y-1 opacity-50 pointer-events-none">
                    {SIMULATOR_KEYS.filter(({ key }) => (form.target_allocations[key] ?? 0) > 0 || ["eq","intl","em","nb","tip","com","gld","cash"].includes(key)).map(({ key, label }) => (
                      <div key={key} className="flex items-center gap-2">
                        <span className="text-xs text-paper-dim flex-1">{label}</span>
                        <span className="field w-16 py-1 px-2 text-xs text-right block">{form.target_allocations[key] ?? 0}</span>
                        <span className="text-xs text-paper-dim w-3">%</span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="space-y-1">
                    {SIMULATOR_KEYS.map(({ key, label }) => {
                      const val = form.target_allocations[key] ?? "";
                      return (
                        <div key={key} className="flex items-center gap-2">
                          <span className="text-xs text-paper-dim flex-1">{label}</span>
                          <input
                            type="number" min="0" max="100" step="1"
                            className="field w-16 py-1 px-2 text-xs text-right"
                            placeholder="0"
                            value={val}
                            onChange={(e) => {
                              const raw = e.target.value;
                              const n = raw === "" ? 0 : Math.max(0, Math.min(100, Number(raw)));
                              setForm((f) => ({
                                ...f,
                                target_allocations: { ...f.target_allocations, [key]: n },
                              }));
                            }}
                          />
                          <span className="text-xs text-paper-dim w-3">%</span>
                        </div>
                      );
                    })}
                  </div>
                )}
                {form.strategy_framework !== "regime_driven" && (() => {
                  const total = SIMULATOR_KEYS.reduce((s, { key }) => s + (Number(form.target_allocations[key]) || 0), 0);
                  const diff  = total - 100;
                  return (
                    <div className={`flex justify-between mt-2 pt-2 border-t border-ink-line text-xs font-medium ${Math.abs(diff) <= 1 ? "text-gain" : "text-loss"}`}>
                      <span>Total</span>
                      <span>{total}% {diff !== 0 ? `(${diff > 0 ? "+" : ""}${diff} from 100)` : "✓"}</span>
                    </div>
                  );
                })()}
              </div>

              <div>
                <label className="label block mb-1.5">Rebalance Band</label>
                <div className="flex items-center gap-2">
                  <input
                    type="number" min="0" max="50" step="0.5"
                    className="field w-20 py-1.5 px-2 text-xs"
                    value={form.rebalance_band_pct}
                    onChange={(e) => setForm((f) => ({ ...f, rebalance_band_pct: e.target.value }))}
                  />
                  <span className="text-xs text-paper-dim">points absolute, or 25% of a bucket's own target if larger — whichever tolerance is wider</span>
                </div>
                <p className="text-[10px] text-paper-dim/60 mt-1">Daily Analysis only recommends rebalancing a bucket once its drift from target exceeds this band.</p>
              </div>

              {formError && <p className="text-loss text-sm">{formError}</p>}

              <button className="btn w-full" onClick={savePortfolio} disabled={formBusy || !!bondLensPreview}>
                {formBusy ? "Saving…" : editingPortfolio === "new" ? "Create portfolio" : "Save changes"}
              </button>

              {editingPortfolio !== "new" && (
                <button
                  className="w-full px-3 py-2 text-sm rounded-lg text-paper-dim hover:text-loss border border-ink-line hover:border-loss/40 transition-colors"
                  onClick={() => { setEditingPortfolio(null); deletePortfolio(editingPortfolio); }}
                >
                  Delete portfolio
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {/* Bond Lens preview-before-enable (§6.6) -- blocks the save of an edit that's
         turning use_bond_lens_overlay on until the user explicitly confirms the
         computed per-holding changes. Reuses BondLensSleeveDetail, the exact same
         rendering the always-on card below uses, just fed bondLensPreview (computed
         against the PENDING form state) instead of bondLensResult (computed against
         the portfolio's already-saved flag). Sits above the Create/Edit drawer
         (z-40) at z-50 since it's a confirmation step on top of that drawer, not a
         replacement for it -- Cancel returns to the still-open edit form. */}
      {bondLensPreview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-ink/80" onClick={cancelBondLensPreview} />
          <div className="relative bg-ink-soft border border-ink-line rounded-xl max-w-lg w-full max-h-[85vh] overflow-y-auto p-5 space-y-3">
            <div>
              <p className="font-medium">Enable Bond Lens overlay?</p>
              <p className="text-[11px] text-paper-dim mt-1 leading-relaxed">
                Preview of the duration tilt this will apply to{" "}
                {editingPortfolio !== "new" ? editingPortfolio.portfolio_name : "this portfolio"}'s bond sleeve,
                computed against the latest signal. Nothing is saved until you confirm.
              </p>
            </div>

            <BondLensSleeveDetail result={bondLensPreview} signalRow={latestBondLensSignal} />

            <div className="flex items-center gap-2 pt-1">
              <button
                className="btn flex-1"
                onClick={() => savePortfolio({ bondLensConfirmed: true })}
                disabled={formBusy}
              >
                {formBusy ? "Saving…" : "Confirm & enable"}
              </button>
              <button
                className="w-full flex-1 px-3 py-2 text-sm rounded-lg text-paper-dim hover:text-paper border border-ink-line transition-colors"
                onClick={cancelBondLensPreview}
                disabled={formBusy}
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      <HoldingDetailDrawer
        holding={detailHolding}
        onClose={() => setDetailHolding(null)}
        snapMap={snapMap}
        accountMap={accountMap}
        assetTypes={assetTypes}
        txnTypes={txnTypes}
        holdings={holdings}
        onRefresh={load}
      />
    </Shell>
  );
}
