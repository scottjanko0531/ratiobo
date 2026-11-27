# Spec: Regime state shows the wrong story after the Nov 11 blend

**Scope:** `supabase/functions/update-regime-portfolio-targets/index.ts`,
`supabase/functions/update-regime-shadow-targets/index.ts` (notification copy),
`app/portfolios/page.jsx`, one migration on `portfolio_regime_shifts`, and a
one-time data correction. **No change to the weights, lambda, min-hold or
turnover-cap math.** The targets being written are correct (see section 1).

Log every decision in `docs/specs/regime-tilt-recalibration-decisions.md`, in
the same D-n format as the existing entries.

---

## 1. What is actually happening (diagnosis, verified 2026-11-13)

The engine did what Phase 2 says it should. Every surface that describes it
gets it wrong.

| Source | What it says | What's true |
|---|---|---|
| `portfolios.current_regime_key` | `fg_ri` (Stagflation) | Correct. This is the structural base, held on `carry`. |
| `portfolios.regime_blend` | `near_key: rg_ri, lambda: 0.4, near_conf: 70` | Correct. |
| `portfolios.target_allocations` | em 8 / eq 11 / com 26 / gld 22 / tip 18 / cash 8 / intl 7 | Correct. This is exactly 0.6 × fg_ri (em 0, eq 5, com 30, gld 30, tip 20, cash 10, intl 5) + 0.4 × rg_ri (em 20, eq 20, com 20, gld 10, tip 15, cash 5, intl 10). |
| `portfolios.pending_regime_key / _since` | `rg_ri` since 2026-10-23 | **Stale.** The near-term signal confirmed on 2026-10-30 and has been blended in since 2026-11-11, so nothing is pending. |
| UI "Watching a shift to Reflation — confirms after N days (since 2026-10-23)" | Shown on all 3 portfolios | **Wrong.** The shift already happened, as a 40% blend. |
| UI "confirms after **30** days" on Dalio All Weather | Uses `regime_signal_horizon = medium_term` | **Wrong.** The job ignores the horizon and used the 7-day near-term clock. |
| `portfolio_regime_shifts` ids 13–15 (2026-11-11) | `fg_ri → rg_ri`, "Stagflation → Reflation", applied | **Misleading.** The base never changed; this was a `blend_start` toward Reflation at λ 0.4. |
| Notification "…have shifted to Reflation weights" / "turnover-capped move to Reflation completed" | | **Misleading.** These are 40% blends, not moves to Reflation weights. |

### Root causes

- **RC-1, pending never clears.** `update-regime-portfolio-targets` mirrors the
  shared clock's `pending_key/pending_since` onto every portfolio (around line
  320). The clock keeps `pending_key` set for as long as the streak continues,
  *including after confirmation*. So once a signal confirms, the portfolio
  shows it as "pending" forever. The UI condition
  (`pending_regime_key && pending_regime_key !== current_regime_key`) only
  compares against the **base**, so it never notices the key is already the
  active blend target.
- **RC-2, shift log has no event type.** `portfolio_regime_shifts` stores
  `to_key = finalNearKey ?? finalBaseKey` (around line 457). When a blend
  starts, the row reads like a full regime change. Nothing records the base
  key, the near key, lambda, or which kind of event it was.
- **RC-3, copy assumes full overrides.** Notification titles and descriptions
  were written before Phase 2 (when near-term fully overrode the base) and
  still say "shifted to X weights".
- **RC-4, horizon is UI-only.** `regime_signal_horizon` is read only in
  `page.jsx` (line ~1266) to pick 7 vs 30 days and a label. The job selects
  every `strategy_framework = 'regime_driven'` portfolio and applies the
  near-term blend to all of them. Dalio All Weather is set to `medium_term`
  but behaves exactly like the two `near_term` portfolios.

---

## 2. Fixes

### Fix 1 (RC-1): stop showing a confirmed signal as pending

1. **In the job:** when mirroring the clock onto a portfolio, write
   `pending_regime_key = null, pending_regime_since = null` if
   `active && pendingKey === confirmedKey`. That means the streak has
   confirmed and is now the active blend target, not something pending.
   Keep mirroring normally while a key is pending but not yet confirmed,
   and when a *different* key starts a new streak.
2. **In the UI (belt and braces):** hide the "Watching a shift" line when
   `pf.pending_regime_key === pf.regime_blend?.near_key`, as well as when it
   equals `current_regime_key`.
3. **One-time data fix:** null `pending_regime_key/pending_regime_since` on
   the 3 regime-driven portfolios, or just let the next daily run do it once
   step 1 ships. Confirm with a query afterwards.

### Fix 2 (RC-2): make the shift log say what happened

Migration on `portfolio_regime_shifts`, adding these nullable columns:

```sql
alter table public.portfolio_regime_shifts
  add column event_type text check (event_type in
    ('activated','base_shift','blend_start','blend_change','blend_end','base_and_blend')),
  add column struct_key text,
  add column near_key text,
  add column lambda numeric;
```

In the job, derive `event_type` from `baseChanging` / `nearChanging` /
`fromKey == null`:

