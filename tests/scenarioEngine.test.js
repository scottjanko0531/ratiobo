import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { runScenario } from "../lib/scenarioEngine";
import { GROWTH_MIN_GAP, CPI_MIN_GAP } from "../lib/simulatorKeys.js";

const params = JSON.parse(readFileSync(new URL("./fixtures/scenario-params-phase0.json", import.meta.url)));
const golden = JSON.parse(readFileSync(new URL("./fixtures/scenario-golden-phase0.json", import.meta.url)));
const v1LiveParams = JSON.parse(readFileSync(new URL("./fixtures/scenario-params-v1-live-2026-11.json", import.meta.url)));

// Fixture baselines: the 14 primary-metric baselines straight from params.metrics.
// (unemployment/payrolls_3m/output_gap/real_ff deliberately omitted here so the
// engine falls back to params.derived_baselines -- this is what golden parity
// is meant to exercise; see scenarioEngine.js's comment on that fallback.)
const baselines = Object.fromEntries(params.metrics.map((m) => [m.key, m.baseline]));

const TOL = 1e-9;

function closeArray(actual, expected, tol = TOL) {
  expect(actual.length).toBe(expected.length);
  for (let i = 0; i < expected.length; i++) {
    expect(Math.abs(actual[i] - expected[i])).toBeLessThanOrEqual(tol);
  }
}

describe("scenarioEngine — golden parity (sheet-parity mode)", () => {
  for (const scenario of params.scenarios) {
    const goldenCase = golden[scenario.key];
    if (!goldenCase) continue;

    it(`matches the golden fixture for "${scenario.key}"`, () => {
      const result = runScenario({ params, baselines, scenario, options: { mode: "sheet_parity" } });

      for (const metricKey of Object.keys(goldenCase.metrics)) {
        closeArray(result.metrics[metricKey], goldenCase.metrics[metricKey]);
      }
      for (const derivedKey of Object.keys(goldenCase.derived)) {
        closeArray(result.derived[derivedKey], goldenCase.derived[derivedKey]);
      }
      expect(result.regime.baseline).toBe(goldenCase.regime.baseline);
      expect(result.regime.h).toEqual(goldenCase.regime.h);
      for (const assetKey of Object.keys(goldenCase.assets)) {
        closeArray(result.assets[assetKey], goldenCase.assets[assetKey]);
      }
      expect(result.gates).toEqual(goldenCase.gates);
    });
  }
});

describe("scenarioEngine — gating", () => {
  it("nothing moves before start_month", () => {
    const scenario = params.scenarios.find((s) => s.key === "debt_ceiling_2027"); // start_month 8
    const result = runScenario({ params, baselines, scenario, options: { mode: "sheet_parity" } });
    // horizons [3, 6] are both < start_month 8 -> gate 0 -> every metric equals its baseline exactly.
    expect(result.gates[0]).toBe(0);
    expect(result.gates[1]).toBe(0);
    for (const key of Object.keys(baselines)) {
      expect(result.metrics[key][0]).toBe(baselines[key]);
      expect(result.metrics[key][1]).toBe(baselines[key]);
    }
  });

  it("at start_month, zero-lag effects are fully on", () => {
    // y10's sensitivity to y10_bp has lag_months 0 -> share(0, 0) = 1 at t=0 (h === start).
    const scenario = {
      key: "zero_lag_probe",
      shocks: { ...Object.fromEntries(params.shocks.map((s) => [s.key, 0])), y10_bp: 100 },
      timing_bucket: null,
      start_month_override: 6,
    };
    const result = runScenario({ params, baselines, scenario, options: { mode: "sheet_parity" } });
    const h6Index = params.horizons_months.indexOf(6);
    // y10 sensitivity to y10_bp is 0.01 (params fixture) -> full effect at t=0 is 100 * 0.01 = 1.
    expect(result.metrics.y10[h6Index]).toBeCloseTo(baselines.y10 + 1, 9);
  });
});

