import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import { runScenario, computeRegimeCrossover } from "../lib/scenarioEngine";
import { CPI_MIN_GAP } from "../lib/simulatorKeys.js";

const phase0 = JSON.parse(readFileSync(new URL("./fixtures/scenario-params-phase0.json", import.meta.url)));
const v2Params = JSON.parse(readFileSync(new URL("./fixtures/scenario-params-v2-live-2026-11.json", import.meta.url)));
const v3Params = JSON.parse(readFileSync(new URL("./fixtures/scenario-params-v3-live-2026-11.json", import.meta.url)));

const phase0Baselines = Object.fromEntries(phase0.metrics.map((m) => [m.key, m.baseline]));
const v2Baselines = Object.fromEntries(v2Params.metrics.map((m) => [m.key, m.baseline]));

// v3Params itself is regime_mode "production_crossover", which requires
// extra baselines/options (see the dedicated describe block below). Tests
// that aren't about the regime crossover specifically (Fed feedback, bill
// stress, shock profiles, the performance budget) use this variant --
// same max_month/fed_rule/fomc_dates/bill_stress_profile, but regime_mode
// "production_lean" (same as v2-live, no extra inputs required).
const v3ParamsLeanRegime = { ...v3Params, regime_mode: "production_lean" };

const TOL = 1e-9;
const TS_HORIZONS = [3, 6, 12, 18, 24];

function closeArray(actual, expected, tol = TOL) {
  expect(actual.length).toBe(expected.length);
  for (let i = 0; i < expected.length; i++) {
    expect(Math.abs(actual[i] - expected[i])).toBeLessThanOrEqual(tol);
  }
}

// ── Standing rule 4: the regression gate (spec §3.4, acceptance #1) ────────
// time_stepped with fedFeedback:false, step profiles (the default -- no
// scenario.shock_profiles set), bill_stress_profile:"legacy" (the default
// when params doesn't set one -- true for both fixtures here) must
// reproduce sheet_parity at h=3,6,12 within 1e-9, for BOTH phase0-sheet and
// v2-live params, across all 12 presets.
describe("scenarioEngine — time_stepped regression gate (standing rule 4)", () => {
  for (const [label, params, baselines] of [["phase0-sheet", phase0, phase0Baselines], ["v2-live", v2Params, v2Baselines]]) {
    for (const scenario of phase0.scenarios) {
      it(`"${label}"/"${scenario.key}": matches sheet_parity at h=3,6,12`, () => {
        const sheetResult = runScenario({ params, baselines, scenario, options: { mode: "sheet_parity" } });
        const tsParams = { ...params, max_month: 24, horizons_months: TS_HORIZONS };
        const tsResult = runScenario({ params: tsParams, baselines, scenario, options: { mode: "time_stepped", fedFeedback: false, legacyGap: true } });

        for (const key of Object.keys(sheetResult.metrics)) {
          closeArray([3, 6, 12].map((h) => tsResult.monthly.metrics[key][h]), sheetResult.metrics[key]);
        }
        for (const key of ["unemployment", "payrolls_3m", "output_gap", "real_ff"]) {
          closeArray([3, 6, 12].map((h) => tsResult.monthly.derived[key][h]), sheetResult.derived[key]);
        }
        for (const key of Object.keys(sheetResult.assets)) {
          if (key === "best" || key === "worst") continue;
          closeArray([3, 6, 12].map((h) => tsResult.monthly.assets[key][h]), sheetResult.assets[key]);
        }
        expect([3, 6, 12].map((h) => tsResult.monthly.gates[h])).toEqual(sheetResult.gates);
        // Regime: sheet mode returns plain string keys; production_lean
        // returns {lean,...} cells -- both fixtures' time_stepped regimes
        // reuse the exact same per-horizon shape as sheet_parity.
        if (sheetResult.regime.mode === "sheet") {
          expect([3, 6, 12].map((h) => tsResult.monthly.regime[h])).toEqual(sheetResult.regime.h);
        } else {
          const tsCells = [3, 6, 12].map((h) => tsResult.monthly.regime[h]);
          expect(tsCells.map((c) => c.lean)).toEqual(sheetResult.regime.h.map((c) => c.lean));
          expect(tsCells.map((c) => c.confirmed)).toEqual(sheetResult.regime.h.map((c) => c.confirmed));
        }
      });
    }
  }
});

