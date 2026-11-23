-- Phase 2 of docs/specs/rule-breaker-rule-based-universe.md, item 3:
-- a manual override list rb_build_candidate_universe skips regardless of
-- what the rbu_v1 rule would otherwise compute for that symbol.
create table if not exists public.rb_universe_exclusions (
  symbol text primary key,
  reason text not null,
  added_at timestamptz not null default now(),
  added_by text not null
);

alter table public.rb_universe_exclusions enable row level security;

drop policy if exists rb_universe_exclusions_read on public.rb_universe_exclusions;
create policy rb_universe_exclusions_read on public.rb_universe_exclusions
  for select to authenticated using (true);

insert into public.rb_universe_exclusions (symbol, reason, added_by)
values
  ('KMT', 'excluded by Scott', 'scott'),
  ('LBTYA', 'excluded by Scott', 'scott'),
  ('COUR', 'excluded by Scott', 'scott'),
  ('GPN', 'excluded by Scott', 'scott')
on conflict (symbol) do nothing;