describe("scenarioEngine — linearity", () => {
  it("doubling the shocks doubles every primary metric's deviation from baseline", () => {
    const base = params.scenarios.find((s) => s.key === "debt_ceiling_2027");
    const doubled = { ...base, shocks: Object.fromEntries(Object.entries(base.shocks).map(([k, v]) => [k, v * 2])) };

    const r1 = runScenario({ params, baselines, scenario: base, options: { mode: "sheet_parity" } });
    const r2 = runScenario({ params, baselines, scenario: doubled, options: { mode: "sheet_parity" } });

    for (const metricKey of Object.keys(baselines)) {
      for (let i = 0; i < r1.horizons.length; i++) {
        const d1 = r1.metrics[metricKey][i] - baselines[metricKey];
        const d2 = r2.metrics[metricKey][i] - baselines[metricKey];
        expect(Math.abs(d2 - 2 * d1)).toBeLessThanOrEqual(TOL);
      }
    }

    // unemployment/payrolls_3m/output_gap/real_ff are linear in Δgdp/Δcore_pce/raw ff_bp,
    // none of which involve rounding, so these double exactly too.
    for (const derivedKey of ["unemployment", "payrolls_3m", "output_gap", "real_ff"]) {
      for (let i = 0; i < r1.horizons.length; i++) {
        const baseline = params.derived_baselines[derivedKey];
        const d1 = r1.derived[derivedKey][i] - baseline;
        const d2 = r2.derived[derivedKey][i] - baseline;
        expect(Math.abs(d2 - 2 * d1)).toBeLessThanOrEqual(TOL);
      }
    }
  });

  it("taylor_extra_bp doubles only approximately, because it rounds", () => {
    const base = params.scenarios.find((s) => s.key === "debt_ceiling_2027");
    const doubled = { ...base, shocks: Object.fromEntries(Object.entries(base.shocks).map(([k, v]) => [k, v * 2])) };

    const r1 = runScenario({ params, baselines, scenario: base, options: { mode: "sheet_parity" } });
    const r2 = runScenario({ params, baselines, scenario: doubled, options: { mode: "sheet_parity" } });

    for (let i = 0; i < r1.horizons.length; i++) {
      const d1 = r1.derived.taylor_extra_bp[i];
      const d2 = r2.derived.taylor_extra_bp[i];
      // Rounding error on each side is at most 0.5, so the doubled relationship
      // can be off by up to ~1.5; allow a little headroom beyond that.
      expect(Math.abs(d2 - 2 * d1)).toBeLessThanOrEqual(2);
    }
  });
});

describe("scenarioEngine — start_month override", () => {
  it("start_month_override beats the timing-bucket default", () => {
    const scenario = params.scenarios.find((s) => s.key === "tariff_10pp"); // timing_bucket "3-6" -> default start_month 4
    const overridden = { ...scenario, start_month_override: 10 };

    const result = runScenario({ params, baselines, scenario: overridden, options: { mode: "sheet_parity" } });
    expect(result.start_month).toBe(10);
    // horizon 6 is now before the overridden start (10) -> gated off, unlike the un-overridden case.
    const h6Index = params.horizons_months.indexOf(6);
    expect(result.gates[h6Index]).toBe(0);
    expect(result.metrics.gdp_yoy[h6Index]).toBe(baselines.gdp_yoy);
  });
});

// ── Phase 2: v1-live model version (D-9) ────────────────────────────────────
// v1-live-2026-11 differs from the sheet version in exactly 6 ways (decisions
// log). Sheet-parity mode (above) must stay byte-for-byte unchanged -- these
// tests only exercise v1LiveParams, never mutate the sheet fixture.

describe("scenarioEngine — v1-live: real_ff deflator (D-9 item 2)", () => {
  it("real_ff differs from sheet-parity mode via the CPI deflator, by exactly dCorePce - dCpi", () => {
    const scenario = params.scenarios.find((s) => s.key === "debt_ceiling_2027");
    const sheetResult = runScenario({ params, baselines, scenario, options: { mode: "sheet_parity" } });
    const v1Result = runScenario({ params: v1LiveParams, baselines, scenario, options: { mode: "sheet_parity" } });

    for (let i = 0; i < sheetResult.horizons.length; i++) {
      const dCorePce = sheetResult.metrics.core_pce_yoy[i] - baselines.core_pce_yoy;
      const dCpi = sheetResult.metrics.cpi_yoy[i] - baselines.cpi_yoy;
      const expected = sheetResult.derived.real_ff[i] + dCorePce - dCpi;
      expect(v1Result.derived.real_ff[i]).toBeCloseTo(expected, 9);
    }
    // At +12mo (the only horizon where core_pce/cpi deviations actually differ
    // for this scenario), the two modes must disagree -- not just formally
    // capable of disagreeing.
    const last = sheetResult.horizons.length - 1;
    expect(v1Result.derived.real_ff[last]).not.toBeCloseTo(sheetResult.derived.real_ff[last], 6);
  });
});

