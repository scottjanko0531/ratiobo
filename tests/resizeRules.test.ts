// Regime Portfolio Backtest spec, Item 3 (2026-11-29): proves the fixed
// vol_regime rule actually accumulates and can fire, closing the gap that
// let the bug (no sumVol/countVol accumulation, confirmed in both
// all-weather-alpha-backtest and kiss-portfolio-backtest before this fix)
// stay invisible -- neither of those files had any test coverage, like
// every edge function in this repo, so this is the only place this logic
// gets a real assertion now that it's consolidated into _shared/resizeRules.ts.
import { describe, it, expect } from "vitest";
import { stdev, sma, trendRuleStates, volRuleStates } from "../supabase/functions/_shared/resizeRules.ts";

describe("volRuleStates (Item 3 fix: must actually accumulate and fire)", () => {
  it("fires 'reduced' once a real vol spike occurs after warmup -- the exact case the bug made impossible", () => {
    const warmup = 20;
    const V = 5;
    // Calm returns for a while (small, stable daily moves) ...
    const calm = Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? 0.001 : -0.001));
    // ... then a real vol spike (much larger daily swings).
    const spike = Array.from({ length: 10 }, (_, i) => (i % 2 === 0 ? 0.05 : -0.05));
    const dailyReturns = [...calm, ...spike];
    const states = volRuleStates(dailyReturns, V, 2.0, 1.1, warmup);
    // Before the bug fix, countVol never reached warmup (it was never
    // incremented at all), so `reduced` could NEVER become true anywhere --
    // this assertion would have failed against the old, buggy function.
    expect(states.some((s) => s === true)).toBe(true);
    // And specifically, it should flip to reduced somewhere in/after the
    // spike, not before it (no look-ahead).
    const firstReducedIdx = states.findIndex((s) => s === true);
    expect(firstReducedIdx).toBeGreaterThanOrEqual(calm.length - V);
  });

  it("never fires on genuinely flat/calm returns (no false positives from the fix)", () => {
    const flat = new Array(60).fill(0.0005);
    const states = volRuleStates(flat, 10, 2.0, 1.1, 20);
    expect(states.every((s) => s === false)).toBe(true);
  });

  it("respects the restore threshold -- hysteresis band, not just a one-way trigger", () => {
    const warmup = 10, V = 5;
    const calm = new Array(30).fill(0.001);
    const spike = new Array(10).fill(0.05);
    const calmAgain = new Array(20).fill(0.0005); // well below even the restore threshold
    const states = volRuleStates([...calm, ...spike, ...calmAgain], V, 2.0, 1.1, warmup);
    expect(states.some((s) => s === true)).toBe(true);
    expect(states[states.length - 1]).toBe(false); // restored by the end
  });
});

describe("trendRuleStates (no bug here, confirmed correct before and after Item 3)", () => {
  it("flags 'reduced' only once price genuinely falls below its own moving average", () => {
    const N = 5;
    const prices = [10, 10, 10, 10, 10, 9, 8, 7, 11, 12, 13];
    const states = trendRuleStates(prices, N);
    expect(states.slice(0, N - 1).every((s) => s === false)).toBe(true); // no ma yet (t < N-1)
    expect(states[5]).toBe(true); // price=9 < ma(prices[1..5])=9.8
    expect(states[10]).toBe(false); // price=13, well above its own trailing 5-point average by then
  });
});

describe("sma/stdev (shared helpers, sanity)", () => {
  it("sma returns null before enough data points exist", () => {
    expect(sma([1, 2, 3], 1, 5)).toBeNull();
  });
  it("sma computes a real average once enough points exist", () => {
    expect(sma([1, 2, 3, 4, 5], 4, 5)).toBe(3);
  });
  it("stdev of a constant series is 0", () => {
    expect(stdev([5, 5, 5, 5])).toBe(0);
  });
});
