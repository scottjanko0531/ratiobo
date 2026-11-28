import { describe, it, expect } from "vitest";
import { lastProbabilityBefore, brierContribution, computeCalibration } from "../lib/calibration.js";

describe("calibration — brierContribution", () => {
  it("a scenario resolved \"occurred\" at probability 0.8 contributes (0.8-1)^2 = 0.04", () => {
    expect(brierContribution(0.8, "occurred")).toBeCloseTo(0.04, 9);
  });
  it("a scenario resolved \"did_not_occur\" at probability 0.3 contributes (0.3-0)^2 = 0.09", () => {
    expect(brierContribution(0.3, "did_not_occur")).toBeCloseTo(0.09, 9);
  });
  it("a perfectly-called \"occurred\" at probability 1.0 contributes 0", () => {
    expect(brierContribution(1.0, "occurred")).toBeCloseTo(0, 9);
  });
  it("a maximally-wrong \"occurred\" at probability 0.0 contributes 1", () => {
    expect(brierContribution(0.0, "occurred")).toBeCloseTo(1, 9);
  });
  it("a coin-flip call (0.5) contributes 0.25 regardless of outcome", () => {
    expect(brierContribution(0.5, "occurred")).toBeCloseTo(0.25, 9);
    expect(brierContribution(0.5, "did_not_occur")).toBeCloseTo(0.25, 9);
  });
  it("returns null when probability or resolution is missing", () => {
    expect(brierContribution(null, "occurred")).toBeNull();
    expect(brierContribution(0.5, null)).toBeNull();
  });
});

describe("calibration — lastProbabilityBefore", () => {
  it("never-edited case: no history rows at all -> falls back to the seed probability", () => {
    expect(lastProbabilityBefore([], "2026-11-01T00:00:00Z", 0.4)).toBe(0.4);
  });

  it("history exists but all of it is AFTER resolvedAt -> still falls back to the seed probability", () => {
    const history = [{ new_probability: 0.9, changed_at: "2026-12-01T00:00:00Z" }];
    expect(lastProbabilityBefore(history, "2026-11-01T00:00:00Z", 0.4)).toBe(0.4);
  });

  it("picks the most recent change strictly before resolvedAt, not just any prior change", () => {
    const history = [
      { new_probability: 0.2, changed_at: "2026-01-01T00:00:00Z" },
      { new_probability: 0.5, changed_at: "2026-06-01T00:00:00Z" },
      { new_probability: 0.7, changed_at: "2026-10-01T00:00:00Z" }, // last one before resolution
      { new_probability: 0.95, changed_at: "2026-12-01T00:00:00Z" }, // after resolution -- must be ignored
    ];
    expect(lastProbabilityBefore(history, "2026-11-01T00:00:00Z", 0.4)).toBe(0.7);
  });

  it("a change recorded in the same instant as resolvedAt is NOT \"before\" it (strict inequality)", () => {
    const history = [{ new_probability: 0.6, changed_at: "2026-11-01T00:00:00Z" }];
    expect(lastProbabilityBefore(history, "2026-11-01T00:00:00Z", 0.4)).toBe(0.4);
  });

  it("history rows given out of order are still sorted correctly", () => {
    const history = [
      { new_probability: 0.9, changed_at: "2026-10-01T00:00:00Z" },
      { new_probability: 0.1, changed_at: "2026-01-01T00:00:00Z" },
    ];
    expect(lastProbabilityBefore(history, "2026-11-01T00:00:00Z", 0.4)).toBe(0.9);
  });
});

describe("calibration — computeCalibration", () => {
  it("computes the mean Brier score across resolved presets and a per-scenario breakdown", () => {
    const resolved = [
      { key: "a", name: "Scenario A", probability: 0.8, resolution: "occurred" }, // 0.04
      { key: "b", name: "Scenario B", probability: 0.3, resolution: "did_not_occur" }, // 0.09
      { key: "c", name: "Scenario C", probability: 0.5, resolution: "occurred" }, // 0.25
    ];
    const result = computeCalibration(resolved);
    expect(result.n).toBe(3);
    expect(result.meanBrier).toBeCloseTo((0.04 + 0.09 + 0.25) / 3, 9);
    expect(result.rows.find((r) => r.key === "a").brier).toBeCloseTo(0.04, 9);
    expect(result.rows.find((r) => r.key === "b").brier).toBeCloseTo(0.09, 9);
    expect(result.rows.find((r) => r.key === "c").brier).toBeCloseTo(0.25, 9);
  });

  it("a resolved scenario with no probability ever recorded is listed but excluded from the mean", () => {
    const resolved = [
      { key: "a", name: "Scenario A", probability: 0.8, resolution: "occurred" }, // 0.04
      { key: "b", name: "Scenario B", probability: null, resolution: "did_not_occur" }, // unscoreable
    ];
    const result = computeCalibration(resolved);
    expect(result.n).toBe(1); // only "a" counts toward the mean
    expect(result.meanBrier).toBeCloseTo(0.04, 9);
    expect(result.rows.length).toBe(2); // but both are still listed in the breakdown
    expect(result.rows.find((r) => r.key === "b").brier).toBeNull();
  });

  it("returns null meanBrier/n=0 when there are no resolved scenarios at all", () => {
    const result = computeCalibration([]);
    expect(result.meanBrier).toBeNull();
    expect(result.n).toBe(0);
    expect(result.rows).toEqual([]);
  });
});
