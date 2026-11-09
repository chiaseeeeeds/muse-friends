-- Muse Friends V1 — migration 009: G8 permissions enforcement
-- Custom roles + per-user overrides + auto-confirm rule validation,
-- enforced in RLS (Layer 1) as well as in board-proxy (Layer 2).
--
-- Precedence (identical in SQL here and in board-proxy TS):
--   1. Not an active member -> deny.
--   2. member_overrides row (feature, action) allowed=false -> DENY.
--   3. member_overrides row allowed=true -> ALLOW.
--   4. member's custom_role_id set -> role_permissions row (feature,
--      action): if a row exists, its allowed value wins; if no row,
--      fall through.
--   5. Built-in role default: Owner/Admin/Member = board+availability
--      read+write; Observer = read only.
--   6. Default deny.
--
-- Auto-confirm rules: validated by valid_auto_confirm_rules() and by
-- the CHECK constraint below. '{}' is NOT a valid value after this
-- migration; the data fix rewrites it first. The column DEFAULT is
-- also changed, because new sharing_scopes rows (created on group
-- creation) would otherwise insert '{}' and violate the CHECK.
-- The server NEVER confirms on a member's behalf using their rule:
-- board-proxy only validates rule shape on set and existence+enabled
-- on confirm. Matching a rule to a proposal window is the Muse's job.

-- ---------------------------------------------------------------- data fix
-- All live rows currently hold '{}' (verified 6 Nov 2026 before applying:
-- 6 rows, all '{}', no other values). Rewrite them to the valid empty set.
update public.sharing_scopes
  set auto_confirm_rules = '{"version":1,"rules":[]}'::jsonb
  where auto_confirm_rules = '{}'::jsonb;

-- ---------------------------------------------------------------- helpers
-- Built-in role defaults. Must reproduce pre-G8 behaviour exactly:
-- Owner/Admin/Member read+write board and availability; Observer read
-- only; anything else (incl. unknown feature/action) false.
create or replace function public.builtin_permission(p_role text, p_feature text, p_action text)
returns boolean language sql immutable as $$
  select case
    when p_feature in ('board', 'availability') and p_action in ('read', 'write') then
      case
        when p_role in ('Owner', 'Admin', 'Member') then true
        when p_role = 'Observer' and p_action = 'read' then true
        else false
      end
    else false
  end;
$$;

-- Auto-confirm rule-set validation (v1 format). Top level:
-- {"version": 1, "rules": [...]}. version required, must equal 1.
-- rules required, array, max 10 entries. NO extra keys at top level
-- or per rule. Each rule: id required string 1-40 chars ^[a-z0-9_-]+$,
-- unique within the set; days optional array of 1-7 lowercase 3-letter
-- codes from mon..sun, no duplicates; start_time/end_time optional
-- "HH:MM" 24h, start_time < end_time if both present; requires_free
-- optional boolean (default true); max_duration_minutes optional
-- integer 5-1440; enabled optional boolean (default true). Empty
-- rules array is valid. Any violation -> false, never silently fixed.
create or replace function public.valid_auto_confirm_rules(p_rules jsonb)
returns boolean language plpgsql immutable as $$
declare
  v_rules jsonb;
  v_rule jsonb;
  v_id text;
  v_days jsonb;
  v_day text;
  v_start text;
  v_end text;
  v_maxdur_text text;
  v_ids text[] := '{}';
  v_i int;
  v_j int;
