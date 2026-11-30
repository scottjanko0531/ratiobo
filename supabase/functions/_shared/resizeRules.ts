// Regime Portfolio Backtest spec, Item 3 (Scott, 2026-11-29): the real
// resize-rule evaluators (trend_ma / vol_regime), shared so a bug fixed once
// can never silently exist in only some of this repo's backtest tools.
//
// Bug fixed here: `volRuleStates` in BOTH all-weather-alpha-backtest and
// kiss-portfolio-backtest declared `sumVol`/`countVol` but never
// incremented them anywhere in the loop -- confirmed by reading both files
// directly, no `sumVol += v; countVol++;` line existed in either. `countVol`
// therefore never reached `warmup`, so the vol_regime rule (GLD/TLT/VTIP in
// all-weather-alpha-backtest; GLDM in kiss-portfolio-backtest) never fired
// as "reduced" anywhere in either tool's reported backtest history --
// found and diagnosed in the regime-portfolio-backtest spec's Phase 1
// (verified by temporarily removing the accumulation and reproducing
// all-weather-alpha-backtest's exact published numbers). Fixed at the
// source, here, once -- all three consumers (all-weather-alpha-backtest,
// kiss-portfolio-backtest, regime-portfolio-backtest) now import this same
// module instead of each carrying their own copy.
//
// trendRuleStates has no equivalent bug (it was always correct in all three
// files) -- included here anyway so there is exactly ONE shared copy of
// both resize-rule evaluators, not one shared + two still-duplicated.

export function sma(prices: number[], t: number, N: number): number | null {
  if (t - N + 1 < 0) return null;
  let s = 0;
  for (let i = t - N + 1; i <= t; i++) s += prices[i];
  return s / N;
}

export function stdev(arr: number[]): number {
  const n = arr.length;
  if (n < 2) return NaN;
  const mean = arr.reduce((a, b) => a + b, 0) / n;
  const variance = arr.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1);
  return Math.sqrt(variance);
}

export function trendRuleStates(closes: number[], N: number): boolean[] {
  const n = closes.length;
  const states = new Array(n).fill(false);
  for (let t = 0; t < n; t++) {
    const ma = sma(closes, t, N);
    if (ma == null) continue;
    states[t] = closes[t] < ma;
  }
  return states;
}

// FIXED: accumulates sumVol/countVol every time a real rolling-vol reading
// exists (even before `warmup` is reached, exactly like the live production
// rule, compute-asset-resize-signals' volRegimeLatest) -- this is the one
// real difference from the two buggy originals.
export function volRuleStates(dailyReturns: number[], V: number, triggerMult: number, restoreMult: number, warmup: number): boolean[] {
  const n = dailyReturns.length;
  const states = new Array(n).fill(false);
  const rollingVol: (number | null)[] = new Array(n).fill(null);
  for (let t = V; t < n; t++) rollingVol[t] = stdev(dailyReturns.slice(t - V + 1, t + 1));
  let reduced = false;
  let sumVol = 0, countVol = 0;
  for (let t = 0; t < n; t++) {
    const v = rollingVol[t];
    if (v == null) continue;
    if (countVol >= warmup) {
      const baseline = sumVol / countVol;
      if (!reduced && v > baseline * triggerMult) reduced = true;
      else if (reduced && v < baseline * restoreMult) reduced = false;
    }
    states[t] = reduced;
    sumVol += v; countVol++;
  }
  return states;
}
