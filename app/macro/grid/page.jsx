"use client";
import { Fragment, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import Shell from "../../../components/Shell";
import {
  ComposedChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
} from "recharts";
import { REGIME_META, GROWTH_MIN_GAP, CPI_MIN_GAP } from "../../../lib/simulatorKeys";
import { supabase } from "../../../lib/supabase";
import {
  summarizeValueWindows, summarizeHitWindows, scoreCallBasedSeries, spearmanIC,
} from "../../../lib/gridScoring";

// Joint Growth x Inflation quadrant, same mapping used by the Structural
// Regime drawer on the main Macro page — kept in sync by hand since this is
// a separate route, not a shared import, to avoid exporting an internal
// helper off page.jsx just for one reuse.
function regimeQuadrantKey(g, i) {
  if (g === "accelerating" && i === "accelerating") return "rg_ri";
  if (g === "accelerating" && i === "decelerating") return "rg_fi";
  if (g === "decelerating" && i === "accelerating") return "fg_ri";
  return "fg_fi";
}
const GRID_LETTER = { rg_fi: "G", rg_ri: "R", fg_ri: "I", fg_fi: "D" };
const GRID_CELL_CLASS = {
  rg_fi: "bg-gain/15 text-gain",
  rg_ri: "bg-brass/15 text-brass-soft",
  fg_ri: "bg-loss/15 text-loss",
  fg_fi: "bg-paper-dim/10 text-paper-dim",
};

const NEAR_ZERO_ACTUAL = 0.1; // pp — same floor used everywhere else on this page
const ROW_H = "h-7"; // shared row height between the fixed label column and the scrolling data grid

// Same flat/level-anchored reconstruction used by the CPI/GDP drawers'
// "Ratiobo Forecast" column (ratioboForecastFor in page.jsx): the forecast
// for any period is just the fast (crossover) line's value one horizon
// length earlier — no separate fetch or model needed, it's already in the
// same rows array. Extended here with a flat forward projection (same
// principle already used for the Structural Regime drawer's Q+2/Q+3 rows)
// so the grid can show a forward-looking horizon, not just resolved history.
function buildSeriesReconstruction(sourceRows, minGap, horizonMonths, stepMonths, forwardSteps) {
  const sorted = (sourceRows ?? []).slice().sort((a, b) => (a.date < b.date ? -1 : 1));
  const byDate = new Map(sorted.map((r) => [r.date, r]));
  const out = [];
  for (const row of sorted) {
    const d = new Date(row.date + "T00:00:00Z");
    const issueDate = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - horizonMonths, 1)).toISOString().slice(0, 10);
    const issueRow = byDate.get(issueDate);
    if (!issueRow || issueRow.fast == null || issueRow.slow == null) continue;
    const gap = issueRow.fast - issueRow.slow;
    const state = Math.abs(gap) <= minGap ? "persistence" : gap > 0 ? "accelerating" : "decelerating";
    const forecastValue = issueRow.fast;
    let hit = null, valueAcc = null;
    if (row.actual != null) {
      const delta = row.actual - forecastValue;
      hit = state === "persistence" ? Math.abs(delta) <= minGap : state === "accelerating" ? delta > minGap : delta < -minGap;
      valueAcc = Math.abs(delta);
    }
    out.push({ date: row.date, actual: row.actual, forecastValue, state, hit, valueAcc, forward: false });
  }
  const lastValid = sorted.slice().reverse().find((r) => r.fast != null && r.slow != null);
  if (lastValid) {
    const gap = lastValid.fast - lastValid.slow;
    const state = Math.abs(gap) <= minGap ? "persistence" : gap > 0 ? "accelerating" : "decelerating";
    const d = new Date(lastValid.date + "T00:00:00Z");
    for (let s = 1; s <= forwardSteps; s++) {
      const targetDate = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + horizonMonths + stepMonths * (s - 1), 1)).toISOString().slice(0, 10);
      if (out.some((o) => o.date === targetDate)) continue;
      out.push({ date: targetDate, actual: null, forecastValue: lastValid.fast, state, hit: null, valueAcc: null, forward: true });
    }
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : 1));
}

// bucketIntoWindows / summarizeValueWindows / summarizeHitWindows now live
// in lib/gridScoring.js (moved there in Scott's 2026-11-29 review round so
// the regime skill-must-be-zero identity has a real, importable unit test
// instead of living only in page-local code no test file could reach).

function quarterStartOf(dateStr) {
  const d = new Date(dateStr + "T00:00:00Z");
  const qMonth = Math.floor(d.getUTCMonth() / 3) * 3;
  return new Date(Date.UTC(d.getUTCFullYear(), qMonth, 1)).toISOString().slice(0, 10);
}

function monthLabel(dateStr) {
  return new Date(dateStr + "T00:00:00Z").toLocaleDateString("en-US", { month: "short", year: "2-digit", timeZone: "UTC" });
}

// Shared cell renderers so the small-sample greying (item 5) and Wilson CI
// display are consistent everywhere this page shows a hit rate, not just
// here -- also reused by the Scorecard section below.
function pctCell(pct, ci, insufficient) {
  if (pct == null) return <span className="text-paper-dim">—</span>;
  if (insufficient) {
    return <span className="text-paper-dim/60 italic" title="n < 8 -- insufficient sample, shown but not reliable">insufficient sample</span>;
  }
  return (
    <span className="num text-paper" title={ci ? `Wilson 95% CI: ${ci.low}–${ci.high}%` : undefined}>
      {pct.toFixed(1)}%{ci ? <span className="text-paper-dim text-[9px]"> [{ci.low}–{ci.high}]</span> : null}
    </span>
  );
}
function skillCell(skill, insufficient) {
  if (insufficient || skill == null) return <span className="text-paper-dim">—</span>;
  const cls = skill > 0 ? "text-gain" : skill < 0 ? "text-loss" : "text-paper-dim";
  return <span className={`num ${cls}`}>{skill > 0 ? "+" : ""}{skill.toFixed(1)}pp</span>;
}