begin
  if p_rules is null then return false; end if;
  if jsonb_typeof(p_rules) <> 'object' then return false; end if;
  if not (p_rules ? 'version' and p_rules ? 'rules') then return false; end if;
  if exists (select 1 from jsonb_object_keys(p_rules) k where k not in ('version', 'rules')) then return false; end if;
  if jsonb_typeof(p_rules->'version') <> 'number' then return false; end if;
  if (p_rules->>'version') <> '1' then return false; end if;
  if jsonb_typeof(p_rules->'rules') <> 'array' then return false; end if;
  v_rules := p_rules->'rules';
  if jsonb_array_length(v_rules) > 10 then return false; end if;
  for v_i in 0 .. jsonb_array_length(v_rules) - 1 loop
    v_rule := v_rules->v_i;
    if jsonb_typeof(v_rule) <> 'object' then return false; end if;
    if exists (select 1 from jsonb_object_keys(v_rule) k where k not in ('id', 'days', 'start_time', 'end_time', 'requires_free', 'max_duration_minutes', 'enabled')) then return false; end if;
    if not (v_rule ? 'id') then return false; end if;
    if jsonb_typeof(v_rule->'id') <> 'string' then return false; end if;
    v_id := v_rule->>'id';
    if char_length(v_id) < 1 or char_length(v_id) > 40 then return false; end if;
    if v_id !~ '^[a-z0-9_-]+$' then return false; end if;
    if v_id = any(v_ids) then return false; end if;
    v_ids := v_ids || v_id;
    if v_rule ? 'days' then
      v_days := v_rule->'days';
      if jsonb_typeof(v_days) <> 'array' then return false; end if;
      if jsonb_array_length(v_days) < 1 or jsonb_array_length(v_days) > 7 then return false; end if;
      for v_j in 0 .. jsonb_array_length(v_days) - 1 loop
        if jsonb_typeof(v_days->v_j) <> 'string' then return false; end if;
        v_day := v_days->>v_j;
        if v_day not in ('mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun') then return false; end if;
      end loop;
      if (select count(distinct d) from jsonb_array_elements_text(v_days) d) <> jsonb_array_length(v_days) then return false; end if;
    end if;
    v_start := null;
    v_end := null;
    if v_rule ? 'start_time' then
      if jsonb_typeof(v_rule->'start_time') <> 'string' then return false; end if;
      v_start := v_rule->>'start_time';
      if v_start !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then return false; end if;
    end if;
    if v_rule ? 'end_time' then
      if jsonb_typeof(v_rule->'end_time') <> 'string' then return false; end if;
      v_end := v_rule->>'end_time';
      if v_end !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then return false; end if;
    end if;
    if v_start is not null and v_end is not null and not (v_start < v_end) then return false; end if;
    if v_rule ? 'requires_free' and jsonb_typeof(v_rule->'requires_free') <> 'boolean' then return false; end if;
    if v_rule ? 'max_duration_minutes' then
      if jsonb_typeof(v_rule->'max_duration_minutes') <> 'number' then return false; end if;
      v_maxdur_text := (v_rule->'max_duration_minutes')::text;
      if v_maxdur_text ~ '[.eE]' then return false; end if;
      if v_maxdur_text::int < 5 or v_maxdur_text::int > 1440 then return false; end if;
    end if;
    if v_rule ? 'enabled' and jsonb_typeof(v_rule->'enabled') <> 'boolean' then return false; end if;
  end loop;
  return true;
end;
$$;

-- Full permission resolution. SECURITY DEFINER so it can read the
-- membership/override/role tables regardless of the caller's RLS;
-- it re-checks auth.uid() inside and never takes a caller-supplied uid.
-- Unknown feature/action -> false. STABLE (reads tables, no writes).
create or replace function public.has_permission(p_group_id uuid, p_feature text, p_action text)
returns boolean language sql stable security definer as $$
  select case
    when p_feature not in ('board', 'availability') then false
    when p_action not in ('read', 'write') then false
    when not exists (
      select 1 from public.group_members m
      where m.group_id = p_group_id and m.user_id = auth.uid() and m.status = 'active'
    ) then false
    when exists (
      select 1 from public.member_overrides o
      where o.group_id = p_group_id and o.user_id = auth.uid()
        and o.feature = p_feature and o.action = p_action and o.allowed = false
    ) then false
    when exists (
      select 1 from public.member_overrides o
      where o.group_id = p_group_id and o.user_id = auth.uid()
        and o.feature = p_feature and o.action = p_action and o.allowed = true
    ) then true
    when exists (
      select 1 from public.group_members m
      join public.role_permissions rp on rp.role_id = m.custom_role_id
      where m.group_id = p_group_id and m.user_id = auth.uid() and m.status = 'active'
        and rp.feature = p_feature and rp.action = p_action and rp.allowed = true
    ) then true
    when exists (
      select 1 from public.group_members m
      join public.role_permissions rp on rp.role_id = m.custom_role_id
      where m.group_id = p_group_id and m.user_id = auth.uid() and m.status = 'active'
        and rp.feature = p_feature and rp.action = p_action and rp.allowed = false
    ) then false
    else (
      select public.builtin_permission(m.role, p_feature, p_action)
      from public.group_members m
      where m.group_id = p_group_id and m.user_id = auth.uid() and m.status = 'active'
    )
  end;
$$;

-- ---------------------------------------------------------------- constraint
-- New rows must carry a valid rule set from the start (group creation
-- inserts sharing_scopes rows with the column default).
alter table public.sharing_scopes
  alter column auto_confirm_rules set default '{"version":1,"rules":[]}'::jsonb;

-- Backstop: a direct PostgREST upsert cannot store a malformed rule.
alter table public.sharing_scopes
  add constraint sharing_scopes_auto_confirm_rules_valid
  check (public.valid_auto_confirm_rules(auto_confirm_rules));

