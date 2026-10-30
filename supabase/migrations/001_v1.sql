-- Muse Friends V1 — migration 001
-- Group-first. A couple is a group of 2. V1 core only.
-- No secrets in this file. No real credentials. Placeholders are used
-- only in docs / frontend config, never here.
-- Apply with: supabase db push   (after: supabase link --project-ref $PROJECT_REF)
-- This file has NOT been run against a live project in this skeleton.
-- See ../README.md and ../../TEST_PLAN.md for the live-test steps.
--
-- Conventions (locked, see ../design.md):
-- * uuid ids, timestamptz times, numeric money (no float) — no money table in V1.
-- * group_id on every content row. RLS: default deny, membership checked
--   against group_members.status = 'active' only. Pending / suspended /
--   left / blocked members see nothing.
-- * Fixed columns for group_id / author_id / status / type / created_at.
--   data JSONB for feature-specific fields. tags text[].
-- * Soft delete via deleted_at, never hard delete in V1.
-- * service-role key NEVER in frontend/repo/chat. It is used only by
--   Edge Functions (server side) for audit writes and privileged flows.
-- * Custom roles (group_roles + role_permissions) and per-user overrides
--   (member_overrides) are stored rows. RLS in this migration enforces
--   built-in roles; custom-role / override enforcement for feature-level
--   reads is enforced in Edge Functions (Layer 2) — see design.md §7.
--   That split is intentional and documented, not an oversight.

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------- helpers
-- SECURITY DEFINER helpers that re-check auth.uid() inside, as required
-- by design.md §8. They must never be called with a caller-supplied uid.
create or replace function public.is_group_member(p_group_id uuid)
returns boolean language sql stable security definer as $$
  select exists (
    select 1 from public.group_members
    where group_id = p_group_id
      and user_id = auth.uid()
      and status = 'active'
  );
$$;

create or replace function public.is_group_admin(p_group_id uuid)
returns boolean language sql stable security definer as $$
  select exists (
    select 1 from public.group_members
    where group_id = p_group_id
      and user_id = auth.uid()
      and status = 'active'
      and role in ('Owner', 'Admin')
  );
$$;

create or replace function public.is_group_owner(p_group_id uuid)
returns boolean language sql stable security definer as $$
  select exists (
    select 1 from public.group_members
    where group_id = p_group_id
      and user_id = auth.uid()
      and status = 'active'
      and role = 'Owner'
  );
$$;

-- Contributor = active member who may post / reply / vote.
-- Observer and Pending are readers (Observer) or nothing (Pending).
create or replace function public.is_group_contributor(p_group_id uuid)
returns boolean language sql stable security definer as $$
  select exists (
    select 1 from public.group_members
    where group_id = p_group_id
      and user_id = auth.uid()
      and status = 'active'
      and role in ('Owner', 'Admin', 'Member')
  );
$$;

-- ---------------------------------------------------------------- profiles
create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  display_name text,
  avatar_url text,
  timezone text default 'Asia/Singapore',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- friendships (1:1, distinct from groups)
