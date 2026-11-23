import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";
import { buildFundamentalsForCompany, fetchCompanyFacts, makeFetchTagEntries, ALL_METRICS, FundamentalRow } from "../_shared/secFundamentals.ts";

// Phase 2 of docs/specs/rule-breaker-rule-based-universe.md: the monthly
// EDGAR fundamentals ingest, turned "back on" as a cron job covering
// EVERY active company in scr_securities (~6,000), not just the
// 176-company companies.json the local backfill scripts are keyed to --
// per Scott's decision (b), expanding that list wasn't the fix; making
// this job cover every active company directly was. There is no local
// disk or shell available to an edge function, so the companyfacts.zip
// bulk path (scripts/backfill/load_fundamentals_bulk.mjs) can't run
// here -- this fetches SEC's per-CIK companyfacts JSON directly instead,
// one HTTP request per company (see _shared/secFundamentals.ts).
//
// Self-resuming via rb_job_runs instead of fixed cron-time offsets (the
// pattern rb-refresh/rb-compute use): at ~6,000 companies this would
// need dozens of literal cron entries to mirror that pattern exactly.
// Instead, cron fires this function every 15 minutes for a 3-day window
// starting the 6th of the month (after most 10-Q/10-K deadlines); each
// invocation reads the most recent rb_job_runs row for this job, resumes
// from its recorded offset, processes companies until a wall-clock time
// budget is hit, and records a new row. Once a full pass completes for
// the current month, later firings in the same window no-op cheaply.
const JOB_NAME = "scr_fundamentals_monthly_ingest";
// The real constraint turned out to be CPU time, not wall clock: a first
// attempt with a 100s wall-clock budget hit Supabase's "CPU Time
// exceeded" limit well before that, because JSON-parsing and deriving
// fundamentals for many companies' full companyfacts payloads back to
// back is genuine CPU work, unlike the network-wait time a wall-clock
// budget assumes is the bottleneck. Capping by company count per
// invocation instead, with a conservative wall-clock budget as a backup.
const MAX_COMPANIES_PER_RUN = 20;
const TIME_BUDGET_MS = 60_000;
const PAGE_SIZE = 50;
const INSERT_BATCH_SIZE = 500;

function currentCycle(): string {
  const now = new Date();
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

Deno.serve(async (_req: Request) => {
  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const cycle = currentCycle();
  const startedAt = Date.now();

  const { data: lastRun } = await supabase
    .from("rb_job_runs")
    .select("id, detail")
    .eq("job_name", JOB_NAME)
    .order("id", { ascending: false })
    .limit(1)
    .maybeSingle();

  const lastDetail = (lastRun?.detail ?? {}) as { cycle?: string; next_offset?: number; status?: string };
  if (lastDetail.cycle === cycle && lastDetail.status === "complete") {
    return new Response(JSON.stringify({ ok: true, skipped: true, reason: "already completed this cycle", cycle }), {
      headers: { "Content-Type": "application/json" },
    });
  }
  const offset = lastDetail.cycle === cycle ? (lastDetail.next_offset ?? 0) : 0;

  const { count: totalActive } = await supabase
    .from("scr_securities")
    .select("id", { count: "exact", head: true })
    .eq("status", "active");

  const { data: jobRow, error: startErr } = await supabase
    .from("rb_job_runs")
    .insert({ job_name: JOB_NAME, status: "running", detail: { cycle, resumed_from_offset: offset } })
    .select("id")
    .single();
  if (startErr) {
    return new Response(JSON.stringify({ ok: false, error: startErr.message }), { status: 500, headers: { "Content-Type": "application/json" } });
  }

  let processed = 0;
  let rowsConsidered = 0; // rows this run attempted to upsert (built from SEC data), not necessarily all new
  let rowsAffectedKnown = 0; // sum of upsert() count results, only when the DB actually reports one (see note below)
  let noFactsCount = 0;
  const errors: { cik: string; error: string }[] = [];
  let cursor = offset;

  try {
    while (Date.now() - startedAt < TIME_BUDGET_MS && processed < MAX_COMPANIES_PER_RUN) {
      const { data: page, error: pageErr } = await supabase
        .from("scr_securities")
        .select("id, cik")
        .eq("status", "active")
        .order("id")
        .range(cursor, cursor + PAGE_SIZE - 1);
      if (pageErr) throw new Error(`scr_securities page read: ${pageErr.message}`);
      if (!page || page.length === 0) break;

      for (const company of page) {
        if (Date.now() - startedAt >= TIME_BUDGET_MS || processed >= MAX_COMPANIES_PER_RUN) break;
        try {
          const facts = await fetchCompanyFacts(company.cik);
          if (!facts) {
            noFactsCount += 1;
            cursor += 1;
            processed += 1;
            continue;
          }
          const rows: FundamentalRow[] = await buildFundamentalsForCompany(company.id, makeFetchTagEntries(facts));
          rowsConsidered += rows.length;
          for (let i = 0; i < rows.length; i += INSERT_BATCH_SIZE) {
            const batch = rows.slice(i, i + INSERT_BATCH_SIZE).map((r) => ({ ...r, source: "sec_edgar" }));
            // NOTE: count here is unreliable for upsert+ignoreDuplicates (observed
            // null/0 even when rows were genuinely inserted, confirmed by checking
            // fetched_at directly) -- only add it when the client actually returns
            // a number, never coerce null to 0 (that's what made the first live
            // test's "rowsWritten: 0" misleading rather than a real signal).
            const { error: upsertErr, count } = await supabase
              .from("scr_fundamentals")
              .upsert(batch, { onConflict: "company_id,metric,period_end,filed_date", ignoreDuplicates: true, count: "exact" });
            if (upsertErr) throw new Error(`scr_fundamentals upsert: ${upsertErr.message}`);
            if (typeof count === "number") rowsAffectedKnown += count;
          }
        } catch (e) {
          errors.push({ cik: company.cik, error: String((e as Error).message ?? e) });
        }
        cursor += 1;
        processed += 1;
      }
    }
  } finally {
    const status = cursor >= (totalActive ?? cursor) ? "complete" : "in_progress";
    await supabase
      .from("rb_job_runs")
      .update({
        finished_at: new Date().toISOString(),
        status: errors.length > 0 ? "error" : "ok",
        detail: {
          cycle, next_offset: cursor, total_active: totalActive, processed_this_run: processed,
          rows_considered: rowsConsidered, rows_affected_known: rowsAffectedKnown,
          no_facts_count: noFactsCount, error_count: errors.length,
          errors: errors.slice(0, 20), status, metrics: Object.keys(ALL_METRICS),
        },
      })
      .eq("id", jobRow!.id);
  }

  return new Response(
    JSON.stringify({ ok: true, cycle, offset, processed, rowsConsidered, rowsAffectedKnown, noFactsCount, errorCount: errors.length, totalActive }),
    { headers: { "Content-Type": "application/json" } },
  );
});
