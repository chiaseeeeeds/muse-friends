-- 019_expenses.sql — Shared expenses (V2, twelfth V2 feature, 7 Nov 2026)
--
-- One flat `expenses` table — a shared expense a group tracks
-- together: who paid, who owes what (the split), and whether it is
-- settled. No list container (unlike Shared lists / Tasks): an
-- expense IS the item, and this is exactly the v1 data model in
-- design.md: `expenses` (group_id, payer_id, amount, split JSONB,
-- settled).
--
-- amount: numeric(12,2), never float (design.md money rule);
--   the server validates at most 2 decimal places and refuses a
--   3-decimal amount rather than silently rounding it.
-- currency: 3-letter ISO code, uppercased server-side, default SGD.
--   No FX conversion in v1 — balances are per currency and never
--   mix currencies.
-- split: JSONB, one of three shapes, all validated server-side in
--   integer cents (shares are computed by the server, never trusted
--   from the client):
--     equal:   {type: "equal", participants: [user_id, ...]}
--     custom:  {type: "custom", shares: [{user_id, amount}, ...]}
--              — shares must sum exactly to the amount.
--     by_item: {type: "by_item", items: [{label, amount,
--              participants: [user_id, ...]}, ...]}
--              — item amounts must sum exactly to the amount.
-- settled: boolean + settled_at / settled_by. Settlement itself
--   happens outside the app (design.md) — this flag only records
--   that the group considers it done.
-- deleted_at: soft delete (remove-expense). No hard-delete endpoint
--   in v1. No undelete either — create a new expense.
--
-- Limits (enforced server-side): 200 live expenses per group.
--
-- "Ship disabled" (Feature flags, V2): the `expenses` flag is NOT
-- seeded here. Existing groups have no row for it, so it is OFF
-- until they opt in. A group created after it ships seeds the
-- current set ON (board-proxy seedGroupFeatures reads
-- KNOWN_FEATURES; group-creation v8 seeds the same list).
--
-- Expenses are NOT posts: they never appear in the transcript or
-- the digest (both are posts-based). The PWA has its own Expenses
-- section, and the Muse reads them with list-expenses.

create table public.expenses (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  created_by uuid not null references auth.users(id),
  title text not null check (char_length(title) >= 1),
  note text,
  payer_id uuid not null references auth.users(id),
  amount numeric(12,2) not null check (amount > 0),
  currency text not null default 'SGD' check (char_length(currency) = 3),
  split jsonb not null,
  settled boolean not null default false,
  settled_at timestamptz,
  settled_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

alter table public.expenses enable row level security;

-- expenses: any active member of the group can read its expenses
-- (the PWA "Expenses" section lists them). Writes go through
-- board-proxy only (service role bypasses RLS); there is
-- deliberately no write policy for direct access.
create policy "expenses_select_member" on public.expenses
  for select to authenticated using (
    exists (
      select 1 from public.group_members m
      where m.group_id = expenses.group_id
        and m.user_id = auth.uid()
        and m.status = 'active'
    )
  );

create index expenses_group_idx on public.expenses (group_id, created_at);
