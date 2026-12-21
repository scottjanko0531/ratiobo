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

// ---------------------------------------------------------------------------
// Production vol_regime (compute-asset-resize-signals), 2026-12-21.
//
// Daily simple returns from a close series, with the return ON each known
// ex-dividend date set to NaN (ignored) rather than measured. A distribution
// knocks the raw price down by the payout on its ex-date; if that day's
// close isn't dividend-adjusted yet (Yahoo can lag days behind posting the
// event -- VTIP's 2026-12-17 ex-date, ~$0.72, still had no Yahoo event on
// 12/21) the drop reads as a one-day vol spike that isn't market risk. For
// a fund as calm as VTIP (~0.1% daily moves) a single -1.6% day in a 60-day
// window is enough on its own to double rolling vol and trip triggerMult=2.
// Skipping one day of ~60 costs essentially nothing when the series IS
// properly adjusted, so this is applied unconditionally on known ex-dates.
// Index 0 is always NaN (no prior close), as before.
export function dailyReturnsSkippingExDates(
  dates: string[],
  closes: number[],
  exDates: Set<string>,
): number[] {
  const out: number[] = [NaN];
  for (let i = 1; i < closes.length; i++) {
    out.push(exDates.has(dates[i]) ? NaN : closes[i] / closes[i - 1] - 1);
  }
  return out;
}

// Sample stdev over the finite values only (NaN = skipped day).
export function stdevFinite(arr: number[]): number {
  return stdev(arr.filter((x) => Number.isFinite(x)));
}

// Same walk-forward rule as volRuleStates (and the original
// compute-asset-resize-signals volRegimeLatest it was ported from), returning
// only the final state plus the last vol/baseline ratio for display. The one
// difference: each V-day window's stdev ignores NaN (skipped ex-date) days.
// With no NaNs in the series this is numerically identical to the original.
export function volRegimeLatest(
  dailyReturns: number[],
  V: number,
  triggerMult: number,
  restoreMult: number,
  warmup: number,
): { reduced: boolean; indicatorValue: number | null } {
  const n = dailyReturns.length;
  const rollingVol: (number | null)[] = new Array(n).fill(null);
  for (let t = V; t < n; t++) {
    const v = stdevFinite(dailyReturns.slice(t - V + 1, t + 1));
    rollingVol[t] = Number.isFinite(v) ? v : null;
  }
  let reduced = false;
  let sumVol = 0, countVol = 0;
  let lastRatio: number | null = null;
  for (let t = 0; t < n; t++) {
    const v = rollingVol[t];
    if (v == null) continue;
    if (countVol >= warmup) {
      const baseline = sumVol / countVol;
      lastRatio = baseline > 0 ? v / baseline : null;
      if (!reduced && v > baseline * triggerMult) reduced = true;
      else if (reduced && v < baseline * restoreMult) reduced = false;
    }
    sumVol += v; countVol++;
  }
  return { reduced, indicatorValue: lastRatio != null ? Math.round(lastRatio * 1000) / 1000 : null };
}
