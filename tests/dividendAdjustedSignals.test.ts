// 2026-12-21: VTIP's vol_regime rule tripped (ratio 2.41 > 2.0) on two
// dividend artifacts, not volatility -- a stale-basis seam in
// asset_price_history (9/25) and an unadjusted ex-date gap (12/17).
import { describe, it, expect } from "vitest";
import {
  dailyReturnsSkippingExDates, stdev, stdevFinite, volRegimeLatest,
} from "../supabase/functions/_shared/resizeRules.ts";
import { basisDrifted, parseYahooChart } from "../supabase/functions/_shared/yahooDaily.ts";

function calmSeries(n: number, start = 48.5): { dates: string[]; closes: number[] } {
  const dates: string[] = [];
  const closes: number[] = [];
  const d0 = Date.UTC(2025, 0, 1);
  let c = start;
  for (let i = 0; i < n; i++) {
    dates.push(new Date(d0 + i * 86400000).toISOString().slice(0, 10));
    c *= 1 + (i % 2 === 0 ? 0.001 : -0.0009);
    closes.push(c);
  }
  return { dates, closes };
}

// Shift every close from index i onward by a one-off gap (an ex-date drop).
function applyGap(closes: number[], i: number, gap: number) {
  for (let k = i; k < closes.length; k++) closes[k] *= 1 + gap;
}

describe("dailyReturnsSkippingExDates", () => {
  it("NaNs the return on a known ex-date and nowhere else", () => {
    const dates = ["2026-12-15", "2026-12-16", "2026-12-17", "2026-12-18"];
    const closes = [48.7, 48.71, 47.93, 47.99];
    const r = dailyReturnsSkippingExDates(dates, closes, new Set(["2026-12-17"]));
    expect(Number.isNaN(r[0])).toBe(true);
    expect(r[1]).toBeCloseTo(48.71 / 48.7 - 1, 10);
    expect(Number.isNaN(r[2])).toBe(true);
    expect(r[3]).toBeCloseTo(47.99 / 47.93 - 1, 10);
  });
});

describe("stdevFinite", () => {
  it("matches stdev when there are no NaNs", () => {
    const a = [0.001, -0.002, 0.0015, 0.0003];
    expect(stdevFinite(a)).toBe(stdev(a));
  });
  it("ignores NaNs", () => {
    expect(stdevFinite([0.001, NaN, -0.001])).toBe(stdev([0.001, -0.001]));
  });
});

describe("volRegimeLatest with ex-date skipping", () => {
  const params = { V: 60, trigger: 2, restore: 1.1, warmup: 250 };

  it("a one-day distribution-sized gap trips the rule when the ex-date is unknown", () => {
    const { dates, closes } = calmSeries(400);
    applyGap(closes, 390, -0.016); // VTIP-sized -1.6% ex-date drop
    const r = dailyReturnsSkippingExDates(dates, closes, new Set());
    expect(volRegimeLatest(r, params.V, params.trigger, params.restore, params.warmup).reduced).toBe(true);
  });

  it("the same gap is ignored once its date is a known ex-date", () => {
    const { dates, closes } = calmSeries(400);
    applyGap(closes, 390, -0.016);
    const r = dailyReturnsSkippingExDates(dates, closes, new Set([dates[390]]));
    const st = volRegimeLatest(r, params.V, params.trigger, params.restore, params.warmup);
    expect(st.reduced).toBe(false);
    expect(st.indicatorValue!).toBeLessThan(1.5);
  });

  it("still fires on genuine sustained volatility around an ex-date", () => {
    const { dates, closes } = calmSeries(400);
    for (let i = 360; i < 400; i++) closes[i] = closes[i - 1] * (1 + (i % 2 === 0 ? 0.01 : -0.01));
    const r = dailyReturnsSkippingExDates(dates, closes, new Set([dates[380]]));
    expect(volRegimeLatest(r, params.V, params.trigger, params.restore, params.warmup).reduced).toBe(true);
  });
});

describe("basisDrifted", () => {
  it("flags a rebased adjclose (VTIP 9/25-9/30 after the 10/01 ex-date)", () => {
    const stored = new Map([["2026-09-29", 49.19], ["2026-09-30", 49.22]]);
    const fresh = [
      { date: "2026-09-29", close: 48.2576 }, { date: "2026-09-30", close: 48.287 },
      { date: "2026-10-01", close: 48.41 },
    ];
    expect(basisDrifted(fresh, stored)).toBe(true);
  });
  it("ignores 4dp rounding noise and dates not stored yet", () => {
    const stored = new Map([["2026-12-16", 48.71]]);
    const fresh = [{ date: "2026-12-16", close: 48.7101 }, { date: "2026-12-17", close: 47.93 }];
    expect(basisDrifted(fresh, stored)).toBe(false);
  });
});

describe("parseYahooChart", () => {
  it("reads adjclose rows and dividend events", () => {
    const json = {
      chart: {
        result: [{
          timestamp: [1790861400, 1790947800],
          events: { dividends: { "1790861400": { amount: 0.933, date: 1790861400 } } },
          indicators: {
            quote: [{ close: [48.41, 48.38] }],
            adjclose: [{ adjclose: [48.41, 48.38] }],
          },
        }],
      },
    };
    const out = parseYahooChart("VTIP", json);
    expect(out.error).toBeUndefined();
    expect(out.rows.map((r) => r.close)).toEqual([48.41, 48.38]);
    expect(out.dividends).toEqual([
      { symbol: "VTIP", ex_date: new Date(1790861400 * 1000).toISOString().slice(0, 10), amount: 0.933, source: "yahoo_finance" },
    ]);
  });
});
