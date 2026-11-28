import { describe, it, expect } from "vitest";
import {
  wilsonCI, maeOf, mapeOf, baseRateDeadBand, baseRateRegimeUnchanged, skillOf, r2Score, isInsufficientSample, scoreCallBasedSeries, R2_MOVE_FLOOR, MIN_SAMPLE_N,
} from "../lib/gridScoring.js";

describe("baseRateDeadBand", () => {
  it("matches exactly when you control how often 'unchanged' happens", () => {
    // 10 rows, minGap=1.0: exactly 4 have |delta|<=1.0 ("in band" / would-be
    // persistence hit), 6 clearly outside it.
    const rows = [
      { delta: 0.0 }, { delta: 0.5 }, { delta: -0.9 }, { delta: 1.0 }, // in band (<=1.0)
      { delta: 1.1 }, { delta: -1.5 }, { delta: 2.0 }, { delta: -3.0 }, { delta: 5.0 }, { delta: -5.0 }, // out of band
    ];
    expect(baseRateDeadBand(rows, 1.0)).toBe(40.0); // 4/10
  });

  it("returns null for an empty sample", () => {
    expect(baseRateDeadBand([], 1.0)).toBeNull();
  });

  it("returns 100% when every row is inside the band", () => {
    const rows = [{ delta: 0 }, { delta: 0.2 }, { delta: -0.3 }];
    expect(baseRateDeadBand(rows, 1.0)).toBe(100);
  });

  it("returns 0% when every row is outside the band", () => {
    const rows = [{ delta: 2 }, { delta: -3 }, { delta: 5 }];
    expect(baseRateDeadBand(rows, 1.0)).toBe(0);
  });
});

describe("baseRateRegimeUnchanged", () => {
  it("matches exactly when you control the transition sequence", () => {
    // 8 resolved quarters -> 7 adjacent pairs; exactly 5 of 7 are "unchanged".
    const keys = ["rg_ri", "rg_ri", "rg_ri", "fg_ri", "fg_ri", "fg_ri", "fg_ri", "rg_fi"];
    // 7 adjacent pairs: (ri,ri) same, (ri,ri) same, (ri,fi) different,
    // (fi,fi) same, (fi,fi) same, (fi,fi) same, (fi,fi') different -- 5 of 7 same.
    expect(baseRateRegimeUnchanged(keys)).toBeCloseTo((5 / 7) * 100, 1);
  });

  it("a sequence that never changes has a 100% base rate", () => {
    expect(baseRateRegimeUnchanged(["a", "a", "a", "a"])).toBe(100);
  });

  it("a sequence that always alternates has a 0% base rate", () => {
    expect(baseRateRegimeUnchanged(["a", "b", "a", "b", "a"])).toBe(0);
  });

  it("nulls are dropped before pairing (not treated as their own state)", () => {
    expect(baseRateRegimeUnchanged(["a", null, "a", "a"])).toBe(100); // resolved: a,a,a -> 2/2 unchanged
  });

  it("fewer than 2 resolved quarters -> null, not a divide-by-zero", () => {
    expect(baseRateRegimeUnchanged(["a"])).toBeNull();
    expect(baseRateRegimeUnchanged([])).toBeNull();
  });
});

describe("skillOf", () => {
  it("a known hit-rate/base-rate pair gives the exact skill value", () => {
    expect(skillOf(64.5, 51.2)).toBeCloseTo(13.3, 5);
    expect(skillOf(50, 50)).toBe(0);
    expect(skillOf(30, 73.1)).toBeCloseTo(-43.1, 5);
  });

  it("null input propagates null, not NaN", () => {
    expect(skillOf(null, 50)).toBeNull();
    expect(skillOf(50, null)).toBeNull();
  });
});