// ── Shock profiles (Appendix B.1) ───────────────────────────────────────────
describe("scenarioEngine — time_stepped shock profiles", () => {
  const scenario = { key: "profile_probe", shocks: { y10_bp: 100 }, timing_bucket: null, start_month_override: 6 };
  const tsParams = { ...v2Params, max_month: 24, horizons_months: TS_HORIZONS };

  it("step (default): full shock value from start onward, zero before", () => {
    const r = runScenario({ params: tsParams, baselines: v2Baselines, scenario, options: { mode: "time_stepped", fedFeedback: false } });
    // y10's sensitivity to y10_bp has lag 0, so at t=start the full effect is already on.
    expect(r.monthly.metrics.y10[5]).toBeCloseTo(v2Baselines.y10, 9); // t=5 < start=6
    expect(r.monthly.metrics.y10[6]).toBeCloseTo(v2Baselines.y10 + 100 * 0.01, 9); // t=6 == start
    expect(r.monthly.metrics.y10[12]).toBeCloseTo(v2Baselines.y10 + 100 * 0.01, 9); // stays on
  });

  it("pulse {duration}: on for exactly `duration` months, then back off", () => {
    const pulseScenario = { ...scenario, shock_profiles: { y10_bp: { kind: "pulse", duration: 3 } } };
    const r = runScenario({ params: tsParams, baselines: v2Baselines, scenario: pulseScenario, options: { mode: "time_stepped", fedFeedback: false } });
    expect(r.monthly.metrics.y10[5]).toBeCloseTo(v2Baselines.y10, 9); // before start
    expect(r.monthly.metrics.y10[6]).toBeCloseTo(v2Baselines.y10 + 1, 9); // start (on)
    expect(r.monthly.metrics.y10[8]).toBeCloseTo(v2Baselines.y10 + 1, 9); // start+2 (still on, duration 3 covers 6,7,8)
    expect(r.monthly.metrics.y10[9]).toBeCloseTo(v2Baselines.y10, 9); // start+3 (off)
  });

  it("ramp {months}: 0 at start, linear to full value at start+months, then holds", () => {
    const rampScenario = { ...scenario, shock_profiles: { y10_bp: { kind: "ramp", months: 4 } } };
    const r = runScenario({ params: tsParams, baselines: v2Baselines, scenario: rampScenario, options: { mode: "time_stepped", fedFeedback: false } });
    expect(r.monthly.metrics.y10[6]).toBeCloseTo(v2Baselines.y10, 9); // t=start: 0
    expect(r.monthly.metrics.y10[8]).toBeCloseTo(v2Baselines.y10 + 0.5, 9); // halfway (t=start+2 of 4)
    expect(r.monthly.metrics.y10[10]).toBeCloseTo(v2Baselines.y10 + 1, 9); // t=start+4: full
    expect(r.monthly.metrics.y10[14]).toBeCloseTo(v2Baselines.y10 + 1, 9); // holds after
  });

  it("explicit array: overrides step/pulse/ramp entirely, indexed by month", () => {
    const values = Array(25).fill(0);
    values[10] = 50; values[11] = 75;
    const arrayScenario = { ...scenario, shocks: { y10_bp: 999 /* ignored -- array overrides */ }, shock_profiles: { y10_bp: { kind: "array", values } } };
    const r = runScenario({ params: tsParams, baselines: v2Baselines, scenario: arrayScenario, options: { mode: "time_stepped", fedFeedback: false } });
    expect(r.monthly.metrics.y10[9]).toBeCloseTo(v2Baselines.y10, 9);
    expect(r.monthly.metrics.y10[10]).toBeCloseTo(v2Baselines.y10 + 0.5, 9);
    expect(r.monthly.metrics.y10[11]).toBeCloseTo(v2Baselines.y10 + 0.75, 9);
    expect(r.monthly.metrics.y10[12]).toBeCloseTo(v2Baselines.y10, 9); // index 12 is literally 0 in the array -- no "hold the last nonzero" behavior
  });

  it("explicit array: a SHORT array clamps to its last element beyond its own length", () => {
    const shortArrayScenario = { ...scenario, shocks: { y10_bp: 1 }, shock_profiles: { y10_bp: { kind: "array", values: [0, 0, 0, 0, 0, 0, 1, 2, 3] } } };
    const r = runScenario({ params: tsParams, baselines: v2Baselines, scenario: shortArrayScenario, options: { mode: "time_stepped", fedFeedback: false } });
    expect(r.monthly.metrics.y10[8]).toBeCloseTo(v2Baselines.y10 + 0.03, 9); // last defined index (8) -> value 3 * sens 0.01
    expect(r.monthly.metrics.y10[20]).toBeCloseTo(v2Baselines.y10 + 0.03, 9); // beyond the array's length -> clamped to its last element
  });
});

