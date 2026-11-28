/**
 * lib/calibration.js
 *
 * Scenario War-Game Phase 6c (docs/specs/scenario-wargame.md v0.2 §4 Phase
 * 6c): retrospective Brier-score calibration of Scott's own probability_12m
 * calls against resolved scenario outcomes. Pure, no I/O -- the War Game
 * page supplies already-fetched scenario rows and probability-history rows;
 * this module only computes.
 */

/**
 * The probability in effect for a scenario at the moment it resolved: the
 * most recent `new_probability` recorded in scenario_probability_history
 * strictly before `resolvedAt`, or `seedProbability` (the scenario's own
 * current probability_12m) if the scenario was never edited (no history
 * rows at all, or none before resolvedAt -- the common case today: all 12
 * presets were seeded directly via migration and have zero history rows).
 *
 * @param historyRows {{new_probability: number|null, changed_at: string}[]} one scenario's own rows, any order
 * @param resolvedAt {string} ISO timestamp
 * @param seedProbability {number|null} the scenario's current probability_12m
 */
export function lastProbabilityBefore(historyRows, resolvedAt, seedProbability) {
  const resolvedMs = new Date(resolvedAt).getTime();
  const before = (historyRows ?? [])
    .filter((r) => r.changed_at && new Date(r.changed_at).getTime() < resolvedMs)
    .sort((a, b) => new Date(b.changed_at).getTime() - new Date(a.changed_at).getTime());
  if (before.length > 0) return before[0].new_probability;
  return seedProbability;
}

/** (probability - outcome)^2, outcome = 1 for "occurred", 0 for "did_not_occur". */
export function brierContribution(probability, resolution) {
  if (probability == null || resolution == null) return null;
  const outcome = resolution === "occurred" ? 1 : 0;
  return (probability - outcome) ** 2;
}

/**
 * @param resolvedScenarios {{key: string, name: string, probability: number|null, resolution: string}[]}
 * @returns {{ rows: Array, meanBrier: number|null, n: number }} rows include every
 *   input scenario with its brier contribution; meanBrier/n are computed only
 *   over rows with a non-null probability (an unscoreable scenario -- no
 *   probability ever recorded -- is still listed, just excluded from the mean).
 */
export function computeCalibration(resolvedScenarios) {
  const rows = (resolvedScenarios ?? []).map((s) => ({ ...s, brier: brierContribution(s.probability, s.resolution) }));
  const scoreable = rows.filter((r) => r.brier != null);
  const meanBrier = scoreable.length ? scoreable.reduce((a, r) => a + r.brier, 0) / scoreable.length : null;
  return { rows, meanBrier, n: scoreable.length };
}
