-- Make holdings (and the accounts / transactions / portfolio links around
-- them) strictly user-scoped, so each user only ever sees and links their
-- own rows.
--
-- 1. holdings_valued leaked across users. 20261028_security_advisor_fixes
--    set security_invoker = true, but 20261130_holdings_valued_lifetime_
--    cost_basis re-ran `create or replace view` without the option, which
--    resets reloptions. The view then ran as its owner (postgres), bypassing
--    RLS on holdings/transactions, and anon + authenticated both had SELECT
--    (plus write grants). Any signed-in user -- or the anon key -- could read
--    every user's positions, cost basis and gains. Any future
--    `create or replace view public.holdings_valued` MUST include
--    `with (security_invoker = true)`.
--
-- 2. RLS only checked each row's own user_id. Nothing stopped a user from
--    creating a holding pointing at another user's account_id, a transaction
--    pointing at another user's holding/cash holding, or a portfolio_holdings
--    row linking another user's holding into their own portfolio. Composite
--    (id, user_id) foreign keys now make the owner of the child row equal the
--    owner of the parent row, and the portfolio_holdings policy now checks
--    the holding's owner too.
--
-- 3. user_id defaults to auth.uid() so a client insert is always tied to the
--    creator even if it omits the column (RLS WITH CHECK still rejects any
--    other value).
--
-- Pre-checked in prod 2026-12-22: 0 holding/account, 0 transaction/holding,
-- 0 transaction/cash-holding and 0 portfolio_holdings owner mismatches, so
-- every constraint below validates against existing data.

-- ── 1. Re-secure holdings_valued ────────────────────────────────────────────
alter view public.holdings_valued set (security_invoker = true);
revoke all on public.holdings_valued from anon;
revoke insert, update, delete, truncate, references, trigger
  on public.holdings_valued from authenticated;
grant select on public.holdings_valued to authenticated;

-- ── 2. Owner-consistent foreign keys ───────────────────────────────────────
alter table public.accounts
  add constraint accounts_id_user_id_key unique (id, user_id);
alter table public.holdings
  add constraint holdings_id_user_id_key unique (id, user_id);

-- A holding's account must belong to the holding's owner. Deleting an
-- account still just detaches its holdings (matches the existing
-- holdings_account_id FK), clearing only account_id, never user_id.
alter table public.holdings
  add constraint holdings_account_owner_fkey
  foreign key (account_id, user_id) references public.accounts (id, user_id)
  on delete set null (account_id);

-- A sub-account's parent must belong to the same user.
alter table public.accounts
  add constraint accounts_parent_owner_fkey
  foreign key (parent_account_id, user_id) references public.accounts (id, user_id)
  on delete set null (parent_account_id);

-- A transaction's holding and its cash holding must belong to the
-- transaction's owner.
alter table public.transactions
  add constraint transactions_holding_owner_fkey
  foreign key (holding_id, user_id) references public.holdings (id, user_id)
  on delete cascade;
alter table public.transactions
  add constraint transactions_cash_holding_owner_fkey
  foreign key (cash_holding_id, user_id) references public.holdings (id, user_id);

-- ── 3. portfolio_holdings: both sides must be the caller's ─────────────────
drop policy if exists "users manage own portfolio_holdings" on public.portfolio_holdings;
create policy "users manage own portfolio_holdings" on public.portfolio_holdings
  for all to authenticated
  using (
    exists (select 1 from public.portfolios p
            where p.id = portfolio_holdings.portfolio_id and p.user_id = auth.uid())
    and exists (select 1 from public.holdings h
                where h.id = portfolio_holdings.holding_id and h.user_id = auth.uid())
  )
  with check (
    exists (select 1 from public.portfolios p
            where p.id = portfolio_holdings.portfolio_id and p.user_id = auth.uid())
    and exists (select 1 from public.holdings h
                where h.id = portfolio_holdings.holding_id and h.user_id = auth.uid())
  );

-- ── 4. Tie new rows to their creator by default ────────────────────────────
alter table public.accounts     alter column user_id set default auth.uid();
alter table public.holdings     alter column user_id set default auth.uid();
alter table public.transactions alter column user_id set default auth.uid();
alter table public.portfolios   alter column user_id set default auth.uid();
