import { describe, it, expect } from "vitest";
import { fitKm, clampKm, K_MIN, K_MAX } from "../scripts/recalibrate-v4.mjs";

describe("recalibrate-v4 — fitKm (least squares through the origin)", () => {
  it("recovers a known planted k from synthetic noise-free data", () => {
    const plantedK = 2.3;
    const modelDeltas = [0.5, -1.2, 3.0, 0.1, -0.8, 2.2];
    const cells = modelDeltas.map((modelDelta) => ({ modelDelta, realizedDelta: modelDelta * plantedK }));
    const fitted = fitKm(cells);
    expect(fitted).toBeCloseTo(plantedK, 9);
  });

  it("recovers a known planted k even with added symmetric noise (least squares, not exact)", () => {
    const plantedK = 1.7;
    const noise = [0.05, -0.05, 0.03, -0.03, 0.08, -0.08, 0.02, -0.02];
    const modelDeltas = [1, -2, 3, -4, 5, -6, 7, -8];
    const cells = modelDeltas.map((modelDelta, i) => ({ modelDelta, realizedDelta: modelDelta * plantedK + noise[i] }));
    const fitted = fitKm(cells);
    // Symmetric noise around a planted linear relationship -> the LS fit
    // should land close to the true k even though it won't be exact.
    expect(fitted).toBeCloseTo(plantedK, 1);
  });

  it("recovers a known negative planted k", () => {
    const plantedK = -0.6;
    const modelDeltas = [1, 2, 3, 4];
    const cells = modelDeltas.map((modelDelta) => ({ modelDelta, realizedDelta: modelDelta * plantedK }));
    expect(fitKm(cells)).toBeCloseTo(plantedK, 9);
  });

  it("returns null when every model delta is zero (no information to fit from)", () => {
    const cells = [{ modelDelta: 0, realizedDelta: 1 }, { modelDelta: 0, realizedDelta: -2 }];
    expect(fitKm(cells)).toBeNull();
  });
});

describe("recalibrate-v4 — clampKm", () => {
  it("clamps a too-large positive fit to K_MAX", () => {
    const result = clampKm(45, "gdp_yoy");
    expect(result.k).toBe(K_MAX);
    expect(result.flooredNegative).toBe(false);
  });

  it("clamps a too-small positive fit to K_MIN", () => {
    const result = clampKm(0.001, "gdp_yoy");
    expect(result.k).toBe(K_MIN);
  });

  it("floors a negative fit to K_MIN for any metric other than umich_sentiment, flagged", () => {
    const result = clampKm(-3.2, "cpi_yoy");
    expect(result.k).toBe(K_MIN);
    expect(result.flooredNegative).toBe(true);
    expect(result.note).toMatch(/not.*honored as a sign flip/i);
  });

  it("honors a sign flip for umich_sentiment specifically", () => {
    const result = clampKm(-3.2, "umich_sentiment");
    expect(result.k).toBeLessThan(0);
    expect(result.signFlip).toBe(true);
    expect(Math.abs(result.k)).toBeLessThanOrEqual(K_MAX);
  });

  it("defaults to k=1 (no change) when there's no fit at all", () => {
    const result = clampKm(null, "gdp_yoy");
    expect(result.k).toBe(1);
  });
});
