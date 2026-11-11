-- 044: Carpooling (V3, ninth V3 item, 9 Nov 2026).
-- Match drivers and passengers, then agree seats, pickup
-- points, detours, and arrival times. One shared trip
-- instead of several separate ones.
--
-- Trips: a driver's explicit opt-in declaration. A trip is
-- one member's offer to drive: a `destination` label (free
-- text, 1-100 chars: where the trip goes, e.g. "Changi
-- Airport"), `seats_total` (1-8 seats offered), a
-- `departure_at` (a future time), an optional `arrival_at`
-- (the expected arrival — after departure when given),
-- `pickup_points` (free text, 1-500 chars: where the driver
-- can pick up, e.g. "Clementi MRT, Jurong East MRT"), and
-- an optional `detour_note` (free text, 1-200 chars: how far
-- the driver will go out of their way, e.g. "up to 15 min
-- via AYE"). A trip is live until it is cancelled
-- (soft-delete) or its departure passes — liveness is
-- computed (deleted_at null AND departure_at > now()), never
-- stored, so no cron is needed. At most 5 live trips per
-- driver per group.
--
-- Matching is normalised exact text only, on the DESTINATION
-- label (trim + lowercase + collapse internal whitespace,
-- the help-matching rule), PLUS departures within 2 hours:
-- "Changi Airport" == "changi airport" == "  CHANGI
-- Airport  "; "Changi Airport" != "Changi Airport T1" !=
-- "Jurong East MRT". No taxonomy, no stemming, no semantic
-- matching — the platform has no place taxonomy and must not
-- invent one. A match is computed, never stored, and only
-- trips from OTHER members count (your own trips never match
-- each other). Near-misses never match; no trip means no
-- match. Never match on availability, willingness, or
-- anything inferred: only trips actually offered.
--
-- HONEST LIMIT, stated plainly: the platform has NO location
-- data — no coordinates, no route computation, no distance.
-- It cannot know whether two destinations are near each
-- other, whether a pickup point is on the driver's way, or
-- how long a detour really takes. Matching is only on the
-- destination label the members themselves typed, plus the
-- departure times they declared. Two members who type the
-- same destination around the same time are matched; two
-- who type different spellings of the same place are not.
-- The PWA says so.
--
-- Seat requests: the passenger's side of the match. A
-- passenger requests a seat on a specific trip: `seats_needed`
-- (1-4), a `pickup_point` (free text, 1-200 chars: where
-- they want to be picked up), and an optional `note` (free
-- text, 1-200 chars). One live request per passenger per
-- trip (partial unique indexes on (trip_id, passenger_id)
-- where status is pending, and where status is accepted — a
-- declined or withdrawn request can be re-made). The
-- request IS the passenger's yes: a driver cannot fill a
-- seat without the passenger asking, and a passenger cannot
-- claim a seat without the driver accepting — the two sides
-- of the help-matching confirm gate. The driver accepts or
-- declines each request; accepting consumes seats
-- (accepted seats + this request must fit seats_total, else
-- 409 carpool_trip_full); a pending request reserves
-- nothing. The passenger withdraws a pending or accepted
-- request (an accepted withdrawal frees the seats); a
-- declined or withdrawn request is terminal for that row.
-- Cancelling the trip closes its open requests.
--
-- Availability check (own data only, the conflict-check
-- rule): the caller's latest deciding free/busy answer over
-- the trip window [departure_at, arrival_at or departure_at
-- + 2h] — a busy answer refuses the offer (409
-- carpool_driver_busy) or the request (409
-- carpool_passenger_busy); a newer free answer covering the
-- window clears it. When the group's free_busy_stale flag is
-- on, only fresh answers decide (the conflictStatus rule);
-- an unknown state (no deciding answer) never blocks.
-- Limits check (own data only): the caller's own
-- max_travel_minutes against the trip duration in minutes,
-- when an arrival is given (409
-- carpool_exceeds_travel_limit); skipped when no arrival is
-- given or no travel limit is set. No budget check in v1
-- (no money changes hands on the platform — cost sharing is
-- agreed outside it); household limits are NOT evaluated
-- for carpool trips in v1 (the household check is
-- proposal-scoped).
--
-- Privacy (server-enforced, the shared-interests /
-- help-matching shape, adapted because a driver must know
-- who to pick up): trips are public declarations — any
-- member sees the destination, driver name, seats, times,
-- and pickup points. Who asked for a seat is visible only
-- to the driver (the passenger chose this driver by
-- requesting their trip, so the driver sees the requester's
-- name + pickup point + note) and to the requester
-- themself; every other member sees counts only
-- (pending_count / accepted_count). After the driver
-- accepts, both sides see each other's name — that IS the
-- arrangement; contact itself happens outside the platform.
-- Audit rows (trip_offered / trip_cancelled /
-- seat_requested / seat_accepted / seat_declined /
-- seat_withdrawn) carry keys + ids only, never
-- destination/pickup-point/note text.
--
-- RLS ON with NO policies — board-proxy only (service role),
-- like carpool_trips' predecessors.
-- "Ship disabled": the `carpooling` flag is NOT seeded
-- here. Existing groups have no row for it, so it is OFF until
-- they opt in. A group created after it ships seeds the current
-- set ON (group-creation v32 seeds the same list).
create table if not exists public.carpool_trips (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  driver_id uuid not null references auth.users(id) on delete cascade,
  destination text not null,
  seats_total integer not null,
  departure_at timestamptz not null,
  arrival_at timestamptz,
  pickup_points text not null,
  detour_note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint carpool_trips_destination check (char_length(destination) >= 1 and char_length(destination) <= 100),
  constraint carpool_trips_seats check (seats_total >= 1 and seats_total <= 8),
  constraint carpool_trips_pickup_points check (char_length(pickup_points) >= 1 and char_length(pickup_points) <= 500),
  constraint carpool_trips_detour check (detour_note is null or (char_length(detour_note) >= 1 and char_length(detour_note) <= 200)),
  constraint carpool_trips_arrival check (arrival_at is null or arrival_at > departure_at)
);
create index if not exists carpool_trips_group_live_idx on public.carpool_trips (group_id, deleted_at) where deleted_at is null;
create index if not exists carpool_trips_driver_live_idx on public.carpool_trips (group_id, driver_id, deleted_at) where deleted_at is null;
alter table public.carpool_trips enable row level security;

create table if not exists public.carpool_seat_requests (
  id uuid primary key default gen_random_uuid(),
  trip_id uuid not null references public.carpool_trips(id) on delete cascade,
  passenger_id uuid not null references auth.users(id) on delete cascade,
  seats_needed integer not null,
  pickup_point text not null,
  note text,
  status text not null default 'pending'
    check (status in ('pending', 'accepted', 'declined', 'withdrawn')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  responded_at timestamptz,
  constraint carpool_seat_requests_seats check (seats_needed >= 1 and seats_needed <= 4),
  constraint carpool_seat_requests_pickup check (char_length(pickup_point) >= 1 and char_length(pickup_point) <= 200),
  constraint carpool_seat_requests_note check (note is null or (char_length(note) >= 1 and char_length(note) <= 200))
);
-- One live request per passenger per trip: a declined or
-- withdrawn request can be re-made, a pending or accepted
-- one cannot.
create unique index if not exists carpool_seat_requests_trip_passenger_pending_unique
  on public.carpool_seat_requests (trip_id, passenger_id) where status = 'pending';
create unique index if not exists carpool_seat_requests_trip_passenger_accepted_unique
  on public.carpool_seat_requests (trip_id, passenger_id) where status = 'accepted';
create index if not exists carpool_seat_requests_trip_idx on public.carpool_seat_requests (trip_id, status);
create index if not exists carpool_seat_requests_passenger_idx on public.carpool_seat_requests (passenger_id, status);
alter table public.carpool_seat_requests enable row level security;
