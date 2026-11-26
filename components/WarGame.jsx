"use client";
import { useEffect, useMemo, useState, useCallback } from "react";
import Link from "next/link";
import { supabase } from "../lib/supabase";
import { runScenario } from "../lib/scenarioEngine";
import { loadBaselines, loadRegimeReferences, applyLiveOverrides } from "../lib/data/scenarios";
import { loadLiveStructuralKey } from "../lib/data/liveStructuralKey";
import { loadPortfoliosWithHoldings } from "../lib/data/portfolios";
import { computePortfolioImpact, computeRegimeTableView } from "../lib/portfolioImpact";
import { REGIME_META, holdingsToWeights, SIMULATOR_KEYS } from "../lib/simulatorKeys";

const SIMULATOR_KEY_LABELS = Object.fromEntries(SIMULATOR_KEYS.map((k) => [k.key, k.label]));

const FN_URL = `${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/upsert-scenario`;

// Metric display metadata not already carried by params.metrics[] (labels,
// units, and -- where one exists -- a link to the page that actually shows
// this series). No per-indicator anchor/query-param exists on /macro today
// (confirmed: IndicatorCard renders inline, no deep-linkable id), so this
// links to the page generally rather than a specific card -- "where one
// exists" per the spec, honestly short of a true per-card deep link.
const METRIC_META = {
  gdp_yoy: { href: "/macro" }, ism_mfg: { href: "/macro" }, housing_starts: { href: "/macro" },
  mortgage_30y: { href: "/macro" }, y10: { href: "/macro" }, hy_oas: { href: "/macro" },
  cpi_yoy: { href: "/macro" }, core_pce_yoy: { href: "/macro" }, ppi_yoy: { href: "/macro" },
  breakeven_10y: { href: "/macro" }, umich_1y_exp: { href: "/macro" }, umich_sentiment: { href: "/macro" },
  interest_pct_revenue: { href: "/macro" }, deficit_pct_gdp: { href: "/big-cycle" },
};

const DERIVED_META = {
  unemployment: { label: "Unemployment rate", unit: "%", href: "/macro" },
  payrolls_3m: { label: "Payrolls (3-month avg)", unit: "K/mo", href: "/macro" },
  output_gap: { label: "Output gap", unit: "%", href: "/macro" },
  real_ff: { label: "Real Fed Funds Rate", unit: "%", href: "/macro" },
  taylor_extra_bp: { label: "Taylor rule \"extra\" (informational)", unit: "bp", href: null },
  second_round_gdp: { label: "2nd-round GDP effect (informational)", unit: "pp", href: null },
};

const SHOCK_LABELS = {
  y10_bp: "10Y yield (bp)", oil_pct: "WTI oil (%)", ff_bp: "Fed funds (bp)", tariff_pp: "Tariff rate (pp)",
  dxy_pct: "Dollar DXY (%)", spx_pct: "S&P 500 (%)", deficit_pp_gdp: "Deficit, discretionary (pp GDP)",
  hy_bp: "HY spread (bp)", demand_pp_gdp: "Private demand (pp GDP)", bill_stress_bp: "T-bill / short-end stress (bp)",
};
const SHOCK_KEYS = Object.keys(SHOCK_LABELS);

const ASSET_LABELS = {
  us_equities: "US Equities", long_treasuries: "Long Treasuries", intermediate_treasuries: "Intermediate Treasuries",
  tips: "TIPS", gold: "Gold", commodities: "Commodities", cash_frn: "Cash / T-bill FRN",
};
const ASSET_KEYS = Object.keys(ASSET_LABELS);

function assetFormula(key, c) {
  switch (key) {
    case "us_equities": return `${c.equity_drift_pct_yr}·h/12 + spx_pct·gate + ${c.equity_gdp_beta}·Δgdp`;
    case "long_treasuries": return `${c.long_tsy_yield}·h/12 − ${c.long_tsy_duration}·Δy10`;
    case "intermediate_treasuries": return `y10_base·h/12 − ${c.int_tsy_duration}·Δy10`;
    case "tips": return `(y10_base − breakeven_base + cpi_h)·h/12 − ${c.tips_duration}·(Δy10 − Δbreakeven)`;
    case "gold": return `${c.gold_dollar_beta}·dxy_pct·gate + ${c.gold_real_rate_beta}·Δreal_ff + ${c.gold_cpi_beta}·Δcpi`;
    case "commodities": return `carry_base·h/12 + (${c.commod_oil_beta}·oil_pct + ${c.commod_dollar_beta}·dxy_pct)·gate + ${c.commod_gdp_beta}·Δgdp`;
    case "cash_frn": return `carry_base·h/12 + (ff_bp/100)·elapsed/12 + (bill_stress_bp/100)·min(elapsed,${c.bill_stress_extra_yield_months})/12 − haircut`;
    default: return "";
  }
}

function monthLabel(n) {
  const d = new Date();
  d.setUTCMonth(d.getUTCMonth() + n);
  return d.toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
}

function fmt(v, digits = 2) {
  if (v == null || Number.isNaN(v)) return "—";
  return Number(v).toFixed(digits);
}

function fmtDate(iso) {
  if (!iso) return "unknown";
  try { return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }); }
  catch { return String(iso); }
}

