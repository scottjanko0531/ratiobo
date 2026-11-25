-- Re-closes a regression of docs/specs/rls-lockdown-scr-tables.md /
-- 20261113_rls_lockdown_scr_tables.sql: that migration enabled RLS +
-- revoked anon + added the _read policy on scr_fwd_ret_mat_v2 (among
-- others), but scripts/scr_scoring/phase4c_tests/
-- fwd_ret_build_v2_broad_liquid.sql later did `drop table if exists
-- scr_fwd_ret_mat_v2; create table scr_fwd_ret_mat_v2 (...)` to rebuild it
-- with a broader/more-liquid universe -- which silently discards RLS and
-- grants, since CREATE TABLE never inherits a dropped table's security
-- state. Confirmed via scripts/check-rls.sql (Phase 2 war-game cleanup,
-- 2026-11-25): RLS was off and anon still held full DML on this table.
--
-- Still read by a real function (public.scr_sim_portfolio, both overloads
-- -- a backtest/holdout simulator invoked manually via
-- scripts/scr_scoring/phase4c_tests/{portfolio_simulator,holdout_run}.sql
-- and scripts/scr_scoring/vm_exploratory/vm_sim_run.sql), so this is a
-- re-lock, not a drop candidate -- see the Phase 2 cleanup classification
-- in docs/specs/scenario-wargame-decisions.md.
alter table public.scr_fwd_ret_mat_v2 enable row level security;
revoke all on table public.scr_fwd_ret_mat_v2 from anon;
revoke insert, update, delete, truncate, references, trigger on table public.scr_fwd_ret_mat_v2 from authenticated;
drop policy if exists scr_fwd_ret_mat_v2_read on public.scr_fwd_ret_mat_v2;
create policy scr_fwd_ret_mat_v2_read on public.scr_fwd_ret_mat_v2 for select to authenticated using (true);
