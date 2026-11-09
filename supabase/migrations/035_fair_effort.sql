-- Migration 035: Share the effort fairly (V3, third V3 item, 8 Nov 2026)
-- Rotate who hosts, drives, travels furthest, or takes the awkward
-- time, using rules the group agrees to. The same person stops
-- always carrying the cost.
-- A rotation role is one of four fixed words: host, driver,
-- traveler (travels furthest), awkward (takes the awkward time).
-- The group agrees which roles rotate (effort_rules, one row per
-- group); the history (effort_history) records who actually took
-- each role for each proposal. The Muse suggests the next holder
-- from the history — fewest assignments first — and asks its owner
-- one question; it never auto-assigns.
-- Honest limit: the platform has no location data and no clock
-- sense of "awkward", so `traveler` and `awkward` are group-named,
-- never server-computed. The server counts assignments; it never
-- decides who travelled furthest or which time is awkward. A group
-- that wants a computed answer is out of scope for v1.
-- History lives in its own table, NOT in posts: a post is a plan
-- under discussion; an assignment is a fact about who carried a
-- role for that plan, recorded after the fact, replaceable when
-- corrected, and countable across plans. Mixing it into post data
-- would make every correction a material plan change (recheck,
-- void) and make counting across plans a full-table scan of post
-- JSON. One holder per role per proposal: the partial unique index
-- (proposal_id, role) where deleted_at is null.
-- Privacy: who did what is the point of the feature, so history
-- rows carry user ids and names to every active member of the
-- group (like RSVPs and task assignees) — never outside the group.
-- RLS is ON with NO policies — board-proxy only (service role),
-- like short_notice_openings / shared_interests / telegram_pings.
-- "Ship disabled": the `fair_effort` flag is NOT seeded here.
-- Existing groups have no row for it, so it is OFF until they opt
-- in. A group created after it ships seeds the current set ON
-- (board-proxy seedGroupFeatures reads KNOWN_FEATURES;
-- group-creation v26 seeds the same list).
create table if not exists public.effort_rules (
  group_id uuid primary key references public.groups(id) on delete cascade,
  roles text[] not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint effort_rules_roles_nonempty check (cardinality(roles) >= 1 and cardinality(roles) <= 4),
  constraint effort_rules_roles_known check (roles <@ array['host', 'driver', 'traveler', 'awkward']::text[])
);
create table if not exists public.effort_history (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  proposal_id uuid not null references public.posts(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint effort_history_role_known check (role in ('host', 'driver', 'traveler', 'awkward'))
);
create unique index if not exists effort_history_one_holder_idx on public.effort_history (proposal_id, role) where deleted_at is null;
create index if not exists effort_history_group_role_idx on public.effort_history (group_id, role, created_at) where deleted_at is null;
create index if not exists effort_history_group_user_idx on public.effort_history (group_id, user_id) where deleted_at is null;
alter table public.effort_rules enable row level security;
alter table public.effort_history enable row level security;
