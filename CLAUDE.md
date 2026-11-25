# Repo conventions

## Row Level Security

Every new `public` table must `enable row level security` and get a `<table>_read` policy (`FOR SELECT TO authenticated USING (true)` for shared/computed data, or `USING (user_id = auth.uid())` for user-owned data) in the **same migration** that creates the table. Never leave anon grants on a computed or reference table — writes go through `service_role` or a direct Postgres connection, both of which bypass RLS, so tables almost never need insert/update/delete policies.

Run `scripts/check-rls.sql` after any migration that adds a table; it fails (non-empty result) if any `public` table has RLS disabled. See `docs/specs/rls-lockdown-scr-tables.md` for the incident this guards against.

This applies to scratch/diagnostic tables too, not just real ones — a table created mid-debugging (a perf-log, an EXPLAIN capture, a one-off recheck) is still a `public` table `check-rls.sql` will flag. Before the session that created it ends, either give it RLS + `_read` like any other table, or drop it. Don't leave it unlocked "for now" — 27 of these accumulated silently before anyone noticed (2026-11-25 war-game cleanup).
