-- 041: Help matching (V3, seventh V3 item, 9 Nov 2026).
-- Find willing friends for a lift, a meal delivery, a pet visit,
-- or a practical favour, using only help people have actually
-- offered. People offer help, but nobody remembers who offered
-- what.
--
-- Offers: an explicit per-user offers list. An offer is one
-- member's opt-in free-text help label ("lift", "meal delivery",
-- "pet visit"), 1-100 chars after trim, standing until removed
-- (no expiry) — the shared-interests shape, because an offer is
-- a standing private declaration, not an availability answer
-- and not a time window. Free-text, not a fixed set: the favours
-- people offer ("pick up a parcel", "lend a drill") do not fit a
-- closed list, and a fixed set would silently exclude the long
-- tail this feature exists for.
--
-- Requests: a member posts a help request — a `help` label
-- (1-100 chars, the SAME kind of label as an offer, and the
-- matching key), an optional `details` sentence (1-200 chars:
-- what and when, e.g. "to the airport Friday 6am"), and an
-- optional `needed_at` timestamp. The label is what matching
-- uses; the details are what the offerer judges before
-- confirming. A request is open until the requester closes it
-- as fulfilled (got the help) or withdrawn (no longer needed).
--
-- Matching is normalised exact text only: trim + lowercase +
-- collapse internal whitespace to one space. "lift" == "Lift" ==
-- "  lift  "; "lift" != "lifts" != "airport lift" != "meal
-- delivery". No taxonomy, no stemming, no semantic matching —
-- the platform has no help taxonomy and must not invent one.
-- A match is computed, never stored: a request matches an offer
-- only when the offered help covers it, and only offers from
-- OTHER members count (your own offer never fulfils your own
-- request). Near-misses never match; no offer means no match.
-- Never match on availability, willingness, or anything
-- inferred: only help actually offered.
--
-- Privacy (server-enforced, the shared-interests pattern):
-- names flow ONLY after the offerer confirms. Before confirm,
-- the requester sees a COUNT of matching offers (never names,
-- never user ids), and a matching offerer sees the request's
-- help + details + needed_at (the requester's own words, posted
-- to ask for help) but NEVER the requester's name or id. After
-- the offerer confirms, the requester sees the offerer's name
-- and the offerer sees the requester's name — that IS the
-- introduction; contact itself happens outside the platform.
-- Confirmed matches survive the offer being removed and the
-- request being closed: the introduction already happened.
--
-- RLS ON with NO policies — board-proxy only (service role),
-- like shared_interests / short_notice_openings / time_holds.
-- Audit rows (help_offer_added / help_offer_removed /
-- help_requested / help_request_closed / help_match_confirmed)
-- carry keys + ids only, never offer or request text.
-- "Ship disabled": the `help_matching` flag is NOT seeded
-- here. Existing groups have no row for it, so it is OFF until
-- they opt in. A group created after it ships seeds the current
-- set ON (board-proxy seedGroupFeatures reads KNOWN_FEATURES;
-- group-creation v30 seeds the same list).
create table if not exists public.help_offers (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  offer text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint help_offers_text check (char_length(offer) >= 1 and char_length(offer) <= 100)
);
create index if not exists help_offers_group_live_idx on public.help_offers (group_id, deleted_at) where deleted_at is null;
create index if not exists help_offers_user_live_idx on public.help_offers (group_id, user_id, deleted_at) where deleted_at is null;
alter table public.help_offers enable row level security;

create table if not exists public.help_requests (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  help text not null,
  details text,
  needed_at timestamptz,
  status text not null default 'open'
    check (status in ('open', 'fulfilled', 'withdrawn')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint help_requests_help check (char_length(help) >= 1 and char_length(help) <= 100),
  constraint help_requests_details check (details is null or (char_length(details) >= 1 and char_length(details) <= 200))
);
create index if not exists help_requests_group_open_idx on public.help_requests (group_id, created_at desc) where status = 'open';
create index if not exists help_requests_user_idx on public.help_requests (group_id, user_id, created_at desc);
alter table public.help_requests enable row level security;

create table if not exists public.help_matches (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  request_id uuid not null references public.help_requests(id) on delete cascade,
  offer_id uuid not null references public.help_offers(id) on delete cascade,
  confirmed_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
-- One offerer confirms a given request once (with a given
-- offer). Several offerers may confirm the same request — the
-- requester picks one and closes the request as fulfilled.
create unique index if not exists help_matches_request_offer_unique
  on public.help_matches (request_id, offer_id);
create index if not exists help_matches_group_idx
  on public.help_matches (group_id, created_at desc);
create index if not exists help_matches_request_idx
  on public.help_matches (request_id);
alter table public.help_matches enable row level security;
