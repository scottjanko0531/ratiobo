/**
 * lib/data/modelVersionFlags.js
 *
 * Scenario War-Game: small, out-of-DB config flagging known issues with a
 * specific model version, keyed by its version STRING -- per Scott's
 * explicit instruction, a flag like this does NOT get its own model
 * version row (never create a new model version just to carry a flag).
 * Checked by the War Game page to show a non-dismissible banner.
 */
export const MODEL_VERSION_FLAGS = {
  "v3-live-2026-11": {
    calibration_status: "failed",
    note: "Phase 7 historical replay (docs/specs/scenario-wargame-phase7-report.md): both Run A and Run B failed all 3 pre-registered criteria (direction, magnitude, beats-naive), pooled across all 7 episodes.",
  },
};

export function getModelVersionFlags(version) {
  if (!version) return null;
  return MODEL_VERSION_FLAGS[version] ?? null;
}