- `fromKey == null` → `activated`
- base changed, near unchanged → `base_shift`
- near went null → key → `blend_start`
- near went key → null → `blend_end`
- near went key A → key B → `blend_change`
- both changed → `base_and_blend`

Write `struct_key = finalBaseKey`, `near_key = finalNearKey`, and
`lambda`. Build `to_label` from the event, for example
`"Stagflation + 40% Reflation"` for a blend, and keep `to_key` as-is for
backward compatibility. Apply the same change to the held-portfolio insert
(`applied = false`).

**Backfill:** set `event_type/struct_key/near_key/lambda` and correct
`to_label` for ids 7–15 from the matching `regime_shadow_targets` live-lane
rows and `portfolios.regime_blend` history. Ids 13 and 15 → `blend_start`,
struct `fg_ri`, near `rg_ri`, λ 0.4. Id 14 (Dalio All Weather) →
`activated` with base `fg_ri` + blend. Leave id 12's revert fields
untouched. Use explicit `update ... where id = n` statements; don't
recompute anything.

Wherever the UI renders shift history, show `to_label`.

### Fix 3 (RC-3): notification and shadow-lane copy

- `signal_confirmed` description: "…will blend up to
  {LAMBDA_MAX×100}% toward {label} once the minimum hold clears (earliest
  {date})" instead of "have shifted to {label} weights". The confirm date and
  the apply date differ when min-hold blocks the move, as happened between
  Oct 30 and Nov 11, so say both.
- Add a portfolio-level notification when a blend actually *applies*
  (`keyEventApplied` with `blend_start`/`blend_change`):
  "{name}: now Stagflation base + 40% Reflation (near-term 70%)."
- Shadow-lane `cap_complete` copy in `update-regime-shadow-targets`:
  "turnover-capped blend toward {near} (λ {x}%) completed" when the lane has
  a near key, and keep "move to {key} completed" only for a pure base shift.

### Fix 4 (RC-4): horizon. **Decision needed from Scott before building**

The job ignores `regime_signal_horizon`. Options:

- **A. Honor it.** `medium_term` portfolios get *no* near-term blend (λ = 0
  always), and their base moves only on the structural/medium-term signal.
  Dalio All Weather would drop back to pure fg_ri weights, subject to the
  turnover cap.
- **B. Medium-term clock.** `medium_term` portfolios blend on the medium-term
  forward signal (`dalio_regime_analysis.forward_key/forward_confidence`) with
  a 30-day confirmation, as a second clock alongside
  `nearterm_signal_state`. This is more work and needs its own shadow lane
  first.
- **C. Remove the setting.** Drop the horizon selector from the UI and treat
  all regime-driven portfolios as near-term. That would make Dalio All
  Weather and All Weather Alpha identical, which raises the question of
  whether both are needed.

Whatever the choice, the UI must stop hardcoding 7/30: read the confirmation
days from the same constant the job uses (export it from
`_shared/regimeShiftRules.ts`) or from the portfolio row.

**Do Phase 0 only for this fix:** add a `medium_term` handling stub behind a
flag and a test, and stop for the decision. Per the standing rule, make no
portfolio target changes until the decision is logged.

### Fix 5: verify the Dalio All Weather activation path (investigate only)

Dalio All Weather's live lane had `regime_key = null` on 11/09–11/10 and
only got a base on 11/11 (`activated`, `from_key = null`). With
`structural_key_source = 'carry'` and `current_regime_key = null`,
`resolveBaseKey` returns `currentBaseKey ?? freshKey`. Confirm that a null
`freshKey` on carry days is what kept it on the neutral baseline, and whether
the 11/11 stale-input fix is what unblocked it. Report what you find; don't
change behavior unless it's a clear bug.

---

## 3. Tests

Add to `tests/` alongside `shadowLanes.test.ts`:

1. Clock mirror: pending → confirmed → still active a week later ⇒ the
   portfolio's `pending_regime_key` is null. A new key starting a streak
   while another is active ⇒ the new key shows as pending.
2. Event classification: each of the six `event_type` cases above,
   including a min-hold-blocked event (no row inserted).
3. Label builder: `fg_ri` + `rg_ri` @ 0.4 ⇒ "Stagflation + 40% Reflation";
   no near ⇒ "Stagflation".
4. UI condition: `pending === regime_blend.near_key` ⇒ the watching line is hidden.

## 4. Acceptance

- `/portfolios` for all 3 regime-driven portfolios reads: "Currently
  targeting Stagflation · Base weights, confirmed since 2026-11-11. 40%
  blended toward Reflation (near-term 70%)." There is **no** "Watching a
  shift" line, and **no** "30 days" text unless Fix 4 option A or B ships.
- `select id, event_type, to_label from portfolio_regime_shifts order by id`
  shows ids 13–15 as `blend_start` / `activated` with blend labels.
- Next daily run: `target_allocations` byte-identical to today's
  (em 8, eq 11, com 26, gld 22, tip 18, cash 8, intl 7) for all 3 portfolios.
  This proves no weight logic changed.
- Shadow lanes: bump `shadow-v9` → `shadow-v10` only if lane *copy or logic*
  changed per the existing rule in `_shared/shadowLanes.ts`. Copy-only
  changes in the orchestrator don't need a bump.
