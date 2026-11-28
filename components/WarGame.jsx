"use client";
import { useEffect, useMemo, useState, useCallback } from "react";
import Link from "next/link";
import {
  ComposedChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer, ReferenceLine,
} from "recharts";
import { supabase } from "../lib/supabase";
import { runScenario } from "../lib/scenarioEngine";
import {
  loadBaselines, loadRegimeReferences, applyLiveOverrides,
  loadLiveRegimeSeed, loadRegimeCrossoverHistory,
} from "../lib/data/scenarios";
import { loadLiveStructuralKey } from "../lib/data/liveStructuralKey";
import { loadPortfoliosWithHoldings } from "../lib/data/portfolios";
import { computePortfolioImpact, computeRegimeTableView } from "../lib/portfolioImpact";
import { REGIME_META, holdingsToWeights, SIMULATOR_KEYS } from "../lib/simulatorKeys";
import { getModelVersionFlags } from "../lib/data/modelVersionFlags";
import { lastProbabilityBefore, computeCalibration } from "../lib/calibration";

const SIMULATOR_KEY_LABELS = Object.fromEntries(SIMULATOR_KEYS.map((k) => [k.key, k.label]));

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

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
  // Phase 5 (time_stepped mode only -- superseded taylor_extra_bp/second_round_gdp above).
  fed_funds_level: { label: "Fed funds level", unit: "%", href: null },
  fed_response_bp: { label: "Endogenous Fed response", unit: "bp", href: null },
};

// Metrics selectable for the Phase 5g monthly chart -- a representative mix
// (not all 14+6, which would clutter the dropdown) covering what the
// acceptance screenshots specifically ask for (cash_frn, a Fed path metric).
const CHART_METRIC_OPTIONS = [
  { key: "cash_frn", label: "Cash / T-bill FRN (asset)", group: "assets" },
  { key: "us_equities", label: "US Equities (asset)", group: "assets" },
  { key: "long_treasuries", label: "Long Treasuries (asset)", group: "assets" },
  { key: "gold", label: "Gold (asset)", group: "assets" },
  { key: "fed_funds_level", label: "Fed funds level", group: "derived" },
  { key: "fed_response_bp", label: "Endogenous Fed response (bp)", group: "derived" },
  { key: "real_ff", label: "Real Fed Funds Rate", group: "derived" },
  { key: "y10", label: "10Y Treasury yield", group: "metrics" },
  { key: "gdp_yoy", label: "Real GDP growth (YoY)", group: "metrics" },
  { key: "cpi_yoy", label: "CPI (YoY)", group: "metrics" },
];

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

