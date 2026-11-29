// Regime Portfolio Backtest spec (docs/specs/regime-portfolio-backtest.md §2
// rule 2), Phase 1: the overlay-combiner logic the live /portfolios page uses
// (resize x capex x market, freed weight -> cash) lives only in lib/ (a
// Next.js page can't import a Deno module, and vice versa) -- ported here
// VERBATIM so the new regime-portfolio-backtest function can reuse it rather
// than re-derive it. tests/overlayCombinerDrift.test.ts proves byte-identical
// output against the lib/ originals (same "drift test" convention as
// regimeWeights.ts / tests/regimeWeightVariants.test.ts), so this copy can
// never silently diverge from what the live page actually does.

export type MultiplierMap = Record<string, number>;

// Mirrors lib/capexOverlay.js's capexMultipliersBySymbol.
export function capexMultipliersBySymbol(
  rows: { symbol: string; exposure_multiplier: number | string; shadow_mode?: boolean }[] | null | undefined,
): { applied: boolean; bySymbol: MultiplierMap } {
  const bySymbol: MultiplierMap = {};
  let shadow = true;
  for (const r of rows ?? []) {
    const m = Number(r.exposure_multiplier);
    if (!isFinite(m)) continue;
    bySymbol[r.symbol] = Math.min(1, Math.max(0, m));
    if (r.shadow_mode === false) shadow = false;
  }
  return { applied: !shadow && Object.keys(bySymbol).length > 0, bySymbol };
}

// Mirrors lib/capexOverlay.js's resolveCapexOverlayStatus (the Fix A, D-7 gate).
export function resolveCapexOverlayStatus(
  useCapexOverlay: boolean | null | undefined,
  capexOverlay: { applied: boolean; bySymbol: MultiplierMap },
): { applied: boolean; shadowBlocked: boolean } {
  const optedIn = Boolean(useCapexOverlay);
  const hasMultipliers = Object.keys(capexOverlay?.bySymbol ?? {}).length > 0;
  const applied = optedIn && Boolean(capexOverlay?.applied);
  const shadowBlocked = optedIn && !capexOverlay?.applied && hasMultipliers;
  return { applied, shadowBlocked };
}

// Mirrors lib/capexOverlay.js's mergeExposureMultipliers.
export function mergeExposureMultipliers(base: MultiplierMap = {}, capex: MultiplierMap = {}): MultiplierMap {
  const out: MultiplierMap = { ...base };
  for (const [sym, m] of Object.entries(capex)) out[sym] = (out[sym] ?? 1) * m;
  return out;
}

// Mirrors lib/marketOverlayPortfolio.js's marketOverlayMultipliersBySymbol.
// `resolveSimulatorKey`/`EQUITY_KEYS` are passed in by the caller (this
// module takes no DB/holdings-shape dependency of its own, same convention
// the lib/ original follows for bondLensPortfolio.js).
export function marketOverlayMultipliersBySymbol(
  holdings: { symbol: string }[] | null | undefined,
  exposureMultiplier: number,
  equityKeys: Set<string>,
  resolveSimulatorKey: (h: { symbol: string }) => string | null,
): MultiplierMap {
  const out: MultiplierMap = {};
  for (const h of holdings ?? []) {
    if (!h?.symbol) continue;
    const key = resolveSimulatorKey(h);
    if (key && equityKeys.has(key)) out[h.symbol] = exposureMultiplier;
  }
  return out;
}

// Mirrors lib/marketOverlayPortfolio.js's combineWithCapexOverlay.
export function combineWithCapexOverlay(
  marketMultipliers: MultiplierMap = {},
  capexMultipliers: MultiplierMap = {},
): { multipliers: MultiplierMap; binding: Record<string, string> } {
  const multipliers: MultiplierMap = {};
  const binding: Record<string, string> = {};
  for (const [sym, m] of Object.entries(marketMultipliers ?? {})) {
    const c = capexMultipliers[sym];
    if (c == null) { multipliers[sym] = m; binding[sym] = "market"; continue; }
    if (m < c) { multipliers[sym] = m; binding[sym] = "market"; }
    else if (c < m) { multipliers[sym] = c; binding[sym] = "capex"; }
    else { multipliers[sym] = m; binding[sym] = "tie"; }
  }
  return { multipliers, binding };
}

// Mirrors lib/marketOverlayPortfolio.js's combineAllOverlays: resize always
// multiplies on top (orthogonal signal); market/capex combine via MIN where
// both apply to the same equity symbol (overlapping broad-drawdown reads).
export function combineAllOverlays(
  resizeMultipliers: MultiplierMap = {},
  capexMultipliers: MultiplierMap = {},
  marketMultipliers: MultiplierMap = {},
  capexApplied = false,
): { multipliers: MultiplierMap; binding: Record<string, string> } {
  const { multipliers: topDown, binding } = capexApplied
    ? combineWithCapexOverlay(marketMultipliers, capexMultipliers)
    : { multipliers: marketMultipliers, binding: {} as Record<string, string> };

  const symbols = new Set([
    ...Object.keys(resizeMultipliers),
    ...(capexApplied ? Object.keys(capexMultipliers) : []),
    ...Object.keys(marketMultipliers),
  ]);
  const multipliers: MultiplierMap = {};
  for (const sym of symbols) {
    const resizeMult = resizeMultipliers[sym] ?? 1;
    const topDownMult = topDown[sym] ?? (capexApplied ? (capexMultipliers[sym] ?? 1) : 1);
    multipliers[sym] = resizeMult * topDownMult;
  }
  return { multipliers, binding };
}

function avgMultiplierForBucket(
  holdingsInBucket: { symbol: string; current_value?: number | string | null }[],
  multipliersBySymbol: MultiplierMap,
): number {
  let total = 0, weighted = 0;
  for (const h of holdingsInBucket) {
    const val = Number(h.current_value ?? 0);
    const m = multipliersBySymbol[h.symbol] ?? 1;
    total += val;
    weighted += val * m;
  }
  if (total > 0) return weighted / total;
  if (holdingsInBucket.length === 0) return 1;
  return holdingsInBucket.reduce((s, h) => s + (multipliersBySymbol[h.symbol] ?? 1), 0) / holdingsInBucket.length;
}

// Mirrors lib/marketOverlayPortfolio.js's applyOverlayToTargets.
export function applyOverlayToTargets(
  rawTargets: Record<string, number> | null | undefined,
  holdings: { symbol: string; current_value?: number | string | null; simulator_key: string | null }[] | null | undefined,
  multipliersBySymbol: MultiplierMap,
): { effectiveTargets: Record<string, number>; freedPct: number } {
  const targets = rawTargets ?? {};
  const byBucket: Record<string, { symbol: string; current_value?: number | string | null }[]> = {};
  for (const h of holdings ?? []) {
    const key = h.simulator_key;
    if (!key) continue;
    (byBucket[key] ??= []).push(h);
  }
  let freedPct = 0;
  for (const [key, pct] of Object.entries(targets)) {
    if (key === "cash") continue;
    const avgMult = avgMultiplierForBucket(byBucket[key] ?? [], multipliersBySymbol);
    freedPct += Number(pct ?? 0) * (1 - avgMult);
  }
  if (freedPct <= 0) return { effectiveTargets: targets, freedPct: 0 };
  return {
    effectiveTargets: { ...targets, cash: (targets.cash ?? 0) + freedPct },
    freedPct,
  };
}
