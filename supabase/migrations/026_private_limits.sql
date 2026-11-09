-- 026_private_limits.sql — Private limits, kept private (§11 V2, first §11 item, 7 Nov 2026)
--
-- One row per (group, user): that person's own limits for the group —
-- budget, how far they will travel, food needs, access needs, energy
-- level. The Muses find options that fit everyone without sharing one
-- person's limits with anyone else. The row is NEVER shown to the
-- group: get-limits returns the caller's own row only, check-limits
-- evaluates the caller's own row only and returns fits/exceeded/
-- skipped per key (never values), and no list/read action ever
-- returns another member's row.
--
-- private_limits: group_id + user_id PK; budget_max numeric(12,2)
-- (null = no budget limit; 0 = free only), budget_currency text
-- (3-letter ISO, uppercased server-side, default SGD — only
-- meaningful with a budget_max, compared only when the checked
-- cost's currency matches it, never converted, never guessed);
-- max_travel_minutes integer 0-1440 (null = no travel limit);
-- food_needs / access_needs text, at most 500 chars (free text —
-- not machine-checkable in v1, so check-limits always reports them
-- skipped and the owner's own Muse judges from get-limits);
-- energy_level low/medium/high (null = not set).
--
-- RLS: ON. One select policy, own-row only (user_id = auth.uid()) —
-- so even a direct PostgREST read can never leak another member's
-- limits. There is deliberately NO insert/update/delete policy:
-- writes go through board-proxy only (service role bypasses RLS),
-- exactly like the other V2 collection tables. The proxy additionally
-- re-checks active membership on every call (requireMember), and
-- set-limits refuses a read-scope API token (a write).
--
-- "Ship disabled" (Feature flags, V2): the `private_limits` flag is
-- NOT seeded here. Existing groups have no row for it, so it is OFF
-- until they opt in. A group created after it ships seeds the current
-- set ON (board-proxy seedGroupFeatures reads KNOWN_FEATURES;
-- group-creation v13 seeds the same list). set-limits and
-- check-limits are gated on it; get-limits is deliberately NOT gated
-- — a person must always be able to read their own limits.
--
-- No Storage bucket, no push server (G4), no new Edge Function.
-- Audit: set-limits writes one `limits_set` row whose details carry
-- the field KEYS only (never values) — the audit log is readable by
-- Owner/Admin, so values must never land in it.

create table public.private_limits (
  group_id uuid not null references public.groups(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  budget_max numeric(12,2) check (budget_max is null or (budget_max >= 0 and budget_max <= 9999999999.99)),
  budget_currency text not null default 'SGD' check (char_length(budget_currency) = 3),
  max_travel_minutes integer check (max_travel_minutes is null or (max_travel_minutes >= 0 and max_travel_minutes <= 1440)),
  food_needs text check (food_needs is null or char_length(food_needs) <= 500),
  access_needs text check (access_needs is null or char_length(access_needs) <= 500),
  energy_level text check (energy_level is null or energy_level in ('low', 'medium', 'high')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (group_id, user_id)
);

alter table public.private_limits enable row level security;

-- Own-row only: a member can read their own limits row and nothing
-- else. No write policy — writes go through board-proxy only.
create policy "private_limits_select_own" on public.private_limits
  for select to authenticated using (user_id = auth.uid());

create index private_limits_group_idx on public.private_limits (group_id);
