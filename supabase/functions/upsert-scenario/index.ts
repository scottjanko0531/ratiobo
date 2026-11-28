// Scenario War-Game, Phase 2 (docs/specs/scenario-wargame.md §4 Phase 2):
// the only write path for `scenarios` and `scenario_probability_history`.
// Clients never write these tables directly (RLS grants select only).
//
// - Validates shock keys/ranges.
// - Writes a scenario_probability_history row whenever probability_12m or
//   timing_bucket changes.
// - Presets (is_preset=true) can only be edited by an admin (D-4's proposed
//   default: "Admin only (Scott)"). D-4 itself is still open in the
//   decisions log -- this repo has no existing admin-role concept to build
//   on (3 real auth.users rows, no role column anywhere), so rather than
//   guess which user is "Scott," admin status here is an explicit,
//   operator-configured allowlist (SCENARIO_ADMIN_USER_IDS env var,
//   comma-separated user ids). Unset means nobody can edit presets yet --
//   a safe default that blocks everyone rather than silently granting one
//   of three real users admin rights by assumption. Flagged in the
//   decisions log as a judgment call pending D-4.
// - Anyone can create/edit their own custom (non-preset) scenario.
// - Archiving (is_archived=true) replaces deleting.

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { validateResolution, resolveResolvedAt, canSetResolution } from "./resolutionLogic.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const ADMIN_USER_IDS = new Set(
  (Deno.env.get("SCENARIO_ADMIN_USER_IDS") ?? "").split(",").map((s) => s.trim()).filter(Boolean)
);

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

// Shock keys per scenario-params-phase0.json's .shocks[].key list (spec §4
// Phase 2). Ranges are generous bounds around the fixture's 12 presets'
// observed min/max (not a tight calibration -- just enough to catch an
// obvious typo like an extra zero, e.g. ff_bp: 500 instead of 50), a
// judgment call logged in the decisions log since the spec didn't specify
// exact bounds.
const SHOCK_RANGES: Record<string, [number, number]> = {
  y10_bp: [-200, 200],
  oil_pct: [-80, 80],
  ff_bp: [-300, 300],
  tariff_pp: [-30, 30],
  dxy_pct: [-30, 30],
  spx_pct: [-60, 60],
  deficit_pp_gdp: [-10, 10],
  hy_bp: [-500, 500],
  demand_pp_gdp: [-10, 10],
  bill_stress_bp: [-300, 300],
};
const SHOCK_KEYS = Object.keys(SHOCK_RANGES);

const TIMING_BUCKETS = new Set(["1-3", "3-6", "6-12", "13+"]);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

function validateShocks(shocks: unknown): string | null {
  if (typeof shocks !== "object" || shocks === null || Array.isArray(shocks)) return "shocks must be an object";
  const given = Object.keys(shocks as Record<string, unknown>);
  const unknownKeys = given.filter((k) => !SHOCK_KEYS.includes(k));
  if (unknownKeys.length) return `unknown shock key(s): ${unknownKeys.join(", ")}`;
  const missingKeys = SHOCK_KEYS.filter((k) => !given.includes(k));
  if (missingKeys.length) return `missing shock key(s): ${missingKeys.join(", ")}`;
  for (const k of SHOCK_KEYS) {
    const v = (shocks as Record<string, unknown>)[k];
    if (typeof v !== "number" || !Number.isFinite(v)) return `shocks.${k} must be a finite number`;
    const [lo, hi] = SHOCK_RANGES[k];
    if (v < lo || v > hi) return `shocks.${k} (${v}) is outside the allowed range [${lo}, ${hi}]`;
  }
  return null;
}

