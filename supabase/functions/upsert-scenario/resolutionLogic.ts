// Phase 6c (docs/specs/scenario-wargame.md v0.2 §4 Phase 6c): pure validation
// logic for a scenario's resolution fields, split out of index.ts so it's
// unit-testable under vitest (no Deno/jsr imports in this file at all,
// unlike index.ts itself) -- same split-for-testability convention as
// lib/data/scenarioBaselineLogic.js.

export const VALID_RESOLUTIONS = ["occurred", "did_not_occur"] as const;
export type Resolution = (typeof VALID_RESOLUTIONS)[number];

// null/undefined (clearing a resolution) is always valid. Anything else
// must be exactly one of the two literal values.
export function validateResolution(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || !(VALID_RESOLUTIONS as readonly string[]).includes(value)) {
    return `resolution must be one of ${VALID_RESOLUTIONS.join(", ")}, or null`;
  }
  return null;
}

// Clearing resolution (null) clears resolved_at too -- a resolved_at with no
// resolution doesn't mean anything. Setting a resolution defaults
// resolved_at to now() unless the caller explicitly provided one.
export function resolveResolvedAt(resolution: unknown, providedResolvedAt: unknown, nowIso: string): string | null {
  if (resolution == null) return null;
  if (typeof providedResolvedAt === "string" && providedResolvedAt.length > 0) return providedResolvedAt;
  return nowIso;
}

// The admin gate for setting/changing a resolution -- unconditional (unlike
// the existing preset-edit gate, which only applies when is_preset is
// true): resolving a scenario is an admin-only action regardless of
// whether the scenario itself is a preset or a custom one.
export function canSetResolution(callerId: string | null, adminUserIds: Set<string>): boolean {
  return callerId != null && adminUserIds.has(callerId);
}
