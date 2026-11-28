// PPI series investigation, Step 3 (docs/specs/growth-inflation-indicator-
// gaps-decisions.md). Single source of truth for the Deno/edge-function
// side of the near-term inflation composite's PPI entry -- previously
// hand-copied separately in fetch-macro-data's NEARTERM_I and
// get-regime-analysis's NEARTERM_I (two drifting copies of the same
// weight/threshold). Same two-copy convention _shared/regimeWeights.ts
// already uses for the regime weight sets: lib/simulatorKeys.js keeps its
// own copy for the frontend (a Deno module can't be imported into a
// Next.js bundle) -- see that file's NEARTERM_PPI_WEIGHT/
// NEARTERM_PPI_PP3M_THRESHOLD and the drift test in
// tests/nearTermPpiSignalDrift.test.ts that checks the two stay identical.
//
// NOT touched by this change: nearterm-signal-backtest's own inline PPI
// entry. That file's own convention (see its header comment) is to keep
// every formula an "exact port" with zero _shared imports, specifically so
// a backtest's historical numbers can never silently shift if production
// code changes -- importing this constant there would break that
// invariant, not fix a duplication.

export const NEARTERM_PPI_WEIGHT = 0.20;
// Vote: pp3m < -threshold => -1 (disinflationary momentum), pp3m > threshold
// => 1 (inflationary momentum), else 0.
export const NEARTERM_PPI_PP3M_THRESHOLD = 1.0;
