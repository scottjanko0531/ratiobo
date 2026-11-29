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

// Regime base rate -- NOT computed by this module (Scott's review,
// 2026-11-29). An earlier version lived here, comparing adjacent entries'
// actualKey by ARRAY POSITION in whatever window array was passed in --
// that broke silently whenever a row was filtered out for an unrelated
// reason (e.g. the earliest few quarters before any regime was ever
// confirmed), making two actually-6-months-apart quarters look adjacent
// and corrupting exactly one comparison per such gap. The regime page's
// "Regime (No-change)" forecast IS already the persistence forecast by
// construction (forecastKey = the issuing quarter's own classification,
// carried flat forward, no momentum) -- so its hit rate and its base rate
// are the SAME QUESTION asked once, not two independently-computed numbers
// that happen to agree. See app/macro/grid/page.jsx's summarizeHitWindows
// for the fix: baseRatePct is now derived directly from hitRatePct, making
// skill exactly 0 by construction, not approximately 0 by coincidence.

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

// Average-rank transform (ties share the mean rank) -- same method the
// near-term inflation signal validation spec's own Python analysis uses
// (scripts/nearterm-infl-validation-phase0.py's rank_transform), ported to
// JS so this page's Scorecard (item 3/4) can compute IC client-side from
// the SAME raw panels it already fetches, without a second backend call.
function rankTransform(values) {
  const n = values.length;
  const order = values.map((_, i) => i).sort((a, b) => values[a] - values[b]);
  const ranks = new Array(n);
  let i = 0;
  while (i < n) {
    let j = i;
    while (j + 1 < n && values[order[j + 1]] === values[order[i]]) j++;
    const avgRank = (i + 1 + j + 1) / 2;
    for (let k = i; k <= j; k++) ranks[order[k]] = avgRank;
    i = j + 1;
  }
  return ranks;
}

function pearson(x, y) {
  const n = x.length;
  const xbar = mean(x), ybar = mean(y);
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) {
    sxy += (x[i] - xbar) * (y[i] - ybar);
    sxx += (x[i] - xbar) ** 2;
    syy += (y[i] - ybar) ** 2;
  }
  if (sxx === 0 || syy === 0) return null;
  return sxy / Math.sqrt(sxx * syy);
}

