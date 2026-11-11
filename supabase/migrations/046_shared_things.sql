-- 046: Shared things, booked fairly (V3, eleventh V3 item, 9 Nov 2026).
-- Coordinate access to a shared car, room, piece of equipment,
-- or other limited thing alongside people's availability. The
-- thing and the people both have to be free.
--
-- Shared things: a member's registration of a limited thing the
-- group shares. A thing is a `name` (free text, 1-100 chars:
-- what it is, e.g. "Family car", "Meeting room", "Projector")
-- and optional `notes` (free text, 1-500 chars: where it is,
-- how it works, e.g. "Keys on the hook by the door"). A thing
-- stands until the registrar removes it (soft-delete). At most
-- 20 live things per registrar per group. One live thing per
-- normalised name per group (partial unique on (group_id,
-- lower(name)) where deleted_at is null) — a group has one
-- "Family car", not two; the name is the thing's identity.
--
-- Bookings: a member books a time window for a thing. A booking
-- is a `purpose` (free text, 1-200 chars: why the thing is
-- needed, e.g. "Airport run"), a `start_at` and an `end_at`
-- (timestamptz — a booking is a window in time, not a date:
-- the car is taken 09:00-13:00, the room 14:00-15:30).
-- Start must be in the future; end must be after start.
-- Status is booked | cancelled. A booking is confirmed the
-- moment it is created — there is no propose/confirm flow.
-- The conflict check IS the gate.
--
-- Conflict rule — FIRST CONFIRMED WINS: two BOOKED bookings
-- for the same thing may never overlap (half-open overlap:
-- start < other.end AND other.start < end, so back-to-back
-- bookings — one ends 13:00, the next starts 13:00 — do not
-- conflict). A booking whose window overlaps an already-booked
-- booking for the same thing is refused at booking time, 409
-- shared_thing_unavailable. Cancelling frees the window: a
-- cancelled booking never blocks. The check runs at booking
-- time only (the borrowing date-overlap shape) — the proxy
-- refuses the second booking, it never queues it.
--
-- Booking alongside availability: a booking is ALSO checked
-- against the BOOKER's own availability rows over
-- [start_at, end_at] (the carpooling shape — checkTripWindow's
-- availability half, via memberWindowState): the latest
-- deciding answer wins — a busy answer overlapping the window
-- refuses the booking, 409 shared_thing_booker_busy; a newer
-- free answer covering the window clears it; no answer never
-- blocks; when the group's free_busy_stale flag is on, only
-- fresh answers decide. Only the booker's own rows are ever
-- read — never another member's. Deliberate non-checks: a
-- booking is NOT a trip, so the booker's max_travel_minutes
-- is never evaluated; a booking is NOT a proposal, so
-- household limits are never evaluated.
--
-- Lifecycle: book (confirmed at creation) -> cancel (booker,
-- or Owner/Admin for any booking). A cancelled booking is
-- terminal for that row — re-book with a new booking.
-- Removing a thing auto-cancels its FUTURE bookings (end_at
-- in the future, status booked -> cancelled, cancelled_at
-- set): the thing no longer exists, so no future booking on
-- it can stand. Past bookings keep status booked as history.
-- The thing's name is snapshotted on the booking row, so a
-- booking stays readable after the thing is removed.
--
-- Privacy (server-enforced, the swaps precedent — visibility
-- is the point, the gate is the conflict check, not secrecy):
-- a shared thing's calendar only works if the whole group can
-- see who has the thing and when. Bookings are group-visible
-- by design: any active member sees every booking — thing
-- name, booker name, purpose, window, status. The group needs
-- to know why the thing is busy; the protection is the
-- conflict check (nobody can take a window that is already
-- booked), not hiding the calendar. Audit rows
-- (shared_thing_added / shared_thing_removed /
-- shared_thing_booked / shared_thing_booking_cancelled)
-- carry keys + ids only, never name, notes, or purpose text.
--
-- RLS ON with NO policies — board-proxy only (service role),
-- like shared_things' predecessors.
-- "Ship disabled": the `shared_things` flag is NOT seeded
-- here. Existing groups have no row for it, so it is OFF until
-- they opt in. A group created after it ships seeds the current
-- set ON (group-creation v34 seeds the same list).
create table if not exists public.shared_things (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  created_by uuid not null references auth.users(id) on delete cascade,
  name text not null,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint shared_things_name check (char_length(name) >= 1 and char_length(name) <= 100),
  constraint shared_things_notes check (notes is null or (char_length(notes) >= 1 and char_length(notes) <= 500))
);
-- One live thing per normalised name per group.
create unique index if not exists shared_things_group_name_unique
  on public.shared_things (group_id, lower(name)) where deleted_at is null;
create index if not exists shared_things_group_live_idx on public.shared_things (group_id, deleted_at) where deleted_at is null;
create index if not exists shared_things_creator_live_idx on public.shared_things (group_id, created_by, deleted_at) where deleted_at is null;
alter table public.shared_things enable row level security;

create table if not exists public.shared_thing_bookings (
  id uuid primary key default gen_random_uuid(),
  thing_id uuid not null references public.shared_things(id) on delete cascade,
  group_id uuid not null references public.groups(id) on delete cascade,
  booker_id uuid not null references auth.users(id) on delete cascade,
  thing text not null,
  purpose text not null,
  start_at timestamptz not null,
  end_at timestamptz not null,
  status text not null default 'booked'
    check (status in ('booked', 'cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  cancelled_at timestamptz,
  constraint shared_thing_bookings_purpose check (char_length(purpose) >= 1 and char_length(purpose) <= 200),
  constraint shared_thing_bookings_window check (end_at > start_at)
);
create index if not exists shared_thing_bookings_thing_idx on public.shared_thing_bookings (thing_id, status);
create index if not exists shared_thing_bookings_group_idx on public.shared_thing_bookings (group_id, status);
create index if not exists shared_thing_bookings_booker_idx on public.shared_thing_bookings (booker_id, status);
alter table public.shared_thing_bookings enable row level security;