// War Game display-precision pass (Scott's follow-up to Phase 7f): metric
// projections display to 1 decimal, except housing_starts/payrolls_3m
// (already K-denominated -- e.g. 1309 means 1,309K -- so "nearest 10K"
// means rounding that same number to the nearest 10, not a separate unit
// conversion). Each metric's own DISPLAY STEP (the smallest increment the
// display can show) drives both the rounding and the flat-arrow threshold,
// rather than one hardcoded tolerance for every row.
const METRIC_DISPLAY_STEP = { housing_starts: 10, payrolls_3m: 10 };
function metricDisplayStep(key) {
  return METRIC_DISPLAY_STEP[key] ?? 0.1;
}
function fmtMetric(key, v) {
  if (v == null || Number.isNaN(v)) return "—";
  const step = metricDisplayStep(key);
  if (key in METRIC_DISPLAY_STEP) return String(Math.round(v / step) * step);
  return Number(v).toFixed(1);
}
// Asset and portfolio returns: whole percent, no decimal.
function fmtPct0(v) {
  if (v == null || Number.isNaN(v)) return "—";
  return `${Math.round(v)}`;
}
// Full, untruncated precision for a tooltip -- the rounding above is a
// display-layer concern only.
function fullPrecisionTitle(v) {
  if (v == null || Number.isNaN(v)) return "n/a";
  return String(v);
}
// "Flat" = within 10% of the metric's own display step, derived per metric
// rather than one universal threshold (0.01 for a 1-decimal metric; 1 --
// i.e. 1K, matching the coordinator's "within 1,000" raw-unit framing --
// for housing_starts/payrolls_3m's nearest-10K rounding).
function metricDirection(key, value, baseline) {
  if (value == null || baseline == null || Number.isNaN(value) || Number.isNaN(baseline)) return null;
  const diff = value - baseline;
  const threshold = metricDisplayStep(key) * 0.10;
  if (Math.abs(diff) <= threshold) return "flat";
  return diff > 0 ? "up" : "down";
}
function DirectionArrow({ direction }) {
  if (!direction) return null;
  if (direction === "up") return <span className="text-gain ml-1" title="Up vs. baseline">▲</span>;
  if (direction === "down") return <span className="text-loss ml-1" title="Down vs. baseline">▼</span>;
  return <span className="text-paper-dim ml-1" title="Flat vs. baseline (within this metric's display precision)">→</span>;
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

  // Phase 5g toggles/UI state.
  const [useFedFeedback, setUseFedFeedback] = useState(true); // "Fed responds" -- default on
  const [useSimpleModel, setUseSimpleModel] = useState(false); // "Simple model (v2)" -- default off (v3 time_stepped)
  const [chartMetricKey, setChartMetricKey] = useState("cash_frn");
  const [regimeDetailOpenForH, setRegimeDetailOpenForH] = useState(null);
  const [liveRegimeSeed, setLiveRegimeSeed] = useState(null); // {key, source, as_of} from dalio_regime_analysis -- the Phase 5c crossover's seed
  const [crossoverHistory, setCrossoverHistory] = useState(null); // {cpi_yoy_monthly_history, gdp_yoy_quarterly_history}
  const [crossoverLoadError, setCrossoverLoadError] = useState("");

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
        const [{ data: versions, error: vErr }, scns, baselines, regimeRefs, structural, portfoliosData, regimeSeed, crossoverHist] = await Promise.all([
          supabase.from("scenario_model_versions").select("*").order("created_at", { ascending: false }),
          reloadScenarios(),
          loadBaselines(),
          loadRegimeReferences(),
          loadLiveStructuralKey().catch((e) => ({ key: null, reason: `load failed: ${e.message}` })),
          loadPortfoliosWithHoldings().catch(() => []),
          loadLiveRegimeSeed().catch((e) => ({ key: null, source: null, as_of: null, _error: e.message })),
          loadRegimeCrossoverHistory().catch((e) => ({ _error: e.message })),
        ]);
        if (vErr) throw new Error(`scenario_model_versions: ${vErr.message}`);
        if (cancelled) return;
        setModelVersions(versions ?? []);
        setLiveBaselines(baselines);
        setLiveRegimeRefs(regimeRefs);
        setLiveStructural(structural);
        setPortfolios(portfoliosData);
        setLiveRegimeSeed(regimeSeed?._error ? null : regimeSeed);
        if (crossoverHist?._error) setCrossoverLoadError(crossoverHist._error);
        else setCrossoverHistory(crossoverHist);
        const base = (scns ?? []).find((s) => s.key === "base");
        setSelectedKey(base?.key ?? (scns ?? [])[0]?.key ?? null);
      } catch (e) {
        if (!cancelled) setLoadError(e.message);
      }
    })();
    return () => { cancelled = true; };
  }, [reloadScenarios]);

  // Phase 6c: retrospective Brier-score calibration, purely informational --
  // no live engine run. Gated on 5+ RESOLVED PRESETS specifically (not
  // custom scenarios, and not just "5+ rows with a probability").
  const [calibration, setCalibration] = useState(null);
  useEffect(() => {
    if (!scenarios) { setCalibration(null); return; }
    const resolvedPresets = scenarios.filter((s) => s.is_preset && s.resolution != null);
    if (resolvedPresets.length < 5) { setCalibration(null); return; }
    let cancelled = false;
    (async () => {
      const { data: historyRows, error } = await supabase
        .from("scenario_probability_history")
        .select("scenario_id, new_probability, changed_at")
        .in("scenario_id", resolvedPresets.map((s) => s.id));
      if (cancelled) return;
      if (error) { setCalibration(null); return; }
      const historyByScenario = {};
      for (const row of historyRows ?? []) (historyByScenario[row.scenario_id] ??= []).push(row);
      const resolvedWithProbability = resolvedPresets.map((s) => ({
        key: s.key,
        name: s.name,
        probability: lastProbabilityBefore(historyByScenario[s.id] ?? [], s.resolved_at, s.probability_12m),
        resolution: s.resolution,
      }));
      setCalibration(computeCalibration(resolvedWithProbability));
    })();
    return () => { cancelled = true; };
  }, [scenarios]);

  const activeModelVersion = useMemo(() => modelVersions?.find((v) => v.is_active) ?? null, [modelVersions]);
  // The sheet-parity comparison version. Previously identified by regime_mode
  // ("whichever row isn't production_lean"), which broke the moment a THIRD
  // distinct regime_mode showed up (Phase 5's v3-live is "production_crossover",
  // also not "production_lean" -- the exact same "find the other one" bug
  // Phase 4 already hit once with a 2nd deprecated row). Match by version
  // string prefix instead -- each model version's name is unique and stable.
  const sheetModelVersion = useMemo(
    () => modelVersions?.find((v) => v.version.startsWith("phase0-sheet")) ?? null,
    [modelVersions]
  );
  // Phase 5f: v2-live stays selectable as "Simple model (v2)" even after
  // being deactivated in favor of v3-live -- same version-prefix match.
  const v2SimpleModelVersion = useMemo(
    () => modelVersions?.find((v) => v.version.startsWith("v2-live")) ?? null,
    [modelVersions]
  );
  // Which version actually drives the main display: the active version
  // (v3-live, time_stepped) unless the user toggled "Simple model (v2)".
  const displayModelVersion = useMemo(
    () => (useSimpleModel ? v2SimpleModelVersion : activeModelVersion) ?? activeModelVersion,
    [useSimpleModel, v2SimpleModelVersion, activeModelVersion]
  );
  const isTimeStepped = displayModelVersion?.params?.default_mode === "time_stepped" && !useSimpleModel;

  // Calibration-failure banner: keyed off the ACTIVE model version specifically
  // (not whichever version is currently displayed via the Simple-model toggle),
  // per Scott's explicit instruction -- a small out-of-DB config flag, not a
  // new model version row. Non-dismissible by design.
  const activeModelFlags = useMemo(() => getModelVersionFlags(activeModelVersion?.version), [activeModelVersion]);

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
    // Phase 5c: the regime crossover's monthly/quarterly history, when it
    // loaded successfully -- harmless extra keys for sheet_parity/non-
    // crossover runs, which simply never read them.
    if (crossoverHistory) {
      out.cpi_yoy_monthly_history = crossoverHistory.cpi_yoy_monthly_history;
      out.gdp_yoy_quarterly_history = crossoverHistory.gdp_yoy_quarterly_history;
    }
    return out;
  }, [liveBaselines, crossoverHistory]);

  // Live overrides (Phase 2/3): the active model version's seeded
  // long_tsy_yield / regime_reference / fed_funds_carry_base are seed-time
  // snapshots -- refresh them from today's live values before running the
  // engine. A field falls back to the seed only when its live source is
  // actually missing (never silently to null). Phase 5: runs against
  // whichever version is actually DISPLAYED (v3-live by default, or
  // v2-live under the "Simple model" toggle), not always the active row.
  const effectiveActiveParams = useMemo(() => {
    if (!displayModelVersion || !liveBaselines) return null;
    return applyLiveOverrides(displayModelVersion.params, { baselines: liveBaselines, regimeReferences: liveRegimeRefs });
  }, [displayModelVersion, liveBaselines, liveRegimeRefs]);

  // Phase 5: the engine options for the main run -- time_stepped (with the
  // Fed toggle and today's real calendar date, for FOMC-month mapping) when
  // displaying v3-live; sheet_parity (unchanged Phase 1-4 behavior) under
  // "Simple model (v2)".
  const runOptions = useMemo(() => {
    if (!isTimeStepped) return { mode: "sheet_parity" };
    return {
      mode: "time_stepped",
      fedFeedback: useFedFeedback,
      asOfDate: todayIso(),
      liveStructuralKey: liveRegimeSeed?.key ?? undefined,
    };
  }, [isTimeStepped, useFedFeedback, liveRegimeSeed]);

  const fallback = useMemo(() => {
    if (!displayModelVersion || !liveBaselines) return { any: false, fields: [] };
    const fields = [];
    if (liveBaselines.y30_treasury?.value == null) fields.push("30Y Treasury yield");
    if (liveRegimeRefs?.growth_ref_gdp3y == null || liveRegimeRefs?.infl_ref_cpi3y == null) fields.push("regime reference");
    if (displayModelVersion.params.fed_funds_carry_base?.mode === "fedfunds_direct" && liveBaselines.nominal_fed_funds?.self_consistent?.value == null) {
      fields.push("fed funds carry base");
    }
    if (isTimeStepped && !liveRegimeSeed?.key) fields.push("regime crossover seed");
    if (isTimeStepped && !crossoverHistory) fields.push("regime crossover history");
    return { any: fields.length > 0, fields };
  }, [displayModelVersion, liveBaselines, liveRegimeRefs, isTimeStepped, liveRegimeSeed, crossoverHistory]);

  const liveVsSeededTooltip = useMemo(() => {
    if (!displayModelVersion) return "";
    const seed = displayModelVersion.params;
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
  }, [displayModelVersion, liveBaselines, liveRegimeRefs]);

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

  // Phase 5: time_stepped mode additionally needs the regime crossover's
  // seed/history before it can run at all (production_crossover throws
  // without them) -- gate the run on those having loaded, same as the
  // existing gate on liveBaselines/draftScenario.
  const timeSteppedInputsReady = !isTimeStepped || (liveRegimeSeed?.key != null && crossoverHistory != null);

  const result = useMemo(() => {
    if (!effectiveActiveParams || !flatBaselines || !draftScenario || !timeSteppedInputsReady) return null;
    try {
      return runScenario({ params: effectiveActiveParams, baselines: flatBaselines, scenario: draftScenario, options: runOptions });
    } catch (e) {
      return { error: e.message };
    }
  }, [effectiveActiveParams, flatBaselines, draftScenario, runOptions, timeSteppedInputsReady]);

  const sheetResult = useMemo(() => {
    if (!sheetModelVersion || !flatBaselines || !draftScenario) return null;
    try {
      return runScenario({ params: sheetModelVersion.params, baselines: flatBaselines, scenario: draftScenario, options: { mode: "sheet_parity" } });
    } catch { return null; }
  }, [sheetModelVersion, flatBaselines, draftScenario]);

  const baselineLeanVsOfficial = useMemo(() => {
    if (!result?.regime || !liveStructural) return null;
    const mode = result.regime.mode;
    if (mode !== "production_lean" && mode !== "production_crossover") return null;
    const officialKey = liveStructural.key;
    const baselineLean = mode === "production_lean" ? result.regime.baseline?.lean : result.regime.baseline?.key;
    if (!officialKey || !baselineLean) return null;
    return { agrees: officialKey === baselineLean, officialKey, baselineLean };
  }, [result, liveStructural]);

  function regimeLabel(key) {
    return key ? (REGIME_META[key]?.label ?? key) : "—";
  }

  // Phase 5: normalizes the 3 regime modes (sheet/production_lean/
  // production_crossover) to one shape per horizon, so the table below
  // doesn't need a 3-way branch at every cell.
  const regimeRows = useMemo(() => {
    if (!result?.regime) return [];
    const mode = result.regime.mode;
    return result.horizons.map((h, i) => {
      if (mode === "production_lean") {
        const cell = result.regime.h[i];
        return { h, lean: cell.lean, confirmed: cell.confirmed, confirmedChange: null, growthMargin: cell.growth_margin, inflMargin: cell.infl_margin, growthDetail: null, inflDetail: null };
      }
      if (mode === "production_crossover") {
        const cell = result.regime.h[i];
        return { h, lean: cell.key, confirmed: null, confirmedChange: cell.confirmed_change, growthMargin: cell.growth.gap, inflMargin: cell.inflation.gap, growthDetail: cell.growth, inflDetail: cell.inflation };
      }
      return { h, lean: result.regime.h[i], confirmed: null, confirmedChange: null, growthMargin: result.regime.growth_margin[i], inflMargin: result.regime.infl_margin[i], growthDetail: null, inflDetail: null };
    });
  }, [result]);

  const regimeBaselineRow = useMemo(() => {
    if (!result?.regime || !flatBaselines || !effectiveActiveParams) return null;
    const mode = result.regime.mode;
    if (mode === "production_lean") {
      return { lean: result.regime.baseline.lean, confirmed: result.regime.baseline.confirmed, growthMargin: result.regime.baseline.growth_margin, inflMargin: result.regime.baseline.infl_margin };
    }
    if (mode === "production_crossover") {
      return { lean: result.regime.baseline.key, confirmed: null, growthMargin: result.regime.baseline.growth.gap, inflMargin: result.regime.baseline.inflation.gap };
    }
    return {
      lean: result.regime.baseline, confirmed: null,
      growthMargin: flatBaselines.gdp_yoy - effectiveActiveParams.regime_reference.growth_ref_gdp3y,
      inflMargin: flatBaselines.cpi_yoy - effectiveActiveParams.regime_reference.infl_ref_cpi3y,
    };
  }, [result, flatBaselines, effectiveActiveParams]);

  // Sheet-rule comparison row: looked up by HORIZON VALUE, not array
  // position -- sheetResult always has 3 horizons ([3,6,12]) even when the
  // main result has 5 ([3,6,12,18,24]) under v3-live/time_stepped, so the
  // two arrays aren't positionally aligned.
  function sheetRegimeLabelAt(h) {
    if (!sheetResult) return null;
    const idx = sheetResult.horizons.indexOf(h);
    return idx >= 0 ? sheetResult.regime.h[idx] : null;
  }

  // Phase 4: the base (no-shock) case, run once under the SAME active
  // params/baselines as `result`, so portfolio impact's "diff vs base case"
  // is an apples-to-apples comparison (same live baselines/overrides either way).
  const baseScenario = useMemo(() => scenarios?.find((s) => s.key === "base") ?? null, [scenarios]);
  const baseEngineResult = useMemo(() => {
    if (!effectiveActiveParams || !flatBaselines || !baseScenario || !timeSteppedInputsReady) return null;
    try {
      return runScenario({ params: effectiveActiveParams, baselines: flatBaselines, scenario: baseScenario, options: runOptions });
    } catch { return null; }
  }, [effectiveActiveParams, flatBaselines, baseScenario, runOptions, timeSteppedInputsReady]);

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
      : result.regime.mode === "production_crossover"
      ? result.regime.h.map((cell) => cell.key)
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

  // Phase 5g: fiscal-dominance banner -- the first month (if any) where the
  // Fed is easing (fed_response_bp < 0) WHILE the 10Y is simultaneously
  // rising above baseline AND interest/revenue has crossed RatioBo's 20.5%
  // gate -- the textbook signature of the bond market no longer trusting
  // easing to bring yields down, because debt service itself is driving policy.
  const fiscalDominanceMonth = useMemo(() => {
    if (!result?.monthly || !isTimeStepped) return null;
    const m = result.monthly;
    const y10Base = flatBaselines?.y10;
    if (y10Base == null) return null;
    for (let t = 0; t < m.derived.fed_response_bp.length; t++) {
      const easing = m.derived.fed_response_bp[t] < 0;
      const y10Rising = m.metrics.y10[t] - y10Base > 0;
      const interestGate = m.metrics.interest_pct_revenue[t] >= 20.5;
      if (easing && y10Rising && interestGate) return t;
    }
    return null;
  }, [result, isTimeStepped, flatBaselines]);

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
      {/* Calibration-failure banner (non-dismissible by design) */}
      {activeModelFlags?.calibration_status === "failed" && (
        <div className="px-4 py-3 rounded-lg bg-loss/10 border border-loss/30 text-loss text-sm">
          Historical calibration failed (
          <a
            href="https://github.com/scottjanko0531/ratiobo/blob/main/docs/specs/scenario-wargame-phase7-report.md"
            target="_blank"
            rel="noopener noreferrer"
            className="underline hover:text-loss/80"
          >
            Phase 7 report
          </a>
          ). Magnitudes are illustrative only; use for direction and timing. Model: <span className="num">{activeModelVersion.version}</span>.
        </div>
      )}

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
            <span className="num">{displayModelVersion?.version}</span>
            <span className="ml-1.5 text-paper-dim">({isTimeStepped ? `time_stepped${useFedFeedback ? ", Fed on" : ", Fed off"}` : "sheet_parity"})</span>
            {fallback.any && (
              <span className="ml-2 px-1.5 py-0.5 rounded bg-loss/15 border border-loss/30 text-loss text-[10px] align-middle" title={`Fell back to the seeded snapshot for: ${fallback.fields.join(", ")}`}>
                fallback values
              </span>
            )}
            <div>oldest baseline as of {fmtDate(oldestDataAsOf)}</div>
          </div>
        </div>
        <div className="flex items-center gap-4 flex-wrap text-sm">
          <label className="flex items-center gap-1.5 text-xs text-paper-dim cursor-pointer" title="Monthly target from core PCE + output-gap deviations, moving only in FOMC months (Appendix B.4)">
            <input type="checkbox" checked={useFedFeedback} disabled={useSimpleModel} onChange={(e) => setUseFedFeedback(e.target.checked)} />
            Fed responds
          </label>
          <label className="flex items-center gap-1.5 text-xs text-paper-dim cursor-pointer" title="v2-live: sheet_parity math, no endogenous Fed, fixed horizons to +12mo">
            <input type="checkbox" checked={useSimpleModel} onChange={(e) => setUseSimpleModel(e.target.checked)} />
            Simple model (v2)
          </label>
          {crossoverLoadError && <span className="text-xs text-loss">regime crossover history: {crossoverLoadError}</span>}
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
                <td className="py-1.5 pr-3 text-paper-dim">
                  {result.regime.mode === "production_lean" ? "Lean" : "Regime"}
                  {result.regime.mode === "production_crossover" && <span className="text-[10px] text-paper-dim ml-1">(click a column for detail)</span>}
                </td>
                <td className="py-1.5 pr-3">{regimeLabel(regimeBaselineRow?.lean)}</td>
                {regimeRows.map((row) => {
                  const sheetLabel = sheetRegimeLabelAt(row.h);
                  const diverges = sheetLabel && sheetLabel !== row.lean;
                  const clickable = result.regime.mode === "production_crossover";
                  return (
                    <td
                      key={row.h}
                      className={`py-1.5 pr-3 ${diverges ? "bg-brass/10 rounded" : ""} ${clickable ? "cursor-pointer hover:underline" : ""}`}
                      onClick={clickable ? () => setRegimeDetailOpenForH((cur) => (cur === row.h ? null : row.h)) : undefined}
                    >
                      {regimeLabel(row.lean)}
                      {diverges && <span className="text-[10px] text-brass-soft ml-1" title={`Sheet rule says ${regimeLabel(sheetLabel)}`}>≠ sheet</span>}
                    </td>
                  );
                })}
              </tr>
              {result.regime.mode === "production_lean" && (
                <tr className="border-t border-ink-line">
                  <td className="py-1.5 pr-3 text-paper-dim">Confirmed</td>
                  <td className="py-1.5 pr-3">{regimeBaselineRow?.confirmed ? "Yes" : "No"}</td>
                  {regimeRows.map((row) => <td key={row.h} className="py-1.5 pr-3">{row.confirmed ? "Yes" : "No"}</td>)}
                </tr>
              )}
              {result.regime.mode === "production_crossover" && (
                <tr className="border-t border-ink-line">
                  <td className="py-1.5 pr-3 text-paper-dim">Held / changed</td>
                  <td className="py-1.5 pr-3 text-paper-dim">—</td>
                  {regimeRows.map((row) => (
                    <td key={row.h} className="py-1.5 pr-3 text-xs">
                      {row.confirmedChange ? <span className="text-brass-soft">changed</span> : <span className="text-paper-dim">held (no confirmed change)</span>}
                    </td>
                  ))}
                </tr>
              )}
              <tr className="border-t border-ink-line">
                <td className="py-1.5 pr-3 text-paper-dim">Growth margin</td>
                <td className="py-1.5 pr-3 num">{fmt(regimeBaselineRow?.growthMargin)}</td>
                {regimeRows.map((row) => <td key={row.h} className="py-1.5 pr-3 num">{fmt(row.growthMargin)}</td>)}
              </tr>
              <tr className="border-t border-ink-line">
                <td className="py-1.5 pr-3 text-paper-dim">Inflation margin</td>
                <td className="py-1.5 pr-3 num">{fmt(regimeBaselineRow?.inflMargin)}</td>
                {regimeRows.map((row) => <td key={row.h} className="py-1.5 pr-3 num">{fmt(row.inflMargin)}</td>)}
              </tr>
              <tr className="border-t border-ink-line">
                <td className="py-1.5 pr-3 text-paper-dim">Sheet-rule comparison</td>
                <td className="py-1.5 pr-3 text-paper-dim">{regimeLabel(sheetResult?.regime?.baseline)}</td>
                {regimeRows.map((row) => <td key={row.h} className="py-1.5 pr-3 text-paper-dim">{regimeLabel(sheetRegimeLabelAt(row.h))}</td>)}
              </tr>
            </tbody>
          </table>
        </div>
        {result.regime.mode === "production_crossover" && regimeDetailOpenForH != null && (() => {
          const row = regimeRows.find((r) => r.h === regimeDetailOpenForH);
          if (!row) return null;
          return (
            <div className="mt-3 pt-3 border-t border-ink-line text-xs grid grid-cols-2 gap-4">
              <div>
                <p className="label mb-1">Growth axis @ +{row.h}mo</p>
                <p className="text-paper-dim">fast <span className="num text-paper">{fmt(row.growthDetail?.fast)}</span> · slow <span className="num text-paper">{fmt(row.growthDetail?.slow)}</span> · gap <span className="num text-paper">{fmt(row.growthDetail?.gap)}</span></p>
                <p className="text-paper-dim">state: <span className="text-paper">{row.growthDetail?.state}</span></p>
              </div>
              <div>
                <p className="label mb-1">Inflation axis @ +{row.h}mo</p>
                <p className="text-paper-dim">fast <span className="num text-paper">{fmt(row.inflDetail?.fast)}</span> · slow <span className="num text-paper">{fmt(row.inflDetail?.slow)}</span> · gap <span className="num text-paper">{fmt(row.inflDetail?.gap)}</span></p>
                <p className="text-paper-dim">state: <span className="text-paper">{row.inflDetail?.state}</span></p>
              </div>
            </div>
          );
        })()}
        {result.regime.mode === "production_crossover" && draftScenario?.key === "base" && (
          <p className="text-[10px] text-paper-dim mt-3">
            Base case (no shocks): the fast/slow lines drift toward each other over a flat path, so the regime can change on its own here. That's expected behavior, not a bug.
          </p>
        )}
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
              const h12i = result.horizons.indexOf(12);
              return (
                <tr key={m.key} className="border-t border-ink-line">
                  <td className="py-1.5 pr-3">
                    {meta.href ? <Link href={meta.href} className="hover:text-brass-soft hover:underline">{m.label}</Link> : m.label}
                  </td>
                  <td className="py-1.5 pr-3 num" title={fullPrecisionTitle(flatBaselines[m.key])}>{fmtMetric(m.key, flatBaselines[m.key])}{m.unit === "%" ? "%" : ""}</td>
                  {vals.map((v, i) => (
                    <td key={i} className="py-1.5 pr-3 num" title={fullPrecisionTitle(v)}>
                      {fmtMetric(m.key, v)}<DirectionArrow direction={metricDirection(m.key, v, flatBaselines[m.key])} />
                    </td>
                  ))}
                  <td className="py-1.5 pr-3 num" title={h12i >= 0 ? fullPrecisionTitle(vals[h12i] - flatBaselines[m.key]) : undefined}>{h12i >= 0 ? fmtMetric(m.key, vals[h12i] - flatBaselines[m.key]) : "—"}</td>
                  <td className="py-1.5 pr-3 text-xs text-paper-dim">{m.threshold ? `${m.threshold.op === "lt" ? "<" : "≥"} ${m.threshold.value} (${m.threshold.label})` : "—"}</td>
                  <td className="py-1.5 pr-3">{flagged === true ? <span className="px-1.5 py-0.5 rounded bg-loss/15 text-loss text-xs">flagged</span> : flagged === false ? <span className="text-paper-dim text-xs">—</span> : <span className="text-paper-dim text-xs">n/a</span>}</td>
                </tr>
              );
            })}
            {Object.keys(DERIVED_META).filter((key) => key in result.derived).map((key) => {
              const meta = DERIVED_META[key];
              const vals = result.derived[key];
              const baseline = effectiveActiveParams.derived_baselines?.[key] ?? flatBaselines[key];
              const threshold = effectiveActiveParams.derived_thresholds?.[key];
              const flagged = result.flags[key];
              const h12i = result.horizons.indexOf(12);
              return (
                <tr key={key} className="border-t border-ink-line">
                  <td className="py-1.5 pr-3">{meta.href ? <Link href={meta.href} className="hover:text-brass-soft hover:underline">{meta.label}</Link> : meta.label}</td>
                  <td className="py-1.5 pr-3 num" title={fullPrecisionTitle(baseline)}>{fmtMetric(key, baseline)}</td>
                  {vals.map((v, i) => (
                    <td key={i} className="py-1.5 pr-3 num" title={fullPrecisionTitle(v)}>
                      {fmtMetric(key, v)}<DirectionArrow direction={metricDirection(key, v, baseline)} />
                    </td>
                  ))}
                  <td className="py-1.5 pr-3 num" title={h12i >= 0 ? fullPrecisionTitle(vals[h12i] - baseline) : undefined}>{h12i >= 0 ? fmtMetric(key, vals[h12i] - baseline) : "—"}</td>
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
                  <td key={i} className={`py-1.5 pr-3 num ${v > 0 ? "text-gain" : v < 0 ? "text-loss" : ""}`} title={fullPrecisionTitle(v)}>
                    {result.assets.best[i] === k && "★ "}{result.assets.worst[i] === k && "▾ "}{fmtPct0(v)}%
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
        <p className="text-[10px] text-paper-dim mt-2">★ best · ▾ worst per horizon. Hover an asset name for its formula.</p>
      </div>

      {/* Fiscal-dominance banner (Phase 5g) */}
      {isTimeStepped && fiscalDominanceMonth != null && (
        <div className="card p-4 border-loss/40 bg-loss/5">
          <p className="text-sm text-loss font-semibold">
            Fiscal dominance signature: at +{fiscalDominanceMonth}mo ({monthLabel(fiscalDominanceMonth)}), the Fed is easing while the 10Y is rising and interest/revenue has crossed the 20.5% gate.
          </p>
          <p className="text-xs text-paper-dim mt-1">
            First month this condition holds — fed_response_bp &lt; 0, 10Y above baseline, interest/revenue ≥ 20.5%, all at once.
          </p>
        </div>
      )}

      {/* Monthly chart (Phase 5g) */}
      {isTimeStepped && result?.monthly && (
        <div className="card p-4">
          <div className="flex items-center justify-between mb-3 flex-wrap gap-2">
            <p className="label">Monthly path</p>
            <select className="field w-auto text-xs" value={chartMetricKey} onChange={(e) => setChartMetricKey(e.target.value)}>
              {CHART_METRIC_OPTIONS.map((o) => <option key={o.key} value={o.key}>{o.label}</option>)}
            </select>
          </div>
          {(() => {
            const opt = CHART_METRIC_OPTIONS.find((o) => o.key === chartMetricKey) ?? CHART_METRIC_OPTIONS[0];
            const series = opt.group === "assets" ? result.monthly.assets[opt.key]
              : opt.group === "derived" ? result.monthly.derived[opt.key]
              : result.monthly.metrics[opt.key];
            if (!series) return <p className="text-sm text-paper-dim">No data for this metric.</p>;
            const chartData = series.map((v, t) => ({ t, label: monthLabel(t), value: v }));
            return (
              <ResponsiveContainer width="100%" height={280}>
                <ComposedChart data={chartData} margin={{ top: 4, right: 24, bottom: 0, left: 0 }}>
                  <CartesianGrid stroke="#2A3240" strokeDasharray="3 3" vertical={false} />
                  <XAxis dataKey="label" tick={{ fill: "#A8ADB8", fontSize: 10 }} tickLine={false} axisLine={false} interval={2} />
                  <YAxis tick={{ fill: "#A8ADB8", fontSize: 11 }} tickLine={false} axisLine={false} tickFormatter={(v) => fmt(v, 1)} />
                  <Tooltip content={({ active, payload, label }) => (!active || !payload?.length) ? null : (
                    <div className="card px-3 py-2 text-xs"><p className="font-semibold text-paper mb-1">{label}</p><p className="num text-paper">{fmt(payload[0].value, 3)}</p></div>
                  )} />
                  <ReferenceLine x={monthLabel(result.start_month)} stroke="#C9A227" strokeDasharray="4 2" label={{ value: "shock start", position: "insideTopLeft", fill: "#C9A227", fontSize: 10 }} />
                  <Line type="monotone" dataKey="value" name={opt.label} stroke="#C9A227" strokeWidth={2} dot={false} />
                </ComposedChart>
              </ResponsiveContainer>
            );
          })()}
        </div>
      )}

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
                    not modeled: {fmtPct0(impact.notModeledPct)}% of portfolio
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
                      <td key={i} className={`py-1.5 pr-3 num ${v > 0 ? "text-gain" : v < 0 ? "text-loss" : ""}`} title={fullPrecisionTitle(v)}>{fmtPct0(v)}%</td>
                    ))}
                  </tr>
                  <tr className="border-t border-ink-line">
                    <td className="py-1.5 pr-3 text-paper-dim">Diff vs. base case</td>
                    {impact.diffVsBase.map((v, i) => (
                      <td key={i} className={`py-1.5 pr-3 num ${v > 0 ? "text-gain" : v < 0 ? "text-loss" : ""}`} title={fullPrecisionTitle(v)}>{v >= 0 ? "+" : ""}{fmtPct0(v)}%</td>
                    ))}
                  </tr>
                  {Object.entries(impact.contributionsByKey).map(([key, arr]) => (
                    <tr key={key} className="border-t border-ink-line">
                      <td className="py-1.5 pr-3 text-paper-dim pl-4">{SIMULATOR_KEY_LABELS[key] ?? key} contribution</td>
                      {arr.map((v, i) => <td key={i} className="py-1.5 pr-3 num text-paper-dim" title={fullPrecisionTitle(v)}>{v >= 0 ? "+" : ""}{fmtPct0(v)}%</td>)}
                    </tr>
                  ))}
                  <tr className="border-t border-ink-line">
                    {/* Phase 5g JC: "Biggest drag" implies something is actually
                        losing money -- when every key's contribution is >= 0
                        at every horizon, "Weakest contributor" is the honest
                        label for the same uniform-minimum pick (Phase 4's
                        biggestDrag definition is unchanged either way). */}
                    <td className="py-1.5 pr-3 text-paper-dim">
                      {Object.values(impact.contributionsByKey).every((arr) => arr.every((v) => v >= 0)) ? "Weakest contributor" : "Biggest single drag"}
                    </td>
                    {impact.biggestDrag.map((d, i) => (
                      <td key={i} className="py-1.5 pr-3 text-xs" title={d ? fullPrecisionTitle(d.contribution) : undefined}>
                        {d ? <span className={d.contribution < 0 ? "text-loss" : "text-paper-dim"}>{SIMULATOR_KEY_LABELS[d.key] ?? d.key} ({fmtPct0(d.contribution)}%)</span> : "—"}
                      </td>
                    ))}
                  </tr>
                  <tr className="border-t border-ink-line">
                    <td className="py-1.5 pr-3 text-paper-dim" title="What REGIME_RETURNS (lib/simulatorKeys.js) implies for the assigned regime, pro-rated to the horizon -- a different approach, shown for comparison only, never blended into the row above">
                      Regime-table view (cross-check)
                    </td>
                    {regimeTableView.map((v, i) => (
                      <td key={i} className="py-1.5 pr-3 num text-paper-dim" title={v == null ? undefined : fullPrecisionTitle(v)}>{v == null ? "—" : `${v >= 0 ? "+" : ""}${fmtPct0(v)}%`}</td>
                    ))}
                  </tr>
                </tbody>
              </table>
            </div>
          ))}
        </div>
      )}

      {/* Probability calibration (Phase 6c) -- purely retrospective, no live
          engine run. Appears only once 5+ presets have a recorded resolution. */}
      {calibration && (
        <div className="card p-4 overflow-x-auto">
          <p className="label mb-2">Probability calibration</p>
          <p className="text-sm mb-3">
            Mean Brier score across {calibration.n} resolved preset{calibration.n === 1 ? "" : "s"}:{" "}
            <span className="num text-paper">{calibration.meanBrier != null ? calibration.meanBrier.toFixed(3) : "—"}</span>
            <span className="text-xs text-paper-dim ml-2">(0 = perfect, 0.25 = a coin flip, 1 = maximally wrong)</span>
          </p>
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left label">
                <th className="py-1 pr-3">Scenario</th>
                <th className="py-1 pr-3">Probability at resolution</th>
                <th className="py-1 pr-3">Outcome</th>
                <th className="py-1 pr-3">Brier contribution</th>
              </tr>
            </thead>
            <tbody>
              {calibration.rows.map((r) => (
                <tr key={r.key} className="border-t border-ink-line">
                  <td className="py-1.5 pr-3">{r.name}</td>
                  <td className="py-1.5 pr-3 num">{r.probability != null ? `${Math.round(r.probability * 100)}%` : "—"}</td>
                  <td className="py-1.5 pr-3">
                    {r.resolution === "occurred" ? <span className="text-gain">Occurred</span> : <span className="text-loss">Did not occur</span>}
                  </td>
                  <td className="py-1.5 pr-3 num">{r.brier != null ? r.brier.toFixed(3) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="text-[10px] text-paper-dim mt-2">
            Purely retrospective — no live engine run. "Probability at resolution" is the last probability_12m recorded in the scenario's own history before it was marked resolved (or its current value, if never edited).
          </p>
        </div>
      )}
    </div>
  );
}