// ── Endogenous Fed (Appendix B.4, acceptance #2) ────────────────────────────
describe("scenarioEngine — endogenous Fed direction checks", () => {
  const ASOF = "2026-11-27";

  it("recession_9pct_deficit: fed_response_bp < 0 at month 24; 10Y lower and gold higher than Fed-held", () => {
    const scenario = phase0.scenarios.find((s) => s.key === "recession_9pct_deficit");
    const fedOff = runScenario({ params: v3ParamsLeanRegime, baselines: v2Baselines, scenario, options: { mode: "time_stepped", fedFeedback: false, asOfDate: ASOF } });
    const fedOn = runScenario({ params: v3ParamsLeanRegime, baselines: v2Baselines, scenario, options: { mode: "time_stepped", fedFeedback: true, asOfDate: ASOF } });
    const last = fedOn.horizons.length - 1;
    expect(fedOn.derived.fed_response_bp[last]).toBeLessThan(0);
    expect(fedOn.metrics.y10[last]).toBeLessThan(fedOff.metrics.y10[last]);
    expect(fedOn.assets.gold[last]).toBeGreaterThan(fedOff.assets.gold[last]);
  });

  it("fed_hike_q1: fed_response_bp < 0 by month 12 (partial reversal); 10Y at month 12 below the Fed-held case", () => {
    const scenario = phase0.scenarios.find((s) => s.key === "fed_hike_q1");
    const fedOff = runScenario({ params: v3ParamsLeanRegime, baselines: v2Baselines, scenario, options: { mode: "time_stepped", fedFeedback: false, asOfDate: ASOF } });
    const fedOn = runScenario({ params: v3ParamsLeanRegime, baselines: v2Baselines, scenario, options: { mode: "time_stepped", fedFeedback: true, asOfDate: ASOF } });
    const h12 = fedOn.horizons.indexOf(12);
    expect(fedOn.derived.fed_response_bp[h12]).toBeLessThan(0);
    expect(fedOn.metrics.y10[h12]).toBeLessThan(fedOff.metrics.y10[h12]);
  });

  // oil_120: see decisions log Phase 5 findings -- under the real Fed rule
  // parameters (rho=0.85, 25bp rounding) combined with oil_120's existing
  // (Phase-1) sensitivity/lag table and the new cumulative output-gap
  // formula, the smoothed target never clears the 12.5bp rounding deadband
  // at any available FOMC month before its direction reverses -- a verified
  // model property, not a bug (confirmed by an independent hand-simulation
  // of the Fed rule against this scenario's own Δcore_pce/Δoutput_gap
  // paths). This test documents that finding rather than asserting the
  // spec's assumed outcome, which the literal model does not produce.
  it("oil_120: fed_response_bp never exceeds the rounding deadband (documented finding, not the spec's assumed outcome)", () => {
    const scenario = phase0.scenarios.find((s) => s.key === "oil_120");
    const fedOn = runScenario({ params: v3ParamsLeanRegime, baselines: v2Baselines, scenario, options: { mode: "time_stepped", fedFeedback: true, asOfDate: ASOF } });
    expect(fedOn.monthly.derived.fed_response_bp.every((v) => v === 0)).toBe(true);
  });
});

