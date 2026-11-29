// Regime Portfolio Backtest spec, Phase 1: proves
// supabase/functions/_shared/overlayCombiner.ts (a verbatim Deno-side port,
// needed because the live overlay math otherwise lives only in lib/ and a
// Deno module can't import a Next.js-side file) produces byte-identical
// output to the lib/ originals the live /portfolios page actually runs.
// Same "drift test" convention as tests/regimeWeightVariants.test.ts.
import { describe, it, expect } from "vitest";
import {
  capexMultipliersBySymbol as sharedCapexMultipliersBySymbol,
  resolveCapexOverlayStatus as sharedResolveCapexOverlayStatus,
  mergeExposureMultipliers as sharedMergeExposureMultipliers,
  combineWithCapexOverlay as sharedCombineWithCapexOverlay,
  combineAllOverlays as sharedCombineAllOverlays,
  marketOverlayMultipliersBySymbol as sharedMarketOverlayMultipliersBySymbol,
  applyOverlayToTargets as sharedApplyOverlayToTargets,
} from "../supabase/functions/_shared/overlayCombiner.ts";
import {
  capexMultipliersBySymbol as libCapexMultipliersBySymbol,
  resolveCapexOverlayStatus as libResolveCapexOverlayStatus,
  mergeExposureMultipliers as libMergeExposureMultipliers,
} from "../lib/capexOverlay.js";
import {
  combineWithCapexOverlay as libCombineWithCapexOverlay,
  combineAllOverlays as libCombineAllOverlays,
  marketOverlayMultipliersBySymbol as libMarketOverlayMultipliersBySymbol,
  applyOverlayToTargets as libApplyOverlayToTargets,
} from "../lib/marketOverlayPortfolio.js";
import { resolveSimulatorKey, EQUITY_KEYS } from "../lib/simulatorKeys.js";

const capexRows = [
  { symbol: "VTI", exposure_multiplier: 0.8399, shadow_mode: true },
  { symbol: "VXUS", exposure_multiplier: 1.1, shadow_mode: true }, // upside tilt, should clamp to 1
  { symbol: "QQQ", exposure_multiplier: 0.76, shadow_mode: false },
];

describe("overlayCombiner drift: _shared/overlayCombiner.ts vs lib/ originals", () => {
  it("capexMultipliersBySymbol matches", () => {
    expect(sharedCapexMultipliersBySymbol(capexRows)).toEqual(libCapexMultipliersBySymbol(capexRows));
    expect(sharedCapexMultipliersBySymbol(undefined)).toEqual(libCapexMultipliersBySymbol(undefined));
  });

  it("resolveCapexOverlayStatus matches, for the shadow_mode=true (all-rows) case", () => {
    const shadowedRows = capexRows.map((r) => ({ ...r, shadow_mode: true }));
    const shared = sharedCapexMultipliersBySymbol(shadowedRows);
    const lib = libCapexMultipliersBySymbol(shadowedRows);
    expect(sharedResolveCapexOverlayStatus(true, shared)).toEqual(libResolveCapexOverlayStatus(true, lib));
    expect(sharedResolveCapexOverlayStatus(false, shared)).toEqual(libResolveCapexOverlayStatus(false, lib));
  });

  it("mergeExposureMultipliers matches", () => {
    const a = { VTI: 0.5, GLDM: 0 };
    const b = { VTI: 0.85, HYG: 0.8 };
    expect(sharedMergeExposureMultipliers(a, b)).toEqual(libMergeExposureMultipliers(a, b));
  });

  it("combineWithCapexOverlay matches", () => {
    const market = { VTI: 0.9, VXUS: 0.95 };
    const capex = { VTI: 0.8399, GLD: 1 };
    expect(sharedCombineWithCapexOverlay(market, capex)).toEqual(libCombineWithCapexOverlay(market, capex));
  });

  it("combineAllOverlays matches, capex applied and capex off", () => {
    const resize = { VTI: 1, VXUS: 0, GLDM: 0.5 };
    const capex = { VTI: 0.8399 };
    const market = { VTI: 0.9, VXUS: 0.95 };
    expect(sharedCombineAllOverlays(resize, capex, market, true)).toEqual(libCombineAllOverlays(resize, capex, market, true));
    expect(sharedCombineAllOverlays(resize, capex, market, false)).toEqual(libCombineAllOverlays(resize, capex, market, false));
  });

  it("marketOverlayMultipliersBySymbol matches (equity-classified holdings only)", () => {
    const holdings = [
      { symbol: "VTI", simulator_key: "eq" },
      { symbol: "VXUS", simulator_key: "intl" },
      { symbol: "USFR", simulator_key: "cash" },
    ];
    const shared = sharedMarketOverlayMultipliersBySymbol(holdings, 0.9, EQUITY_KEYS, resolveSimulatorKey);
    const lib = libMarketOverlayMultipliersBySymbol(holdings, 0.9, EQUITY_KEYS);
    expect(shared).toEqual(lib);
  });

  it("applyOverlayToTargets matches, freed weight goes to cash", () => {
    const targets = { eq: 13, intl: 8, em: 10, nb: 0, tip: 18, com: 25, gld: 20, cash: 6 };
    // Shared version expects simulator_key pre-resolved (no resolveSimulatorKey
    // dependency inside a Deno shared module); lib version resolves it itself
    // from the holding shape. Same holdings, same resulting bucket assignment.
    const holdingsForShared = [
      { symbol: "VTI", current_value: 0, simulator_key: "eq" },
      { symbol: "VXUS", current_value: 0, simulator_key: "intl" },
      { symbol: "USFR", current_value: 151492.66, simulator_key: "cash" },
    ];
    const holdingsForLib = [
      { symbol: "VTI", current_value: 0, simulator_key: "eq" },
      { symbol: "VXUS", current_value: 0, simulator_key: "intl" },
      { symbol: "USFR", current_value: 151492.66, simulator_key: "cash" },
    ];
    const multipliers = { VTI: 0.8399, VXUS: 0 };
    expect(sharedApplyOverlayToTargets(targets, holdingsForShared, multipliers))
      .toEqual(libApplyOverlayToTargets(targets, holdingsForLib, multipliers));
  });

  it("applyOverlayToTargets matches on the real, DB-confirmed Dalio All Weather inputs (2026-11-29 snapshot)", () => {
    const targets = { eq: 13, intl: 8, em: 10, nb: 0, tip: 18, com: 25, gld: 20, cash: 6 };
    const holdings = [
      { symbol: "VTI", current_value: 0, simulator_key: "eq" },
      { symbol: "VXUS", current_value: 0, simulator_key: "intl" },
      { symbol: "VWO", current_value: 0, simulator_key: "em" },
      { symbol: "TLT", current_value: 0, simulator_key: "nb" },
      { symbol: "PDBC", current_value: 0, simulator_key: "com" },
      { symbol: "GLD", current_value: 0, simulator_key: "gld" },
      { symbol: "VTIP", current_value: 196138.25, simulator_key: "tip" },
      { symbol: "USFR", current_value: 887796.36, simulator_key: "cash" },
    ];
    // Today's actual multipliers: resize zeroes intl/em/com/gld; capex cuts
    // VTI/VXUS/VWO to 0.8399 (clamped); GLD/TLT/VTIP capex clamped to 1 (no-op).
    const multipliers = { VTI: 0.8399, VXUS: 0, VWO: 0, TLT: 1, PDBC: 0, GLD: 0, VTIP: 1 };
    expect(sharedApplyOverlayToTargets(targets, holdings, multipliers))
      .toEqual(libApplyOverlayToTargets(targets, holdings, multipliers));
  });
});
