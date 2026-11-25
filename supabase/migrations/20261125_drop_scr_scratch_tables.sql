-- Phase 2 war-game cleanup, step 2 (Scott approved 2026-11-25 -- see
-- docs/specs/scenario-wargame-decisions.md for the classification and
-- confirmation that none of these are read by any edge function, app/,
-- components/, lib/, cron job, or other Postgres function/view).
--
-- scr_explain_capture / scr_perf_log: throwaway diagnostic tables created
-- during this session's rb_build_candidate_universe perf investigation.
-- scr_fwd_ret_mat_v2_backup: a backup snapshot, never read by anything.
-- scr_metric_recheck(_v2) / scr_pe0_recheck: a closed ttm_bug_investigation
-- debugging session.
-- scr_vm_*: a closed vm_exploratory value/momentum-factor pipeline,
-- confirmed to have no live Postgres function depending on it (unlike
-- scr_fwd_ret_mat_v2, which scr_sim_portfolio still reads -- that one was
-- re-locked down instead, see 20261125_scr_fwd_ret_mat_v2_relock.sql).
drop table if exists public.scr_explain_capture;
drop table if exists public.scr_fwd_ret_mat_v2_backup;
drop table if exists public.scr_metric_recheck;
drop table if exists public.scr_metric_recheck_v2;
drop table if exists public.scr_pe0_recheck;
drop table if exists public.scr_perf_log;
drop table if exists public.scr_vm_anchor_set;
drop table if exists public.scr_vm_benchmarks;
drop table if exists public.scr_vm_fallback_agg;
drop table if exists public.scr_vm_metric_all;
drop table if exists public.scr_vm_mom_m1;
drop table if exists public.scr_vm_mom_y1;
drop table if exists public.scr_vm_momentum_pct;
drop table if exists public.scr_vm_primary_agg;
drop table if exists public.scr_vm_raw_momentum;
drop table if exists public.scr_vm_raw_value;
drop table if exists public.scr_vm_sim_monthly;
drop table if exists public.scr_vm_spreads;
drop table if exists public.scr_vm_ttm_adhoc;
drop table if exists public.scr_vm_ttm_final;
drop table if exists public.scr_vm_uncov_anchor;
drop table if exists public.scr_vm_uncov_anchorset;
drop table if exists public.scr_vm_uncov_fallback;
drop table if exists public.scr_vm_uncov_primary;
drop table if exists public.scr_vm_uncovered;
drop table if exists public.scr_vm_value_composite;
drop table if exists public.scr_vm_value_composite_ind;

-- scr_capture_explain() only ever wrote to scr_explain_capture, dropped
-- above -- confirmed dead (zero callers in the repo, in any other Postgres
-- function body, or in any cron.job command) before dropping it.
drop function if exists public.scr_capture_explain(text, text);