async function getCallerId(req: Request, sb: ReturnType<typeof createClient>): Promise<string | null> {
  const authHeader = req.headers.get("Authorization");
  if (!authHeader) return null;
  const token = authHeader.replace(/^Bearer\s+/i, "");
  const { data, error } = await sb.auth.getUser(token);
  if (error || !data?.user) return null;
  return data.user.id;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);

  try {
    const body = await req.json();
    const { id, key, name, description, shocks, probability_12m, timing_bucket, start_month_override, exclusive_group, is_preset, action, note } = body ?? {};

    const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY);
    const callerId = await getCallerId(req, sb);
    if (!callerId) return json({ error: "authentication required" }, 401);

    // Resolve: Phase 6c, a separate, narrow action -- sets/clears whether a
    // scenario actually occurred. Admin-only UNCONDITIONALLY (unlike the
    // preset-edit gate below, which only applies when is_preset is true):
    // resolving is an admin action regardless of whose scenario it is.
    // Never writes scenario_probability_history -- that table is for
    // probability/timing changes specifically, not resolution outcomes.
    if (action === "resolve") {
      if (!canSetResolution(callerId, ADMIN_USER_IDS)) {
        return json({ error: "only an admin can set a scenario's resolution" }, 403);
      }
      if (!id) return json({ error: "id required to resolve" }, 400);
      const { resolution, resolution_note, resolved_at } = body ?? {};
      const resolutionErr = validateResolution(resolution);
      if (resolutionErr) return json({ error: resolutionErr }, 400);

      const { data: existing, error: fetchErr } = await sb.from("scenarios").select("id").eq("id", id).maybeSingle();
      if (fetchErr || !existing) return json({ error: "scenario not found" }, 404);

      const nowIso = new Date().toISOString();
      const { data: updated, error: updateErr } = await sb
        .from("scenarios")
        .update({
          resolution: resolution ?? null,
          resolved_at: resolveResolvedAt(resolution, resolved_at, nowIso),
          resolution_note: resolution_note ?? null,
          updated_at: nowIso, updated_by: callerId,
        })
        .eq("id", id)
        .select()
        .single();
      if (updateErr) return json({ error: updateErr.message }, 500);
      return json({ status: "resolved", scenario: updated });
    }

    // Archive: separate, narrow action -- never a destructive delete.
    if (action === "archive") {
      if (!id) return json({ error: "id required to archive" }, 400);
      const { data: existing, error: fetchErr } = await sb.from("scenarios").select("*").eq("id", id).single();
      if (fetchErr || !existing) return json({ error: "scenario not found" }, 404);
      if (existing.is_preset && !ADMIN_USER_IDS.has(callerId)) return json({ error: "only an admin can archive a preset" }, 403);
      if (!existing.is_preset && existing.owner_id !== callerId) return json({ error: "not your scenario" }, 403);
      const { error: archiveErr } = await sb.from("scenarios").update({ is_archived: true, updated_at: new Date().toISOString(), updated_by: callerId }).eq("id", id);
      if (archiveErr) return json({ error: archiveErr.message }, 500);
      return json({ status: "archived", id });
    }

    if (!key || !name) return json({ error: "key and name are required" }, 400);
    const shockErr = validateShocks(shocks);
    if (shockErr) return json({ error: shockErr }, 400);
    if (timing_bucket != null && !TIMING_BUCKETS.has(timing_bucket)) {
      return json({ error: `timing_bucket must be one of ${[...TIMING_BUCKETS].join(", ")}, or null` }, 400);
    }
    if (probability_12m != null && (typeof probability_12m !== "number" || probability_12m < 0 || probability_12m > 1)) {
      return json({ error: "probability_12m must be between 0 and 1, or null" }, 400);
    }

    const wantsPreset = Boolean(is_preset);
    if (wantsPreset && !ADMIN_USER_IDS.has(callerId)) {
      return json({ error: "only an admin can create or edit a preset; copy it into a custom scenario instead" }, 403);
    }

    const { data: existing } = await sb.from("scenarios").select("*").eq("key", key).maybeSingle();
    if (existing) {
      // Editing: presets need admin; custom scenarios need ownership.
      if (existing.is_preset && !ADMIN_USER_IDS.has(callerId)) return json({ error: "only an admin can edit a preset" }, 403);
      if (!existing.is_preset && existing.owner_id !== callerId) return json({ error: "not your scenario" }, 403);

      const probabilityChanged = (existing.probability_12m ?? null) !== (probability_12m ?? null);
      const timingChanged = (existing.timing_bucket ?? null) !== (timing_bucket ?? null);
      if ((probabilityChanged || timingChanged) && !note) {
        return json({ error: "a note is required when changing probability_12m or timing_bucket" }, 400);
      }

      const { data: updated, error: updateErr } = await sb
        .from("scenarios")
        .update({
          name, description: description ?? null, shocks, probability_12m: probability_12m ?? null,
          timing_bucket: timing_bucket ?? null, start_month_override: start_month_override ?? null,
          exclusive_group: exclusive_group ?? null, updated_at: new Date().toISOString(), updated_by: callerId,
        })
        .eq("id", existing.id)
        .select()
        .single();
      if (updateErr) return json({ error: updateErr.message }, 500);

      if (probabilityChanged || timingChanged) {
        await sb.from("scenario_probability_history").insert({
          scenario_id: existing.id,
          old_probability: existing.probability_12m, new_probability: probability_12m ?? null,
          old_timing_bucket: existing.timing_bucket, new_timing_bucket: timing_bucket ?? null,
          note, changed_by: callerId,
        });
      }
      return json({ status: "updated", scenario: updated });
    }

    // Creating: a brand-new preset still needs admin (checked above); a
    // brand-new custom scenario is owned by the caller.
    const { data: created, error: insertErr } = await sb
      .from("scenarios")
      .insert({
        key, name, description: description ?? null, shocks, probability_12m: probability_12m ?? null,
        timing_bucket: timing_bucket ?? null, start_month_override: start_month_override ?? null,
        exclusive_group: exclusive_group ?? null, is_preset: wantsPreset,
        owner_id: wantsPreset ? null : callerId, updated_by: callerId,
      })
      .select()
      .single();
    if (insertErr) return json({ error: insertErr.message }, 500);

    if (probability_12m != null || timing_bucket != null) {
      await sb.from("scenario_probability_history").insert({
        scenario_id: created.id,
        old_probability: null, new_probability: probability_12m ?? null,
        old_timing_bucket: null, new_timing_bucket: timing_bucket ?? null,
        note: note ?? "initial value at creation", changed_by: callerId,
      });
    }
    return json({ status: "created", scenario: created });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