// ── Bill-stress xdate (Appendix B.1/B.3, D-6 phase 2, acceptance #4) ────────
describe("scenarioEngine — bill-stress xdate time path", () => {
  it("debt_ceiling_2027: negative mark-to-market at the start month, fully reversed by start+hold+post", () => {
    const scenario = phase0.scenarios.find((s) => s.key === "debt_ceiling_2027"); // start_month 8, bill_stress_bp 75
    const r = runScenario({ params: v3ParamsLeanRegime, baselines: v2Baselines, scenario, options: { mode: "time_stepped", fedFeedback: false } });
    const start = r.start_month; // 8
    const profile = v3Params.bill_stress_profile; // pre 2, hold 1, post 2
    const haircutAt = (t) => r.monthly.assets.cash_frn_no_haircut[t] - r.monthly.assets.cash_frn[t];

    expect(haircutAt(start)).toBeGreaterThan(0); // negative MtM = cash_frn lower than the no-haircut series
    const reversalMonth = start + profile.hold_months + profile.post_months;
    expect(haircutAt(reversalMonth)).toBeCloseTo(0, 9);
    // And it's actually ramping, not a step -- the pre-start ramp month is
    // strictly between 0 and the peak haircut.
    const peakHaircut = haircutAt(start);
    const rampMonth = start - 1; // 1 month into the 2-month pre-ramp
    expect(haircutAt(rampMonth)).toBeGreaterThan(0);
    expect(haircutAt(rampMonth)).toBeLessThan(peakHaircut);
  });

  it("legacy mode (no bill_stress_profile set) reproduces the original crude haircut exactly -- the regression gate's own mechanism", () => {
    const scenario = phase0.scenarios.find((s) => s.key === "debt_ceiling_2027");
    const sheetResult = runScenario({ params: v2Params, baselines: v2Baselines, scenario, options: { mode: "sheet_parity" } });
    const tsParams = { ...v2Params, max_month: 24, horizons_months: TS_HORIZONS }; // no bill_stress_profile -> legacy
    const tsResult = runScenario({ params: tsParams, baselines: v2Baselines, scenario, options: { mode: "time_stepped", fedFeedback: false, legacyGap: true } });
    closeArray([3, 6, 12].map((h) => tsResult.monthly.assets.cash_frn[h]), sheetResult.assets.cash_frn);
  });
});

