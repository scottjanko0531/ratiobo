-- PPI series investigation, Step 1 (docs/specs/growth-inflation-indicator-gaps-decisions.md,
-- "PPI series switch: PPIACO -> PPIFIS" entry). New, parallel infrastructure
-- only -- does not touch macro_indicators' existing "PPI (YoY)" row, any
-- regime composite, or any live threshold.
--
-- Spliced history for backtests/charts: PPIFIS (SA, real headline "PPI
-- Final Demand", starts Nov 2009 -- first full trailing-YoY point is Nov
-- 2010) from Nov 2010 onward, WPSFD49207 (SA, "Final Demand: Finished
-- Goods", real history back to Apr 1947) before that. splice_source
-- records which underlying series each point came from.

create table if not exists public.ppi_final_demand_spliced_history (
  period_date date primary key,
  yoy_pct numeric,
  index_value numeric,
  splice_source text not null check (splice_source in ('ppifis', 'wpsfd49207')),
  inserted_at timestamptz not null default now()
);

alter table public.ppi_final_demand_spliced_history enable row level security;
drop policy if exists ppi_final_demand_spliced_history_read on public.ppi_final_demand_spliced_history;
create policy ppi_final_demand_spliced_history_read on public.ppi_final_demand_spliced_history
  for select to authenticated using (true);
