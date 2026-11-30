import { describe, it, expect } from "vitest";
import { resolveSimulatorKey, defaultSimulatorKey } from "../lib/simulatorKeys";

// BDC classification fix (Scott, 2026-11-30): ARCC and BXSL were manually
// set to simulator_key "nb" directly on their `holdings` rows -- not a
// flaw in the asset_type -> default mapping below, which was never
// consulted for them (an explicit override always wins, see
// resolveSimulatorKey). Fixed live via a direct `holdings` UPDATE
// (simulator_key: "nb" -> "alt_loan"), confirmed against this symbol's
// actual rows -- not simulated here. This test guards the two things
// that made the bug possible: (1) a BDC with the correct "alt_loan"
// override now resolves correctly, (2) asset_type "equity" (what a BDC's
// own asset_type is, being a listed stock) defaults to "eq", not "nb" --
// so if the explicit override is ever lost, a BDC falls back to equity,
// not silently back into the bond bucket.
describe("resolveSimulatorKey -- BDC classification", () => {
  it("resolves a BDC with the corrected alt_loan override to alt_loan, not nb", () => {
    const arcc = { symbol: "ARCC", asset_type: "equity", simulator_key: "alt_loan" };
    const bxsl = { symbol: "BXSL", asset_type: "equity", simulator_key: "alt_loan" };
    expect(resolveSimulatorKey(arcc)).toBe("alt_loan");
    expect(resolveSimulatorKey(bxsl)).toBe("alt_loan");
  });

  it("does NOT fall back to nb for a BDC's equity asset_type if the override were ever absent", () => {
    // Confirms the bug was the manual "nb" override itself, not the
    // asset_type default -- a BDC with no override at all lands in "eq"
    // (same as any other listed stock), never "nb".
    expect(defaultSimulatorKey("equity")).toBe("eq");
    const arccNoOverride = { symbol: "ARCC", asset_type: "equity", simulator_key: null };
    expect(resolveSimulatorKey(arccNoOverride)).toBe("eq");
  });

  it("an explicit nb override still wins for a genuine bond holding (override mechanism itself is correct)", () => {
    const tlt = { symbol: "TLT", asset_type: "etf", simulator_key: "nb" };
    expect(resolveSimulatorKey(tlt)).toBe("nb");
  });
});
