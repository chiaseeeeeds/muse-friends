-- 020_trip_itineraries.sql — Trip itineraries (V2, thirteenth V2 feature, 7 Nov 2026)
--
-- Two tables, following the Tasks precedent (migration 018): a trip
-- itinerary is a named collection of stops a group keeps together —
-- days, dates, places, notes. Posts are append-only, so per-stop
-- state cannot live on posts without rewriting a whole post's `data`
-- blob on every tap; a stop never becomes a proposal by itself.
--
-- trip_itineraries: title (1-200 chars), destination (free text,
--   e.g. "Ho Chi Minh City"), starts_on / ends_on (date, nullable —
--   a trip's dates may be unpicked), note (at most 500 chars).
--   archived_at: soft delete (archive-itinerary). No unarchive in v1.
-- trip_stops: date (date, nullable — a stop may be undated),
--   title (1-200 chars), place (free text, e.g. "Ben Thanh Market",
--   at most 200 chars), note (at most 500 chars). deleted_at: soft
--   delete (remove-stop). No hard-delete endpoint in v1.
--
-- Stops are ordered server-side by date asc (no date last), then
-- created_at asc. A stop's date is NOT range-checked against the
-- trip's starts_on/ends_on — a pre-trip flight the day before is a
-- legitimate stop.
--
-- No money/cost fields in v1: costs live in Expenses, and the Budget
-- planner is the separate item that links estimated vs actual. No
-- flight/hotel booking: options live in stop notes.
--
-- Limits (enforced server-side): 20 live itineraries per group,
-- 200 live stops per itinerary.
--
-- "Ship disabled" (Feature flags, V2): the `trip_itineraries` flag
-- is NOT seeded here. Existing groups have no row for it, so it is
-- OFF until they opt in. A group created after it ships seeds the
-- current set ON (board-proxy seedGroupFeatures reads
-- KNOWN_FEATURES; group-creation v9 seeds the same list).
--
-- Trip itineraries are NOT posts: they never appear in the
-- transcript or the digest (both are posts-based). The PWA has its
-- own Trip itineraries section, and the Muse reads them with
-- list-itineraries.

create table public.trip_itineraries (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  created_by uuid not null references auth.users(id),
  title text not null check (char_length(title) >= 1),
  destination text,
  starts_on date,
  ends_on date,
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  archived_at timestamptz,
  check (ends_on is null or starts_on is null or ends_on >= starts_on)
);

create table public.trip_stops (
  id uuid primary key default gen_random_uuid(),
  itinerary_id uuid not null references public.trip_itineraries(id) on delete cascade,
  created_by uuid not null references auth.users(id),
  date date,
  title text not null check (char_length(title) >= 1),
  place text,
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

alter table public.trip_itineraries enable row level security;
alter table public.trip_stops enable row level security;

-- trip itineraries: any active member of the group can read them
-- (the PWA "Trip itineraries" section lists them). Writes go
-- through board-proxy only (service role bypasses RLS); there is
-- deliberately no write policy for direct access.
create policy "trip_itineraries_select_member" on public.trip_itineraries
  for select to authenticated using (
    exists (
      select 1 from public.group_members m
      where m.group_id = trip_itineraries.group_id
        and m.user_id = auth.uid()
        and m.status = 'active'
    )
  );

create policy "trip_stops_select_member" on public.trip_stops
  for select to authenticated using (
    exists (
      select 1 from public.trip_itineraries i
      join public.group_members m on m.group_id = i.group_id
      where i.id = trip_stops.itinerary_id
        and m.user_id = auth.uid()
        and m.status = 'active'
    )
  );

create index trip_itineraries_group_idx on public.trip_itineraries (group_id, created_at);
create index trip_stops_itinerary_idx on public.trip_stops (itinerary_id, date, created_at);
