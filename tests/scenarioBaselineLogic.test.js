import { describe, it, expect } from "vitest";
import { buildBaselines, applyLiveOverrides, resolveStale, STALE_AFTER_DAYS } from "../lib/data/scenarioBaselineLogic.js";

const NOW = new Date("2026-11-25T00:00:00Z").getTime();

function standardRows(overrides = {}) {
  const base = {
    "Real GDP Growth": { current_value: 2.066, metadata: { reference_period: "2026-07-01" }, last_fetched_at: "2026-11-25T06:00:00Z" },
    "ISM Manufacturing PMI": { current_value: 55.5, metadata: null, last_fetched_at: "2026-11-25T06:00:00Z" },
    "Housing Starts": { current_value: 1309, metadata: null, last_fetched_at: "2026-11-25T06:00:00Z" },
    "30Y Mortgage Rate": { current_value: 7.28, metadata: null, last_fetched_at: "2026-11-25T06:00:00Z" },
    "10Y Treasury Yield": { current_value: 4.92, metadata: null, last_fetched_at: "2026-11-25T06:00:00Z" },
    "HY Credit Spread (OAS)": { current_value: 3.76, metadata: null, last_fetched_at: "2026-11-25T06:00:00Z" },
    "CPI (YoY)": { current_value: 3.95, metadata: { reference_period: "2026-10-01" }, last_fetched_at: "2026-11-25T06:00:00Z" },
    "Core PCE (YoY)": { current_value: 3.121, metadata: null, last_fetched_at: "2026-11-25T06:00:00Z" },
    "PPI (YoY)": { current_value: 12.79, metadata: null, last_fetched_at: "2026-11-25T06:00:00Z" },
    "10Y Breakeven Inflation": { current_value: 2.12, metadata: null, last_fetched_at: "2026-11-25T06:00:00Z" },
    "UMich Consumer Sentiment": { current_value: 48, metadata: null, last_fetched_at: "2026-11-25T06:00:00Z" },
    "Interest Expense % of Federal Revenue": { current_value: 19.821, metadata: null, last_fetched_at: "2026-11-25T06:00:00Z" },
    "Unemployment Rate": { current_value: 4.1, metadata: null, last_fetched_at: "2026-11-25T06:00:00Z" },
    "Payrolls (3M Avg)": { current_value: 137, metadata: null, last_fetched_at: "2026-11-25T06:00:00Z" },
    "Output Gap": { current_value: 1.154, metadata: null, last_fetched_at: "2026-11-25T06:00:00Z" },
    "Real Fed Funds Rate": { current_value: -0.07, metadata: null, last_fetched_at: "2026-11-25T06:00:00Z" },
    "30Y Treasury Yield": { current_value: 5.292, metadata: { zscore: 1.7 }, last_fetched_at: "2026-11-25T06:00:00Z" },
    "Consumer Inflation Expectations": {
      current_value: 4.7,
      metadata: { nyfed_1yr: 3.91, umich_1yr: 4.7, umich_date: "2026-10-01", nyfed_date: "2026-10-01" },
      last_fetched_at: "2026-11-25T06:00:00Z",
    },
    ...overrides,
  };
  return base;
}

const DEFICIT_ROW = { value_numeric: 6.552539619038235, last_updated: "2026-11-25T06:30:12.016Z" };

describe("buildBaselines — deficit_pct_gdp routes to big_cycle_metrics, not macro_indicators", () => {
  it("reads value_numeric/last_updated from the separate deficitRow argument", () => {
    const baselines = buildBaselines(standardRows(), DEFICIT_ROW, NOW);
    expect(baselines.deficit_pct_gdp.value).toBeCloseTo(6.552539619038235, 9);
    expect(baselines.deficit_pct_gdp.data_as_of).toBe("2026-11-25T06:30:12.016Z");
  });

  it("is null/stale when no big_cycle_metrics row is passed, regardless of macro_indicators content", () => {
    const baselines = buildBaselines(standardRows(), null, NOW);
    expect(baselines.deficit_pct_gdp.value).toBeNull();
    expect(baselines.deficit_pct_gdp.stale).toBe(true);
  });
});

describe("STANDARD_KEYS", () => {
  it("does not include deficit_pct_gdp -- confirms it's a genuine special case, not an accidental macro_indicators lookup", async () => {
    const { STANDARD_KEYS } = await import("../lib/data/scenarioBaselineLogic.js");
    expect(STANDARD_KEYS).not.toContain("deficit_pct_gdp");
  });
});

describe("buildBaselines — umich_1y_exp reads Consumer Inflation Expectations' metadata.umich_1yr", () => {
  it("uses metadata.umich_1yr, not a bare current_value read, with data_as_of from metadata.umich_date", () => {
    const rows = standardRows({
      "Consumer Inflation Expectations": {
        // current_value deliberately diverges from umich_1yr here, so the
        // test fails if the loader ever falls back to reading current_value
        // directly instead of the named metadata field.
        current_value: 999,
        metadata: { umich_1yr: 4.7, umich_date: "2026-10-01" },
        last_fetched_at: "2026-11-25T06:00:00Z",
      },
    });
    const baselines = buildBaselines(rows, DEFICIT_ROW, NOW);
    expect(baselines.umich_1y_exp.value).toBe(4.7);
    expect(baselines.umich_1y_exp.data_as_of).toBe("2026-10-01");
  });

  it("falls back to current_value only when metadata.umich_1yr itself is absent", () => {
    const rows = standardRows({
      "Consumer Inflation Expectations": { current_value: 4.7, metadata: { umich_date: "2026-10-01" }, last_fetched_at: "2026-11-25T06:00:00Z" },
    });
    const baselines = buildBaselines(rows, DEFICIT_ROW, NOW);
    expect(baselines.umich_1y_exp.value).toBe(4.7);
  });
});

