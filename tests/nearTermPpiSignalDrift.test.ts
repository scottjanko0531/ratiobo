import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { NEARTERM_PPI_WEIGHT as SHARED_WEIGHT, NEARTERM_PPI_PP3M_THRESHOLD as SHARED_THRESHOLD } from "../supabase/functions/_shared/nearTermPpiSignal.ts";
import { NEARTERM_PPI_WEIGHT as LIB_WEIGHT, NEARTERM_PPI_PP3M_THRESHOLD as LIB_THRESHOLD } from "../lib/nearTermPpiSignal.js";
import { NEARTERM_INFL_SIGNALS } from "../lib/simulatorKeys.js";

describe("near-term PPI signal drift (lib/nearTermPpiSignal.js vs. _shared/nearTermPpiSignal.ts)", () => {
  it("both copies agree on weight and pp3m threshold", () => {
    expect(LIB_WEIGHT).toBe(SHARED_WEIGHT);
    expect(LIB_THRESHOLD).toBe(SHARED_THRESHOLD);
  });

  // PPI series investigation Step 3 (docs/specs/growth-inflation-indicator-
  // gaps-decisions.md): de-duplicates the near-term composite's PPI entry
  // from 3 hand-copied literals (lib/simulatorKeys.js, fetch-macro-data's
  // NEARTERM_I, get-regime-analysis's NEARTERM_I) to 2 synced copies (one
  // per runtime). These values must stay EXACTLY what production shipped
  // before this refactor (w=0.20, threshold=1.0pp) -- this is a pure
  // extract-constant refactor, not a behavior change, and is NOT allowed to
  // change what the live composite outputs (see the hard rule in this
  // decisions log entry).
  it("values are byte-identical to what production shipped before this refactor", () => {
    expect(SHARED_WEIGHT).toBe(0.20);
    expect(SHARED_THRESHOLD).toBe(1.0);
  });
});

describe("lib/simulatorKeys.js's PPI Trend entry uses the shared constants", () => {
  const ppiEntry = NEARTERM_INFL_SIGNALS.find((s) => s.label === "PPI Trend");

  it("entry exists with the expected weight", () => {
    expect(ppiEntry).toBeTruthy();
    expect(ppiEntry!.w).toBe(0.20);
  });

  // Exact pre-refactor vote behavior, swept across the threshold boundary --
  // proves the refactored vote fn is byte-identical to the old inline
  // `v < -1.0 ? -1 : v > 1.0 ? 1 : 0`.
  it.each([
    [-3, -1], [-1.5, -1], [-1.0001, -1],
    [-1.0, 0], [-0.5, 0], [0, 0], [0.5, 0], [1.0, 0],
    [1.0001, 1], [1.5, 1], [3, 1],
  ])("vote(%f) === %i", (input, expected) => {
    expect(ppiEntry!.vote(input)).toBe(expected);
  });
});

// fetch-macro-data/index.ts and get-regime-analysis/index.ts both have
// module-scope Deno.env.get(...)! calls (same reason lib/data/
// scenarioBaselineLogic.js exists as a pure split-out file -- importing the
// whole file into vitest/Node throws). So the Deno side of this drift test
// is a static source check instead of an executed one: confirm each file's
// NEARTERM_I PPI line references the shared constants (not a reintroduced
// hardcoded literal), and that no OTHER hardcoded "w: 0.20 .. usePP3m ..
// -1.0 .. 1.0" PPI-shaped literal has crept back in.
describe("Deno-side NEARTERM_I PPI entry references the shared constants (static source check)", () => {
  const HARDCODED_PPI_LITERAL = /name: "PPI \(YoY\)", w: 0\.20, usePP3m: true, vote: v => v < -1\.0 \? -1 : v > 1\.0 \? 1 : 0/;
  const SHARED_CONST_REFERENCE = /name: "PPI \(YoY\)", w: NEARTERM_PPI_WEIGHT, usePP3m: true, vote: v => v < -NEARTERM_PPI_PP3M_THRESHOLD \? -1 : v > NEARTERM_PPI_PP3M_THRESHOLD \? 1 : 0/;

  it.each([
    ["fetch-macro-data", "../supabase/functions/fetch-macro-data/index.ts"],
    ["get-regime-analysis", "../supabase/functions/get-regime-analysis/index.ts"],
  ])("%s's NEARTERM_I PPI entry uses the shared constants, no hardcoded literal remains", (_label, relPath) => {
    const src = readFileSync(new URL(relPath, import.meta.url), "utf8");
    expect(src).toMatch(SHARED_CONST_REFERENCE);
    expect(src).not.toMatch(HARDCODED_PPI_LITERAL);
    expect(src).toContain('import { NEARTERM_PPI_WEIGHT, NEARTERM_PPI_PP3M_THRESHOLD } from "../_shared/nearTermPpiSignal.ts";');
  });
});
