-- 022_settle_up.sql — Expenses settle-up enhancement (7 Nov 2026).
-- 1. Per-group exchange-rate logging setting: a column on groups, where
--    the other group-level settings live (visibility, allow_member_invites,
--    history_after_leave, migration 001). Default OFF.
-- 2. exchange_rates: one logged rate per (group, day, currency pair).
--    Manual entry only — no live FX API in v1. Upsert on the unique key
--    replaces the rate for that day+pair. RLS: member-read only, writes
--    go through board-proxy only (same pattern as expenses, migration 019).
alter table public.groups add column if not exists exchange_rate_logging boolean not null default false;

create table if not exists public.exchange_rates (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id),
  rate_date date not null,
  from_currency text not null check (from_currency ~ '^[A-Z]{3}$'),
  to_currency text not null check (to_currency ~ '^[A-Z]{3}$'),
  rate numeric(18,8) not null check (rate > 0),
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint exchange_rates_pair_different check (from_currency <> to_currency),
  constraint exchange_rates_one_per_day_pair unique (group_id, rate_date, from_currency, to_currency)
);
create index if not exists exchange_rates_group_date_idx on public.exchange_rates (group_id, rate_date);
alter table public.exchange_rates enable row level security;
do $$
begin
  if not exists (
    select 1 from pg_policies where schemaname = 'public' and tablename = 'exchange_rates' and policyname = 'exchange_rates_member_read'
  ) then
    create policy exchange_rates_member_read on public.exchange_rates for select using (
      exists (select 1 from public.group_members gm where gm.group_id = exchange_rates.group_id and gm.user_id = auth.uid() and gm.status = 'active')
    );
  end if;
end $$;
