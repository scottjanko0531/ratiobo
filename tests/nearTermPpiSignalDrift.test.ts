import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { NEARTERM_PPI_WEIGHT as SHARED_WEIGHT, NEARTERM_PPI_PP3M_THRESHOLD as SHARED_THRESHOLD } from "../supabase/functions/_shared/nearTermPpiSignal.ts";
import { NEARTERM_PPI_WEIGHT as LIB_WEIGHT, NEARTERM_PPI_PP3M_THRESHOLD as LIB_THRESHOLD } from "../lib/nearTermPpiSignal.js";
import { NEARTERM_INFL_SIGNALS } from "../lib/simulatorKeys.js";
import { MACRO_INDICATOR_MAP } from "../lib/data/scenarioBaselineLogic.js";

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

// "PPIFIS becomes the DISPLAY series only" decision (growth-inflation-
// indicator-gaps-decisions.md). The failure mode this guards against:
// silently repointing the composite's/baseline's numeric INPUT to PPIFIS
// instead of leaving it on PPIACO's "PPI (YoY)" row. Every lookup that
// feeds a regime output or the war-game baseline must still key on the
// literal string "PPI (YoY)" -- proven directly, not just asserted.
describe("near-term composite and war-game baseline still read \"PPI (YoY)\" (PPIACO), unchanged by the PPIFIS display-series switch", () => {
  it("lib/simulatorKeys.js's NEARTERM_INFL_SIGNALS PPI entry's lookup name is still \"PPI (YoY)\"", () => {
    const ppiEntry = NEARTERM_INFL_SIGNALS.find((s) => s.label === "PPI Trend");
    expect(ppiEntry!.name).toBe("PPI (YoY)");
  });

  it("the war-game baseline's ppi_yoy mapping still reads \"PPI (YoY)\"", () => {
    expect(MACRO_INDICATOR_MAP.ppi_yoy.name).toBe("PPI (YoY)");
  });

  // Deno-side NEARTERM_I's PPI entry already asserted above
  // (SHARED_CONST_REFERENCE requires the literal `name: "PPI (YoY)"` string)
  // -- this just makes the intent explicit for a reader of this file.
  it("fetch-macro-data's and get-regime-analysis's NEARTERM_I PPI entries also still key on \"PPI (YoY)\" (covered by SHARED_CONST_REFERENCE above)", () => {
    const fetchMacroSrc = readFileSync(new URL("../supabase/functions/fetch-macro-data/index.ts", import.meta.url), "utf8");
    const regimeAnalysisSrc = readFileSync(new URL("../supabase/functions/get-regime-analysis/index.ts", import.meta.url), "utf8");
    expect(fetchMacroSrc).toContain('name: "PPI (YoY)", w: NEARTERM_PPI_WEIGHT');
    expect(regimeAnalysisSrc).toContain('name: "PPI (YoY)", w: NEARTERM_PPI_WEIGHT');
  });

  // fetch-macro-data's "PPI (YoY)" macro_indicators row config itself: its
  // fred_series_id/series must still be PPIACO, not repointed to PPIFIS.
  it("fetch-macro-data's \"PPI (YoY)\" macro_indicators row is still PPIACO-sourced", () => {
    const src = readFileSync(new URL("../supabase/functions/fetch-macro-data/index.ts", import.meta.url), "utf8");
    const match = src.match(/name: "PPI \(YoY\)", layer: 3,[\s\S]{0,400}?fred_series_id: "(\w+)"/);
    expect(match).toBeTruthy();
    expect(match![1]).toBe("PPIACO");
  });
});

// Positive check: the Macro page's headline tile DOES read the new PPIFIS
// row now (the actual display-series switch this decision asked for) --
// app/macro/page.jsx can't be imported into vitest (Next.js page component,
// module-scope hooks/supabase usage), so this is a static source check,
// same convention as the Deno-side checks above.
describe("app/macro/page.jsx's headline PPI display now reads \"PPI Final Demand (SA)\"", () => {
  const src = readFileSync(new URL("../app/macro/page.jsx", import.meta.url), "utf8");

  it('MacroSummary\'s ppi/prevPpi reads "PPI Final Demand (SA)", not "PPI (YoY)"', () => {
    expect(src).toContain('get("PPI Final Demand (SA)")');
    expect(src).toContain('getPrev("PPI Final Demand (SA)")');
  });

  it('the Layer grid hides the raw "PPI (YoY)" row and relabels "PPI Final Demand (SA)" as "PPI (YoY)" for display', () => {
    expect(src).toContain('const HIDDEN_FROM_GRID_NAMES = ["PPI (YoY)"];');
    expect(src).toContain('ind.name === "PPI Final Demand (SA)" ? { ...ind, name: "PPI (YoY)" } : ind');
  });

  it('the PPI drawer now opens from "PPI All Commodities (legacy)", not the hidden "PPI (YoY)" row', () => {
    expect(src).toContain('ind.name === "PPI All Commodities (legacy)" ? () => setPpiDrawerOpen(true)');
    expect(src).toContain('indicators?.find((i) => i.name === "PPI All Commodities (legacy)")?.current_value');
  });
});