describe("scenarioEngine — v1-live: FEDFUNDS-direct carry base (D-9 item 1)", () => {
  it("cash_frn and commodities differ from sheet-parity mode by exactly the carry-base delta", () => {
    const scenario = params.scenarios.find((s) => s.key === "debt_ceiling_2027");
    const sheetResult = runScenario({ params, baselines, scenario, options: { mode: "sheet_parity" } });
    const v1Result = runScenario({ params: v1LiveParams, baselines, scenario, options: { mode: "sheet_parity" } });

    const sheetCarryBase = params.derived_baselines.real_ff + baselines.core_pce_yoy; // -0.07 + 3.12 = 3.05
    const v1CarryBase = v1LiveParams.fed_funds_carry_base.fedfunds_value; // 3.88
    expect(v1LiveParams.fed_funds_carry_base.mode).toBe("fedfunds_direct");

    for (let i = 0; i < sheetResult.horizons.length; i++) {
      const hOver12 = sheetResult.horizons[i] / 12;
      const expectedDelta = (v1CarryBase - sheetCarryBase) * hOver12;
      expect(v1Result.assets.cash_frn[i] - sheetResult.assets.cash_frn[i]).toBeCloseTo(expectedDelta, 9);
      expect(v1Result.assets.commodities[i] - sheetResult.assets.commodities[i]).toBeCloseTo(expectedDelta, 9);
    }
  });
});

describe("scenarioEngine — v1-live: live 30Y Treasury yield constant (D-9 item 3)", () => {
  it("long_treasuries differs from sheet-parity mode by exactly the long_tsy_yield delta", () => {
    const scenario = params.scenarios.find((s) => s.key === "debt_ceiling_2027");
    const sheetResult = runScenario({ params, baselines, scenario, options: { mode: "sheet_parity" } });
    const v1Result = runScenario({ params: v1LiveParams, baselines, scenario, options: { mode: "sheet_parity" } });

    const sheetYield = params.asset_model_constants.long_tsy_yield; // 5.3
    const v1Yield = v1LiveParams.asset_model_constants.long_tsy_yield; // 5.292
    expect(v1Yield).not.toBe(sheetYield);

    for (let i = 0; i < sheetResult.horizons.length; i++) {
      const hOver12 = sheetResult.horizons[i] / 12;
      const expectedDelta = (v1Yield - sheetYield) * hOver12;
      expect(v1Result.assets.long_treasuries[i] - sheetResult.assets.long_treasuries[i]).toBeCloseTo(expectedDelta, 9);
    }
  });
});

describe("scenarioEngine — v1-live: production_lean regime mode (D-2/D-3)", () => {
  it("output shape is { lean, confirmed, growth_margin, infl_margin } per horizon, plus baseline", () => {
    const scenario = params.scenarios.find((s) => s.key === "base");
    const result = runScenario({ params: v1LiveParams, baselines, scenario, options: { mode: "sheet_parity" } });

    expect(result.regime.mode).toBe("production_lean");
    for (const cell of [result.regime.baseline, ...result.regime.h]) {
      expect(Object.keys(cell).sort()).toEqual(["confirmed", "growth_margin", "infl_margin", "lean"]);
      expect(typeof cell.confirmed).toBe("boolean");
      expect(["rg_ri", "rg_fi", "fg_ri", "fg_fi"]).toContain(cell.lean);
      expect(typeof cell.growth_margin).toBe("number");
      expect(typeof cell.infl_margin).toBe("number");
    }
  });

  it("the live dead bands match lib/simulatorKeys.js's GROWTH_MIN_GAP/CPI_MIN_GAP -- drift test", () => {
    // Can't import the Deno edge functions directly (get-regime-analysis/
    // fetch-macro-data/nearterm-signal-backtest all pull in jsr:/Deno.env.get
    // at module scope, which doesn't resolve under Node/vitest) -- so this
    // anchors against lib/simulatorKeys.js's copy instead, same as the
    // existing regimeWeightVariants.test.ts pattern. lib/simulatorKeys.js's
    // own header comments claim it's kept in sync with the edge-function
    // copies by hand; this test only catches the model-version-seed side of
    // that chain drifting, not the edge functions drifting from
    // simulatorKeys.js itself -- see decisions log for that residual gap.
    expect(v1LiveParams.regime_dead_bands.growth_min_gap).toBe(GROWTH_MIN_GAP);
    expect(v1LiveParams.regime_dead_bands.cpi_min_gap).toBe(CPI_MIN_GAP);
  });

  it("reproduces the Phase 0 disagreement-table findings exactly: 33/36 not confirmed, 3 confirmed (all matching the sheet), 6 leaning-divergent", () => {
    let confirmedCount = 0;
    let notConfirmedCount = 0;
    const confirmedCells = [];
    const divergentLeaningCells = [];

    for (const scenario of params.scenarios) {
      const sheetResult = runScenario({ params, baselines, scenario, options: { mode: "sheet_parity" } });
      const v1Result = runScenario({ params: v1LiveParams, baselines, scenario, options: { mode: "sheet_parity" } });
      for (let i = 0; i < v1Result.horizons.length; i++) {
        const sheetLabel = sheetResult.regime.h[i];
        const prod = v1Result.regime.h[i];
        if (prod.confirmed) {
          confirmedCount++;
          confirmedCells.push({ scenario: scenario.key, h: v1Result.horizons[i], label: prod.lean, matchesSheet: prod.lean === sheetLabel });
        } else {
          notConfirmedCount++;
        }
        if (prod.lean !== sheetLabel) {
          divergentLeaningCells.push({ scenario: scenario.key, h: v1Result.horizons[i], sheetLabel, lean: prod.lean });
        }
      }
    }

    expect(confirmedCount).toBe(3);
    expect(notConfirmedCount).toBe(33);
    expect(confirmedCells.every((c) => c.matchesSheet)).toBe(true);
    expect(confirmedCells.map((c) => `${c.scenario}@${c.h}`).sort()).toEqual(
      ["oil_120@6", "oil_120@12", "tariff_10pp@12"].sort()
    );

    expect(divergentLeaningCells.length).toBe(6);
    expect(divergentLeaningCells.map((c) => `${c.scenario}@${c.h}`).sort()).toEqual(
      ["fed_hike_q1@3", "fed_hike_q1@6", "fed_hike_q1@12", "affordability_deal@12", "shutdown_4_6wk@6", "shutdown_4_6wk@12"].sort()
    );
  });
});

