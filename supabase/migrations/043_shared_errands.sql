-- 043: Shared errands (V3, eighth V3 item, 9 Nov 2026).
-- Match errands that fit together and arrange pickups or
-- deliveries, with spending limits and acceptable substitutes.
-- One trip can cover several people's errands.
--
-- Errands: an explicit per-user errands list. An errand is one
-- member's opt-in standing need: an `item` (free text, 1-200
-- chars: what is needed, e.g. "oat milk 1L"), a `store` label
-- (free text, 1-100 chars: where it is bought, e.g. "FairPrice
-- Clementi"), a `spending_limit_cents` (integer cents, $0.01 to
-- $10,000 — the most the runner may spend on this errand), and
-- optional `substitutes` (free text, 1-200 chars: what is
-- acceptable instead, e.g. "any brand, low-fat OK"). An errand
-- stands until removed (soft-delete) or fulfilled by a completed
-- run. The shared-interests / help-matching shape: a standing
-- private declaration, not an availability answer and not a
-- time window. Free text, not a fixed set: the things people
-- need ("oat milk", "AA batteries", "a birthday card") do not
-- fit a closed list. No normalised-duplicate check (unlike help
-- offers): each errand is a distinct need — two rows for "oat
-- milk" at the same store are two separate needs, not a typo.
-- At most 20 live errands per person per group.
--
-- Matching is normalised exact text only, on the STORE label:
-- trim + lowercase + collapse internal whitespace to one space.
-- "FairPrice Clementi" == "fairprice clementi" == "  FairPrice
-- Clementi  "; "FairPrice" != "FairPrice Clementi" != "NTUC".
-- No taxonomy, no stemming, no semantic matching — the
-- platform has no store taxonomy and must not invent one. A
-- match is computed, never stored, and only errands from OTHER
-- members count (your own errand never joins your own run as a
-- covered item). Near-misses never match; no errand means no
-- match. Never match on availability, willingness, or anything
-- inferred: only errands actually listed.
--
-- HONEST LIMIT, stated plainly: the platform has NO location
-- data — no coordinates, no venue ranking, no distance. It
-- cannot know whether two stores are near each other, or
-- whether a store is near a member. Matching is only on the
-- store label the members themselves typed. Two members who
-- type the same store are matched; two who type different
-- spellings of the same place are not. The PWA says so.
--
-- Runs: the pickup/delivery step. A runner proposes a run to a
-- store covering a list of other members' errand ids. Each
-- covered errand's owner accepts or declines (the owner
-- confirms before any arrangement is made — the help-matching
-- confirm gate: nothing happens to another person without the
-- owner's yes). Accepting a run for an errand declines that
-- errand in every OTHER proposed run (the owner picked one
-- runner; this prevents two runners buying the same thing; the
-- owner can switch runners by accepting the new run). The
-- runner completes the run; completing marks the run completed
-- and sets `fulfilled_at` on its accepted errands. Pending
-- (unanswered) items' errands stay open; declined items stay
-- declined. A run is cancelled by its runner, or by the group
-- Owner/Admin, while still proposed.
--
-- Privacy (server-enforced, the shared-interests / help-matching
-- shape, adapted because a runner MUST see what to buy):
-- before an owner accepts, the runner sees the matching
-- errands' item + store + limit + substitutes — the errand's
-- own words, listed to be picked up — but NEVER the owner's
-- name or id. The errand owner sees a pending run covering
-- their errand with the runner's name (the runner is offering)
-- + store + which of their errands is covered. After the owner
-- accepts, both sides see each other's name — that IS the
-- arrangement; contact itself happens outside the platform.
-- Audit rows (errand_added / errand_removed / run_proposed /
-- run_accepted / run_declined / run_cancelled / run_completed)
-- carry keys + ids only, never item/store/substitutes text.
--
-- RLS ON with NO policies — board-proxy only (service role),
-- like help_offers / help_requests / help_matches.
-- "Ship disabled": the `shared_errands` flag is NOT seeded
-- here. Existing groups have no row for it, so it is OFF until
-- they opt in. A group created after it ships seeds the current
-- set ON (group-creation v31 seeds the same list).
create table if not exists public.errands (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  item text not null,
  store text not null,
  spending_limit_cents integer not null,
  substitutes text,
  fulfilled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint errands_item check (char_length(item) >= 1 and char_length(item) <= 200),
  constraint errands_store check (char_length(store) >= 1 and char_length(store) <= 100),
  constraint errands_spending_limit check (spending_limit_cents >= 1 and spending_limit_cents <= 1000000),
  constraint errands_substitutes check (substitutes is null or (char_length(substitutes) >= 1 and char_length(substitutes) <= 200))
);
create index if not exists errands_group_live_idx on public.errands (group_id, deleted_at) where deleted_at is null;
create index if not exists errands_user_live_idx on public.errands (group_id, user_id, deleted_at) where deleted_at is null;
alter table public.errands enable row level security;

create table if not exists public.errand_runs (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  store text not null,
  runner_id uuid not null references auth.users(id) on delete cascade,
  status text not null default 'proposed'
    check (status in ('proposed', 'completed', 'cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  cancelled_at timestamptz,
  constraint errand_runs_store check (char_length(store) >= 1 and char_length(store) <= 100)
);
create index if not exists errand_runs_group_idx on public.errand_runs (group_id, created_at desc);
create index if not exists errand_runs_runner_idx on public.errand_runs (group_id, runner_id, created_at desc);
alter table public.errand_runs enable row level security;

create table if not exists public.errand_run_items (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references public.errand_runs(id) on delete cascade,
  errand_id uuid not null references public.errands(id) on delete cascade,
  status text not null default 'pending'
    check (status in ('pending', 'accepted', 'declined')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  responded_at timestamptz
);
-- One errand joins a given run once.
create unique index if not exists errand_run_items_run_errand_unique
  on public.errand_run_items (run_id, errand_id);
create index if not exists errand_run_items_run_idx
  on public.errand_run_items (run_id, status);
create index if not exists errand_run_items_errand_idx
  on public.errand_run_items (errand_id, status);
alter table public.errand_run_items enable row level security;