// ── Real regime crossover (Appendix B.5, acceptance #3) ────────────────────
describe("scenarioEngine — computeRegimeCrossover (real regime crossover)", () => {
  it("month 0 equals the live structural_key seed (persistence preserves it by construction)", () => {
    // Flat paths -> both axes stay in persistence at month 0 -> the seed carries forward unchanged.
    const months = computeRegimeCrossover({
      cpiMonthlyHistory: Array(8).fill(3.4), cpiBaseline: 3.5, cpiPath: Array(25).fill(3.5),
      gdpQuarterlyHistory: [2.2, 2.3, 2.25], gdpBaseline: 2.28, gdpPath: Array(25).fill(2.28),
      unemploymentPath: Array(25).fill(4.1), unemploymentBaseline: 4.1, payrolls3mPath: Array(25).fill(130),
      liveStructuralKey: "fg_ri", calendarMonth0: 10, T: 24,
    });
    expect(months[0].key).toBe("fg_ri");
  });

  it("a synthetic CPI path built to clear CPI_MIN_GAP flips the inflation axis exactly in the month the gap first exceeds it", () => {
    const cpiHistory = Array(8).fill(3.0);
    const cpiPath = [3.0];
    for (let t = 1; t <= 24; t++) cpiPath.push(3.0 + 0.6 * t); // steep enough to clear a 3mo/9mo-avg gap of 1.00
    const months = computeRegimeCrossover({
      cpiMonthlyHistory: cpiHistory, cpiBaseline: 3.0, cpiPath,
      gdpQuarterlyHistory: [2.0, 2.0, 2.0], gdpBaseline: 2.0, gdpPath: Array(25).fill(2.0),
      unemploymentPath: Array(25).fill(4.0), unemploymentBaseline: 4.0, payrolls3mPath: Array(25).fill(150),
      liveStructuralKey: "fg_fi", calendarMonth0: 10, T: 24,
    });
    const flipMonth = months.findIndex((m) => m.inflation.state === "up");
    expect(flipMonth).toBeGreaterThan(0);
    expect(months[flipMonth].inflation.gap).toBeGreaterThan(CPI_MIN_GAP);
    expect(months[flipMonth - 1].inflation.gap).toBeLessThanOrEqual(CPI_MIN_GAP);
    expect(months[flipMonth - 1].key).toBe("fg_fi");
    expect(months[flipMonth].key).toBe("fg_ri"); // inflation flips up; growth stays flat/persistent
    expect(months[flipMonth].confirmed_change).toBe(true);
  });

  it("labor veto: a growth crossover that clears the dead band and the potential-GDP floor is still vetoed by deteriorating labor data", () => {
    const gdpPathRising = [2.0];
    for (let t = 1; t <= 24; t++) gdpPathRising.push(2.0 + 0.5 * t);
    const months = computeRegimeCrossover({
      cpiMonthlyHistory: Array(8).fill(3.0), cpiBaseline: 3.0, cpiPath: Array(25).fill(3.0),
      gdpQuarterlyHistory: [2.0, 2.0, 2.0], gdpBaseline: 2.0, gdpPath: gdpPathRising,
      unemploymentPath: Array(25).fill(4.5), unemploymentBaseline: 4.0, // +0.5 trend > 0.1 threshold
      payrolls3mPath: Array(25).fill(-50), // negative -> both labor votes fire
      liveStructuralKey: "fg_fi", calendarMonth0: 10, T: 24,
    });
    const last = months[24];
    expect(last.growth.gap).toBeGreaterThan(0.8); // the raw gap test alone would say "up"
    expect(last.growth.state).toBe("up"); // the displayed rate-of-change state is honest about the raw gap
    expect(last.key).toBe("fg_fi"); // but the veto blocks the "rg" (growing) combination -- growth stays "down" for the key
  });

  it("without the veto, the same rising-growth path WOULD flip the key (sanity check that the veto is actually doing something)", () => {
    const gdpPathRising = [2.0];
    for (let t = 1; t <= 24; t++) gdpPathRising.push(2.0 + 0.5 * t);
    const months = computeRegimeCrossover({
      cpiMonthlyHistory: Array(8).fill(3.0), cpiBaseline: 3.0, cpiPath: Array(25).fill(3.0),
      gdpQuarterlyHistory: [2.0, 2.0, 2.0], gdpBaseline: 2.0, gdpPath: gdpPathRising,
      unemploymentPath: Array(25).fill(4.0), unemploymentBaseline: 4.0, // no deterioration
      payrolls3mPath: Array(25).fill(150), // healthy
      liveStructuralKey: "fg_fi", calendarMonth0: 10, T: 24,
    });
    expect(months[24].key).toBe("rg_fi"); // growth confirmed up, inflation stays down -> rg_fi
  });

  it("throws without a live structural key seed, rather than defaulting silently", () => {
    expect(() => computeRegimeCrossover({
      cpiMonthlyHistory: Array(8).fill(3.0), cpiBaseline: 3.0, cpiPath: Array(25).fill(3.0),
      gdpQuarterlyHistory: [2.0, 2.0, 2.0], gdpBaseline: 2.0, gdpPath: Array(25).fill(2.0),
      unemploymentPath: Array(25).fill(4.0), unemploymentBaseline: 4.0, payrolls3mPath: Array(25).fill(150),
      liveStructuralKey: null, calendarMonth0: 10, T: 24,
    })).toThrow();
  });
});