function AccuracyCard({ title, windows, showValue, realTimeAllTime }) {
  const windowLabels = ["Prior Qtr", "YTD", "Last 4 Qtr", "All Time"];
  return (
    <div className="card p-4 space-y-2">
      <div className="flex items-baseline justify-between">
        <p className="label text-[10px]">{title}</p>
        <p className="text-paper-dim text-[9px]">95% CI shown in brackets; overlapping 3-month windows understate true uncertainty somewhat</p>
      </div>
      {!showValue && (
        <p className="text-paper-dim text-[9px] italic">This row IS the benchmark; skill is zero by construction.</p>
      )}
      {windows === false ? (
        <p className="text-paper-dim text-[10px]">Not enough resolved periods yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="text-[10px] w-full border-collapse">
            <thead>
              <tr className="text-paper-dim uppercase tracking-wide text-left">
                <th className="pr-2 py-1 font-normal">Window</th>
                <th className="pr-2 py-1 font-normal">n</th>
                {showValue && <th className="pr-2 py-1 font-normal" title="Mean Absolute Error, in percentage points. Hover for MAPE.">MAE</th>}
                <th className="pr-2 py-1 font-normal">Dead-band Hit</th>
                <th className="pr-2 py-1 font-normal">Base</th>
                <th className="pr-2 py-1 font-normal">Skill</th>
                {showValue && (
                  <>
                    <th className="pr-2 py-1 font-normal">R2 Hit</th>
                    <th className="pr-2 py-1 font-normal">R2 Base</th>
                    <th className="pr-2 py-1 font-normal">R2 Skill</th>
                  </>
                )}
              </tr>
            </thead>
            <tbody>
              {windowLabels.map((label) => {
                const w = windows[label];
                if (!w || w.n === 0) {
                  return (
                    <tr key={label} className="border-t border-ink-line/50">
                      <td className="py-1 text-paper-dim">{label}</td>
                      <td className="py-1 text-paper-dim" colSpan={showValue ? 8 : 4}>—</td>
                    </tr>
                  );
                }
                return (
                  <tr key={label} className="border-t border-ink-line/50">
                    <td className="py-1 text-paper-dim">{label}</td>
                    <td className="py-1 num text-paper">{w.n}</td>
                    {showValue && (
                      <td className="py-1 num text-paper" title={w.mape != null ? `MAPE: ${w.mape.toFixed(1)}% (unstable near a near-zero actual -- dividing by a near-zero value blows up the % error; MAE is the stable primary metric)` : undefined}>
                        {w.insufficient ? <span className="text-paper-dim/60 italic">insufficient sample</span> : (w.mae != null ? `${w.mae.toFixed(2)}pp` : "—")}
                      </td>
                    )}
                    <td className="py-1">{pctCell(w.hitRatePct, w.hitRateCI, w.insufficient)}</td>
                    <td className="py-1">{w.insufficient ? <span className="text-paper-dim">—</span> : (w.baseRatePct != null ? <span className="num text-paper-dim">{w.baseRatePct.toFixed(1)}%</span> : <span className="text-paper-dim">—</span>)}</td>
                    <td className="py-1">{skillCell(w.skill, w.insufficient)}</td>
                    {showValue && (
                      <>
                        <td className="py-1">{pctCell(w.r2?.hitRatePct, w.r2?.hitRateCI, w.insufficient || w.r2?.n === 0)}</td>
                        <td className="py-1">{w.insufficient || !w.r2?.baseRatePct ? <span className="text-paper-dim">—</span> : <span className="num text-paper-dim">{w.r2.baseRatePct.toFixed(1)}%</span>}</td>
                        <td className="py-1">{skillCell(w.r2?.skill, w.insufficient || w.r2?.n === 0)}</td>
                      </>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {/* Item 6: revised vs. real-time, All Time only -- scoped like this
          deliberately (see get-gdp-cpi-crossover-realtime's own header
          comment): shown side by side, never replacing the revised figures
          above. */}
      {realTimeAllTime && windows !== false && windows["All Time"]?.n > 0 && (
        <div className="pt-2 border-t border-ink-line/50 text-[10px] space-y-1">
          <p className="text-paper-dim uppercase tracking-wide">All Time — revised vs. real-time (first-release vintage)</p>
          <div className="grid grid-cols-2 gap-x-4 gap-y-0.5">
            <span className="text-paper-dim">Revised:</span>
            <span className="num text-paper">
              {windows["All Time"].n === 0 ? "—" : (showValue ? `MAE ${windows["All Time"].mae?.toFixed(2)}pp, ` : "")}
              Hit {windows["All Time"].hitRatePct?.toFixed(1)}% (n={windows["All Time"].n})
            </span>
            <span className="text-paper-dim">Real-time:</span>
            <span className="num text-paper">
              {!realTimeAllTime["All Time"] || realTimeAllTime["All Time"].n === 0 ? "— (no data)" : (
                <>
                  {showValue ? `MAE ${realTimeAllTime["All Time"].mae?.toFixed(2)}pp, ` : ""}
                  Hit {realTimeAllTime["All Time"].hitRatePct?.toFixed(1)}% (n={realTimeAllTime["All Time"].n})
                </>
              )}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}

export default function GridModelPage() {
  const [gdpRows, setGdpRows] = useState(null);
  const [cpiRows, setCpiRows] = useState(null);
  // Forward-looking forecast rows (today onward) use this instead of a
  // flat structural-only projection -- same precedence
  // update-regime-portfolio-targets uses to drive the two live
  // regime-driven portfolios, so the grid's forward forecast agrees with
  // what actually governs real allocations: structural by default, the
  // Near-Term override once it's cleared the confidence floor and held
  // for 7 days. null until loaded; historical rows don't use this at all
  // (no historical Near-Term confidence data exists to retest against).
  const [effectiveRegimeKey, setEffectiveRegimeKey] = useState(null);
  // Item 1 label requirement: whether effectiveRegimeKey is actually the
  // Near-Term override (nearterm_signal_state.active && confirmed_key) or
  // the plain structural read -- stored alongside the key itself so the
  // forward-rows caption can say exactly which one is driving them right now.
  const [regimeKeySource, setRegimeKeySource] = useState(null); // "structural" | "near-term" | null (not loaded yet)

  // Item 6 (real-time scoring): first-release-vintage GDP/CPI crossover
  // rows, same JC-2 convention as the near-term inflation signal validation
  // spec -- "revised" (above) is today's current/latest-revision data,
  // these are what was actually knowable at the time. Shown side by side,
  // All Time only (see get-gdp-cpi-crossover-realtime's own header comment
  // for why that's the scoped-down, honest choice here).
  const [gdpRowsRealTime, setGdpRowsRealTime] = useState(null);
  const [cpiRowsRealTime, setCpiRowsRealTime] = useState(null);

  // Item 7 (Scorecard): additive, informational only -- none of this feeds
  // anything else on the page or any live number. Both composites fetched
  // in TWO cuts each (real-time/lag-applied = primary per Scott's review,
  // revised/no-lag = secondary) -- see items 3/4.
  const [nearTermScorecard, setNearTermScorecard] = useState(null); // revised/no-lag
  const [nearTermScorecardRealTime, setNearTermScorecardRealTime] = useState(null);
  const [mediumTermScorecard, setMediumTermScorecard] = useState(null); // revised/no-lag
  const [mediumTermScorecardRealTime, setMediumTermScorecardRealTime] = useState(null);
  const [spfRows, setSpfRows] = useState(null);

  useEffect(() => {
    // Item 2 (forward rows showing Oct-Dec 2025, a year stale): the actual
    // root cause turned out to be in regimeRecon's own reconstruction logic
    // (see its header comment below), not here -- there IS a real CPI data
    // gap at 2025-10-01 (the Oct 2025 government-shutdown BLS gap), but the
    // backend history endpoints themselves are correctly resolved through
    // 2026-07/2026-09. `cache: "no-store"` is kept on every fetch here
    // regardless, since it's a correct hardening either way (neither this
    // page nor these edge functions set any cache directive otherwise, so
    // Chrome's heuristic freshness caching could still serve a stale
    // response from earlier in a long session).
    Promise.all([
      fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/get-gdp-crossover-history`, { cache: "no-store" }).then((r) => r.json()),
      fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/get-cpi-crossover-history`, { cache: "no-store" }).then((r) => r.json()),
    ])
      .then(([g, c]) => {
        setGdpRows(Array.isArray(g) ? g : []);
        setCpiRows(Array.isArray(c) ? c : []);
      })
      .catch(() => { setGdpRows([]); setCpiRows([]); });

    fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/get-gdp-cpi-crossover-realtime`, { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => {
        setGdpRowsRealTime(Array.isArray(j?.gdp) ? j.gdp : []);
        setCpiRowsRealTime(Array.isArray(j?.cpi) ? j.cpi : []);
      })
      .catch(() => { setGdpRowsRealTime([]); setCpiRowsRealTime([]); });

    // Scorecard sources -- pulled from the existing backtest tools' own raw
    // panels (not re-derived) and the real stored SPF output. Both cuts
    // come off the SAME fetch (each tool now exposes both panels).
    fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/nearterm-signal-backtest`, { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => {
        setNearTermScorecard(j?.phase0_nearTermInflationLongWindow?.results ?? []);
        setNearTermScorecardRealTime(j?.step2_nearTermInflationRealTimeLongWindow?.results ?? []);
      })
      .catch(() => { setNearTermScorecard([]); setNearTermScorecardRealTime([]); });
    fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/mediumterm-signal-backtest`, { cache: "no-store" })
      .then((r) => r.json())
      .then((j) => {
        setMediumTermScorecard(j?.rawBaselineResults ?? []);
        setMediumTermScorecardRealTime(j?.rawBaselineResultsRealTime ?? []);
      })
      .catch(() => { setMediumTermScorecard([]); setMediumTermScorecardRealTime([]); });
    supabase.auth.getUser().then(() => {
      // RGDP has no horizon_quarters=1 rows at all (confirmed directly --
      // SPF's RGDP question starts at horizon 2); CPI does have horizon=1.
      // Fetch each at its own nearest-available near-term horizon rather
      // than assuming both share the same one.
      Promise.all([
        supabase.from("spf_forecasts").select("vintage_label,variable_code,horizon_quarters,value")
          .eq("variable_code", "RGDP").eq("horizon_quarters", 2).order("vintage_label", { ascending: true }),
        supabase.from("spf_forecasts").select("vintage_label,variable_code,horizon_quarters,value")
          .eq("variable_code", "CPI").eq("horizon_quarters", 1).order("vintage_label", { ascending: true }),
      ]).then(([rgdpRes, cpiRes]) => setSpfRows([...(rgdpRes.data ?? []), ...(cpiRes.data ?? [])]));
    });

    // Root cause (investigated before this fix, not assumed): both
    // dalio_regime_analysis and nearterm_signal_state have a correct
    // `to authenticated using (true)` _read policy -- RLS itself isn't
    // misconfigured. The actual bug is a client-side auth-timing race: this
    // effect fired these two supabase.from(...) reads immediately on mount,
    // with no guard for the Supabase client's session hydration (which is
    // asynchronous) -- so on a typical first load the request can go out
    // before the auth header attaches, RLS then (correctly, for an
    // effectively-anon request) returns zero rows, and effectiveRegimeKey
    // falls back to null forever (this effect has no deps to retry on).
    // app/macro/page.jsx already guards its own data fetch the same way
    // (supabase.auth.getUser().then(...)) -- this page just hadn't matched
    // that established pattern.
    supabase.auth.getUser().then(() => {
      Promise.all([
        supabase.from("dalio_regime_analysis").select("structural_key").order("analysis_date", { ascending: false }).limit(1).maybeSingle(),
        supabase.from("nearterm_signal_state").select("active,confirmed_key").eq("id", true).maybeSingle(),
      ])
        .then(([regimeRes, signalRes]) => {
          const structuralKey = regimeRes.data?.structural_key ?? null;
          const active = signalRes.data?.active ?? false;
          const confirmedKey = signalRes.data?.confirmed_key ?? null;
          const isOverride = !!(active && confirmedKey);
          setEffectiveRegimeKey(isOverride ? confirmedKey : structuralKey);
          setRegimeKeySource(isOverride ? "near-term" : "structural");
        })
        .catch(() => { setEffectiveRegimeKey(null); setRegimeKeySource(null); });
    });
  }, []);

  const gdpRecon = useMemo(() => (gdpRows ? buildSeriesReconstruction(gdpRows, GROWTH_MIN_GAP, 3, 3, 4) : []), [gdpRows]);
  const cpiRecon = useMemo(() => (cpiRows ? buildSeriesReconstruction(cpiRows, CPI_MIN_GAP, 3, 1, 12) : []), [cpiRows]);
  // Item 6: same reconstruction, first-release-vintage source.
  const gdpReconRealTime = useMemo(() => (gdpRowsRealTime ? buildSeriesReconstruction(gdpRowsRealTime, GROWTH_MIN_GAP, 3, 3, 0) : []), [gdpRowsRealTime]);
  const cpiReconRealTime = useMemo(() => (cpiRowsRealTime ? buildSeriesReconstruction(cpiRowsRealTime, CPI_MIN_GAP, 3, 1, 0) : []), [cpiRowsRealTime]);

  // Joint regime reconstruction. Both "actual" and "forecast" are lookups
  // into ONE shared chronological classification of every quarter
  // (quarterRegime below), not two separately-maintained carry-forward
  // chains -- that split is what caused a real bug found live: actual's
  // chain only advanced when a quarter's realized GDP *and* CPI both beat
  // the PRIOR quarter's forecast by a full dead-band gap simultaneously, a
  // bar that walking 2+ years of real data never once cleared, so it sat
  // frozen at a years-old value (showed Disinflationary Boom for Sep 2026
  // while the authoritative structural_key had read Stagflation every day
  // since Oct 18). Direct per-quarter classification with persistence
  // carry-forward -- the same dead-band convention used in
  // resolveAxisState/detectRegimeKey elsewhere (fetch-macro-data,
  // get-regime-analysis) -- doesn't have that failure mode: it only ever
  // needs ONE quarter's own crossover to read a real direction, not a
  // cross-quarter surprise test.
  const regimeRecon = useMemo(() => {
    if (!gdpRows || !cpiRows || !gdpRows.length) return [];
    const sortedGdp = gdpRows.slice().sort((a, b) => (a.date < b.date ? -1 : 1));
    const cpiByDate = new Map(cpiRows.map((r) => [r.date, r]));
    const stateOf = (gap, minGap) => (Math.abs(gap) <= minGap ? "persistence" : gap > 0 ? "accelerating" : "decelerating");
    const nearSideOf = (gap) => (gap > 0 ? "accelerating" : "decelerating");
    const gdpByDate = new Map(sortedGdp.map((r) => [r.date, r]));

    // Pass 1: classify every quarter once, chronologically, into a single
    // date -> regimeKey map. A "leaning" read (one axis in its dead band)
    // is provisional and does NOT become the new carried-forward truth --
    // mirrors the Macro page's own leaning-quadrant semantics (a lean
    // isn't a confirmed regime, only a full non-persistence read is).
    const quarterRegime = new Map();
    let lastConfirmed = null;
    for (const g of sortedGdp) {
      const c = cpiByDate.get(g.date);
      if (!c || g.fast == null || g.slow == null || c.fast == null || c.slow == null) continue;
      const gGap = g.fast - g.slow, iGap = c.fast - c.slow;
      const gState = stateOf(gGap, GROWTH_MIN_GAP), iState = stateOf(iGap, CPI_MIN_GAP);
      let key;
      if (gState !== "persistence" && iState !== "persistence") {
        key = regimeQuadrantKey(gState, iState);
        lastConfirmed = key;
      } else if (gState === "persistence" && iState === "persistence") {
        key = lastConfirmed;
      } else {
        const gLean = gState === "persistence" ? nearSideOf(gGap) : gState;
        const iLean = iState === "persistence" ? nearSideOf(iGap) : iState;
        key = regimeQuadrantKey(gLean, iLean);
      }
      quarterRegime.set(g.date, key);
    }

    // Pass 2: forecastKey for an issuing quarter = quarterRegime at that
    // quarter's own date ("the regime as of now, projected flat forward"
    // -- no momentum extrapolation, same philosophy fetch-macro-data
    // documents for its own forecast log). actualKey for the target
    // quarter 3 months later = quarterRegime at ITS date, same map, same
    // method -- gated on the target quarter's raw actuals existing so a
    // not-yet-released quarter still shows no actual/no hit.
    let latestIssueDate = null;
    const raw = [];
    // Item 2 real root cause (Scott's 2026-11-29 review round): this is NOT
    // the browser-caching theory the old comment here claimed (that fix is
    // harmless but was treating the wrong layer). The real bug: CPI's own
    // get-cpi-crossover-history has a genuine missing row at 2025-10-01 (the
    // Oct 2025 government-shutdown BLS data gap -- confirmed via direct curl:
    // GDP has a real 2025-10-01 row with actual=2.05, CPI has NONE between
    // 2025-09-01 and 2025-11-01). `actualKey === null` used to fire for TWO
    // different reasons this code treated identically: (1) a genuinely
    // not-yet-happened quarter, where painting it with today's live
    // effectiveRegimeKey override is correct and intended, and (2) a
    // long-past quarter whose target data has a hole, where the same
    // override made a 14-months-stale historical row look like a live
    // forward call dated in the past. Calendar "is targetDate after today"
    // is NOT the right test either -- a quarter can be calendar-past but
    // still structurally unresolved (BEA/BLS release lag), which is the
    // normal, expected state for the most recent 1-2 quarters, not a gap.
    // The only test that actually matches "is this the live forward edge,
    // or a historical hole" is: does any LATER target quarter have a
    // resolved actualKey? If yes, this null is a mid-stream gap (treat as
    // historical, no override). If no later quarter is resolved either,
    // this is the genuine unresolved frontier (apply the override). Two
    // passes: build raw rows first, find the last resolved target date,
    // then decide forward/override per row against that boundary.
    for (const g of sortedGdp) {
      const c = cpiByDate.get(g.date);
      if (!c || g.fast == null || g.slow == null || c.fast == null || c.slow == null) continue;
      const forecastKey = quarterRegime.get(g.date) ?? null;
      latestIssueDate = g.date;

      const d = new Date(g.date + "T00:00:00Z");
      const targetDate = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 3, 1)).toISOString().slice(0, 10);
      const gTarget = gdpByDate.get(targetDate);
      const cTarget = cpiByDate.get(targetDate);

      let actualKey = null, hit = null;
      if (gTarget?.actual != null && cTarget?.actual != null) {
        actualKey = quarterRegime.get(targetDate) ?? null;
        hit = forecastKey != null && actualKey != null ? forecastKey === actualKey : null;
      }
      raw.push({ date: targetDate, forecastKey, actualKey, hit });
    }
    let lastResolvedDate = null;
    for (const r of raw) if (r.actualKey != null && (lastResolvedDate == null || r.date > lastResolvedDate)) lastResolvedDate = r.date;
    const out = raw.map((r) => {
      const isFutureTarget = r.actualKey === null && (lastResolvedDate == null || r.date > lastResolvedDate);
      const liveForecastKey = isFutureTarget ? (effectiveRegimeKey ?? r.forecastKey) : r.forecastKey;
      return { date: r.date, forecastKey: liveForecastKey, actualKey: r.actualKey, hit: r.hit, forward: isFutureTarget };
    });

    // Forward Q+1..Q+4: prefer effectiveRegimeKey (structural + Near-Term
    // override, same precedence update-regime-portfolio-targets uses to
    // drive the live portfolios) over a flat structural-only projection --
    // falls back to the latest quarter's own classification only if that
    // hasn't loaded yet.
    const forwardKey = effectiveRegimeKey ?? (latestIssueDate ? quarterRegime.get(latestIssueDate) ?? null : null);
    if (latestIssueDate && forwardKey != null) {
      const d = new Date(latestIssueDate + "T00:00:00Z");
      for (const h of [1, 2, 3, 4]) {
        const targetDate = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + h * 3, 1)).toISOString().slice(0, 10);
        if (out.some((o) => o.date === targetDate)) continue;
        out.push({ date: targetDate, forecastKey: forwardKey, actualKey: null, hit: null, forward: true });
      }
    }
    return out.filter((r) => r.hit !== null || r.forecastKey != null).sort((a, b) => (a.date < b.date ? -1 : 1));
  }, [gdpRows, cpiRows, effectiveRegimeKey]);

  const gdpByQuarter = useMemo(() => new Map(gdpRecon.map((r) => [r.date, r])), [gdpRecon]);
  const cpiByMonth = useMemo(() => new Map(cpiRecon.map((r) => [r.date, r])), [cpiRecon]);
  const regimeByQuarter = useMemo(() => new Map(regimeRecon.map((r) => [r.date, r])), [regimeRecon]);

  // 24 months of history + 12 months forward, anchored on the latest month
  // with a resolved CPI actual (CPI is the highest-cadence series tracked
  // here, so its latest print is the closest thing to "today" the grid has).
  const columns = useMemo(() => {
    const resolved = cpiRecon.filter((r) => r.actual != null).map((r) => r.date).sort();
    const anchorDate = resolved.length ? resolved[resolved.length - 1] : null;
    if (!anchorDate) return [];
    const [ay, am] = anchorDate.split("-").map(Number);
    const cols = [];
    for (let i = -23; i <= 12; i++) {
      cols.push(new Date(Date.UTC(ay, am - 1 + i, 1)).toISOString().slice(0, 10));
    }
    return cols;
  }, [cpiRecon]);

  const gdpWindows = useMemo(() => summarizeValueWindows(gdpRecon.filter((r) => r.actual != null && r.valueAcc != null), GROWTH_MIN_GAP), [gdpRecon]);
  const cpiWindows = useMemo(() => summarizeValueWindows(cpiRecon.filter((r) => r.actual != null && r.valueAcc != null), CPI_MIN_GAP), [cpiRecon]);
  const regimeWindows = useMemo(() => summarizeHitWindows(regimeRecon.filter((r) => r.hit !== null)), [regimeRecon]);
  // Item 6: real-time (first-release vintage) All Time figures, same
  // methodology, reused via the same summarizer rather than re-derived.
  const gdpWindowsRealTime = useMemo(() => summarizeValueWindows(gdpReconRealTime.filter((r) => r.actual != null && r.valueAcc != null), GROWTH_MIN_GAP), [gdpReconRealTime]);
  const cpiWindowsRealTime = useMemo(() => summarizeValueWindows(cpiReconRealTime.filter((r) => r.actual != null && r.valueAcc != null), CPI_MIN_GAP), [cpiReconRealTime]);

  // Item 7 (Scorecard): both composites' real stored call histories, scored
  // against the SAME persistence benchmark/rules as everything else on this
  // page -- additive/informational only, changes nothing else. Two cuts
  // each (items 3/4): real-time/lag-applied is PRIMARY (the honest, non-
  // look-ahead-contaminated read), revised/no-lag is secondary, shown for
  // comparison only, not presented as equally valid.
  const nearTermScoreRealTime = useMemo(() => scoreCallBasedSeries(nearTermScorecardRealTime ?? [], CPI_MIN_GAP), [nearTermScorecardRealTime]);
  const nearTermScoreRevised = useMemo(() => scoreCallBasedSeries(nearTermScorecard ?? [], CPI_MIN_GAP), [nearTermScorecard]);
  const nearTermICRealTime = useMemo(() => spearmanIC(nearTermScorecardRealTime ?? [], 2), [nearTermScorecardRealTime]);
  const nearTermICRevised = useMemo(() => spearmanIC(nearTermScorecard ?? [], 2), [nearTermScorecard]);
  const mediumTermScoreRealTime = useMemo(() => scoreCallBasedSeries(mediumTermScorecardRealTime ?? [], CPI_MIN_GAP), [mediumTermScorecardRealTime]);
  const mediumTermScoreRevised = useMemo(() => scoreCallBasedSeries(mediumTermScorecard ?? [], CPI_MIN_GAP), [mediumTermScorecard]);
  const mediumTermICRealTime = useMemo(() => spearmanIC(mediumTermScorecardRealTime ?? [], 11), [mediumTermScorecardRealTime]);
  const mediumTermICRevised = useMemo(() => spearmanIC(mediumTermScorecard ?? [], 11), [mediumTermScorecard]);
  // Near-term's block-bootstrap comparison (item 3: "show the comparison,
  // not just the raw number"). NOT recomputed live here -- these are the
  // exact, already-published, already-reviewed figures from the near-term
  // inflation signal validation spec's Step 2 (block bootstrap, block
  // size=3mo, 10,000 draws, docs/specs/nearterm-inflation-signal-
  // validation-report.md). Recomputing a 10,000-draw bootstrap client-side
  // on every page load would be slow and (without porting the exact fixed
  // seed too) not reproducibly identical to the report of record -- this
  // is a static reference snapshot, not a live recalculation, and is
  // labeled as such below.
  const NEAR_TERM_R2_BOOTSTRAP = {
    source: "nearterm-inflation-signal-validation-report.md, Step 2 (2026-11-28)",
    vsMajorityBaseRate: { diffMean: 5.3, ciLow: -6.8, ciHigh: 17.4, excludesZero: false },
    vsPersistence: { diffMean: 1.7, ciLow: -5.6, ciHigh: 8.9, excludesZero: false },
    vsRandom: { diffMean: 6.1, ciLow: -3.0, ciHigh: 15.2, excludesZero: false },
  };
  // SPF: NOT scored numerically -- SPF's RGDP/CPI variables are quarter-
  // over-quarter ANNUALIZED rates, not YoY (confirmed: 2026-Q3's 1-quarter-
  // ahead CPI consensus reads 6.1%, far above our own YoY readings this
  // whole session -- consistent with QoQ-annualized, not YoY). This is the
  // SAME unit mismatch already logged as an open, unfixed follow-up
  // elsewhere in this repo's memory -- computing a hit-rate/MAE here would
  // silently repeat that bug dressed up as a real metric, so these are
  // shown as reference values only, with an explicit caveat, not scored.
  const spfLatest = useMemo(() => {
    if (!spfRows?.length) return null;
    const byVar = { RGDP: [], CPI: [] };
    for (const r of spfRows) if (byVar[r.variable_code]) byVar[r.variable_code].push(r);
    const lastN = (arr, n) => arr.slice(-n);
    return { RGDP: lastN(byVar.RGDP, 4), CPI: lastN(byVar.CPI, 4) };
  }, [spfRows]);

  const loading = gdpRows === null || cpiRows === null;

  // Same 24mo-back / 12mo-forward window as the grid table above — the full
  // reconstructed history goes back decades (CPI to 1958, GDP to 1991),
  // which would swamp the chart and make the recent/forward detail this
  // page is actually about unreadable.
  const chartFrom = columns.length ? columns[0] : null;
  const chartTo = columns.length ? columns[columns.length - 1] : null;
  const gdpChartData = useMemo(
    () => (chartFrom ? gdpRecon.filter((r) => r.date >= quarterStartOf(chartFrom) && r.date <= chartTo).map((r) => ({ date: r.date, actual: r.actual, forecast: r.forecastValue })) : []),
    [gdpRecon, chartFrom, chartTo]
  );
  const cpiChartData = useMemo(
    () => (chartFrom ? cpiRecon.filter((r) => r.date >= chartFrom && r.date <= chartTo).map((r) => ({ date: r.date, actual: r.actual, forecast: r.forecastValue })) : []),
    [cpiRecon, chartFrom, chartTo]
  );

  return (
    <Shell>
      <div className="flex items-baseline justify-between mb-6 flex-wrap gap-3">
        <div>
          <Link href="/macro" className="label text-[10px] hover:text-brass-soft transition-colors">&larr; Macro Dashboard</Link>
          <h1 className="text-xl font-semibold tracking-tight mt-1">GRID Model</h1>
          <p className="text-paper-dim text-sm mt-0.5">Growth &amp; Regime Indicator Dashboard — Ratiobo&rsquo;s forecast vs actual for the Structural Regime, GDP and CPI, one horizontal timeline.</p>
        </div>
      </div>

      {loading ? (
        <div className="h-64 flex items-center justify-center text-paper-dim text-sm">Loading…</div>
      ) : (
        <div className="space-y-5">
          <div className="space-y-4">
            <AccuracyCard title="Regime Forecast Accuracy" windows={regimeWindows} />
            <AccuracyCard title="GDP YoY Forecast Accuracy" windows={gdpWindows} showValue realTimeAllTime={gdpWindowsRealTime} />
            <AccuracyCard title="CPI YoY Forecast Accuracy" windows={cpiWindows} showValue realTimeAllTime={cpiWindowsRealTime} />
          </div>

          <div className="card p-4">
            <div className="flex items-center justify-between mb-3 flex-wrap gap-y-1">
              <div>
                <p className="label text-[10px]">24 months history &middot; 12 months forward (italic = Ratiobo forward projection, flat-forecast design)</p>
                {regimeKeySource && (
                  <p className="text-[10px] text-paper-dim mt-0.5">
                    Forward Regime (Ratiobo) is driven by:{" "}
                    {regimeKeySource === "near-term" ? (
                      <>
                        <span className="text-brass-soft">near-term override</span> (
                        <a
                          href="https://github.com/scottjanko0531/ratiobo/blob/main/docs/specs/nearterm-inflation-signal-validation.md"
                          target="_blank" rel="noopener noreferrer"
                          className="underline hover:text-brass-soft transition-colors"
                        >
                          unvalidated, see validation spec
                        </a>
                        )
                      </>
                    ) : (
                      "structural"
                    )}{" "}
                    — same precedence <code>update-regime-portfolio-targets</code> uses for the live regime-driven portfolios.
                  </p>
                )}
              </div>
              <div className="flex items-center gap-4 text-[10px] text-paper-dim">
                {Object.entries(GRID_LETTER).map(([key, letter]) => (
                  <span key={key} className="flex items-center gap-1">
                    <span className={`inline-flex items-center justify-center w-4 h-4 rounded-sm font-semibold ${GRID_CELL_CLASS[key]}`}>{letter}</span>
                    {REGIME_META[key].label}
                  </span>
                ))}
              </div>
            </div>
            {/* Two-pane layout (fixed label column + independently
               horizontally-scrolling data grid) rather than a single grid
               with a `sticky left-0` label column — CSS `position: sticky`
               on a grid item does not reliably re-pin during horizontal
               scroll of a `overflow-x-auto` ancestor in this table's grid
               structure, verified by hand: the label column scrolled away
               with the rest of the row instead of staying put. Row heights
               are kept in lockstep between the two panes via ROW_H on every
               row in both. */}
            <div className="flex">
              <div className="shrink-0 w-32">
                <div className={ROW_H} />
                <div className={`${ROW_H} px-2 flex items-center text-[10px] text-paper-dim border-b border-ink-line/50`}>Regime (Actual)</div>
                <div className={`${ROW_H} px-2 flex items-center text-[10px] text-paper-dim border-b border-ink-line/50`} title="No-change benchmark (persistence)">Regime (No-change)</div>
                <div className={`${ROW_H} px-2 flex items-center text-[10px] text-paper-dim border-b border-ink-line/50`}>Real GDP YoY (Actual)</div>
                <div className={`${ROW_H} px-2 flex items-center text-[10px] text-paper-dim border-b border-ink-line/50`} title="No-change benchmark (persistence)">Real GDP YoY (No-change)</div>
                <div className={`${ROW_H} px-2 flex items-center text-[10px] text-paper-dim border-b border-ink-line/50`}>CPI YoY (Actual)</div>
                <div className={`${ROW_H} px-2 flex items-center text-[10px] text-paper-dim border-b border-ink-line/50`} title="No-change benchmark (persistence)">CPI YoY (No-change)</div>
              </div>
              <div className="overflow-x-auto flex-1">
                <div className="grid" style={{ gridTemplateColumns: `repeat(${columns.length}, 3.75rem)` }}>
                  {columns.map((col) => (
                    <div key={col} className={`${ROW_H} flex items-center justify-center text-[9px] text-paper-dim border-b border-ink-line whitespace-nowrap`}>
                      {monthLabel(col)}
                    </div>
                  ))}

                  {columns.map((col) => {
                    const r = regimeByQuarter.get(quarterStartOf(col));
                    const key = r?.actualKey ?? null;
                    return (
                      <div key={col} className={`${ROW_H} flex items-center justify-center text-[10px] font-semibold border-b border-ink-line/50 ${key ? GRID_CELL_CLASS[key] : "text-paper-dim"}`}>
                        {key ? GRID_LETTER[key] : (r?.hit === null && r ? "·" : "")}
                      </div>
                    );
                  })}

                  {columns.map((col) => {
                    const r = regimeByQuarter.get(quarterStartOf(col));
                    const key = r?.forecastKey ?? null;
                    return (
                      <div key={col} className={`${ROW_H} flex items-center justify-center text-[10px] font-semibold border-b border-ink-line/50 ${key ? GRID_CELL_CLASS[key] : "text-paper-dim"} ${r?.forward ? "italic opacity-80" : ""}`}>
                        {key ? GRID_LETTER[key] : ""}
                      </div>
                    );
                  })}

                  {columns.map((col) => {
                    const r = gdpByQuarter.get(quarterStartOf(col));
                    return (
                      <div key={col} className={`${ROW_H} flex items-center justify-center text-[10px] text-paper num border-b border-ink-line/50`}>
                        {r?.actual != null ? `${r.actual.toFixed(1)}%` : ""}
                      </div>
                    );
                  })}

                  {columns.map((col) => {
                    const r = gdpByQuarter.get(quarterStartOf(col));
                    return (
                      <div key={col} className={`${ROW_H} flex items-center justify-center text-[10px] text-brass-soft num border-b border-ink-line/50 ${r?.forward ? "italic opacity-80" : ""}`}>
                        {r?.forecastValue != null ? `${r.forecastValue.toFixed(1)}%` : ""}
                      </div>
                    );
                  })}

                  {columns.map((col) => {
                    const r = cpiByMonth.get(col);
                    return (
                      <div key={col} className={`${ROW_H} flex items-center justify-center text-[10px] text-paper num border-b border-ink-line/50`}>
                        {r?.actual != null ? `${r.actual.toFixed(1)}%` : ""}
                      </div>
                    );
                  })}

                  {columns.map((col) => {
                    const r = cpiByMonth.get(col);
                    return (
                      <div key={col} className={`${ROW_H} flex items-center justify-center text-[10px] text-brass-soft num border-b border-ink-line/50 ${r?.forward ? "italic opacity-80" : ""}`}>
                        {r?.forecastValue != null ? `${r.forecastValue.toFixed(1)}%` : ""}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>

          <p className="text-paper-dim text-[10px] -mb-1">
            <strong className="text-paper">No-change benchmark (persistence):</strong> this forecast is today&rsquo;s value/regime carried forward by design — it is not a model, it&rsquo;s the honest zero-information baseline.
          </p>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="card p-4">
              <p className="label text-[10px] mb-3">Real GDP YoY — Actual vs. No-change benchmark (persistence)</p>
              <ResponsiveContainer width="100%" height={220}>
                <ComposedChart data={gdpChartData} margin={{ top: 4, right: 12, bottom: 0, left: 0 }}>
                  <CartesianGrid stroke="#2A3240" strokeDasharray="3 3" vertical={false} />
                  <XAxis dataKey="date" tick={{ fill: "#A8ADB8", fontSize: 9 }} tickLine={false} axisLine={false} tickFormatter={monthLabel} minTickGap={30} />
                  <YAxis tick={{ fill: "#A8ADB8", fontSize: 10 }} tickLine={false} axisLine={false} tickFormatter={(v) => `${v}%`} width={38} />
                  <Tooltip
                    contentStyle={{ background: "#1A1F29", border: "1px solid #2A3240", borderRadius: 6, fontSize: 11 }}
                    labelStyle={{ color: "#A8ADB8" }}
                    labelFormatter={monthLabel}
                    formatter={(value, name) => [value == null ? "—" : `${Number(value).toFixed(2)}%`, name]}
                  />
                  <Line type="monotone" dataKey="actual" name="Actual" stroke="#7C9CBF" strokeWidth={2} dot={false} connectNulls />
                  <Line type="monotone" dataKey="forecast" name="No-change benchmark" stroke="#C9A227" strokeWidth={1.5} strokeDasharray="5 3" dot={false} connectNulls />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
            <div className="card p-4">
              <p className="label text-[10px] mb-3">CPI YoY — Actual vs. No-change benchmark (persistence)</p>
              <ResponsiveContainer width="100%" height={220}>
                <ComposedChart data={cpiChartData} margin={{ top: 4, right: 12, bottom: 0, left: 0 }}>
                  <CartesianGrid stroke="#2A3240" strokeDasharray="3 3" vertical={false} />
                  <XAxis dataKey="date" tick={{ fill: "#A8ADB8", fontSize: 9 }} tickLine={false} axisLine={false} tickFormatter={monthLabel} minTickGap={30} />
                  <YAxis tick={{ fill: "#A8ADB8", fontSize: 10 }} tickLine={false} axisLine={false} tickFormatter={(v) => `${v}%`} width={38} />
                  <Tooltip
                    contentStyle={{ background: "#1A1F29", border: "1px solid #2A3240", borderRadius: 6, fontSize: 11 }}
                    labelStyle={{ color: "#A8ADB8" }}
                    labelFormatter={monthLabel}
                    formatter={(value, name) => [value == null ? "—" : `${Number(value).toFixed(2)}%`, name]}
                  />
                  <Line type="monotone" dataKey="actual" name="Actual" stroke="#7C9CBF" strokeWidth={2} dot={false} connectNulls />
                  <Line type="monotone" dataKey="forecast" name="No-change benchmark" stroke="#C9A227" strokeWidth={1.5} strokeDasharray="5 3" dot={false} connectNulls />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          </div>

          {/* Item 7: Scorecard -- report-only, additive. Scores each series
              against the SAME persistence benchmark and rules as the rest
              of this page; changes nothing else it drives live. */}
          <div className="card p-4 space-y-3">
            <div>
              <p className="label text-[10px]">Scorecard — other inflation/growth signals, same rules</p>
              <p className="text-paper-dim text-[9px] mt-0.5">Purely informational. Doesn&rsquo;t change what drives any live number elsewhere on this page or in the app.</p>
            </div>
            <p className="text-paper-dim text-[9px]">
              Primary row = <strong className="text-paper">real-time / lag-applied</strong> (the honest read, release-lag respected — see the near-term validation spec's JC-2). Secondary row = <strong className="text-paper-dim">revised / no-lag</strong>, shown only for comparison, not presented as equally valid (look-ahead-contaminated).
            </p>
            <div className="overflow-x-auto">
              <table className="text-[10px] w-full border-collapse">
                <thead>
                  <tr className="text-paper-dim uppercase tracking-wide text-left">
                    <th className="pr-2 py-1 font-normal">Signal</th>
                    <th className="pr-2 py-1 font-normal">Cut</th>
                    <th className="pr-2 py-1 font-normal">n</th>
                    <th className="pr-2 py-1 font-normal" title="Mean Absolute Error, pp">MAE</th>
                    <th className="pr-2 py-1 font-normal">Dead-band Hit</th>
                    <th className="pr-2 py-1 font-normal">Base</th>
                    <th className="pr-2 py-1 font-normal">Skill</th>
                    <th className="pr-2 py-1 font-normal">R2 Hit</th>
                    <th className="pr-2 py-1 font-normal">R2 Base</th>
                    <th className="pr-2 py-1 font-normal">R2 Skill</th>
                    <th className="pr-2 py-1 font-normal" title="Spearman rank IC between the continuous composite score and realized delta, with a Newey-West HAC t-statistic">IC (HAC t)</th>
                  </tr>
                </thead>
                <tbody>
                  {[
                    { label: "Near-term composite", horizon: "3mo-ahead CPI", primary: nearTermScoreRealTime, secondary: nearTermScoreRevised, icPrimary: nearTermICRealTime, icSecondary: nearTermICRevised },
                    { label: "Medium-term composite", horizon: "12mo-ahead CPI", primary: mediumTermScoreRealTime, secondary: mediumTermScoreRevised, icPrimary: mediumTermICRealTime, icSecondary: mediumTermICRevised },
                  ].map(({ label, horizon, primary: s, secondary: s2, icPrimary, icSecondary }) => (
                    <Fragment key={label}>
                      <tr className="border-t border-ink-line/50">
                        <td className="py-1 text-paper-dim" rowSpan={2}>{label}<br /><span className="text-[9px]">({horizon})</span></td>
                        <td className="py-1 text-paper-dim">real-time</td>
                        <td className="py-1 num text-paper">{s.n}</td>
                        <td className="py-1 num text-paper">{s.insufficient ? <span className="text-paper-dim/60 italic">insufficient sample</span> : (s.mae != null ? `${s.mae.toFixed(2)}pp` : "—")}</td>
                        <td className="py-1">{pctCell(s.hitRatePct, s.hitRateCI, s.insufficient)}</td>
                        <td className="py-1">{s.insufficient || s.baseRatePct == null ? <span className="text-paper-dim">—</span> : <span className="num text-paper-dim">{s.baseRatePct.toFixed(1)}%</span>}</td>
                        <td className="py-1">{skillCell(s.skill, s.insufficient)}</td>
                        <td className="py-1">{pctCell(s.r2?.hitRatePct, s.r2?.hitRateCI, s.insufficient || s.r2?.n === 0)}</td>
                        <td className="py-1">{s.insufficient || !s.r2?.baseRatePct ? <span className="text-paper-dim">—</span> : <span className="num text-paper-dim">{s.r2.baseRatePct.toFixed(1)}%</span>}</td>
                        <td className="py-1">{skillCell(s.r2?.skill, s.insufficient || s.r2?.n === 0)}</td>
                        <td className="py-1 num text-paper">{icPrimary?.rho != null ? `${icPrimary.rho.toFixed(3)} (t=${icPrimary.t?.toFixed(2)})` : "—"}</td>
                      </tr>
                      <tr key={`${label}-rev`} className="text-paper-dim/70">
                        <td className="py-1 italic">revised/no-lag</td>
                        <td className="py-1 num">{s2.n}</td>
                        <td className="py-1 num">{s2.insufficient ? "insufficient" : (s2.mae != null ? `${s2.mae.toFixed(2)}pp` : "—")}</td>
                        <td className="py-1 num">{s2.hitRatePct != null ? `${s2.hitRatePct.toFixed(1)}%` : "—"}</td>
                        <td className="py-1 num">{s2.baseRatePct != null ? `${s2.baseRatePct.toFixed(1)}%` : "—"}</td>
                        <td className="py-1 num">{s2.skill != null ? `${s2.skill > 0 ? "+" : ""}${s2.skill.toFixed(1)}pp` : "—"}</td>
                        <td className="py-1 num">{s2.r2?.hitRatePct != null ? `${s2.r2.hitRatePct.toFixed(1)}%` : "—"}</td>
                        <td className="py-1 num">{s2.r2?.baseRatePct != null ? `${s2.r2.baseRatePct.toFixed(1)}%` : "—"}</td>
                        <td className="py-1 num">{s2.r2?.skill != null ? `${s2.r2.skill > 0 ? "+" : ""}${s2.r2.skill.toFixed(1)}pp` : "—"}</td>
                        <td className="py-1 num">{icSecondary?.rho != null ? `${icSecondary.rho.toFixed(3)} (t=${icSecondary.t?.toFixed(2)})` : "—"}</td>
                      </tr>
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
            {/* Item 3: near-term R2's block-bootstrap comparison vs. every
                named baseline -- static reference snapshot, see the
                constant's own comment for why it isn't recomputed live. */}
            <div className="pt-2 border-t border-ink-line/50 text-[10px] space-y-1">
              <p className="text-paper-dim uppercase tracking-wide">Near-term R2 (real-time) — block-bootstrap vs. each baseline</p>
              <p className="text-paper-dim text-[9px]">Block bootstrap (block=3mo, 10,000 draws), static reference from {NEAR_TERM_R2_BOOTSTRAP.source} — not recomputed on every page load.</p>
              <div className="grid grid-cols-3 gap-x-6 gap-y-1">
                {[
                  ["vs. majority-class base rate", NEAR_TERM_R2_BOOTSTRAP.vsMajorityBaseRate],
                  ["vs. persistence", NEAR_TERM_R2_BOOTSTRAP.vsPersistence],
                  ["vs. random (call-freq matched)", NEAR_TERM_R2_BOOTSTRAP.vsRandom],
                ].map(([label, b]) => (
                  <div key={label}>
                    <span className="text-paper-dim">{label}: </span>
                    <span className="num text-paper">+{b.diffMean}pp [{b.ciLow}, {b.ciHigh}]</span>{" "}
                    <span className={b.excludesZero ? "text-gain" : "text-paper-dim"}>{b.excludesZero ? "(excludes 0)" : "(does not exclude 0)"}</span>
                  </div>
                ))}
              </div>
            </div>
            <div className="pt-2 border-t border-ink-line/50 text-[10px] space-y-1">
              <p className="text-paper-dim uppercase tracking-wide">SPF consensus (near-term) — reference only, not scored</p>
              <p className="text-paper-dim text-[9px]">
                SPF&rsquo;s RGDP/CPI variables are quarter-over-quarter <strong>annualized</strong> rates, not YoY — not unit-matched to the YoY actuals scored above (a known, separately-logged mismatch). Shown for reference, not scored. RGDP has no 1-quarter-ahead horizon in the stored data (confirmed, not assumed) — shown at 2-quarter-ahead instead; CPI is 1-quarter-ahead.
              </p>
              {!spfLatest ? (
                <p className="text-paper-dim text-[10px]">Loading…</p>
              ) : (
                <div className="grid grid-cols-2 gap-x-6 gap-y-1">
                  {["RGDP", "CPI"].map((code) => (
                    <div key={code}>
                      <span className="text-paper-dim">{code === "RGDP" ? "Real GDP (QoQ ann., 2Q-ahead)" : "CPI (QoQ ann., 1Q-ahead)"}: </span>
                      <span className="num text-paper">
                        {spfLatest[code].length === 0 ? "—" : spfLatest[code].map((r) => `${r.vintage_label}: ${Number(r.value).toFixed(1)}%`).join(" · ")}
                      </span>
                    </div>
                  ))}
                </div>
              )}
              {/* Item 5 (Scott's review): proposed conversion method, NOT
                  implemented -- written out clearly enough that building it
                  is a known quantity later, not a vague "someday" note. */}
              <details className="text-paper-dim text-[9px] pt-1">
                <summary className="cursor-pointer text-paper-dim/80 hover:text-paper-dim">Proposed method to make SPF comparable to YoY (not built)</summary>
                <p className="mt-1 leading-relaxed">
                  SPF reports each quarter&rsquo;s QoQ change already <strong>annualized</strong> (compounded x4). To build an implied YoY figure at the same target horizon as everything else on this page: for target quarter Q+h, identify the 4 quarters ending at Q+h whose combined growth defines a YoY change. For any of those 4 quarters that have <strong>already happened</strong> by the vintage date, use the REALIZED (actual, not forecast) quarterly growth factor from GDPC1/CPIAUCSL directly — not SPF&rsquo;s own forecast for a quarter that&rsquo;s already resolved. For any quarter still in the future, de-annualize SPF&rsquo;s own QoQ-annualized consensus for that specific horizon back to a single-quarter growth factor: <code>factor = (1 + annualized_rate/100)^(1/4)</code>. Compound all 4 quarters&rsquo; factors (a mix of realized-actual and SPF-forecast ones, depending on how far out Q+h is from the vintage date), subtract 1, multiply by 100 — that&rsquo;s the implied YoY. This is genuinely unit-matched to the YoY actuals scored everywhere else on this page, at the exact same target quarter, built from the same &ldquo;realized where possible, forecast only where necessary&rdquo; principle the rest of this page already uses. Not implemented here — SPF stays reference-only until this is built and validated against a few hand-checked quarters.
                </p>
              </details>
            </div>
          </div>
        </div>
      )}
    </Shell>
  );
}
