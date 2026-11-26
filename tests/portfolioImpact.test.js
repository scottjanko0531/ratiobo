import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { holdingReturnSeries, computePortfolioImpact, computeRegimeTableView } from "../lib/portfolioImpact";
import { runScenario } from "../lib/scenarioEngine";
import { REGIME_RETURNS } from "../lib/simulatorKeys";

const v2Params = JSON.parse(readFileSync(new URL("./fixtures/scenario-params-v2-live-2026-11.json", import.meta.url)));
const baselines = Object.fromEntries(v2Params.metrics.map((m) => [m.key, m.baseline]));

// Minimal synthetic engine assets for unit-testing the mapping logic in
// isolation, independent of any specific scenario -- values chosen to make
// each formula's effect easy to verify by hand.
const engineAssets = {
  us_equities: [10, 10, 10],
  long_treasuries: [-20, -20, -20],
  intermediate_treasuries: [-8, -8, -8],
  tips: [5, 5, 5],
  gold: [2, 2, 2],
  commodities: [3, 3, 3],
  cash_frn: [1, 1, 1],
  cash_frn_no_haircut: [1.5, 1.5, 1.5],
};
const params = {
  asset_model_constants: { int_tsy_duration: 7.5, long_tsy_duration: 17 },
  intl_beta: { us_equities_mult: 0.9, dollar_mult: -0.5 },
  em_beta: { us_equities_mult: 1.2, dollar_mult: -0.8 },
  long_duration_tickers: ["TLT", "EDV"],
  bill_frn_tickers: ["USFR", "TFLO", "SGOV", "BIL"],
};
const gates = [1, 1, 1];

describe("holdingReturnSeries — simulator-key mapping", () => {
  it("eq maps straight to us_equities", () => {
    const series = holdingReturnSeries({ symbol: "VTI", simulator_key: "eq" }, { bondDuration: null, engineAssets, params, dxyPctRaw: 4, gates });
    expect(series).toEqual([10, 10, 10]);
  });

  it("intl = us_equities*0.9 - 0.5*dollar_shock*gate", () => {
    const series = holdingReturnSeries({ symbol: "VXUS", simulator_key: "intl" }, { bondDuration: null, engineAssets, params, dxyPctRaw: 4, gates });
    expect(series[0]).toBeCloseTo(10 * 0.9 - 0.5 * 4 * 1, 9);
  });

  it("intl is gated off when the horizon's gate is 0", () => {
    const series = holdingReturnSeries({ symbol: "VXUS", simulator_key: "intl" }, { bondDuration: null, engineAssets, params, dxyPctRaw: 4, gates: [0, 1, 1] });
    expect(series[0]).toBeCloseTo(10 * 0.9 - 0, 9); // dollar term zeroed, equity beta term is NOT gated itself
  });

  it("em = us_equities*1.2 - 0.8*dollar_shock*gate", () => {
    const series = holdingReturnSeries({ symbol: "VWO", simulator_key: "em" }, { bondDuration: null, engineAssets, params, dxyPctRaw: 4, gates });
    expect(series[0]).toBeCloseTo(10 * 1.2 - 0.8 * 4 * 1, 9);
  });

  describe("nb — duration-aware", () => {
    it("uses the holding's real effective_duration when known, interpolating between intermediate and long", () => {
      // duration exactly at the midpoint of 7.5 and 17 -> exactly halfway between the two returns
      const midDuration = (7.5 + 17) / 2;
      const series = holdingReturnSeries({ symbol: "SOME_BOND_FUND", simulator_key: "nb" }, { bondDuration: midDuration, engineAssets, params, dxyPctRaw: 0, gates });
      expect(series[0]).toBeCloseTo((-8 + -20) / 2, 9);
    });
    it("clamps to intermediate_treasuries below int_tsy_duration", () => {
      const series = holdingReturnSeries({ symbol: "SHORT_BOND", simulator_key: "nb" }, { bondDuration: 2, engineAssets, params, dxyPctRaw: 0, gates });
      expect(series[0]).toBeCloseTo(-8, 9);
    });
    it("clamps to long_treasuries above long_tsy_duration", () => {
      const series = holdingReturnSeries({ symbol: "ULTRA_LONG", simulator_key: "nb" }, { bondDuration: 30, engineAssets, params, dxyPctRaw: 0, gates });
      expect(series[0]).toBeCloseTo(-20, 9);
    });
    it("falls back to the long-duration ticker list when no real duration is known", () => {
      const longSeries = holdingReturnSeries({ symbol: "TLT", simulator_key: "nb" }, { bondDuration: null, engineAssets, params, dxyPctRaw: 0, gates });
      const intSeries = holdingReturnSeries({ symbol: "GOVT", simulator_key: "nb" }, { bondDuration: null, engineAssets, params, dxyPctRaw: 0, gates });
      expect(longSeries).toEqual([-20, -20, -20]);
      expect(intSeries).toEqual([-8, -8, -8]);
    });
  });

  describe("cash — bill-stress haircut only for T-bill/FRN funds (D-6)", () => {
    it("USFR (a bill_frn_ticker) gets cash_frn, the haircut-including series", () => {
      const series = holdingReturnSeries({ symbol: "USFR", simulator_key: "cash" }, { bondDuration: null, engineAssets, params, dxyPctRaw: 0, gates });
      expect(series).toEqual([1, 1, 1]);
    });
    it("sweep money-market cash (not on the list) gets cash_frn_no_haircut", () => {
      const series = holdingReturnSeries({ symbol: "SWEEP_CASH", simulator_key: "cash" }, { bondDuration: null, engineAssets, params, dxyPctRaw: 0, gates });
      expect(series).toEqual([1.5, 1.5, 1.5]);
    });
  });

  it("alt_* buckets return null (not modeled, not silently zero)", () => {
    for (const key of ["alt_crypto", "alt_re", "alt_loan", "alt_pp", "alt_other"]) {
      expect(holdingReturnSeries({ symbol: "X", simulator_key: key }, { bondDuration: null, engineAssets, params, dxyPctRaw: 0, gates })).toBeNull();
    }
  });
});