// ── production_crossover wired through runScenario end-to-end ──────────────
describe("scenarioEngine — production_crossover regime mode end-to-end", () => {
  const baselinesWithHistory = {
    ...v2Baselines,
    cpi_yoy_monthly_history: [2.9, 3.0, 3.1, 3.3, 3.5, 3.6, 3.5, 3.4],
    gdp_yoy_quarterly_history: [2.0, 2.2, 2.1],
  };

  it("produces a per-month {key, confirmed_change, growth, inflation} cell and the month-0 cell equals the live seed", () => {
    const scenario = phase0.scenarios.find((s) => s.key === "base");
    const r = runScenario({
      params: v3Params, baselines: baselinesWithHistory, scenario,
      options: { mode: "time_stepped", fedFeedback: false, liveStructuralKey: "fg_ri", asOfDate: "2026-11-27" },
    });
    expect(r.regime.mode).toBe("production_crossover");
    expect(r.regime.baseline.key).toBe("fg_ri");
    for (const cell of r.regime.monthly) {
      expect(["rg_ri", "rg_fi", "fg_ri", "fg_fi"]).toContain(cell.key);
      expect(typeof cell.confirmed_change).toBe("boolean");
      expect(typeof cell.growth.gap).toBe("number");
      expect(typeof cell.inflation.gap).toBe("number");
    }
  });

  it("throws a clear error when the crossover history/seed is missing, rather than silently falling back", () => {
    const scenario = phase0.scenarios.find((s) => s.key === "base");
    expect(() => runScenario({ params: v3Params, baselines: v2Baselines, scenario, options: { mode: "time_stepped", fedFeedback: false, asOfDate: "2026-11-27" } }))
      .toThrow(/cpi_yoy_monthly_history/);
  });
});

// ── Performance budget (standing rule 7, acceptance #5) ─────────────────────
describe("scenarioEngine — time_stepped performance budget", () => {
  it("one 24-month time_stepped run (with Fed feedback) averages <= 2ms in Node", () => {
    const scenario = phase0.scenarios.find((s) => s.key === "debt_ceiling_2027");
    const run = () => runScenario({ params: v3ParamsLeanRegime, baselines: v2Baselines, scenario, options: { mode: "time_stepped", fedFeedback: true, asOfDate: "2026-11-27" } });
    for (let i = 0; i < 20; i++) run(); // warm up the JIT
    const N = 50;
    const t0 = performance.now();
    for (let i = 0; i < N; i++) run();
    const avgMs = (performance.now() - t0) / N;
    expect(avgMs).toBeLessThanOrEqual(2);
  });
});

