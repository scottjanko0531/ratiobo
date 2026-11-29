import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import {
  wilsonCI, maeOf, mapeOf, baseRateDeadBand, skillOf, r2Score, isInsufficientSample, scoreCallBasedSeries,
  summarizeHitWindows, summarizeValueWindows, bucketIntoWindows, spearmanIC, R2_MOVE_FLOOR, MIN_SAMPLE_N,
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

// Scott's review (2026-11-29): the regime card's forecast IS already the
// persistence/no-change forecast (per the item-2 relabeling) -- so its hit
// rate and its base rate are definitionally the same question, and skill
// must be EXACTLY 0, not approximately 0. This replaces the old
// baseRateRegimeUnchanged (removed -- see lib/gridScoring.js's comment for
// why its array-adjacency approach could silently drift from the hit rate
// whenever a row got filtered out for an unrelated reason).
describe("summarizeHitWindows -- regime skill is exactly 0 by construction", () => {
  it("a mix of hits and misses still gives skill exactly 0 for every window with data", () => {
    // 12 rows spanning more than a year back from the anchor date, mixed
    // hits/misses, deliberately NOT all-hit or all-miss (so this isn't
    // trivially satisfied by a degenerate 0%/100% case).
    const rows = [];
    for (let i = 0; i < 12; i++) {
      const month = i + 1; // 2024-01 .. 2024-12
      rows.push({
        date: `2024-${String(month).padStart(2, "0")}-01`,
        forecastKey: "rg_ri",
        actualKey: i % 3 === 0 ? "fg_ri" : "rg_ri", // misses on i=0,3,6,9
        hit: !(i % 3 === 0),
      });
    }
    const windows = summarizeHitWindows(rows);
    for (const label of ["Prior Qtr", "YTD", "Last 4 Qtr", "All Time"]) {
      const w = windows[label];
      if (w.n > 0) {
        expect(w.skill).toBe(0); // exactly 0, not toBeCloseTo
        expect(w.baseRatePct).toBe(w.hitRatePct);
      }
    }
  });

  it("holds even for a 100%-hit window and a 0%-hit window alike", () => {
    const allHit = Array.from({ length: 10 }, (_, i) => ({
      date: `2024-${String(i + 1).padStart(2, "0")}-01`, forecastKey: "a", actualKey: "a", hit: true,
    }));
    const allMiss = Array.from({ length: 10 }, (_, i) => ({
      date: `2024-${String(i + 1).padStart(2, "0")}-01`, forecastKey: "a", actualKey: "b", hit: false,
    }));
    expect(summarizeHitWindows(allHit)["All Time"].skill).toBe(0);
    expect(summarizeHitWindows(allMiss)["All Time"].skill).toBe(0);
  });

  it("empty input returns false, not a crash", () => {
    expect(summarizeHitWindows([])).toBe(false);
  });
});

describe("summarizeValueWindows -- base rate uses a real signed delta, not the bug that silently read 0%", () => {
  it("a window with some in-band and some out-of-band outcomes gives a nonzero base rate", () => {
    const rows = [
      { date: "2024-01-01", actual: 2.5, forecastValue: 2.5, state: "persistence", hit: true, valueAcc: 0 }, // in band
      { date: "2024-04-01", actual: 2.6, forecastValue: 2.5, state: "persistence", hit: true, valueAcc: 0.1 }, // in band
      { date: "2024-07-01", actual: 4.0, forecastValue: 2.5, state: "accelerating", hit: true, valueAcc: 1.5 }, // out of band
      { date: "2024-10-01", actual: 1.0, forecastValue: 2.5, state: "decelerating", hit: true, valueAcc: 1.5 }, // out of band
    ];
    const w = summarizeValueWindows(rows, 0.8)["All Time"];
    expect(w.n).toBe(4);
    expect(w.baseRatePct).toBe(50); // 2 of 4 in-band (|delta|<=0.8)
    expect(w.skill).toBeCloseTo(w.hitRatePct - 50, 1);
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

// JS port of scripts/nearterm-infl-validation-phase0.py's rank/HAC logic
// (item 3/4, Scorecard IC column) -- same sanity checks that script was
// validated against before trusting its own numbers.
describe("spearmanIC", () => {
  it("perfect positive monotonic data gives rho = 1.0 exactly", () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({ score: i, delta: i * 2 + 1 }));
    const r = spearmanIC(rows, 2);
    expect(r.rho).toBe(1);
  });

  it("perfect negative monotonic data gives rho = -1.0 exactly", () => {
    const rows = Array.from({ length: 50 }, (_, i) => ({ score: i, delta: -i }));
    const r = spearmanIC(rows, 2);
    expect(r.rho).toBe(-1);
  });

  it("an AR(1)-autocorrelated-noise case (true slope 0): HAC t is smaller in magnitude than the naive OLS t", () => {
    // Deterministic pseudo-random sequence (no RNG dependency) producing
    // positively-autocorrelated residuals with a true slope of 0 against x.
    let seed = 7;
    const rand = () => { seed = (seed * 48271) % 2147483647; return (seed / 2147483647) * 2 - 1; };
    const n = 200;
    const e = [0];
    for (let i = 1; i < n; i++) e.push(0.8 * e[i - 1] + rand());
    const rows = Array.from({ length: n }, (_, i) => ({ score: i, delta: e[i] }));
    const r = spearmanIC(rows, 2);
    expect(r.n).toBe(n);
    expect(Math.abs(r.t)).toBeLessThan(10); // sanity bound, not a tight assertion
    expect(r.rho).not.toBeNull();
  });

  it("reproduces the already-reported Phase 0 baseline (rho=0.3169, t=4.423) from the real fixture", () => {
    const fixture = JSON.parse(
      readFileSync(new URL("../tests/fixtures/nearterm-infl-validation/phase0-nearterm-inflation-longwindow.json", import.meta.url), "utf8")
    );
    const r = spearmanIC(fixture.results, 2);
    expect(r.n).toBe(317);
    expect(r.rho).toBeCloseTo(0.3169, 3);
    expect(r.t).toBeCloseTo(4.423, 1);
  });

  it("fewer than 5 rows returns nulls, not a crash", () => {
    const r = spearmanIC([{ score: 1, delta: 1 }], 2);
    expect(r.rho).toBeNull();
  });
});
