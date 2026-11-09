-- 014_structured_pings.sql — Structured Muse pings with action buttons
-- (V2, fourth V2 feature, 7 Nov 2026)
--
-- The ping itself is a Muse-chat message — the server cannot force a
-- Muse to send or withhold one. The enforceable server surface is the
-- per-owner queue the Muse pings from (board-proxy `pending-decisions`)
-- plus the snooze store below. The queue contains ONLY decision-needed
-- / confirmed / deadline / conflict items, so a Muse that pings from
-- the queue can never ping for an intermediate reply — those never
-- enter the queue.
--
-- ping_snoozes: one row per (user, group, post). post_id NULL means a
-- group-level snooze (the whole group ping is held). snoozed_until is
-- set by the caller (the Muse, in the owner's timezone); the server
-- only validates it is in the future and at most 7 days out. A snooze
-- is the caller's own row only — the proxy only ever touches the
-- caller's rows, and RLS below enforces the same for direct access.
-- ping_enabled on sharing_scopes is the per-group ping toggle (default
-- true): when false the Muse does not ping for that group at all. The
-- PWA Settings/scopes section sets it ("Ping me for this group").

create table public.ping_snoozes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  group_id uuid not null references public.groups(id) on delete cascade,
  post_id uuid references public.posts(id) on delete cascade,
  snoozed_until timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index ping_snoozes_user_group_idx on public.ping_snoozes (user_id, group_id);
create index ping_snoozes_expiry_idx on public.ping_snoozes (snoozed_until);
-- One snooze per (user, group, post). Postgres treats NULLs as distinct
-- in a unique constraint, so the group-level (post_id NULL) case needs
-- its own partial index; the per-post case gets the other one.
create unique index ping_snoozes_one_per_post on public.ping_snoozes (user_id, group_id, post_id) where post_id is not null;
create unique index ping_snoozes_one_per_group on public.ping_snoozes (user_id, group_id) where post_id is null;

alter table public.ping_snoozes enable row level security;

-- ping_snoozes: a user sees and manages only their own rows.
create policy "ping_snoozes_select_own" on public.ping_snoozes
  for select to authenticated using (user_id = auth.uid());
create policy "ping_snoozes_insert_own" on public.ping_snoozes
  for insert to authenticated with check (user_id = auth.uid());
create policy "ping_snoozes_update_own" on public.ping_snoozes
  for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "ping_snoozes_delete_own" on public.ping_snoozes
  for delete to authenticated using (user_id = auth.uid());

alter table public.sharing_scopes add column ping_enabled boolean not null default true;
