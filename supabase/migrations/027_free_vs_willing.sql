-- 027_free_vs_willing.sql — Free is not the same as willing (§11 V2, second §11 item, 7 Nov 2026)
--
-- Three answers, kept separate: free (availability rows), willing
-- (RSVP going), may-accept (a standing per-(group, user) permission:
-- "my Muse may accept for me"). This migration adds only the third
-- one. A rule-based confirm fires only when the caller's may_accept
-- is on (server-enforced in board-proxy v42, and only when the
-- group's `free_vs_willing` flag is on — flag OFF keeps the old
-- behaviour). A manual confirm is never gated by may-accept.
--
-- willingness: group_id + user_id PK; may_accept boolean NOT NULL
-- default false. No other column: the setting is one bit, and the
-- group-level picture comes only from proposal-answers counts.
--
-- RLS: ON. One select policy, own-row only (user_id = auth.uid()) —
-- so even a direct PostgREST read can never leak another member's
-- may-accept. There is deliberately NO insert/update/delete policy:
-- writes go through board-proxy only (service role bypasses RLS),
-- exactly like private_limits. The proxy additionally re-checks
-- active membership on every call (requireMember), and set-may-accept
-- refuses a read-scope API token (a write). proposal-answers counts
-- may_accept across active members server-side and returns counts
-- only — never names, never ids.
--
-- "Ship disabled" (Feature flags, V2): the `free_vs_willing` flag is
-- NOT seeded here. Existing groups have no row for it, so it is OFF
-- until they opt in. A group created after it ships seeds the current
-- set ON (board-proxy seedGroupFeatures reads KNOWN_FEATURES;
-- group-creation v14 seeds the same list). set-may-accept and
-- proposal-answers are gated on it; get-may-accept is deliberately
-- NOT gated — a person must always be able to read their own
-- permission.
--
-- No Storage bucket, no push server (G4), no new Edge Function.
-- Audit: set-may-accept writes one `may_accept_set` row whose details
-- are EMPTY — the value IS the answer, and the audit log is readable
-- by Owner/Admin, so the value must never land in it.

create table public.willingness (
  group_id uuid not null references public.groups(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  may_accept boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (group_id, user_id)
);

alter table public.willingness enable row level security;

-- Own-row only: a member can read their own may-accept row and nothing
-- else. No write policy — writes go through board-proxy only.
create policy "willingness_select_own" on public.willingness
  for select to authenticated using (user_id = auth.uid());

create index willingness_group_idx on public.willingness (group_id);