async function authHeader() {
  const { data: { session } } = await supabase.auth.getSession();
  return { "Content-Type": "application/json", Authorization: `Bearer ${session?.access_token}` };
}

export default function WarGame() {
  const [userId, setUserId] = useState(null);
  const [modelVersions, setModelVersions] = useState(null);
  const [scenarios, setScenarios] = useState(null);
  const [selectedKey, setSelectedKey] = useState(null);
  const [liveBaselines, setLiveBaselines] = useState(null);
  const [liveRegimeRefs, setLiveRegimeRefs] = useState(null);
  const [liveStructural, setLiveStructural] = useState(null);
  const [portfolios, setPortfolios] = useState(null);
  const [loadError, setLoadError] = useState("");

  const [draftShocks, setDraftShocks] = useState(null);
  const [draftStartOverride, setDraftStartOverride] = useState("");

  const [probEdit, setProbEdit] = useState(null); // { probability, timingBucket, note, saving, error }
  const [history, setHistory] = useState(null); // array | null, for the popover
  const [historyOpenFor, setHistoryOpenFor] = useState(null);
  const [newScenarioModal, setNewScenarioModal] = useState(false);
  const [newScenarioName, setNewScenarioName] = useState("");
  const [saveMsg, setSaveMsg] = useState("");
  const [archiveBusy, setArchiveBusy] = useState(false);

  useEffect(() => {
    supabase.auth.getUser().then(({ data: { user } }) => setUserId(user?.id ?? null));
  }, []);

  const reloadScenarios = useCallback(async () => {
    const { data, error } = await supabase
      .from("scenarios")
      .select("*")
      .eq("is_archived", false)
      .order("sort_order", { ascending: true });
    if (error) throw new Error(`scenarios: ${error.message}`);
    setScenarios(data ?? []);
    return data ?? [];
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [{ data: versions, error: vErr }, scns, baselines, regimeRefs, structural, portfoliosData] = await Promise.all([
          supabase.from("scenario_model_versions").select("*").order("created_at", { ascending: false }),
          reloadScenarios(),
          loadBaselines(),
          loadRegimeReferences(),
          loadLiveStructuralKey().catch((e) => ({ key: null, reason: `load failed: ${e.message}` })),
          loadPortfoliosWithHoldings().catch(() => []),
        ]);
        if (vErr) throw new Error(`scenario_model_versions: ${vErr.message}`);
        if (cancelled) return;
        setModelVersions(versions ?? []);
        setLiveBaselines(baselines);
        setLiveRegimeRefs(regimeRefs);
        setLiveStructural(structural);
        setPortfolios(portfoliosData);
        const base = (scns ?? []).find((s) => s.key === "base");
        setSelectedKey(base?.key ?? (scns ?? [])[0]?.key ?? null);
      } catch (e) {
        if (!cancelled) setLoadError(e.message);
      }
    })();
    return () => { cancelled = true; };
  }, [reloadScenarios]);

  const activeModelVersion = useMemo(() => modelVersions?.find((v) => v.is_active) ?? null, [modelVersions]);
  // The sheet-parity comparison version, identified by its regime_mode
  // rather than "whichever other row exists" -- Phase 4 added a third
  // model version (v2-live-2026-11), so "the other one" stopped uniquely
  // identifying phase0-sheet-2026-11-21 the moment v1-live-2026-11 became
  // a second deprecated, non-active row.
  const sheetModelVersion = useMemo(
    () => modelVersions?.find((v) => v.params?.regime_mode !== "production_lean") ?? null,
    [modelVersions]
  );

  const selected = useMemo(() => scenarios?.find((s) => s.key === selectedKey) ?? null, [scenarios, selectedKey]);
  const isOwnCustom = !!selected && !selected.is_preset && selected.owner_id === userId;

  // Reset the draft (editable shocks/start-override) whenever the selected
  // scenario changes, so stale edits from a previous selection never leak in.
  useEffect(() => {
    if (!selected) return;
    setDraftShocks({ ...selected.shocks });
    setDraftStartOverride(selected.start_month_override != null ? String(selected.start_month_override) : "");
  }, [selected?.key]);

  const flatBaselines = useMemo(() => {
    if (!liveBaselines) return null;
    const out = {};
    for (const [k, v] of Object.entries(liveBaselines)) {
      if (k === "nominal_fed_funds") continue;
      out[k] = v.value;
    }
    return out;
  }, [liveBaselines]);

  // Live overrides (Phase 2/3): the active model version's seeded
  // long_tsy_yield / regime_reference / fed_funds_carry_base are seed-time
  // snapshots -- refresh them from today's live values before running the
  // engine. A field falls back to the seed only when its live source is
  // actually missing (never silently to null).
  const effectiveActiveParams = useMemo(() => {
    if (!activeModelVersion || !liveBaselines) return null;
    return applyLiveOverrides(activeModelVersion.params, { baselines: liveBaselines, regimeReferences: liveRegimeRefs });
  }, [activeModelVersion, liveBaselines, liveRegimeRefs]);

  const fallback = useMemo(() => {
    if (!activeModelVersion || !liveBaselines) return { any: false, fields: [] };
    const fields = [];
    if (liveBaselines.y30_treasury?.value == null) fields.push("30Y Treasury yield");
    if (liveRegimeRefs?.growth_ref_gdp3y == null || liveRegimeRefs?.infl_ref_cpi3y == null) fields.push("regime reference");
    if (activeModelVersion.params.fed_funds_carry_base?.mode === "fedfunds_direct" && liveBaselines.nominal_fed_funds?.self_consistent?.value == null) {
      fields.push("fed funds carry base");
    }
    return { any: fields.length > 0, fields };
  }, [activeModelVersion, liveBaselines, liveRegimeRefs]);

  const liveVsSeededTooltip = useMemo(() => {
    if (!activeModelVersion) return "";
    const seed = activeModelVersion.params;
    const lines = [];
    const liveY30 = liveBaselines?.y30_treasury?.value;
    lines.push(`Long Treasury yield — Live: ${liveY30 != null ? fmt(liveY30, 3) : "n/a"} · Seeded: ${fmt(seed.asset_model_constants.long_tsy_yield, 3)}`);
    const liveGrowthRef = liveRegimeRefs?.growth_ref_gdp3y;
    const liveInflRef = liveRegimeRefs?.infl_ref_cpi3y;
    lines.push(`Growth reference — Live: ${liveGrowthRef != null ? fmt(liveGrowthRef) : "n/a"} · Seeded: ${fmt(seed.regime_reference.growth_ref_gdp3y)}`);
    lines.push(`Inflation reference — Live: ${liveInflRef != null ? fmt(liveInflRef) : "n/a"} · Seeded: ${fmt(seed.regime_reference.infl_ref_cpi3y)}`);
    if (seed.fed_funds_carry_base?.mode === "fedfunds_direct") {
      const liveFf = liveBaselines?.nominal_fed_funds?.self_consistent?.value;
      lines.push(`Fed funds carry base — Live: ${liveFf != null ? fmt(liveFf) : "n/a"} · Seeded: ${fmt(seed.fed_funds_carry_base.fedfunds_value)}`);
    }
    return lines.join("\n");
  }, [activeModelVersion, liveBaselines, liveRegimeRefs]);

  const oldestDataAsOf = useMemo(() => {
    if (!liveBaselines) return null;
    const dates = Object.entries(liveBaselines)
      .filter(([k]) => k !== "nominal_fed_funds")
      .map(([, v]) => v.data_as_of)
      .filter(Boolean)
      .map((d) => new Date(d).getTime())
      .filter((t) => !Number.isNaN(t));
    if (!dates.length) return null;
    return new Date(Math.min(...dates)).toISOString();
  }, [liveBaselines]);

  const draftScenario = useMemo(() => {
    if (!selected) return null;
    return {
      ...selected,
      shocks: draftShocks ?? selected.shocks,
      start_month_override: draftStartOverride !== "" ? Number(draftStartOverride) : null,
    };
  }, [selected, draftShocks, draftStartOverride]);

  const result = useMemo(() => {
    if (!effectiveActiveParams || !flatBaselines || !draftScenario) return null;
    try {
      return runScenario({ params: effectiveActiveParams, baselines: flatBaselines, scenario: draftScenario, options: { mode: "sheet_parity" } });
    } catch (e) {
      return { error: e.message };
    }
  }, [effectiveActiveParams, flatBaselines, draftScenario]);

  const sheetResult = useMemo(() => {
    if (!sheetModelVersion || !flatBaselines || !draftScenario) return null;
    try {
      return runScenario({ params: sheetModelVersion.params, baselines: flatBaselines, scenario: draftScenario, options: { mode: "sheet_parity" } });
    } catch { return null; }
  }, [sheetModelVersion, flatBaselines, draftScenario]);

  const baselineLeanVsOfficial = useMemo(() => {
    if (!result?.regime || result.regime.mode !== "production_lean" || !liveStructural) return null;
    const officialKey = liveStructural.key;
    const baselineLean = result.regime.baseline?.lean;
    if (!officialKey || !baselineLean) return null;
    return { agrees: officialKey === baselineLean, officialKey, baselineLean };
  }, [result, liveStructural]);

  function regimeLabel(key) {
    return key ? (REGIME_META[key]?.label ?? key) : "—";
  }

  // Phase 4: the base (no-shock) case, run once under the SAME active
  // params/baselines as `result`, so portfolio impact's "diff vs base case"
  // is an apples-to-apples comparison (same live baselines/overrides either way).
  const baseScenario = useMemo(() => scenarios?.find((s) => s.key === "base") ?? null, [scenarios]);
  const baseEngineResult = useMemo(() => {
    if (!effectiveActiveParams || !flatBaselines || !baseScenario) return null;
    try {
      return runScenario({ params: effectiveActiveParams, baselines: flatBaselines, scenario: baseScenario, options: { mode: "sheet_parity" } });
    } catch { return null; }
  }, [effectiveActiveParams, flatBaselines, baseScenario]);

  // Phase 4: per-portfolio impact (spec §4 Phase 4). Pure computation over
  // already-loaded holdings/bond-duration data and the engine results above
  // -- no I/O, no writes, no action buttons.
  const portfolioImpacts = useMemo(() => {
    if (!portfolios || !result || !baseEngineResult || !effectiveActiveParams) return null;
    const dxyPctRaw = draftScenario?.shocks?.dxy_pct ?? 0;
    // `lean` is always populated (confirmed or not -- Phase 2/3), so the
    // cross-check always has a regime to look up, same as the regime
    // section's own display above.
    const regimeKeyPerHorizon = result.regime.mode === "production_lean"
      ? result.regime.h.map((cell) => cell.lean)
      : result.regime.h;
    return portfolios.map((p) => {
      const impact = computePortfolioImpact({
        holdings: p.holdings,
        bondDurationByHoldingId: p.bondDurationByHoldingId,
        scenarioResult: result,
        baseResult: baseEngineResult,
        params: effectiveActiveParams,
        dxyPctRaw,
      });
      const displayWeights = holdingsToWeights(p.holdings) ?? {};
      const regimeTableView = computeRegimeTableView({ weightsByKey: impact.weightsByKey, regimeKeyPerHorizon, horizons: result.horizons });
      return { portfolio: p, impact, displayWeights, regimeTableView };
    });
  }, [portfolios, result, baseEngineResult, effectiveActiveParams, draftScenario]);

  async function handleShockChange(key, value) {
    setDraftShocks((prev) => ({ ...prev, [key]: value === "" ? 0 : Number(value) }));
  }

  async function handleSaveCustomEdits() {
    if (!selected || !isOwnCustom) return;
    setSaveMsg("Saving…");
    try {
      const headers = await authHeader();
      const res = await fetch(FN_URL, {
        method: "POST",
        headers,
        body: JSON.stringify({
          key: selected.key, name: selected.name, description: selected.description,
          shocks: draftShocks, probability_12m: selected.probability_12m, timing_bucket: selected.timing_bucket,
          start_month_override: draftStartOverride !== "" ? Number(draftStartOverride) : null,
          exclusive_group: selected.exclusive_group, is_preset: false,
        }),
      });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
      setSaveMsg("Saved.");
      await reloadScenarios();
    } catch (e) { setSaveMsg(`Error: ${e.message}`); }
  }

  async function handleSaveAsCustom() {
    if (!selected || !newScenarioName.trim()) return;
    const key = `${selected.key}_custom_${Date.now()}`;
    try {
      const headers = await authHeader();
      const res = await fetch(FN_URL, {
        method: "POST",
        headers,
        body: JSON.stringify({
          key, name: newScenarioName.trim(), description: `Copied from "${selected.name}"`,
          shocks: draftShocks ?? selected.shocks, probability_12m: null, timing_bucket: selected.timing_bucket,
          start_month_override: draftStartOverride !== "" ? Number(draftStartOverride) : null,
          exclusive_group: null, is_preset: false,
        }),
      });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
      setNewScenarioModal(false);
      setNewScenarioName("");
      await reloadScenarios();
      setSelectedKey(key);
    } catch (e) { setSaveMsg(`Error creating custom scenario: ${e.message}`); }
  }

  async function handleArchive() {
    if (!selected) return;
    setArchiveBusy(true);
    try {
      const headers = await authHeader();
      const res = await fetch(FN_URL, { method: "POST", headers, body: JSON.stringify({ id: selected.id, action: "archive" }) });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
      const next = await reloadScenarios();
      setSelectedKey(next.find((s) => s.key === "base")?.key ?? next[0]?.key ?? null);
    } catch (e) { setSaveMsg(`Error archiving: ${e.message}`); }
    setArchiveBusy(false);
  }

  function openProbEdit() {
    setProbEdit({ probability: selected?.probability_12m ?? "", timingBucket: selected?.timing_bucket ?? "", note: "", saving: false, error: "" });
  }

  async function submitProbEdit() {
    if (!selected || !probEdit) return;
    setProbEdit((p) => ({ ...p, saving: true, error: "" }));
    try {
      const headers = await authHeader();
      const res = await fetch(FN_URL, {
        method: "POST",
        headers,
        body: JSON.stringify({
          key: selected.key, name: selected.name, description: selected.description, shocks: selected.shocks,
          probability_12m: probEdit.probability === "" ? null : Number(probEdit.probability),
          timing_bucket: probEdit.timingBucket === "" ? null : probEdit.timingBucket,
          start_month_override: selected.start_month_override, exclusive_group: selected.exclusive_group,
          is_preset: selected.is_preset, note: probEdit.note,
        }),
      });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error || `HTTP ${res.status}`);
      setProbEdit(null);
      await reloadScenarios();
    } catch (e) {
      setProbEdit((p) => ({ ...p, saving: false, error: e.message }));
    }
  }

  async function openHistory(scenario) {
    setHistoryOpenFor(scenario.id);
    const { data } = await supabase
      .from("scenario_probability_history")
      .select("*")
      .eq("scenario_id", scenario.id)
      .order("changed_at", { ascending: false });
    setHistory(data ?? []);
  }

  if (loadError) {
    return <div className="px-4 py-3 rounded-lg bg-loss/10 border border-loss/20 text-loss text-sm">{loadError}</div>;
  }
  if (!scenarios || !selected || !result || !activeModelVersion) {
    return (
      <div className="flex justify-center py-16">
        <span className="flex items-center gap-1.5" aria-label="Loading">
          <span className="bead animate-pulse" />
          <span className="bead animate-pulse [animation-delay:150ms]" />
          <span className="bead animate-pulse [animation-delay:300ms]" />
        </span>
      </div>
    );
  }

  const presets = scenarios.filter((s) => s.is_preset);
  const ownCustom = scenarios.filter((s) => !s.is_preset && s.owner_id === userId);
  const startMonth = draftScenario.start_month_override ?? result.start_month;

  return (
    <div className="space-y-6">
      {/* Header strip */}
      <div className="card p-4 space-y-3">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2 flex-wrap">
            <select
              className="field w-auto"
              value={selectedKey ?? ""}
              onChange={(e) => setSelectedKey(e.target.value)}
            >
              <optgroup label="Presets">
                {presets.map((s) => <option key={s.key} value={s.key}>{s.name}</option>)}
              </optgroup>
              {ownCustom.length > 0 && (
                <optgroup label="Your custom scenarios">
                  {ownCustom.map((s) => <option key={s.key} value={s.key}>{s.name}</option>)}
                </optgroup>
              )}
            </select>
            <span className="label px-2 py-1 rounded-full border border-brass/40 text-brass-soft">Scenario — not a forecast</span>
          </div>
          <div className="text-right text-xs text-paper-dim" title={liveVsSeededTooltip}>
            <span className="num">{activeModelVersion.version}</span>
            {fallback.any && (
              <span className="ml-2 px-1.5 py-0.5 rounded bg-loss/15 border border-loss/30 text-loss text-[10px] align-middle" title={`Fell back to the seeded snapshot for: ${fallback.fields.join(", ")}`}>
                fallback values
              </span>
            )}
            <div>oldest baseline as of {fmtDate(oldestDataAsOf)}</div>
          </div>
        </div>
        <div className="flex items-center gap-4 flex-wrap text-sm">
          <div>
            <p className="label">Probability (12m)</p>
            <p className="num text-paper">{selected.probability_12m != null ? `${Math.round(selected.probability_12m * 100)}%` : "—"}</p>
          </div>
          <div>
            <p className="label">Timing</p>
            <p className="text-paper">{selected.timing_bucket ?? "—"}</p>
          </div>
          <div>
            <p className="label">Start date</p>
            <p className="text-paper">{startMonth === 0 ? "now" : monthLabel(startMonth)}</p>
          </div>
          <button className="btn-ghost text-xs px-3 py-1.5" onClick={openProbEdit}>Edit probability / timing</button>
          <button className="text-xs text-paper-dim hover:text-brass-soft underline" onClick={() => openHistory(selected)}>history</button>
        </div>
        {saveMsg && <p className="text-xs text-paper-dim">{saveMsg}</p>}
      </div>

      {probEdit && (
        <div className="card p-4 border-brass/40">
          <p className="label mb-2">Edit probability / timing — {selected.name}</p>
          <div className="flex gap-3 flex-wrap items-end">
            <div>
              <p className="label">Probability (0–1)</p>
              <input className="field w-28" type="number" min="0" max="1" step="0.01" value={probEdit.probability}
                onChange={(e) => setProbEdit((p) => ({ ...p, probability: e.target.value }))} />
            </div>
            <div>
              <p className="label">Timing bucket</p>
              <select className="field w-28" value={probEdit.timingBucket} onChange={(e) => setProbEdit((p) => ({ ...p, timingBucket: e.target.value }))}>
                <option value="">—</option>
                {["1-3", "3-6", "6-12", "13+"].map((b) => <option key={b} value={b}>{b}</option>)}
              </select>
            </div>
            <div className="flex-1 min-w-[200px]">
              <p className="label">Note (required)</p>
              <input className="field" value={probEdit.note} onChange={(e) => setProbEdit((p) => ({ ...p, note: e.target.value }))} placeholder="Why is this changing?" />
            </div>
            <button className="btn" disabled={probEdit.saving || !probEdit.note.trim()} onClick={submitProbEdit}>Save</button>
            <button className="btn-ghost" onClick={() => setProbEdit(null)}>Cancel</button>
          </div>
          {probEdit.error && <p className="text-loss text-xs mt-2">{probEdit.error}</p>}
        </div>
      )}

      {historyOpenFor && (
        <div className="card p-4">
          <div className="flex justify-between items-center mb-2">
            <p className="label">Probability history</p>
            <button className="text-xs text-paper-dim hover:text-brass-soft" onClick={() => setHistoryOpenFor(null)}>close</button>
          </div>
          {history == null ? <p className="text-sm text-paper-dim">Loading…</p> : history.length === 0 ? (
            <p className="text-sm text-paper-dim">No changes recorded yet.</p>
          ) : (
            <ul className="space-y-1 text-xs text-paper-dim">
              {history.map((h) => (
                <li key={h.id}>
                  {fmtDate(h.changed_at)} — probability {h.old_probability ?? "—"} → {h.new_probability ?? "—"}, timing {h.old_timing_bucket ?? "—"} → {h.new_timing_bucket ?? "—"} — "{h.note}"
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Shock panel */}
      <div className="card p-4">
        <div className="flex justify-between items-center mb-3">
          <p className="label">Shocks{!isOwnCustom && " (read-only — this is a preset)"}</p>
          <div className="flex gap-2">
            {isOwnCustom && <button className="btn text-xs px-3 py-1.5" onClick={handleSaveCustomEdits}>Save changes</button>}
            <button className="btn-ghost text-xs px-3 py-1.5" onClick={() => setNewScenarioModal(true)}>Save as custom scenario</button>
            {isOwnCustom && <button className="btn-ghost text-xs px-3 py-1.5 text-loss" disabled={archiveBusy} onClick={handleArchive}>Archive</button>}
            {selected.is_preset && <button className="btn-ghost text-xs px-3 py-1.5 text-loss" disabled={archiveBusy} onClick={handleArchive}>Archive (admin only)</button>}
          </div>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
          {SHOCK_KEYS.map((k) => (
            <div key={k}>
              <p className="label">{SHOCK_LABELS[k]}</p>
              <input
                className="field num"
                type="number"
                step="any"
                disabled={!isOwnCustom}
                value={draftShocks?.[k] ?? 0}
                onChange={(e) => handleShockChange(k, e.target.value)}
              />
            </div>
          ))}
          <div>
            <p className="label">Start month override</p>
            <input
              className="field num"
              type="number"
              min="0"
              disabled={!isOwnCustom}
              value={draftStartOverride}
              placeholder={String(result.start_month)}
              onChange={(e) => setDraftStartOverride(e.target.value)}
            />
          </div>
        </div>

        {newScenarioModal && (
          <div className="mt-3 flex gap-2 items-end flex-wrap">
            <div className="flex-1 min-w-[220px]">
              <p className="label">New scenario name</p>
              <input className="field" value={newScenarioName} onChange={(e) => setNewScenarioName(e.target.value)} placeholder="e.g. My debt-ceiling variant" />
            </div>
            <button className="btn" onClick={handleSaveAsCustom} disabled={!newScenarioName.trim()}>Create</button>
            <button className="btn-ghost" onClick={() => setNewScenarioModal(false)}>Cancel</button>
          </div>
        )}
      </div>

      {/* Regime rows (D-2) */}
      <div className="card p-4">
        <p className="label mb-3">Regime</p>
        <div className="mb-3 pb-3 border-b border-ink-line text-sm">
          <span className="text-paper-dim">RatioBo's official call (today, live): </span>
          <span className="font-semibold text-paper">{liveStructural?.key ? regimeLabel(liveStructural.key) : "Persistence — no new confirmed signal"}</span>
          {liveStructural?.reason && <span className="text-paper-dim text-xs ml-2">({liveStructural.reason})</span>}
        </div>
        {baselineLeanVsOfficial && !baselineLeanVsOfficial.agrees && (
          <p className="text-xs text-brass-soft mb-3">
            Note: this scenario's baseline (no-shock) regime read, {regimeLabel(baselineLeanVsOfficial.baselineLean)}, disagrees with RatioBo's official call, {regimeLabel(baselineLeanVsOfficial.officialKey)}.
          </p>
        )}
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left label">
                <th className="py-1 pr-3"></th>
                <th className="py-1 pr-3">Baseline</th>
                {result.horizons.map((h) => <th key={h} className="py-1 pr-3">+{h} mo ({monthLabel(h)})</th>)}
              </tr>
            </thead>
            <tbody>
              <tr className="border-t border-ink-line">
                <td className="py-1.5 pr-3 text-paper-dim">{result.regime.mode === "production_lean" ? "Lean" : "Regime"}</td>
                <td className="py-1.5 pr-3">{regimeLabel(result.regime.mode === "production_lean" ? result.regime.baseline.lean : result.regime.baseline)}</td>
                {result.horizons.map((h, i) => {
                  const cell = result.regime.mode === "production_lean" ? result.regime.h[i] : { lean: result.regime.h[i] };
                  const sheetLabel = sheetResult?.regime?.h?.[i];
                  const diverges = sheetLabel && sheetLabel !== cell.lean;
                  return (
                    <td key={h} className={`py-1.5 pr-3 ${diverges ? "bg-brass/10 rounded" : ""}`}>
                      {regimeLabel(cell.lean)}
                      {diverges && <span className="text-[10px] text-brass-soft ml-1" title={`Sheet rule says ${regimeLabel(sheetLabel)}`}>≠ sheet</span>}
                    </td>
                  );
                })}
              </tr>
              {result.regime.mode === "production_lean" && (
                <tr className="border-t border-ink-line">
                  <td className="py-1.5 pr-3 text-paper-dim">Confirmed</td>
                  <td className="py-1.5 pr-3">{result.regime.baseline.confirmed ? "Yes" : "No"}</td>
                  {result.regime.h.map((cell, i) => <td key={i} className="py-1.5 pr-3">{cell.confirmed ? "Yes" : "No"}</td>)}
                </tr>
              )}
              <tr className="border-t border-ink-line">
                <td className="py-1.5 pr-3 text-paper-dim">Growth margin</td>
                <td className="py-1.5 pr-3 num">
                  {fmt(result.regime.mode === "production_lean"
                    ? result.regime.baseline.growth_margin
                    : flatBaselines.gdp_yoy - effectiveActiveParams.regime_reference.growth_ref_gdp3y)}
                </td>
                {result.horizons.map((h, i) => (
                  <td key={h} className="py-1.5 pr-3 num">
                    {fmt(result.regime.mode === "production_lean" ? result.regime.h[i].growth_margin : result.regime.growth_margin[i])}
                  </td>
                ))}
              </tr>
              <tr className="border-t border-ink-line">
                <td className="py-1.5 pr-3 text-paper-dim">Inflation margin</td>
                <td className="py-1.5 pr-3 num">
                  {fmt(result.regime.mode === "production_lean"
                    ? result.regime.baseline.infl_margin
                    : flatBaselines.cpi_yoy - effectiveActiveParams.regime_reference.infl_ref_cpi3y)}
                </td>
                {result.horizons.map((h, i) => (
                  <td key={h} className="py-1.5 pr-3 num">
                    {fmt(result.regime.mode === "production_lean" ? result.regime.h[i].infl_margin : result.regime.infl_margin[i])}
                  </td>
                ))}
              </tr>
              <tr className="border-t border-ink-line">
                <td className="py-1.5 pr-3 text-paper-dim">Sheet-rule comparison</td>
                <td className="py-1.5 pr-3 text-paper-dim">{regimeLabel(sheetResult?.regime?.baseline)}</td>
                {result.horizons.map((h, i) => <td key={h} className="py-1.5 pr-3 text-paper-dim">{regimeLabel(sheetResult?.regime?.h?.[i])}</td>)}
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      {/* Projection table */}
      <div className="card p-4 overflow-x-auto">
        <p className="label mb-2">Shock in effect?</p>
        <div className="flex gap-4 mb-4 text-sm">
          {result.horizons.map((h, i) => (
            <span key={h}>+{h} mo: <span className={result.gates[i] ? "text-gain" : "text-paper-dim"}>{result.gates[i] ? "Yes" : "No"}</span></span>
          ))}
        </div>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left label">
              <th className="py-1 pr-3">Metric</th>
              <th className="py-1 pr-3">Baseline</th>
              {result.horizons.map((h) => <th key={h} className="py-1 pr-3">+{h} mo ({monthLabel(h)})</th>)}
              <th className="py-1 pr-3">Change @12m</th>
              <th className="py-1 pr-3">Threshold</th>
              <th className="py-1 pr-3">Flag</th>
            </tr>
          </thead>
          <tbody>
            {effectiveActiveParams.metrics.filter((m) => m.key in result.metrics).map((m) => {
              const meta = METRIC_META[m.key] ?? {};
              const vals = result.metrics[m.key];
              const flagged = result.flags[m.key];
              return (
                <tr key={m.key} className="border-t border-ink-line">
                  <td className="py-1.5 pr-3">
                    {meta.href ? <Link href={meta.href} className="hover:text-brass-soft hover:underline">{m.label}</Link> : m.label}
                  </td>
                  <td className="py-1.5 pr-3 num">{fmt(flatBaselines[m.key], 2)}{m.unit === "%" ? "%" : ""}</td>
                  {vals.map((v, i) => <td key={i} className="py-1.5 pr-3 num">{fmt(v, 2)}</td>)}
                  <td className="py-1.5 pr-3 num">{fmt(vals[2] - flatBaselines[m.key], 2)}</td>
                  <td className="py-1.5 pr-3 text-xs text-paper-dim">{m.threshold ? `${m.threshold.op === "lt" ? "<" : "≥"} ${m.threshold.value} (${m.threshold.label})` : "—"}</td>
                  <td className="py-1.5 pr-3">{flagged === true ? <span className="px-1.5 py-0.5 rounded bg-loss/15 text-loss text-xs">flagged</span> : flagged === false ? <span className="text-paper-dim text-xs">—</span> : <span className="text-paper-dim text-xs">n/a</span>}</td>
                </tr>
              );
            })}
            {Object.keys(DERIVED_META).map((key) => {
              const meta = DERIVED_META[key];
              const vals = result.derived[key];
              const baseline = effectiveActiveParams.derived_baselines?.[key] ?? flatBaselines[key];
              const threshold = effectiveActiveParams.derived_thresholds?.[key];
              const flagged = result.flags[key];
              return (
                <tr key={key} className="border-t border-ink-line">
                  <td className="py-1.5 pr-3">{meta.href ? <Link href={meta.href} className="hover:text-brass-soft hover:underline">{meta.label}</Link> : meta.label}</td>
                  <td className="py-1.5 pr-3 num">{fmt(baseline, 2)}</td>
                  {vals.map((v, i) => <td key={i} className="py-1.5 pr-3 num">{fmt(v, 2)}</td>)}
                  <td className="py-1.5 pr-3 num">{fmt(vals[2] - baseline, 2)}</td>
                  <td className="py-1.5 pr-3 text-xs text-paper-dim">{threshold ? `${threshold.op === "lt" ? "<" : "≥"} ${threshold.value} (${threshold.label})` : "—"}</td>
                  <td className="py-1.5 pr-3">{flagged === true ? <span className="px-1.5 py-0.5 rounded bg-loss/15 text-loss text-xs">flagged</span> : flagged === false ? <span className="text-paper-dim text-xs">—</span> : <span className="text-paper-dim text-xs">n/a</span>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Asset returns */}
      <div className="card p-4 overflow-x-auto">
        <p className="label mb-2">Asset returns (total return %, not annualized)</p>
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left label">
              <th className="py-1 pr-3">Asset</th>
              {result.horizons.map((h) => <th key={h} className="py-1 pr-3">+{h} mo</th>)}
            </tr>
          </thead>
          <tbody>
            {ASSET_KEYS.map((k) => (
              <tr key={k} className="border-t border-ink-line">
                <td className="py-1.5 pr-3" title={assetFormula(k, effectiveActiveParams.asset_model_constants)}>{ASSET_LABELS[k]}</td>
                {result.assets[k].map((v, i) => (
                  <td key={i} className={`py-1.5 pr-3 num ${v > 0 ? "text-gain" : v < 0 ? "text-loss" : ""}`}>
                    {result.assets.best[i] === k && "★ "}{result.assets.worst[i] === k && "▾ "}{fmt(v, 2)}%
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        <p className="text-[10px] text-paper-dim mt-2">★ best · ▾ worst per horizon. Hover an asset name for its formula.</p>
      </div>

      {/* Portfolio impact (Phase 4) -- display and decision support only, no writes/action buttons. */}
      {portfolioImpacts && (
        <div className="space-y-4">
          <p className="label">Portfolio impact</p>
          {portfolioImpacts.length === 0 && (
            <div className="card p-4 text-sm text-paper-dim">No portfolios found for this account.</div>
          )}
          {portfolioImpacts.map(({ portfolio, impact, displayWeights, regimeTableView }) => (
            <div key={portfolio.id} className="card p-4 overflow-x-auto">
              <div className="flex items-baseline justify-between flex-wrap gap-2 mb-2">
                <p className="font-semibold text-paper">
                  {portfolio.name}
                  {portfolio.strategyFramework === "regime_driven" && (
                    <span className="ml-2 text-[10px] uppercase tracking-wide text-brass-soft">regime-driven</span>
                  )}
                </p>
                {impact.notModeledPct > 0 && (
                  <span className="text-xs text-paper-dim" title="alt_* buckets are excluded from the return math entirely, not treated as 0% return">
                    not modeled: {fmt(impact.notModeledPct, 1)}% of portfolio
                  </span>
                )}
              </div>

              <div className="flex gap-3 flex-wrap mb-3 text-xs">
                {Object.entries(displayWeights).map(([key, pct]) => (
                  <span key={key} className="px-2 py-1 rounded bg-ink border border-ink-line text-paper-dim">
                    {SIMULATOR_KEY_LABELS[key] ?? key}: <span className="num text-paper">{pct}%</span>
                  </span>
                ))}
              </div>

              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left label">
                    <th className="py-1 pr-3"></th>
                    {result.horizons.map((h) => <th key={h} className="py-1 pr-3">+{h} mo</th>)}
                  </tr>
                </thead>
                <tbody>
                  <tr className="border-t border-ink-line">
                    <td className="py-1.5 pr-3 text-paper-dim">Scenario return</td>
                    {impact.portfolioReturn.map((v, i) => (
                      <td key={i} className={`py-1.5 pr-3 num ${v > 0 ? "text-gain" : v < 0 ? "text-loss" : ""}`}>{fmt(v, 2)}%</td>
                    ))}
                  </tr>
                  <tr className="border-t border-ink-line">
                    <td className="py-1.5 pr-3 text-paper-dim">Diff vs. base case</td>
                    {impact.diffVsBase.map((v, i) => (
                      <td key={i} className={`py-1.5 pr-3 num ${v > 0 ? "text-gain" : v < 0 ? "text-loss" : ""}`}>{v >= 0 ? "+" : ""}{fmt(v, 2)}%</td>
                    ))}
                  </tr>
                  {Object.entries(impact.contributionsByKey).map(([key, arr]) => (
                    <tr key={key} className="border-t border-ink-line">
                      <td className="py-1.5 pr-3 text-paper-dim pl-4">{SIMULATOR_KEY_LABELS[key] ?? key} contribution</td>
                      {arr.map((v, i) => <td key={i} className="py-1.5 pr-3 num text-paper-dim">{v >= 0 ? "+" : ""}{fmt(v, 2)}%</td>)}
                    </tr>
                  ))}
                  <tr className="border-t border-ink-line">
                    <td className="py-1.5 pr-3 text-paper-dim">Biggest single drag</td>
                    {impact.biggestDrag.map((d, i) => (
                      <td key={i} className="py-1.5 pr-3 text-xs">
                        {d ? <span className="text-loss">{SIMULATOR_KEY_LABELS[d.key] ?? d.key} ({fmt(d.contribution, 2)}%)</span> : "—"}
                      </td>
                    ))}
                  </tr>
                  <tr className="border-t border-ink-line">
                    <td className="py-1.5 pr-3 text-paper-dim" title="What REGIME_RETURNS (lib/simulatorKeys.js) implies for the assigned regime, pro-rated to the horizon -- a different approach, shown for comparison only, never blended into the row above">
                      Regime-table view (cross-check)
                    </td>
                    {regimeTableView.map((v, i) => (
                      <td key={i} className="py-1.5 pr-3 num text-paper-dim">{v == null ? "—" : `${v >= 0 ? "+" : ""}${fmt(v, 2)}%`}</td>
                    ))}
                  </tr>
                </tbody>
              </table>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
