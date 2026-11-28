alter table public.scenarios
  add column if not exists resolution text,
  add column if not exists resolved_at timestamptz,
  add column if not exists resolution_note text;

alter table public.scenarios
  add constraint scenarios_resolution_check
  check (resolution is null or resolution in ('occurred', 'did_not_occur'));
