-- Muse Friends V1 — Migration 003: platform invites (invite-only signup)
-- ---------------------------------------------------------------------------
-- Purpose: Muse Friends is invite-only. Nobody can sign up from the
-- PWA alone, and — once public signups are disabled in Auth config —
-- nobody can sign up by calling the Auth API directly with the anon
-- key either. Admission happens only through the platform-signup
-- Edge Function, which accepts exactly two kinds of admission:
--   (a) a platform invite code: a row in this table, stored only as
--       a SHA-256 hex hash, created by an existing user in the PWA,
--       7-day default expiry, limited uses (default 1), revocable;
--   (b) a group invite token: a row in group_invites whose token_hash
--       matches, not expired, not exhausted. A group invite is an
--       invite to the platform as well as to that group — but using
--       it for signup does NOT consume it; the group join step
--       (invite-accept) is what consumes it, so the new user can
--       still join the group afterwards.
-- The platform-signup function creates the auth user with the
-- service-role key, then increments the platform code's uses with a
-- guarded update (uses = <old uses>) so two simultaneous signups
-- cannot both win a single-use code.
--
-- Security notes (same pattern as board_tokens and group_invites):
--   - Only the hash is stored, never the plaintext code.
--   - RLS is ON. A user selects/inserts/updates only their own rows
--     (created_by = auth.uid()). There is NO delete policy:
--     revocation is the safe path (revoked_at).
--   - A hash returned to its own owner cannot be used as a code
--     (the function hashes the presented plaintext and compares),
--     and codes have 256 bits of entropy.

create table public.platform_invites (
  id uuid primary key default gen_random_uuid(),
  created_by uuid not null references auth.users (id) on delete cascade,
  code_hash text not null,
  name text not null default 'Platform invite',
  max_uses integer not null default 1 check (max_uses >= 1),
  uses integer not null default 0 check (uses >= 0),
  expires_at timestamptz not null default (now() + interval '7 days'),
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create unique index platform_invites_hash_idx on public.platform_invites (code_hash);
create index platform_invites_creator_idx on public.platform_invites (created_by, revoked_at);

alter table public.platform_invites enable row level security;

create policy "platform_invites_select_own" on public.platform_invites
  for select using (auth.uid() = created_by);

create policy "platform_invites_insert_own" on public.platform_invites
  for insert with check (auth.uid() = created_by);

create policy "platform_invites_update_own" on public.platform_invites
  for update using (auth.uid() = created_by) with check (auth.uid() = created_by);
