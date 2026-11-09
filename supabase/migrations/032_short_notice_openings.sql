-- Migration 032: Short-notice openings (V3, first V3 item, 8 Nov 2026)
-- "I'm free for coffee nearby until 4." Only match with friends who
-- also opted into a compatible window — it catches plans that only
-- work in the next few hours.
-- An opening is one member's opt-in declaration: a short window
-- (hours, not days) with an optional free-text note ("coffee
-- nearby"). Openings live in their own table, NOT in availability:
-- availability rows are free/busy answers that feed the conflict
-- check, aggregated-availability and suggest-slots, while an
-- opening is a proactive declaration with different semantics
-- (opt-in visibility, expiry by its own end time, matching only
-- among opted-in members). Mixing them would pollute the conflict
-- check with declarations that were never answers.
-- An opening is live iff ends_at > now() and deleted_at IS NULL —
-- expiry is computed at read time, never a cron, never a sweeper.
-- "Nearby" is words the user writes in the note: the platform has
-- no location data (no coordinates, no venue ranking), so there is
-- no location matching — the match is time overlap only, at least
-- 15 minutes.
-- Visibility is opt-in only: an opening is visible only to members
-- who themselves have a live opening in the group, so an unmatched
-- opening stays private to the opted-in set. RLS is ON with NO
-- policies — board-proxy only (service role), like time_holds /
-- telegram_links; the proxy enforces the visibility rule.
-- "Ship disabled": the `short_notice` flag is NOT seeded here.
-- Existing groups have no row for it, so it is OFF until they opt
-- in. A group created after it ships seeds the current set ON
-- (board-proxy seedGroupFeatures reads KNOWN_FEATURES;
-- group-creation v23 seeds the same list).
create table if not exists public.short_notice_openings (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint short_notice_openings_window check (starts_at < ends_at),
  constraint short_notice_openings_note check (note is null or char_length(note) <= 200)
);
create index if not exists short_notice_openings_group_live_idx on public.short_notice_openings (group_id, ends_at) where deleted_at is null;
create index if not exists short_notice_openings_user_live_idx on public.short_notice_openings (group_id, user_id, ends_at) where deleted_at is null;
alter table public.short_notice_openings enable row level security;