describe("r2Score", () => {
  it("hand-computed: 10 rows, 2 below the move floor excluded, exact hit count", () => {
    const rows = [
      { callSign: 1, delta: 0.5 },   // |d|>0.10, up call, actual up -> hit
      { callSign: 1, delta: -0.3 },  // up call, actual down -> miss
      { callSign: -1, delta: -0.4 }, // down call, actual down -> hit
      { callSign: -1, delta: 0.2 },  // down call, actual up -> miss
      { callSign: 1, delta: 1.0 },   // hit
      { callSign: -1, delta: -2.0 }, // hit
      { callSign: 1, delta: 0.05 },  // below floor -> excluded
      { callSign: -1, delta: -0.08 }, // below floor -> excluded
      { callSign: 0, delta: 3.0 },   // no call (persistence) -> excluded
      { callSign: null, delta: -3.0 }, // no call -> excluded
    ];
    const r = r2Score(rows);
    expect(r.n).toBe(6); // 10 - 2 (below floor) - 2 (no call)
    expect(r.hitRatePct).toBeCloseTo((4 / 6) * 100, 1); // 4 hits of 6 (rounded to 1dp)
    expect(r.baseRatePct).toBeCloseTo((3 / 6) * 100, 1); // 3 of 6 are up-moves
    expect(r.skill).toBeCloseTo(r.hitRatePct - r.baseRatePct, 1);
  });

  it("empty/all-excluded sample returns nulls, not a crash", () => {
    const r = r2Score([{ callSign: 0, delta: 5 }]);
    expect(r.n).toBe(0);
    expect(r.hitRatePct).toBeNull();
  });

  it("respects a custom move floor", () => {
    const rows = [{ callSign: 1, delta: 0.15 }, { callSign: -1, delta: -0.15 }];
    expect(r2Score(rows, 0.10).n).toBe(2);
    expect(r2Score(rows, 0.20).n).toBe(0);
  });
});

describe("maeOf / mapeOf", () => {
  it("MAE is the plain mean of absolute errors, stable near zero", () => {
    expect(maeOf([0.5, 1.5, 2.0])).toBeCloseTo((0.5 + 1.5 + 2.0) / 3, 1); // rounded to 2dp internally
  });

  it("MAPE blows up near a near-zero actual -- exactly why MAE is primary now", () => {
    const rows = [
      { actual: 0.01, valueAcc: 2.0 }, // near-zero actual, same-size error as below -> huge % error
      { actual: 5.0, valueAcc: 2.0 },
    ];
    const pct = mapeOf(rows, 0.1); // nearZeroFloor=0.1 excludes the first row's contribution (treated as 0)
    // Only the second row contributes: 2.0/5.0*100 = 40%, averaged with the
    // floored-to-0 first row -> 20%, not blown up by the near-zero actual.
    expect(pct).toBeCloseTo(20, 5);
  });
});

describe("isInsufficientSample / MIN_SAMPLE_N", () => {
  it("flags n below the threshold, not at or above it", () => {
    expect(isInsufficientSample(MIN_SAMPLE_N - 1)).toBe(true);
    expect(isInsufficientSample(MIN_SAMPLE_N)).toBe(false);
    expect(isInsufficientSample(0)).toBe(true);
    expect(isInsufficientSample(null)).toBe(false); // no sample at all is a different UI state (handled upstream), not "insufficient"
  });
});

describe("scoreCallBasedSeries (Scorecard rows: {call, delta, hit})", () => {
  it("hand-computed: 6 resolved rows, known hit/base-rate/skill", () => {
    const rows = [
      { call: "up", delta: 1.5, hit: true },    // |d|>1.0 band -> out of band; call up, hit
      { call: "down", delta: -0.5, hit: false }, // |d|<=1.0 -> in band; call down vs non-flat-band miss
      { call: "up", delta: -1.2, hit: false },   // out of band; call up, actual down -> miss
      { call: null, delta: 0.3, hit: null },     // no call (persistence) -- excluded from R1 n
      { call: "down", delta: -2.0, hit: true },  // out of band; call down, hit
      { call: "up", delta: 0.2, hit: false },    // in band (<=1.0) -> call up but band says flat -> miss under R1
    ];
    const r = scoreCallBasedSeries(rows, 1.0);
    // R1 sample excludes the null-call row -> n=5, hits = true count = 2
    expect(r.n).toBe(5);
    expect(r.hitRatePct).toBeCloseTo((2 / 5) * 100, 1);
    // base rate: rows with |delta|<=1.0 among ALL 6 resolved rows: delta=-0.5,0.3,0.2 -> 3/6 = 50%
    expect(r.baseRatePct).toBeCloseTo(50, 1);
    expect(r.skill).toBeCloseTo(r.hitRatePct - 50, 1);
  });

  it("empty input returns nulls, not a crash", () => {
    const r = scoreCallBasedSeries([], 1.0);
    expect(r.n).toBe(0);
    expect(r.hitRatePct).toBeNull();
  });
});

describe("wilsonCI", () => {
  it("a well-known case: 51 hits of 227 matches the already-reported 22.5% / [17.5, 28.3]", () => {
    const ci = wilsonCI(51, 227);
    expect(ci.low).toBeCloseTo(17.5, 0);
    expect(ci.high).toBeCloseTo(28.3, 0);
  });
});