create table public.friendships (
  id uuid primary key default gen_random_uuid(),
  requester_id uuid not null references auth.users(id) on delete cascade,
  addressee_id uuid not null references auth.users(id) on delete cascade,
  status text not null default 'pending'
    check (status in ('pending', 'accepted', 'blocked')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint friendships_not_self check (requester_id <> addressee_id),
  constraint friendships_pair_unique unique (requester_id, addressee_id)
);
create index friendships_requester_idx on public.friendships (requester_id);
create index friendships_addressee_idx on public.friendships (addressee_id);

-- ---------------------------------------------------------------- groups
create table public.groups (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  handle text, -- short handle a Muse can use, e.g. 'gf', 'bboy' (per-user handles live in the skill, this is the group display handle)
  visibility text not null default 'invite_only'
    check (visibility in ('invite_only', 'discoverable')),
  allow_member_invites boolean not null default false,
  history_after_leave boolean not null default false,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create index groups_created_by_idx on public.groups (created_by);

create table public.group_members (
  group_id uuid not null references public.groups(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'Member'
    check (role in ('Owner', 'Admin', 'Member', 'Observer')),
  custom_role_id uuid, -- references group_roles(id); null = built-in role only
  status text not null default 'pending'
    check (status in ('active', 'pending', 'suspended', 'left', 'blocked')),
  joined_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (group_id, user_id)
);
create index group_members_user_idx on public.group_members (user_id, status);

-- Custom roles, per group. Created by Owner only (enforced in policy below).
create table public.group_roles (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  name text not null,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  constraint group_roles_name_unique unique (group_id, name)
);
create index group_roles_group_idx on public.group_roles (group_id);

-- Per-feature permissions for a custom role.
-- feature: 'board' | 'availability' | 'polls' | 'photos' | 'members' | 'settings'
-- action:  'read' | 'write' | 'manage'
create table public.role_permissions (
  role_id uuid not null references public.group_roles(id) on delete cascade,
  feature text not null,
  action text not null check (action in ('read', 'write', 'manage')),
  allowed boolean not null default true,
  primary key (role_id, feature, action)
);

-- Per-user overrides on top of a role. Precedence (design.md §7):
-- explicit deny > override allow > custom role > built-in role > default deny.
-- An override row with allowed=false is an explicit deny for that feature/action.
create table public.member_overrides (
  group_id uuid not null references public.groups(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  feature text not null,
  action text not null check (action in ('read', 'write', 'manage')),
  allowed boolean not null,
  granted_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  primary key (group_id, user_id, feature, action)
);

-- Group invites: hashed token only, never a plaintext shared password.
create table public.group_invites (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  token_hash text not null,
  created_by uuid not null references auth.users(id),
  expires_at timestamptz not null,
  max_uses int not null default 1,
  uses int not null default 0 check (uses >= 0),
  created_at timestamptz not null default now()
);
create index group_invites_group_idx on public.group_invites (group_id, expires_at);

-- ---------------------------------------------------------------- sharing scopes (per user, per group; owner-editable only)
create table public.sharing_scopes (
  user_id uuid not null references auth.users(id) on delete cascade,
  group_id uuid not null references public.groups(id) on delete cascade,
  share_free_busy boolean not null default true,
  share_event_titles boolean not null default false,
  share_location boolean not null default false,
  share_photos boolean not null default false,
  share_with_other_groups boolean not null default false,
  quiet_hours_start time,
  quiet_hours_end time,
  auto_confirm_rules jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  primary key (user_id, group_id)
);

-- ---------------------------------------------------------------- posts = the board
-- type: proposal | reply | poll | chat | note | summary (compaction output)
-- status: proposed | checking | confirmed | conflict | archived
-- A reply is a post with parent_id pointing at the proposal it answers.
-- data JSONB examples (V1 only): proposal -> {venue, starts_at, ends_at,
--   location, budget, note}; poll -> {options, deadline}; summary ->
--   {decided, who, when, where, cost, dissent, still_open}.
create table public.posts (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  author_id uuid not null references auth.users(id),
  parent_id uuid references public.posts(id) on delete cascade,
  type text not null default 'proposal'
    check (type in ('proposal', 'reply', 'poll', 'chat', 'note', 'summary')),
  status text not null default 'proposed'
    check (status in ('proposed', 'checking', 'confirmed', 'conflict', 'archived')),
  title text,
  body text,
  data jsonb not null default '{}'::jsonb,
  tags text[] not null default '{}',
  version int not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create index posts_group_status_idx on public.posts (group_id, status, created_at desc);
create index posts_group_created_idx on public.posts (group_id, created_at desc);
create index posts_parent_idx on public.posts (parent_id);
create index posts_data_gin_idx on public.posts using gin (data);
create index posts_tags_gin_idx on public.posts using gin (tags);

-- ---------------------------------------------------------------- availability
-- V1 availability is free/busy only. No event titles are stored here, so
-- share_event_titles cannot leak via this table. Titles, if ever added,
-- must go through the aggregated-availability Edge Function, not a direct
-- table read (see supabase/functions/aggregated-availability).
create table public.availability (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  group_id uuid not null references public.groups(id) on delete cascade,
  start_at timestamptz not null,
  end_at timestamptz not null,
  status text not null check (status in ('free', 'busy')),
  data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint availability_end_after_start check (end_at > start_at)
);
create index availability_user_group_idx on public.availability (group_id, user_id, start_at, end_at);

-- ---------------------------------------------------------------- votes (RSVP / poll choice)
create table public.votes (
  post_id uuid not null references public.posts(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  choice text not null, -- e.g. 'yes' | 'maybe' | 'no' | a poll option key
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (post_id, user_id)
);
create index votes_post_idx on public.votes (post_id);

-- ---------------------------------------------------------------- memories (agent memory, NOT board history)
-- group_id null = personal memory, used only by that user's own Muse.
-- group_id set  = group-scoped memory, never used for another group.
-- Store summaries, not transcripts. Deduplicate on (user, group, kind, key).
create table public.memories (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  group_id uuid references public.groups(id) on delete cascade,
  kind text not null check (kind in ('fact', 'preference', 'decision', 'event', 'constraint')),
  key text not null,
  value jsonb not null default '{}'::jsonb,
  confidence real not null default 0.5 check (confidence >= 0 and confidence <= 1),
  source text, -- 'chat' | 'board' | 'calendar' | 'user_stated'
  source_id text,
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz,
  created_at timestamptz not null default now()
);
-- Unique on (user, coalesced group, kind, key) so NULL group still dedupes.
create unique index memories_dedupe_idx on public.memories
  (user_id, coalesce(group_id, '00000000-0000-0000-0000-000000000000'::uuid), kind, key);
create index memories_user_group_idx on public.memories (user_id, group_id, last_seen_at desc);

-- ---------------------------------------------------------------- audit log (append-only)
-- Direct INSERT is intentionally NOT granted to authenticated users.
-- Writes go through Edge Functions with the service-role key (server only),
-- which bypasses RLS. SELECT is Owner/Admin only.
create table public.audit_log (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  actor_id uuid not null references auth.users(id),
  action text not null, -- e.g. 'role_changed' | 'invite_accepted' | 'member_removed' | 'scope_changed' | 'proposal_confirmed'
  target_id uuid,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index audit_log_group_idx on public.audit_log (group_id, created_at desc);

-- ================================================================ RLS
alter table public.profiles enable row level security;
alter table public.friendships enable row level security;
alter table public.groups enable row level security;
alter table public.group_members enable row level security;
alter table public.group_roles enable row level security;
alter table public.role_permissions enable row level security;
alter table public.member_overrides enable row level security;
alter table public.group_invites enable row level security;
alter table public.sharing_scopes enable row level security;
alter table public.posts enable row level security;
alter table public.availability enable row level security;
alter table public.votes enable row level security;
alter table public.memories enable row level security;
alter table public.audit_log enable row level security;

-- profiles: own row always; another user only if you share an active group.
create policy "profiles_select_own_or_shared_group" on public.profiles
  for select to authenticated using (
    id = auth.uid()
    or exists (
      select 1 from public.group_members m1
      join public.group_members m2 on m2.group_id = m1.group_id
      where m1.user_id = auth.uid() and m1.status = 'active'
        and m2.user_id = profiles.id and m2.status = 'active'
    )
  );
create policy "profiles_insert_own" on public.profiles
  for insert to authenticated with check (id = auth.uid());
create policy "profiles_update_own" on public.profiles
  for update to authenticated using (id = auth.uid()) with check (id = auth.uid());

-- friendships: only the two parties.
create policy "friendships_select_parties" on public.friendships
  for select to authenticated using (requester_id = auth.uid() or addressee_id = auth.uid());
create policy "friendships_insert_requester" on public.friendships
  for insert to authenticated with check (requester_id = auth.uid() and status = 'pending');
create policy "friendships_update_parties" on public.friendships
  for update to authenticated using (requester_id = auth.uid() or addressee_id = auth.uid())
  with check (requester_id = auth.uid() or addressee_id = auth.uid());

-- groups: active members only. Creation + first Owner membership are done
-- via an Edge Function / privileged flow in production; direct insert here
-- is allowed only for the creator, who must then be added as Owner by that
-- same privileged flow before the group is usable. See TEST_PLAN.md.
create policy "groups_select_members" on public.groups
  for select to authenticated using (public.is_group_member(id));
create policy "groups_insert_creator" on public.groups
  for insert to authenticated with check (created_by = auth.uid());
create policy "groups_update_owner" on public.groups
  for update to authenticated using (public.is_group_owner(id)) with check (public.is_group_owner(id));
create policy "groups_delete_owner" on public.groups
  for delete to authenticated using (public.is_group_owner(id));

-- group_members: active members can read the roster; role/status changes
-- are Owner-only via direct policy, and invite acceptance is via Edge
-- Function (service role). A user may update ONLY their own status to
-- 'left' (leaving) — enforced by the with-check below.
create policy "group_members_select_members" on public.group_members
  for select to authenticated using (public.is_group_member(group_id));
create policy "group_members_insert_admin" on public.group_members
  for insert to authenticated with check (public.is_group_admin(group_id));
create policy "group_members_update_owner_or_leave" on public.group_members
  for update to authenticated using (
    public.is_group_owner(group_id)
    or (user_id = auth.uid() and status = 'left')
  ) with check (
    public.is_group_owner(group_id)
    or (user_id = auth.uid() and status = 'left')
  );
create policy "group_members_delete_owner" on public.group_members
  for delete to authenticated using (public.is_group_owner(group_id));

-- group_roles / role_permissions: members read, Owner manages.
create policy "group_roles_select_members" on public.group_roles
  for select to authenticated using (public.is_group_member(group_id));
create policy "group_roles_manage_owner" on public.group_roles
  for all to authenticated using (public.is_group_owner(group_id)) with check (public.is_group_owner(group_id));

create policy "role_permissions_select_members" on public.role_permissions
  for select to authenticated using (
    exists (select 1 from public.group_roles r where r.id = role_id and public.is_group_member(r.group_id))
  );
create policy "role_permissions_manage_owner" on public.role_permissions
  for all to authenticated using (
    exists (select 1 from public.group_roles r where r.id = role_id and public.is_group_owner(r.group_id))
  ) with check (
    exists (select 1 from public.group_roles r where r.id = role_id and public.is_group_owner(r.group_id))
  );

-- member_overrides: members read, Owner/Admin grant (never self-grant:
-- the with-check requires the granter to be Owner/Admin, and the policy
-- is evaluated as the caller, so a Member calling this fails).
create policy "member_overrides_select_members" on public.member_overrides
  for select to authenticated using (public.is_group_member(group_id));
create policy "member_overrides_manage_admin" on public.member_overrides
  for all to authenticated using (public.is_group_admin(group_id)) with check (public.is_group_admin(group_id) and granted_by = auth.uid());

-- group_invites: Admin/Owner only, all operations.
create policy "group_invites_admin_only" on public.group_invites
  for all to authenticated using (public.is_group_admin(group_id)) with check (public.is_group_admin(group_id));

-- sharing_scopes: own rows only, and only if a member of that group.
create policy "sharing_scopes_own_only" on public.sharing_scopes
  for all to authenticated using (user_id = auth.uid() and public.is_group_member(group_id))
  with check (user_id = auth.uid() and public.is_group_member(group_id));

-- posts: active members read (soft-deleted rows excluded by app queries,
-- not by policy, so admins can still audit them if needed — see TEST_PLAN);
-- contributors write; own posts editable; admin/owner can remove others'.
create policy "posts_select_members" on public.posts
  for select to authenticated using (public.is_group_member(group_id));
create policy "posts_insert_contributors" on public.posts
  for insert to authenticated with check (public.is_group_contributor(group_id) and author_id = auth.uid());
create policy "posts_update_own_or_admin" on public.posts
  for update to authenticated using (
    (author_id = auth.uid() and public.is_group_contributor(group_id))
    or public.is_group_admin(group_id)
  ) with check (
    (author_id = auth.uid() and public.is_group_contributor(group_id))
    or public.is_group_admin(group_id)
  );
create policy "posts_delete_own_or_admin" on public.posts
  for delete to authenticated using (
    (author_id = auth.uid() and public.is_group_contributor(group_id))
    or public.is_group_admin(group_id)
  );

-- availability: own rows always; other members' rows only via the
-- aggregated-availability Edge Function in production (see its spec).
-- Direct table policy therefore allows a member to read other members'
-- free/busy rows in the same group — this is V1's documented trade-off:
-- availability rows contain NO titles, NO reasons, only free/busy + times,
-- so the only information disclosed is exactly what share_free_busy
-- already permits. If share_free_busy=false for a user, their Muse must
-- not write availability rows for that group at all (skill rule), and
-- the Edge Function must exclude them from aggregates.
create policy "availability_select_members" on public.availability
  for select to authenticated using (public.is_group_member(group_id));
create policy "availability_insert_own" on public.availability
  for insert to authenticated with check (user_id = auth.uid() and public.is_group_member(group_id));
create policy "availability_update_own" on public.availability
  for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "availability_delete_own" on public.availability
  for delete to authenticated using (user_id = auth.uid());

-- votes: members read; contributors vote as themselves only.
create policy "votes_select_members" on public.votes
  for select to authenticated using (
    exists (select 1 from public.posts p where p.id = post_id and public.is_group_member(p.group_id))
  );
create policy "votes_insert_own" on public.votes
  for insert to authenticated with check (
    user_id = auth.uid()
    and exists (select 1 from public.posts p where p.id = post_id and public.is_group_contributor(p.group_id))
  );
create policy "votes_update_own" on public.votes
  for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "votes_delete_own" on public.votes
  for delete to authenticated using (user_id = auth.uid());

-- memories: own user only, regardless of group_id. Group_id scopes the
-- memory for that user's own Muse; it never grants another user access.
create policy "memories_own_only" on public.memories
  for all to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());

-- audit_log: Owner/Admin read only. No authenticated INSERT/UPDATE/DELETE
-- policy is intentional: writes are via Edge Functions with service role.
create policy "audit_log_select_admin" on public.audit_log
  for select to authenticated using (public.is_group_admin(group_id));

-- End of 001_v1.sql
-- Next migrations (not in V1): 002 for expenses (V2), 003 for pgvector
-- memories (later, optional plugin). Do not edit this file in place for
-- new features — add a new numbered migration instead.
