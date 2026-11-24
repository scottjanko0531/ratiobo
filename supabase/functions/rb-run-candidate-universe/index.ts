import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

// Thin invoker for rb_build_candidate_universe, used two ways:
// 1. By the day-10 monthly cron (docs/specs/rule-breaker-rule-based-
//    universe.md Phase 2), which calls the SQL function directly via
//    pg_cron -- this function exists so the SAME run can also be
//    triggered and timed over plain HTTP (curl, long timeout) rather
//    than through an interactive SQL tool whose own client-side timeout
//    is shorter than this function's realistic runtime once it has to
//    cover ~6,000 companies with the acquisition_driven tier logic.
// 2. For manual dry runs/testing during development.
Deno.serve(async (req: Request) => {
  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const url = new URL(req.url);
  const asOf = url.searchParams.get("as_of") ?? new Date().toISOString().slice(0, 10);
  const ruleVersion = url.searchParams.get("rule_version") ?? "rbu_v1";

  const startedAt = Date.now();
  const { data, error } = await supabase.rpc("rb_build_candidate_universe", { p_as_of: asOf, p_rule_version: ruleVersion });
  const elapsedMs = Date.now() - startedAt;
  if (error) {
    return new Response(JSON.stringify({ ok: false, error: error.message, elapsedMs }), { status: 500, headers: { "Content-Type": "application/json" } });
  }

  const rows = (data ?? []) as { symbol: string; passes: boolean }[];
  const { data: tierRows } = await supabase
    .from("rb_candidate_universe")
    .select("tier")
    .eq("as_of_date", asOf)
    .eq("rule_version", ruleVersion);
  const tierCounts: Record<string, number> = {};
  for (const r of tierRows ?? []) {
    const k = r.tier ?? "none";
    tierCounts[k] = (tierCounts[k] ?? 0) + 1;
  }

  return new Response(
    JSON.stringify({
      ok: true, elapsedMs, asOf, ruleVersion,
      totalRows: rows.length, passing: rows.filter((r) => r.passes).length,
      tierCounts,
    }),
    { headers: { "Content-Type": "application/json" } },
  );
});
