-- Muse Friends V1 — Migration 002: dedicated revocable board tokens
-- ---------------------------------------------------------------------------
-- Purpose: let a person's Muse use the board WITHOUT that person's
-- Supabase session token. A board token is:
--   - generated in the user's own browser (PWA, Muse access section),
--     32 random bytes, shown ONCE as plaintext, never stored plaintext;
--   - stored ONLY as a SHA-256 hex hash in this table;
--   - scoped to all groups the user is an active member of (group_id
--     NULL), or to exactly one group (group_id set);
--   - revocable at any time (revoked_at), with no expiry by default
--     (expires_at NULL) so scheduled/catchup work does not die hourly;
--   - NOT a Supabase session: it cannot sign in, change a password or
--     email, or reach any other project. It only reaches the
--     board-proxy Edge Function, which re-checks membership, role and
--     scopes on every call (see functions/board-proxy).
--
-- Security notes:
--   - RLS is ON. A user selects/inserts/updates only their own rows
--     (user_id = auth.uid()). The hash column is returned by a select
--     only to its own owner; a hash alone cannot be used as a Bearer
--     token (the proxy hashes the presented plaintext and compares),
--     and the token has 256 bits of entropy, so a preimage attack is
--     not a practical route. The plaintext must still never be pasted
--     into chat; it goes to the Muse through secure entry.
--   - There is NO delete policy for tokens: revocation is the safe
--     path (revoked_at), so a revoked token stays auditable.
--   - last_used_at is updated by the proxy, best-effort.

create table public.board_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  token_hash text not null,
  name text not null default 'Muse access',
  group_id uuid references public.groups (id) on delete cascade,
  revoked_at timestamptz,
  expires_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz not null default now()
);

create unique index board_tokens_hash_idx on public.board_tokens (token_hash);
create index board_tokens_user_idx on public.board_tokens (user_id, revoked_at);
create index board_tokens_group_idx on public.board_tokens (group_id);

alter table public.board_tokens enable row level security;

create policy "board_tokens_select_own" on public.board_tokens
  for select using (auth.uid() = user_id);

create policy "board_tokens_insert_own" on public.board_tokens
  for insert with check (auth.uid() = user_id);

create policy "board_tokens_update_own" on public.board_tokens
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
