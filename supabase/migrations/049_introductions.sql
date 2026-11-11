-- Migration 049: Mutual introductions (V3 #14, the last V3 item)
--
-- One member proposes introducing two OTHER members (X and Y) to
-- each other. The introduction happens ONLY after BOTH X and Y
-- agree — permission comes first, then the introduction. This
-- deliberately differs from help matching's confirm gate, where
-- the confirm IS the introduction: here nothing is revealed until
-- both sides have consented.
--
-- Sequential consent: person_a is asked first (they see person_b's
-- name and the proposer's name, plus the proposer's note). If
-- person_a declines, person_b never learns anything — the proposal
-- never reaches them. If person_a accepts, person_b is asked (they
-- see person_a's name and the proposer). If person_b declines, the
-- introduction ends. Only when both have accepted does the status
-- become `introduced` — and only then do both sides see each
-- other's name. That IS the introduction; contact happens outside
-- the platform.
--
-- Privacy is server-enforced, never UI-only (the help-matching
-- pattern — counts not names, and here: names only to the side
-- being asked). An introduction is visible to the caller iff the
-- caller is the proposer, or Owner/Admin of the group, or
-- person_a (always — person_a is asked first), or person_b AND
-- person_a has already accepted. Everyone else sees nothing:
-- list-introductions omits hidden introductions entirely (no
-- placeholder, no count, no "hidden introduction" line), and any
-- direct action on a hidden introduction returns 404
-- introduction_not_found — never distinguishing "no such
-- introduction" from "hidden from you". Introductions are not
-- posts, so server search (posts only) can never return them.
--
-- Quiet decline: a decline ends the introduction without telling
-- the other side who declined or that they were proposed. The
-- platform never announces it: if person_a declines, person_b
-- never saw the proposal at all; if person_b declines, person_a
-- sees only that it "didn't go ahead" (status `declined`, no
-- decliner named, no reason). Honest limit, documented here and
-- in protocol §4ao: with only two parties, the side that accepted
-- can infer the other side declined — the platform never says so,
-- but it cannot prevent the inference. A cancelled introduction
-- behaves the same way: the sides who had seen it see only
-- `cancelled`, no reason.
--
-- Lifecycle: pending (awaiting person_a, then person_b) ->
-- introduced (both accepted) | declined | cancelled. The
-- introducer can cancel while pending; Owner/Admin can cancel any
-- pending introduction. No second table, no money, no expenses.
-- At most 5 pending introductions per proposer per group (400
-- introduction_limit_reached). One pending introduction per
-- unordered pair per group (409 introduction_exists) — enforced
-- by the proxy check and backstopped by a partial unique index
-- on (group_id, least(a,b), greatest(a,b)) where pending.
--
-- No pending-decisions kind and no digest section in v1: the Muse
-- reads list-introductions on wake (protocol 1.47.0, §4ao) and asks
-- its owner ONE question per pending introduction / outcome —
-- never auto-accepts, never proposes without asking.
--
-- RLS: ON, zero policies — proxy-only, like every feature since
-- migration 032. A member could still tell the other side outside
-- the platform; the platform only guarantees its own surfaces.

create table if not exists public.introductions (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  proposer_id uuid not null references auth.users(id) on delete cascade,
  person_a_id uuid not null references auth.users(id) on delete cascade,
  person_b_id uuid not null references auth.users(id) on delete cascade,
  note text,
  status text not null default 'pending'
    check (status in ('pending', 'introduced', 'declined', 'cancelled')),
  accepted_a_at timestamptz,
  accepted_b_at timestamptz,
  introduced_at timestamptz,
  declined_at timestamptz,
  cancelled_at timestamptz,
  created_at timestamptz not null default now(),
  check (person_a_id <> person_b_id),
  check (proposer_id <> person_a_id),
  check (proposer_id <> person_b_id)
);

create index if not exists introductions_group_id_idx on public.introductions (group_id);
create index if not exists introductions_group_proposer_idx on public.introductions (group_id, proposer_id);
create index if not exists introductions_group_person_a_idx on public.introductions (group_id, person_a_id);
create index if not exists introductions_group_person_b_idx on public.introductions (group_id, person_b_id);
create index if not exists introductions_group_status_idx on public.introductions (group_id, status);
-- One pending introduction per unordered pair per group: a second
-- proposal for the same two people (either order) while one is
-- pending is refused 409 introduction_exists. The proxy checks
-- first; this index is the backstop against races.
create unique index if not exists introductions_pending_pair_unique
  on public.introductions (group_id, least(person_a_id, person_b_id), greatest(person_a_id, person_b_id))
  where status = 'pending';

alter table public.introductions enable row level security;
