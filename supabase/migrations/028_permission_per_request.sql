-- 028_permission_per_request.sql — Permission per request (§11 V2, third §11 item, 7 Nov 2026)
--
-- For one plan, an owner can say "negotiate freely, but ask me
-- before spending money or accepting an overnight trip". This
-- migration adds only the per-plan permission store. A rule-based
-- confirm fires only when the caller's permissions for that plan
-- allow it (server-enforced in board-proxy v43, and only when the
-- group's `permission_per_request` flag is on — flag OFF keeps the
-- old behaviour). A manual confirm is never gated.
--
-- plan_permissions: (proposal_id, user_id) PK; allow_spend boolean
-- NOT NULL default false, spend_cap numeric(12,2) null, allow_overnight
-- boolean NOT NULL default false. No currency column: the proposal
-- budget (data.budget) carries none, so the cap carries none either
-- — v1 compares the two numbers directly.
--
-- Plan facts come from the proposal itself: cost = data.budget
-- (validated at propose time), overnight = data.overnight, a boolean
-- the proposer declares — NOT inferred from the window (the window
-- is stored as UTC ISO, so a SGT 11pm-1am plan is one UTC day, and a
-- long day trip can span UTC days without being overnight). Defaults
-- are ask-first: no row means allow_spend false, no cap,
-- allow_overnight false.
--
-- RLS: ON. One select policy, own-row only (user_id = auth.uid()) —
-- so even a direct PostgREST read can never leak another member's
-- per-plan permissions. There is deliberately NO insert/update/delete
-- policy: writes go through board-proxy only (service role bypasses
-- RLS), exactly like private_limits and willingness. The proxy
-- additionally re-checks active membership on every call
-- (requireMember), and set-plan-permissions refuses a read-scope API
-- token (a write). check-plan-permissions returns the plan facts
-- {cost, overnight} + fits/exceeded/skipped per key — never values,
-- never names.
--
-- "Ship disabled" (Feature flags, V2): the `permission_per_request`
-- flag is NOT seeded here. Existing groups have no row for it, so it
-- is OFF until they opt in. A group created after it ships seeds the
-- current set ON (board-proxy seedGroupFeatures reads KNOWN_FEATURES;
-- group-creation v15 seeds the same list). set-plan-permissions and
-- check-plan-permissions are gated on it; get-plan-permissions is
-- deliberately NOT gated — a person must always be able to read
-- their own permission.
--
-- No Storage bucket, no push server (G4), no new Edge Function.
-- Audit: set-plan-permissions writes one `plan_permissions_set` row
-- whose details are {keys: [...]} — field names only, never values.

create table public.plan_permissions (
  proposal_id uuid not null references public.posts(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  group_id uuid not null references public.groups(id) on delete cascade,
  allow_spend boolean not null default false,
  spend_cap numeric(12,2),
  allow_overnight boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (proposal_id, user_id)
);

alter table public.plan_permissions enable row level security;

-- Own-row only: a member can read their own per-plan permissions
-- and nothing else. No write policy — writes go through board-proxy only.
create policy "plan_permissions_select_own" on public.plan_permissions
  for select to authenticated using (user_id = auth.uid());

create index plan_permissions_group_idx on public.plan_permissions (group_id);