// Spearman rank correlation (IC) between a continuous composite score and
// the realized delta, with a Newey-West HAC-corrected t-statistic on the
// slope of a simple OLS regression of rank(delta) on rank(score) -- Bartlett
// kernel, standard practice for testing a rank-IC's significance under
// autocorrelated (overlapping-window) data. Exact port of the same
// validated formula in scripts/nearterm-infl-validation-phase0.py
// (sanity-checked there against synthetic cases: perfect monotonic data
// gives rho=+-1 exactly; an AR(1)-autocorrelated-noise case gives a HAC
// t-stat correctly SMALLER in magnitude than the naive OLS t-stat).
// `rows` must have `score` and `delta`; maxLag = horizon - 1.
export function spearmanIC(rows, maxLag) {
  const sample = rows.filter((r) => r.score != null && r.delta != null);
  const n = sample.length;
  if (n < 5) return { n, rho: null, t: null };
  const scores = sample.map((r) => r.score);
  const deltas = sample.map((r) => r.delta);
  const rs = rankTransform(scores), rd = rankTransform(deltas);
  const rho = pearson(rs, rd);
  const xbar = mean(rs), ybar = mean(rd);
  const xdm = rs.map((x) => x - xbar), ydm = rd.map((y) => y - ybar);
  const sxx = xdm.reduce((a, x) => a + x * x, 0);
  if (sxx === 0) return { n, rho, t: null };
  const sxy = xdm.reduce((a, x, i) => a + x * ydm[i], 0);
  const bHat = sxy / sxx;
  const aHat = ybar - bHat * xbar;
  const resid = rd.map((y, i) => y - (aHat + bHat * rs[i]));
  const u = xdm.map((x, i) => x * resid[i]);
  let meat = mean(u.map((ui) => ui * ui));
  for (let k = 1; k <= maxLag; k++) {
    const w = 1 - k / (maxLag + 1);
    let gammaK = 0;
    for (let t = k; t < n; t++) gammaK += u[t] * u[t - k];
    gammaK /= n;
    meat += 2 * w * gammaK;
  }
  const varB = (n * meat) / (sxx * sxx);
  if (varB <= 0) return { n, rho, t: null };
  const se = Math.sqrt(varB);
  return { n, rho: Math.round(rho * 10000) / 10000, t: Math.round((bHat / se) * 1000) / 1000 };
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

// Prior Qtr / YTD / Last 4 Qtr / All Time bucketing -- anchored on the
// latest COMPLETED (resolved) period rather than today's calendar date.
// Moved here from app/macro/grid/page.jsx (Scott's 2026-11-29 review) so
// the regime skill-must-be-zero identity below has a real, importable test.
export function bucketIntoWindows(scored) {
  if (!scored.length) return null;
  const latestDate = scored.reduce((max, x) => (x.date > max ? x.date : max), scored[0].date);
  const anchor = new Date(latestDate + "T00:00:00Z");
  const qStartMonth = Math.floor(anchor.getUTCMonth() / 3) * 3;
  const currQStart = new Date(Date.UTC(anchor.getUTCFullYear(), qStartMonth, 1)).toISOString().slice(0, 10);
  const priorQStart = new Date(Date.UTC(anchor.getUTCFullYear(), qStartMonth - 3, 1)).toISOString().slice(0, 10);
  const yearStart = `${anchor.getUTCFullYear()}-01-01`;
  const last4QStart = new Date(Date.UTC(anchor.getUTCFullYear(), qStartMonth - 12, 1)).toISOString().slice(0, 10);
  return {
    "Prior Qtr": scored.filter((x) => x.date >= priorQStart && x.date < currQStart),
    "YTD": scored.filter((x) => x.date >= yearStart),
    "Last 4 Qtr": scored.filter((x) => x.date >= last4QStart && x.date < currQStart),
    "All Time": scored,
  };
}

// state -> a sign for R2's direction-only scoring. "persistence" has no
// directional call (R1's dead-band design never claims a direction there),
// so it's excluded from R2 the same way a null/no-call row is.
export function callSignOf(state) {
  return state === "accelerating" ? 1 : state === "decelerating" ? -1 : 0;
}

// GDP/CPI value-series windows: MAE (primary, item 4), MAPE (tooltip only),
// dead-band hit rate + its base rate + skill (item 3), and R2 direction-only
// scoring + its own base rate + skill (item 3). `minGap` is the series'
// own dead-band constant (GROWTH_MIN_GAP or CPI_MIN_GAP). `scored` rows are
// shaped like buildSeriesReconstruction's output: {date, actual,
// forecastValue, state, hit, valueAcc, forward}.
export function summarizeValueWindows(scored, minGap) {
  const windows = bucketIntoWindows(scored);
  if (!windows) return false;
  const summarize = (arr) => {
    if (arr.length === 0) return { n: 0 };
    const hits = arr.filter((x) => x.hit === true).length;
    const hitRatePct = Math.round((hits / arr.length) * 1000) / 10;
    // arr's own rows carry valueAcc (|delta|), not a signed delta -- compute
    // it once here and reuse for both the base-rate test and R2's sign
    // match (an earlier version passed `arr` straight into baseRateDeadBand,
    // which expects a `.delta` field; arr doesn't have one, so it silently
    // always read as 0% base rate -- caught in browser-testing).
    const withSign = arr.map((x) => ({ callSign: callSignOf(x.state), delta: x.actual - x.forecastValue }));
    const baseRatePct = baseRateDeadBand(withSign, minGap);
    return {
      n: arr.length,
      mae: maeOf(arr.map((x) => x.valueAcc)),
      mape: mapeOf(arr),
      hitRatePct, hitRateCI: wilsonCI(hits, arr.length),
      baseRatePct, skill: skillOf(hitRatePct, baseRatePct),
      r2: r2Score(withSign),
      insufficient: isInsufficientSample(arr.length),
    };
  };
  return Object.fromEntries(Object.entries(windows).map(([label, arr]) => [label, summarize(arr)]));
}

// Regime windows: hit rate (quadrant match) + its own base rate + skill.
// No R2 here -- R2's sign-match definition doesn't apply to a 4-way
// categorical regime call. `scored` rows are shaped like regimeRecon's
// output: {date, forecastKey, actualKey, hit, forward}.
//
// Base rate = skill-is-zero FIX (Scott's review, 2026-11-29): this card's
// forecast ("Regime (No-change)", per the item-2 relabeling) IS already the
// persistence forecast -- forecastKey is constructed as "the regime
// classification at the issuing quarter, carried flat forward," nothing
// else. So "does the actual regime 3 months later equal the forecast" and
// "does the actual regime 3 months later equal what it was 3 months
// before" are the EXACT SAME QUESTION, not two independently-computed ones
// that happen to usually agree. The previous version computed the base
// rate separately (comparing adjacent entries' actualKey by ARRAY POSITION
// in the windowed/filtered array -- see the removed baseRateRegimeUnchanged
// above), which silently broke whenever a row got filtered out of that
// array for an unrelated reason (e.g. the handful of earliest quarters
// before any regime was ever confirmed, where quarterRegime legitimately
// returns null) -- two rows that were 6 months apart in real time became
// "adjacent" once the row between them dropped out, corrupting exactly one
// comparison per such gap. Hence the persistent small nonzero skill.
// Deriving base rate directly from hit rate removes the possibility of the
// two ever drifting apart: skill is now 0 by construction, tested below.
export function summarizeHitWindows(scored) {
  const windows = bucketIntoWindows(scored);
  if (!windows) return false;
  return Object.fromEntries(Object.entries(windows).map(([label, arr]) => {
    if (arr.length === 0) return [label, { n: 0 }];
    const hits = arr.filter((r) => r.hit === true).length;
    const hitRatePct = Math.round((hits / arr.length) * 1000) / 10;
    const baseRatePct = hitRatePct; // identical by construction -- see header comment
    return [label, {
      n: arr.length, hitRatePct, hitRateCI: wilsonCI(hits, arr.length),
      baseRatePct, skill: skillOf(hitRatePct, baseRatePct),
      insufficient: isInsufficientSample(arr.length),
    }];
  }));
}