describe("buildBaselines — standard macro_indicators mapping and staleness", () => {
  it("every standard key resolves value + data_as_of (via last_fetched_at, since metadata.data_as_of never exists)", () => {
    const baselines = buildBaselines(standardRows(), DEFICIT_ROW, NOW);
    expect(baselines.gdp_yoy.value).toBe(2.066);
    expect(baselines.y10.value).toBe(4.92);
    // 10Y Treasury Yield has no reference_period -- falls back to last_fetched_at.
    expect(baselines.y10.data_as_of).toBe("2026-11-25T06:00:00Z");
    expect(baselines.y10.stale).toBe(false);
  });

  it("y30_treasury has no metadata.data_as_of at all (Phase 0 finding) -- falls back to last_fetched_at", () => {
    const baselines = buildBaselines(standardRows(), DEFICIT_ROW, NOW);
    expect(baselines.y30_treasury.value).toBe(5.292);
    expect(baselines.y30_treasury.data_as_of).toBe("2026-11-25T06:00:00Z");
  });

  it("a missing row resolves to null/stale rather than throwing", () => {
    const rows = standardRows();
    delete rows["Housing Starts"];
    const baselines = buildBaselines(rows, DEFICIT_ROW, NOW);
    expect(baselines.housing_starts.value).toBeNull();
    expect(baselines.housing_starts.stale).toBe(true);
  });

  it("resolveStale: exactly STALE_AFTER_DAYS old is not stale; one day past it is", () => {
    const justInside = new Date(NOW - STALE_AFTER_DAYS * 86_400_000 + 1000).toISOString();
    const justOutside = new Date(NOW - (STALE_AFTER_DAYS + 1) * 86_400_000).toISOString();
    expect(resolveStale(justInside, NOW)).toBe(false);
    expect(resolveStale(justOutside, NOW)).toBe(true);
    expect(resolveStale(null, NOW)).toBe(true);
  });
});

describe("buildBaselines — nominal_fed_funds dual candidates", () => {
  it("sheet_style = real_ff + core_pce; self_consistent = real_ff + cpi_yoy; both exposed, neither chosen", () => {
    const baselines = buildBaselines(standardRows(), DEFICIT_ROW, NOW);
    expect(baselines.nominal_fed_funds.sheet_style.value).toBeCloseTo(-0.07 + 3.121, 9);
    expect(baselines.nominal_fed_funds.self_consistent.value).toBeCloseTo(-0.07 + 3.95, 9);
    expect(typeof baselines.nominal_fed_funds.todo).toBe("string");
  });
});

describe("applyLiveOverrides", () => {
  const params = {
    asset_model_constants: { long_tsy_yield: 5.3, equity_drift_pct_yr: 6 },
    regime_reference: { growth_ref_gdp3y: 2.24, infl_ref_cpi3y: 3.95 },
    fed_funds_carry_base: { mode: "fedfunds_direct", fedfunds_value: 3.05 },
  };

  it("overlays long_tsy_yield from baselines.y30_treasury when present", () => {
    const next = applyLiveOverrides(params, { baselines: { y30_treasury: { value: 5.292 } } });
    expect(next.asset_model_constants.long_tsy_yield).toBe(5.292);
    expect(next.asset_model_constants.equity_drift_pct_yr).toBe(6); // untouched sibling field
    expect(params.asset_model_constants.long_tsy_yield).toBe(5.3); // original untouched
  });

  it("overlays regime_reference from live gdp_3y_avg/cpi_3y_avg when present", () => {
    const next = applyLiveOverrides(params, { regimeReferences: { growth_ref_gdp3y: 2.24, infl_ref_cpi3y: 3.32 } });
    expect(next.regime_reference).toEqual({ growth_ref_gdp3y: 2.24, infl_ref_cpi3y: 3.32 });
  });

  it("refreshes fed_funds_carry_base.fedfunds_value from nominal_fed_funds.self_consistent, only when mode is fedfunds_direct", () => {
    const next = applyLiveOverrides(params, { baselines: { nominal_fed_funds: { self_consistent: { value: 3.88 } } } });
    expect(next.fed_funds_carry_base).toEqual({ mode: "fedfunds_direct", fedfunds_value: 3.88 });

    const sheetDerivedParams = { ...params, fed_funds_carry_base: { mode: "sheet_derived" } };
    const next2 = applyLiveOverrides(sheetDerivedParams, { baselines: { nominal_fed_funds: { self_consistent: { value: 3.88 } } } });
    expect(next2.fed_funds_carry_base).toEqual({ mode: "sheet_derived" }); // untouched -- not fedfunds_direct
  });

  it("is a true no-op when no live data is supplied at all -- never degrades to null/NaN", () => {
    const next = applyLiveOverrides(params, {});
    expect(next).toEqual(params);
  });

  it("partial live data (only baselines, no regimeReferences) only overlays what it has", () => {
    const next = applyLiveOverrides(params, { baselines: { y30_treasury: { value: 5.292 } } });
    expect(next.regime_reference).toEqual(params.regime_reference); // unchanged
  });
});