describe("computePortfolioImpact", () => {
  const holdings = [
    { id: "h1", symbol: "VTI", simulator_key: "eq", current_value: 400 },
    { id: "h2", symbol: "USFR", simulator_key: "cash", current_value: 400 },
    { id: "h3", symbol: "BTC_FUND", simulator_key: "alt_crypto", current_value: 200 }, // not modeled
  ];
  const scenarioResult = { horizons: [3, 6, 12], gates, assets: engineAssets };
  const baseResult = { horizons: [3, 6, 12], gates: [1, 1, 1], assets: { ...engineAssets, us_equities: [0, 0, 0], cash_frn: [0.5, 0.5, 0.5], cash_frn_no_haircut: [0.5, 0.5, 0.5] } };

  it("notModeledPct reflects the alt_crypto holding's true share (20%), not 0", () => {
    const impact = computePortfolioImpact({ holdings, bondDurationByHoldingId: {}, scenarioResult, baseResult, params, dxyPctRaw: 0 });
    expect(impact.notModeledPct).toBeCloseTo(20, 9);
  });

  it("contributions sum exactly to portfolioReturn at every horizon (no dropped or double-counted piece)", () => {
    const impact = computePortfolioImpact({ holdings, bondDurationByHoldingId: {}, scenarioResult, baseResult, params, dxyPctRaw: 0 });
    for (let i = 0; i < 3; i++) {
      const sum = Object.values(impact.contributionsByKey).reduce((s, arr) => s + arr[i], 0);
      expect(sum).toBeCloseTo(impact.portfolioReturn[i], 12);
    }
  });

  it("eq/cash weights are each exactly 40% (alt_crypto's 20% isn't folded into either)", () => {
    const impact = computePortfolioImpact({ holdings, bondDurationByHoldingId: {}, scenarioResult, baseResult, params, dxyPctRaw: 0 });
    expect(impact.weightsByKey.eq).toBeCloseTo(0.4, 9);
    expect(impact.weightsByKey.cash).toBeCloseTo(0.4, 9);
    expect(Object.keys(impact.weightsByKey)).not.toContain("alt_crypto");
  });

  it("diffVsBase is the scenario return minus the base-case return for the SAME holdings", () => {
    const impact = computePortfolioImpact({ holdings, bondDurationByHoldingId: {}, scenarioResult, baseResult, params, dxyPctRaw: 0 });
    for (let i = 0; i < 3; i++) {
      expect(impact.diffVsBase[i]).toBeCloseTo(impact.portfolioReturn[i] - impact.baseReturn[i], 9);
    }
  });

  it("biggestDrag picks the most negative contribution (cash_frn at 1% vs eq at 10% here, so eq is never the drag; flip the sign to check)", () => {
    const negativeAssets = { ...engineAssets, us_equities: [-30, -30, -30] };
    const negResult = { horizons: [3, 6, 12], gates, assets: negativeAssets };
    const impact = computePortfolioImpact({ holdings, bondDurationByHoldingId: {}, scenarioResult: negResult, baseResult, params, dxyPctRaw: 0 });
    expect(impact.biggestDrag[0].key).toBe("eq");
  });
});

