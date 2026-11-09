-- 016_recurring_proposals.sql — Recurring proposals (V2, seventh V2 feature, 7 Nov 2026)
--
-- A recurrence is a standing rule, not a post: "every Saturday" /
-- "first Friday of the month", with skip-a-week and end-date
-- controls. Each occurrence is an ordinary proposal created by
-- materialisation, and goes through the normal propose / check /
-- confirm flow — a recurrence never auto-confirms an occurrence.
--
-- recurring_proposals: one row per standing plan.
--   cadence: 'weekly' (weekday 0-6, Sunday = 0), 'monthly_nth'
--     (nth weekday of the month, nth 1-5), 'monthly_day' (a day of
--     the month 1-31).
--   anchor_start / anchor_end: the first occurrence window (ISO,
--     with offset — the offset is the recurrence's zone; wall-clock
--     time is preserved in that offset when stepping).
--   ends_at: a local date (YYYY-MM-DD) bounding the last occurrence,
--     inclusive; null = no end.
--   skipped_dates: local dates (YYYY-MM-DD) skipped by
--     skip-occurrence; an occurrence on a skipped date is never
--     created.
--   status: 'active' | 'paused' | 'ended'.
--
-- Occurrence derivation is from the anchor (no mutable cursor):
-- weekly +7 days; monthly_nth same nth weekday next month;
-- monthly_day same day-of-month next month. A month with no such
-- occurrence (fifth Friday in a four-Friday month; the 31st in
-- February) simply has none. DST note: the offset is fixed from the
-- anchor, so in a DST zone the wall-clock time may shift by the DST
-- delta across a transition; Singapore has no DST.
--
-- "Ship disabled" (Feature flags, V2): the `recurring` flag is NOT
-- seeded here. Existing groups have no row for it, so it is OFF
-- until they opt in. A group created after it ships seeds the
-- current set ON (board-proxy seedGroupFeatures reads
-- KNOWN_FEATURES; group-creation v3 seeds the same list).
--
-- Occurrence dedup: a unique partial index on posts, so two Muses
-- materialising the same recurrence at once cannot create the same
-- occurrence twice — the second insert fails on the index and the
-- handler treats it as already-created. The index is partial on
-- deleted_at IS NULL, so a soft-deleted occurrence does not block
-- a re-creation.

create table public.recurring_proposals (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  created_by uuid not null references auth.users(id),
  title text not null,
  body text,
  venue text,
  cadence text not null check (cadence in ('weekly', 'monthly_nth', 'monthly_day')),
  weekday int check (weekday between 0 and 6),
  nth int check (nth between 1 and 5),
  day_of_month int check (day_of_month between 1 and 31),
  anchor_start timestamptz not null,
  anchor_end timestamptz not null,
  ends_at date,
  skipped_dates date[] not null default '{}',
  status text not null default 'active' check (status in ('active', 'paused', 'ended')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (anchor_end > anchor_start),
  check (cadence <> 'weekly' or weekday is not null),
  check (cadence <> 'monthly_nth' or (weekday is not null and nth is not null)),
  check (cadence <> 'monthly_day' or day_of_month is not null)
);

alter table public.recurring_proposals enable row level security;

-- recurring_proposals: any active member of the group can read its
-- recurrences (the PWA "Recurring plans" section lists them).
-- Writes go through board-proxy only (service role bypasses RLS);
-- there is deliberately no write policy for direct access.
create policy "recurring_proposals_select_member" on public.recurring_proposals
  for select to authenticated using (
    exists (
      select 1 from public.group_members m
      where m.group_id = recurring_proposals.group_id
        and m.user_id = auth.uid()
        and m.status = 'active'
    )
  );

create index recurring_proposals_group_idx on public.recurring_proposals (group_id, status, created_at desc);

-- One live occurrence proposal per (recurrence, occurrence start).
create unique index posts_recurrence_occurrence_idx on public.posts
  ((data->>'recurrence_id'), (data->>'occurrence_start_at'))
  where type = 'proposal' and deleted_at is null
    and data ? 'recurrence_id' and data ? 'occurrence_start_at';
