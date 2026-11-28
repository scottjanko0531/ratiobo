import { describe, it, expect } from "vitest";
import { validateResolution, resolveResolvedAt, canSetResolution } from "../supabase/functions/upsert-scenario/resolutionLogic.ts";

describe("upsert-scenario resolutionLogic — validateResolution", () => {
  it("accepts \"occurred\" and \"did_not_occur\"", () => {
    expect(validateResolution("occurred")).toBeNull();
    expect(validateResolution("did_not_occur")).toBeNull();
  });
  it("accepts null/undefined (clearing a resolution)", () => {
    expect(validateResolution(null)).toBeNull();
    expect(validateResolution(undefined)).toBeNull();
  });
  it("rejects any other string", () => {
    expect(validateResolution("maybe")).toMatch(/must be one of/);
    expect(validateResolution("OCCURRED")).toMatch(/must be one of/); // case-sensitive, exact literal match only
  });
  it("rejects non-string types", () => {
    expect(validateResolution(1)).toMatch(/must be one of/);
    expect(validateResolution(true)).toMatch(/must be one of/);
    expect(validateResolution({})).toMatch(/must be one of/);
  });
});

describe("upsert-scenario resolutionLogic — resolveResolvedAt", () => {
  const NOW = "2026-11-27T12:00:00.000Z";
  it("clearing resolution (null) clears resolved_at too, regardless of what was provided", () => {
    expect(resolveResolvedAt(null, "2026-01-01T00:00:00Z", NOW)).toBeNull();
    expect(resolveResolvedAt(undefined, undefined, NOW)).toBeNull();
  });
  it("setting a resolution with an explicit resolved_at uses the explicit value", () => {
    expect(resolveResolvedAt("occurred", "2026-06-15T00:00:00Z", NOW)).toBe("2026-06-15T00:00:00Z");
  });
  it("setting a resolution with no resolved_at provided defaults to now()", () => {
    expect(resolveResolvedAt("occurred", undefined, NOW)).toBe(NOW);
    expect(resolveResolvedAt("did_not_occur", "", NOW)).toBe(NOW); // empty string treated as "not provided"
  });
});

describe("upsert-scenario resolutionLogic — canSetResolution (the admin gate)", () => {
  it("allows a caller whose id is in the admin set", () => {
    expect(canSetResolution("admin-1", new Set(["admin-1", "admin-2"]))).toBe(true);
  });
  it("denies a caller whose id is NOT in the admin set, even for their own scenario", () => {
    expect(canSetResolution("regular-user", new Set(["admin-1"]))).toBe(false);
  });
  it("denies when there's no caller id at all", () => {
    expect(canSetResolution(null, new Set(["admin-1"]))).toBe(false);
  });
  it("denies everyone when the admin set is empty (the safe unset-env-var default)", () => {
    expect(canSetResolution("admin-1", new Set())).toBe(false);
  });
});
