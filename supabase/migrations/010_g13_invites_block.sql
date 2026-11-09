-- Muse Friends V1 — migration 010: G13 group invites + block.
-- ---------------------------------------------------------------------------
-- G13 verification found two dead promises:
--   (a) groups.allow_member_invites was never consulted anywhere. RLS on
--       group_invites was Admin/Owner-only, so a Member invite failed even
--       when the group had member invites ON. The setting now means what
--       it says, enforced in RLS (this migration) AND in board-proxy
--       (create-group-invite action, v12): Owner/Admin may always invite;
--       an active Member may invite only when allow_member_invites is
--       true for the group. The two paths agree by construction — the
--       proxy checks the same condition RLS checks.
--   (b) A per-user block (friendships.status = 'blocked') did not stop
--       group-invite re-join: invite-accept only looked at
--       group_members.status. invite-accept now also refuses a caller
--       blocked by any active member of the target group (see that
--       function); no schema change is needed for that check. This
--       migration only fixes the invite RLS side.
--
-- Policies on group_invites after this migration:
--   group_invites_admin_all      Admin/Owner, all operations (unchanged
--                                condition from the old admin-only policy).
--   group_invites_member_insert  active Member + allow_member_invites.
--   group_invites_member_select_own  active Member + allow_member_invites
--                                + own row (a member who can invite can
--                                see the invites they created).
--   group_invites_member_delete_own  active Member + allow_member_invites
--                                + own row (a member who can invite can
--                                revoke their own invite). Members can
--                                never delete/update anyone else's invite:
--                                no policy passes for those operations.
-- No other table is touched. No data is migrated.

drop policy if exists "group_invites_admin_only" on public.group_invites;

create policy "group_invites_admin_all" on public.group_invites
  for all to authenticated
  using (public.is_group_admin(group_id))
  with check (public.is_group_admin(group_id));

create policy "group_invites_member_insert" on public.group_invites
  for insert to authenticated
  with check (
    public.is_group_member(group_id)
    and exists (
      select 1 from public.groups g
      where g.id = group_invites.group_id and g.allow_member_invites = true
    )
  );

create policy "group_invites_member_select_own" on public.group_invites
  for select to authenticated
  using (
    public.is_group_member(group_id)
    and created_by = auth.uid()
    and exists (
      select 1 from public.groups g
      where g.id = group_invites.group_id and g.allow_member_invites = true
    )
  );

create policy "group_invites_member_delete_own" on public.group_invites
  for delete to authenticated
  using (
    public.is_group_member(group_id)
    and created_by = auth.uid()
    and exists (
      select 1 from public.groups g
      where g.id = group_invites.group_id and g.allow_member_invites = true
    )
  );
