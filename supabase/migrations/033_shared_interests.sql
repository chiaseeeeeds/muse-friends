-- Migration 033: Shared interests, kept private until they match
-- (V3, second V3 item, 8 Nov 2026)
-- Surface an activity when several owners separately say they are
-- interested; unmatched interests stay private. It finds plans
-- nobody thought to suggest.
-- An interest is one member's opt-in free-text activity label
-- ("hiking", "board games", "dim sum"), 1-100 chars after trim,
-- standing until removed (no expiry). Interests live in their own
-- table, NOT in availability or openings: availability rows are
-- free/busy answers that feed the conflict check, openings are
-- time windows that expire, and an interest is a standing private
-- declaration with different semantics (opt-in matching only,
-- never shown unmatched). Mixing them would pollute the conflict
-- check with declarations that were never answers, or expire a
-- standing interest on a clock that was never agreed.
-- Matching is normalised exact text only: trim + lowercase +
-- collapse internal whitespace to one space. "Hiking" == "hiking"
-- == "  hiking  "; "hiking" != "hike" != "mountain walking".
-- The platform has no interest taxonomy — no stemming, no
-- semantic matching, nothing invented. The normalisation lives in
-- the proxy (computeInterestMatches / the add-interest duplicate
-- check); the table stores the display text as typed (trimmed).
-- Privacy is server-enforced: RLS is ON with NO policies —
-- board-proxy only (service role), like short_notice_openings /
-- time_holds. list-interests returns ONLY the caller's own rows
-- plus their matches; a match carries the interest text (the
-- caller's own spelling), the caller's interest id, and the COUNT
-- of other members sharing it — never names, never user ids of
-- others. An unmatched interest is never returned to anyone
-- except its owner. There is no list of everyone's interests.
-- "Ship disabled": the `shared_interests` flag is NOT seeded
-- here. Existing groups have no row for it, so it is OFF until
-- they opt in. A group created after it ships seeds the current
-- set ON (board-proxy seedGroupFeatures reads KNOWN_FEATURES;
-- group-creation v24 seeds the same list).
create table if not exists public.shared_interests (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  interest text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint shared_interests_text check (char_length(interest) >= 1 and char_length(interest) <= 100)
);
create index if not exists shared_interests_group_live_idx on public.shared_interests (group_id, deleted_at) where deleted_at is null;
create index if not exists shared_interests_user_live_idx on public.shared_interests (group_id, user_id, deleted_at) where deleted_at is null;
alter table public.shared_interests enable row level security;