describe("scenarioEngine — Phase 4: cash_frn_no_haircut", () => {
  it("equals cash_frn plus exactly the haircut term, for a scenario with a real bill-stress shock", () => {
    const scenario = params.scenarios.find((s) => s.key === "debt_ceiling_2027"); // bill_stress_bp: 75
    const result = runScenario({ params, baselines, scenario, options: { mode: "sheet_parity" } });
    const c = params.asset_model_constants;
    for (let i = 0; i < result.horizons.length; i++) {
      const h = result.horizons[i];
      const g = result.gates[i];
      const haircut = (g === 1 && h - result.start_month < c.cash_haircut_window_months) ? c.cash_haircut_per_bp * scenario.shocks.bill_stress_bp : 0;
      expect(result.assets.cash_frn_no_haircut[i] - result.assets.cash_frn[i]).toBeCloseTo(haircut, 9);
    }
    // At +12mo specifically (the only gated horizon for this scenario), the
    // haircut must be strictly positive -- i.e. the two series must actually
    // differ, not just formally be allowed to.
    const last = result.horizons.length - 1;
    expect(result.assets.cash_frn_no_haircut[last]).toBeGreaterThan(result.assets.cash_frn[last]);
  });

  it("is excluded from best/worst (not a real distinct asset class)", () => {
    const scenario = params.scenarios.find((s) => s.key === "debt_ceiling_2027");
    const result = runScenario({ params, baselines, scenario, options: { mode: "sheet_parity" } });
    expect(result.assets.best.every((k) => k !== "cash_frn_no_haircut")).toBe(true);
    expect(result.assets.worst.every((k) => k !== "cash_frn_no_haircut")).toBe(true);
  });
});

describe("scenarioEngine — golden parity is unaffected by v1-live existing (regression gate)", () => {
  for (const scenario of params.scenarios) {
    const goldenCase = golden[scenario.key];
    if (!goldenCase) continue;
    it(`"${scenario.key}" still matches the golden fixture under sheet_parity mode`, () => {
      const result = runScenario({ params, baselines, scenario, options: { mode: "sheet_parity" } });
      closeArray(result.metrics.gdp_yoy, goldenCase.metrics.gdp_yoy);
      closeArray(result.derived.real_ff, goldenCase.derived.real_ff);
      closeArray(result.assets.long_treasuries, goldenCase.assets.long_treasuries);
      closeArray(result.assets.cash_frn, goldenCase.assets.cash_frn);
      expect(result.regime.h).toEqual(goldenCase.regime.h);
    });
  }
});
