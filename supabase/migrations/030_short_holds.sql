-- Migration 030: Short holds while deciding (§11 V2, 7 Nov 2026)
-- Briefly hold a candidate time for one group while the Muses talk,
-- so two groups cannot easily claim the same person at once.
-- A hold is a server-side record with an expiry: live iff
-- expires_at > now() (that IS the automatic release — no cron, no
-- sweeper; place-hold lazily deletes expired rows for the held user).
-- A hold is shown only as 'held' (never who or why): RLS is ON with
-- NO policies — board-proxy only (service role), like
-- webhook_endpoints / api_tokens. The proxy returns opaque windows
-- (start/end/expires, held: true) and never user_id / created_by.
create table if not exists public.time_holds (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  created_by uuid not null references auth.users(id) on delete cascade,
  start_at timestamptz not null,
  end_at timestamptz not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint time_holds_window check (start_at < end_at),
  constraint time_holds_expiry check (expires_at > created_at)
);
create index if not exists time_holds_user_expiry_idx on public.time_holds (user_id, expires_at);
create index if not exists time_holds_group_expiry_idx on public.time_holds (group_id, expires_at);
alter table public.time_holds enable row level security;
