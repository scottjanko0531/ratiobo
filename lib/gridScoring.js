// /macro/grid scoring methodology (Scott's task, 2026-11-28). Pure, no I/O,
// so every rule here is directly unit-testable on synthetic data. Reuses
// the exact R2 definition from docs/specs/nearterm-inflation-signal-
// validation.md (sign match between call and actual, scored only where
// |actual delta| > the move floor) rather than inventing a new one.

export const R2_MOVE_FLOOR = 0.10; // pp, same constant the validation spec uses
export const MIN_SAMPLE_N = 8; // below this, a window is "insufficient sample"

// Wilson score interval, same formula used throughout the near-term
// inflation signal validation spec's own backtest tooling.
export function wilsonCI(hits, n) {
  if (!n) return null;
  const z = 1.96;
  const phat = hits / n;
  const denom = 1 + (z * z) / n;
  const center = phat + (z * z) / (2 * n);
  const margin = z * Math.sqrt((phat * (1 - phat)) / n + (z * z) / (4 * n * n));
  const r1 = (x) => Math.round(x * 1000) / 10;
  return { low: r1((center - margin) / denom), high: r1((center + margin) / denom) };
}

export function mean(values) {
  if (!values.length) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

// Mean Absolute Error, in the series' own units (percentage points here) --
// the primary "value accuracy" metric now (item 4). Stable at any actual
// value, including near zero, unlike MAPE.
export function maeOf(absErrors) {
  const v = mean(absErrors);
  return v == null ? null : Math.round(v * 100) / 100;
}

// Mean Absolute Percentage Error -- kept ONLY for the tooltip (item 4).
// Unstable near zero: dividing by a near-zero actual blows up the
// percentage error, which is exactly why MAE is the primary display now,
// not this. nearZeroFloor matches NEAR_ZERO_ACTUAL's existing convention
// (treat a near-zero actual's own error contribution as 0 rather than a
// division blow-up -- same floor already used for the old "100-MAPE" calc).
export function mapeOf(rows, nearZeroFloor = 0.1) {
  if (!rows.length) return null;
  const pctErrs = rows.map((x) => (Math.abs(x.actual) < nearZeroFloor ? 0 : (x.valueAcc / Math.abs(x.actual)) * 100));
  return Math.round((mean(pctErrs)) * 10) / 10;
}

// Base rate for a dead-band-scored series (CPI/GDP direction hit rate,
// item 3): the % of outcomes that fell INSIDE the dead band -- i.e. the
// rate at which a persistence/no-change call hits automatically under the
// existing rule, regardless of what the actual call that period was.
export function baseRateDeadBand(rows, minGap) {
  if (!rows.length) return null;
  const inBand = rows.filter((r) => Math.abs(r.delta) <= minGap).length;
  return Math.round((inBand / rows.length) * 1000) / 10;
}

// Base rate for the regime hit rate (item 3): % of (prior, current)
// resolved-quarter pairs where the regime's ACTUAL classification didn't
// change -- what a "nothing changes" caller gets right automatically.
// `actualKeys` must already be in chronological order.
export function baseRateRegimeUnchanged(actualKeys) {
  const resolved = actualKeys.filter((k) => k != null);
  if (resolved.length < 2) return null;
  let unchanged = 0;
  for (let i = 1; i < resolved.length; i++) if (resolved[i] === resolved[i - 1]) unchanged++;
  return Math.round((unchanged / (resolved.length - 1)) * 1000) / 10;
}

export function skillOf(hitRatePct, baseRatePct) {
  if (hitRatePct == null || baseRatePct == null) return null;
  return Math.round((hitRatePct - baseRatePct) * 10) / 10;
}

// R2 (direction-only), exact definition from the near-term inflation
// signal validation spec: hit when sign(call) matches sign(delta), scored
// only on rows where |delta| exceeds the move floor. `rows` must each have
// a `callSign` (1 | -1 | 0 | null -- 0/null both mean "no directional
// call," e.g. a persistence/dead-band read, and are excluded) and `delta`.
export function r2Score(rows, floor = R2_MOVE_FLOOR) {
  const eligible = rows.filter((r) => r.callSign != null && r.callSign !== 0 && Math.abs(r.delta) > floor);
  if (!eligible.length) return { n: 0, hitRatePct: null, hitRateCI: null, baseRatePct: null, skill: null };
  const hits = eligible.filter((r) => Math.sign(r.delta) === r.callSign).length;
  const hitRatePct = Math.round((hits / eligible.length) * 1000) / 10;
  const upMoves = eligible.filter((r) => r.delta > 0).length;
  const baseRatePct = Math.round((upMoves / eligible.length) * 1000) / 10;
  return {
    n: eligible.length,
    hitRatePct,
    hitRateCI: wilsonCI(hits, eligible.length),
    baseRatePct,
    skill: skillOf(hitRatePct, baseRatePct),
  };
}

export function isInsufficientSample(n) {
  return n != null && n < MIN_SAMPLE_N;
}

// Generic scorer for a {call: "up"|"down"|null, delta, hit} shaped row
// array -- the exact shape nearterm-signal-backtest / mediumterm-signal-
// backtest's own raw panels already use (item 7, Scorecard section). Scored
// against the SAME persistence-style dead-band rule and R2 used everywhere
// else on this page, reusing those rows' own already-computed `hit` field
// rather than re-deriving it.
export function scoreCallBasedSeries(rows, minGap) {
  const resolved = rows.filter((r) => r.delta != null);
  const r1Sample = resolved.filter((r) => r.call != null && r.hit != null);
  const hits = r1Sample.filter((r) => r.hit === true).length;
  const hitRatePct = r1Sample.length ? Math.round((hits / r1Sample.length) * 1000) / 10 : null;
  const baseRatePct = baseRateDeadBand(resolved, minGap);
  const withSign = rows.map((r) => ({ callSign: r.call === "up" ? 1 : r.call === "down" ? -1 : 0, delta: r.delta }));
  return {
    n: r1Sample.length,
    mae: maeOf(resolved.map((r) => Math.abs(r.delta))),
    hitRatePct, hitRateCI: r1Sample.length ? wilsonCI(hits, r1Sample.length) : null,
    baseRatePct, skill: skillOf(hitRatePct, baseRatePct),
    r2: r2Score(withSign),
    insufficient: isInsufficientSample(r1Sample.length),
  };
}