-- ---------------------------------------------------------------- RLS rewrite
-- posts: board read/write via has_permission. Author may edit own posts
-- only with board/write; Admin/Owner may edit others' only with
-- board/write (an override/custom role that removes board/write from
-- an Admin removes their edit power too — that is the point of G8).
drop policy if exists "posts_select_members" on public.posts;
create policy "posts_select_members" on public.posts
  for select to authenticated using (public.has_permission(group_id, 'board', 'read'));

drop policy if exists "posts_insert_contributors" on public.posts;
create policy "posts_insert_contributors" on public.posts
  for insert to authenticated with check (public.has_permission(group_id, 'board', 'write') and author_id = auth.uid());

drop policy if exists "posts_update_own_or_admin" on public.posts;
create policy "posts_update_own_or_admin" on public.posts
  for update to authenticated using (
    (author_id = auth.uid() and public.has_permission(group_id, 'board', 'write'))
    or (public.is_group_admin(group_id) and public.has_permission(group_id, 'board', 'write'))
  ) with check (
    (author_id = auth.uid() and public.has_permission(group_id, 'board', 'write'))
    or (public.is_group_admin(group_id) and public.has_permission(group_id, 'board', 'write'))
  );

drop policy if exists "posts_delete_own_or_admin" on public.posts;
create policy "posts_delete_own_or_admin" on public.posts
  for delete to authenticated using (
    (author_id = auth.uid() and public.has_permission(group_id, 'board', 'write'))
    or (public.is_group_admin(group_id) and public.has_permission(group_id, 'board', 'write'))
  );

-- votes: read needs board/read on the post's group; write needs
-- board/write on the post's group, as oneself.
drop policy if exists "votes_select_members" on public.votes;
create policy "votes_select_members" on public.votes
  for select to authenticated using (
    exists (select 1 from public.posts p where p.id = post_id and public.has_permission(p.group_id, 'board', 'read'))
  );

drop policy if exists "votes_insert_own" on public.votes;
create policy "votes_insert_own" on public.votes
  for insert to authenticated with check (
    user_id = auth.uid()
    and exists (select 1 from public.posts p where p.id = post_id and public.has_permission(p.group_id, 'board', 'write'))
  );

drop policy if exists "votes_update_own" on public.votes;
create policy "votes_update_own" on public.votes
  for update to authenticated using (
    user_id = auth.uid()
    and exists (select 1 from public.posts p where p.id = post_id and public.has_permission(p.group_id, 'board', 'write'))
  ) with check (
    user_id = auth.uid()
    and exists (select 1 from public.posts p where p.id = post_id and public.has_permission(p.group_id, 'board', 'write'))
  );

drop policy if exists "votes_delete_own" on public.votes;
create policy "votes_delete_own" on public.votes
  for delete to authenticated using (
    user_id = auth.uid()
    and exists (select 1 from public.posts p where p.id = post_id and public.has_permission(p.group_id, 'board', 'write'))
  );

-- availability: own rows always readable; others' rows need
-- availability/read. Writes need availability/write, as oneself.
drop policy if exists "availability_select_members" on public.availability;
create policy "availability_select_members" on public.availability
  for select to authenticated using ((user_id = auth.uid()) or public.has_permission(group_id, 'availability', 'read'));

drop policy if exists "availability_insert_own" on public.availability;
create policy "availability_insert_own" on public.availability
  for insert to authenticated with check (user_id = auth.uid() and public.has_permission(group_id, 'availability', 'write'));

drop policy if exists "availability_update_own" on public.availability;
create policy "availability_update_own" on public.availability
  for update to authenticated using (user_id = auth.uid() and public.has_permission(group_id, 'availability', 'write'))
  with check (user_id = auth.uid() and public.has_permission(group_id, 'availability', 'write'));

drop policy if exists "availability_delete_own" on public.availability;
create policy "availability_delete_own" on public.availability
  for delete to authenticated using (user_id = auth.uid() and public.has_permission(group_id, 'availability', 'write'));

-- member_overrides: management is Owner-only in V1 (was Owner/Admin).
-- Policy renamed member_overrides_manage_admin -> member_overrides_manage_owner.
-- Members-read policy unchanged.
drop policy if exists "member_overrides_manage_admin" on public.member_overrides;
create policy "member_overrides_manage_owner" on public.member_overrides
  for all to authenticated using (public.is_group_owner(group_id))
  with check (public.is_group_owner(group_id) and granted_by = auth.uid());

-- Unchanged by this migration: group_roles / role_permissions /
-- sharing_scopes / group_members / groups policies, and the
-- member_overrides_select_members policy.
-- End of 009_g8_permissions.sql
