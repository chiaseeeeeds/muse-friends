-- 036: Someone has to stay home (V3, fourth V3 item, 8 Nov 2026).
-- Household-level limits the group agrees to: "one of us must
-- stay home" (stay_home) or "we cannot both use the car"
-- (exclusive). One row per rule. RLS ON with NO policies —
-- board-proxy only (the private_limits / effort_rules precedent).
-- A plan declares it uses a shared resource in
-- data.household_resource_id (validated by the proxy, not by a
-- foreign key: the resource is a rule, the plan is a post).
create table if not exists public.household_limits (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  name text not null check (char_length(name) >= 1 and char_length(name) <= 100),
  kind text not null check (kind in ('stay_home', 'exclusive')),
  member_ids uuid[] not null default '{}',
  min_at_home integer,
  created_by uuid references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
-- stay_home needs at least 2 members and a min_at_home in
-- 1..len(member_ids); exclusive must have min_at_home NULL.
alter table public.household_limits
  add constraint household_limits_members_check
  check (kind <> 'stay_home' or cardinality(member_ids) >= 2);
alter table public.household_limits
  add constraint household_limits_min_check
  check (
    (kind = 'stay_home' and min_at_home is not null and min_at_home >= 1 and min_at_home <= cardinality(member_ids))
    or (kind = 'exclusive' and min_at_home is null)
  );
-- One live rule per name per group (case-insensitive); a cleared
-- rule frees its name for reuse.
create unique index if not exists household_limits_live_name_unique
  on public.household_limits (group_id, lower(name)) where deleted_at is null;
create index if not exists household_limits_group_idx
  on public.household_limits (group_id) where deleted_at is null;
alter table public.household_limits enable row level security;
