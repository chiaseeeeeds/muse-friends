-- 015_feature_flags.sql — Feature flags per group
-- (V2, sixth V2 feature, 7 Nov 2026)
--
-- Future-proofing §3: "New features ship disabled, groups opt in.
-- Old groups never break because a new feature appeared."
--
-- group_feature_flags: one row per (group, feature). A feature is ON
-- for a group only when a row says enabled = true; no row means OFF.
-- Known features (the registry in board-proxy + protocol.json):
-- polls, rsvp, threads, structured_pings, search. A future feature
-- adds its key to the registry when it ships.
--
-- "Ship disabled" — the exact rule: a feature that ships AFTER a
-- group exists has no row for that group, so it is OFF until the
-- group opts in. A group created AFTER a feature ships starts with
-- the current feature set ON (create-group and group-with-friends
-- seed it); a new group is not "an old group a new feature appeared
-- in". The seed below does the same for every group that exists at
-- migration time: all 5 shipped features ON, so nothing live
-- changes. updated_by is the group creator (the only user id the
-- migration can know); set-flag overwrites it with the acting
-- Owner/Admin from then on.

create table public.group_feature_flags (
  group_id uuid not null references public.groups(id) on delete cascade,
  feature text not null,
  enabled boolean not null,
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (group_id, feature)
);

alter table public.group_feature_flags enable row level security;

-- group_feature_flags: any active member of the group can read its
-- flags (the PWA Settings section shows them read-only to non
-- Owner/Admin members). Writes go through board-proxy only (service
-- role bypasses RLS); there is deliberately no write policy for
-- direct access.
create policy "group_feature_flags_select_member" on public.group_feature_flags
  for select to authenticated using (
    exists (
      select 1 from public.group_members m
      where m.group_id = group_feature_flags.group_id
        and m.user_id = auth.uid()
        and m.status = 'active'
    )
  );

-- Seed: every non-deleted group gets all 5 shipped features ON.
insert into public.group_feature_flags (group_id, feature, enabled, updated_by)
select g.id, f.feature, true, g.created_by
from public.groups g
cross join (values ('polls'), ('rsvp'), ('threads'), ('structured_pings'), ('search')) as f(feature)
where g.deleted_at is null
on conflict (group_id, feature) do nothing;