describe("computeRegimeTableView — cross-check column, kept separate from the engine's own math", () => {
  it("prorates REGIME_RETURNS by horizon/12 and weights by the same portfolio weights", () => {
    const weightsByKey = { eq: 0.5, cash: 0.5 };
    const view = computeRegimeTableView({ weightsByKey, regimeKeyPerHorizon: ["rg_ri", "rg_ri", "rg_ri"], horizons: [3, 6, 12] });
    const expectedAt12 = 0.5 * REGIME_RETURNS.rg_ri.eq * (12 / 12) + 0.5 * REGIME_RETURNS.rg_ri.cash * (12 / 12);
    expect(view[2]).toBeCloseTo(expectedAt12, 9);
    expect(view[0]).toBeCloseTo(expectedAt12 * (3 / 12), 9); // same regime at +3mo -> exactly 1/4 the +12mo figure
  });

  it("returns null for a horizon with no regime key (e.g. production_lean not-confirmed with no lean to fall back on -- shouldn't happen in practice, but don't fabricate a number)", () => {
    const view = computeRegimeTableView({ weightsByKey: { eq: 1 }, regimeKeyPerHorizon: [null, "rg_ri", "rg_ri"], horizons: [3, 6, 12] });
    expect(view[0]).toBeNull();
  });
});

describe("computePortfolioImpact — real engine integration against the live model version's params", () => {
  it("All Weather-style portfolio (81% USFR / 19% VTIP) shows the bill-stress drag only at the gated horizon, matching debt_ceiling_2027's actual gate pattern", () => {
    const scenario = { key: "debt_ceiling_2027", shocks: { y10_bp: 30, oil_pct: 0, ff_bp: 0, tariff_pp: 0, dxy_pct: -3, spx_pct: -10, deficit_pp_gdp: 0, hy_bp: 100, demand_pp_gdp: -0.3, bill_stress_bp: 75 }, timing_bucket: "6-12" };
    const baseScenario = { key: "base", shocks: Object.fromEntries(Object.keys(scenario.shocks).map((k) => [k, 0])), timing_bucket: null };

    const scenarioResult = runScenario({ params: v2Params, baselines, scenario, options: { mode: "sheet_parity" } });
    const baseResult = runScenario({ params: v2Params, baselines, scenario: baseScenario, options: { mode: "sheet_parity" } });

    expect(scenarioResult.gates).toEqual([0, 0, 1]); // confirms the real gate pattern this test relies on

    const holdings = [
      { id: "usfr", symbol: "USFR", simulator_key: "cash", current_value: 887620.14 },
      { id: "vtip", symbol: "VTIP", simulator_key: "tip", current_value: 196098.00 },
    ];
    const impact = computePortfolioImpact({ holdings, bondDurationByHoldingId: {}, scenarioResult, baseResult, params: v2Params, dxyPctRaw: scenario.shocks.dxy_pct });

    // Before the start date (+3mo, +6mo both gated off): cash's contribution
    // must equal its base-case (no-shock) contribution exactly -- no drag.
    const cashWeight = impact.weightsByKey.cash;
    expect(impact.contributionsByKey.cash[0]).toBeCloseTo(baseResult.assets.cash_frn[0] * cashWeight, 9);
    expect(impact.contributionsByKey.cash[1]).toBeCloseTo(baseResult.assets.cash_frn[1] * cashWeight, 9);

    // At +12mo (inside the 6-month window after start_month=8, elapsed=4mo):
    // the haircut must be strictly active, so cash_frn's actual value is
    // below what it would be without the haircut.
    expect(scenarioResult.assets.cash_frn[2]).toBeLessThan(scenarioResult.assets.cash_frn_no_haircut[2]);
    // And the portfolio's +12mo cash contribution must reflect that drag
    // relative to the base case -- i.e. diffVsBase's cash-driven component
    // is actually negative-skewing vs. a world with no haircut.
    const contributionWithHaircut = impact.contributionsByKey.cash[2];
    const noHaircutContribution = scenarioResult.assets.cash_frn_no_haircut[2] * cashWeight;
    expect(contributionWithHaircut).toBeLessThan(noHaircutContribution);
  });
});
