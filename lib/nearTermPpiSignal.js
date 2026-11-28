// PPI series investigation, Step 3 (docs/specs/growth-inflation-indicator-
// gaps-decisions.md). Client-side copy of the near-term inflation
// composite's PPI entry -- see supabase/functions/_shared/nearTermPpiSignal.ts
// for the Deno-side copy and the rationale (same two-copy convention
// _shared/regimeWeights.ts already uses for the regime weight sets; a Deno
// module can't be imported into a Next.js bundle, hence two copies, not
// one). tests/nearTermPpiSignalDrift.test.ts checks these two stay
// identical.

export const NEARTERM_PPI_WEIGHT = 0.20;
// Vote: pp3m < -threshold => -1 (disinflationary momentum), pp3m > threshold
// => 1 (inflationary momentum), else 0.
export const NEARTERM_PPI_PP3M_THRESHOLD = 1.0;