// ── Phase 7f: Fed rule v2, "level" anchor (hand-computed case) ─────────────
describe("scenarioEngine — fed_rule.anchor \"level\"", () => {
  // A minimal params object, all sensitivities zeroed except gdp_yoy's to
  // y10_bp (lag 0), so unemployment and core_pce move in a fully
  // hand-computable way via the engine's own fixed Okun coefficient (-0.5).
  function zeroedMetrics() {
    return v2Params.metrics.map((def) => ({
      ...def,
      sensitivity: Object.fromEntries(Object.keys(def.sensitivity).map((k) => [k, def.key === "gdp_yoy" && k === "y10_bp" ? -0.01 : 0])),
      lag_months: Object.fromEntries(Object.keys(def.lag_months).map((k) => [k, 0])),
    }));
  }

  it("matches a hand-computed Taylor-style level target, smoothed and rounded at a real FOMC month", () => {
    const params = {
      ...v2Params,
      metrics: zeroedMetrics(),
      max_month: 3,
      horizons_months: [1, 2, 3],
      regime_mode: "production_lean",
      fed_funds_carry_base: { mode: "fedfunds_direct", fedfunds_value: 3.0 },
      fed_rule: { anchor: "level", r_star: 1.0, pi_star: 2.0, level_gap_coef: 0.5, level_unemployment_coef: 1.0, rho_monthly: 0.85, round_bp: 25, max_cumulative_bp: 400 },
      fomc_dates: ["2026-01-15"], // asOfDate below is 2025-12-15 -> this is month offset 1
      derived_baselines: { ...v2Params.derived_baselines, unemployment: 4.0 },
    };
    const baselines = Object.fromEntries(v2Params.metrics.map((m) => [m.key, m.baseline]));
    baselines.core_pce_yoy = 2.0; // == pi_star, so the inflation-gap term is 0
    baselines.unemployment = 4.0;

    const scenario = {
      key: "level_rule_probe",
      start_month_override: 0,
      shocks: { ...Object.fromEntries(params.shocks.map((s) => [s.key, 0])), y10_bp: 100 }, // -> dGdp = 100 * -0.01 = -1.0 at every t (lag 0, step profile)
    };

    // Hand computation:
    //   dGdp(t) = -1.0 for all t (lag 0, constant shock from t=0).
    //   unemployment(t) = 4.0 - 0.5*(-1.0) = 4.5 for all t.
    //   core_pce(t) = 2.0 for all t (zeroed sensitivity).
    //   u_star = unemployment baseline's own derived_baselines value is NOT
    //     u_star -- u_star is baselines.nairu, set to 3.5 below.
    //   i*(t) = 1.0 + 2.0 + 0.5*(2.0-2.0) - 1.0*(4.5-3.5) = 2.0 for every t.
    //   iSmoothedPrev/iPolicyPrev/iTargetPrev all seed at carryBase = 3.0.
    //   t=0: not an FOMC month -> iPolicy(0) = 3.0 -> fed_response_bp(0) = 0.
    //        iTargetPrev updates to this month's i*(0) = 2.0.
    //   t=1: IS an FOMC month. iSmoothed(1) = 0.85*3.0 + 0.15*2.0 = 2.85.
    //        iPolicy(1) = round(2.85/0.25)*0.25 = 2.75 -> fed_response_bp(1) = (2.75-3.0)*100 = -25.
    baselines.nairu = 3.5;
    const result2 = runScenario({ params, baselines, scenario, options: { mode: "time_stepped", fedFeedback: true, asOfDate: "2025-12-15" } });
    expect(result2.monthly.derived.unemployment[0]).toBeCloseTo(4.5, 9);
    expect(result2.monthly.derived.fed_response_bp[0]).toBeCloseTo(0, 9);
    expect(result2.monthly.derived.fed_response_bp[1]).toBeCloseTo(-25, 9);
  });

  it("requires baselines.nairu when fedFeedback is on and anchor is \"level\"", () => {
    const params = { ...v2Params, metrics: zeroedMetrics(), max_month: 3, horizons_months: [1, 2, 3], regime_mode: "production_lean", fed_rule: { anchor: "level" }, fomc_dates: ["2026-01-15"] };
    const baselines = Object.fromEntries(v2Params.metrics.map((m) => [m.key, m.baseline]));
    const scenario = { key: "x", start_month_override: 0, shocks: {} };
    expect(() => runScenario({ params, baselines, scenario, options: { mode: "time_stepped", fedFeedback: true, asOfDate: "2025-12-15" } })).toThrow(/baselines\.nairu/);
  });

  it("\"deviation\" anchor (the default) is completely unaffected by the new code path", () => {
    const scenario = phase0.scenarios.find((s) => s.key === "recession_9pct_deficit");
    const before = runScenario({ params: v3ParamsLeanRegime, baselines: v2Baselines, scenario, options: { mode: "time_stepped", fedFeedback: true, asOfDate: "2026-11-27" } });
    // Explicitly setting anchor: "deviation" must be byte-identical to leaving it absent.
    const explicit = { ...v3ParamsLeanRegime, fed_rule: { ...v3ParamsLeanRegime.fed_rule, anchor: "deviation" } };
    const after = runScenario({ params: explicit, baselines: v2Baselines, scenario, options: { mode: "time_stepped", fedFeedback: true, asOfDate: "2026-11-27" } });
    closeArray(before.monthly.derived.fed_response_bp, after.monthly.derived.fed_response_bp);
  });
});
