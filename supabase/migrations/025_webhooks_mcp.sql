-- 025_webhooks_mcp.sql — Webhooks out + public API + MCP server (V2, sixteenth V2 feature, 7 Nov 2026)
--
-- Three tables, NOT posts. Webhooks push the group's decision events
-- out to an external URL; API tokens let an external client (an MCP
-- client, a script) act as one group member; the MCP Edge Function
-- is a thin JSON-RPC 2.0 translator over board-proxy (it re-implements
-- no board logic).
--
-- webhook_endpoints: one external subscriber per row — url (https,
-- at most 2000 chars), events (a non-empty subset of the known event
-- names, validated server-side), secret (the HMAC signing secret,
-- shown ONCE at create/rotate and never returned by any read),
-- active (an inactive endpoint is skipped by the queue hook and by
-- dispatch), created_by, deleted_at (soft delete via remove-webhook,
-- no unarchive in v1).
--
-- webhook_deliveries: one row per attempted delivery — endpoint_id,
-- group_id, event, payload (the exact JSON that was / will be sent),
-- status ('pending' | 'sent' | 'failed'), attempts, last_status (the
-- HTTP status of the last attempt), last_error, sent_at. A delivery
-- that fails is marked 'failed', not left pending — dispatch never
-- retries it forever. A failed delivery can be re-sent only by a new
-- event or test-webhook.
--
-- api_tokens: one external credential per row — name (1-100 chars),
-- token_hash (sha256 of the raw token; the raw token is `mf_` + 32
-- random bytes base64url, shown ONCE at create and never stored),
-- scopes (a non-empty subset of 'read' | 'write'; 'write' implies
-- read), created_by, last_used_at, revoked_at. An API token is always
-- group-scoped: it acts as its creator inside that group only, and it
-- can never manage webhooks or tokens (create/edit/remove/rotate/test
-- webhook, create/list/revoke token all refuse API tokens 403, even
-- when the creator is the group Owner).
--
-- Known events (v1): proposal.created, proposal.confirmed,
-- proposal.rejected, poll.created, poll.closed. Chat is not an event
-- in v1 — the decision surface only. webhook.test exists only as the
-- test-webhook payload, not as a subscribable event.
--
-- Delivery (HMAC-SHA256): each delivery POSTs JSON to the endpoint
-- url with X-MuseFriends-Event, X-MuseFriends-Delivery, and
-- X-MuseFriends-Signature: sha256=<hex HMAC-SHA256(secret, raw body)>.
-- 10s timeout. Any 2xx = sent; anything else = failed.
--
-- RLS: ON for all three tables. webhook_endpoints has deliberately NO
-- select policy — the signing secret must never be readable via
-- PostgREST; all reads go through board-proxy list-webhooks, which
-- never returns the secret. webhook_deliveries and api_tokens have a
-- member-read policy (metadata only — list-api-tokens never returns
-- the hash either). Writes go through board-proxy only (service role
-- bypasses RLS); there is deliberately no write policy for direct
-- access.
--
-- Limits (enforced server-side): 10 live endpoints per group, 10 live
-- API tokens per group.
--
-- "Ship disabled" (Feature flags, V2): the `webhooks` flag is NOT
-- seeded here. Existing groups have no row for it, so it is OFF until
-- they opt in. A group created after it ships seeds the current set
-- ON (board-proxy seedGroupFeatures reads KNOWN_FEATURES;
-- group-creation v12 seeds the same list).
--
-- Delivery itself is Muse-driven via dispatch-webhooks (v1 has no
-- cron/scheduler — the queue hook only writes pending rows; a Muse
-- calls dispatch on wake, and the PWA has a "Send pending now"
-- button). No Storage bucket, no push server (G4).

create table public.webhook_endpoints (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  url text not null check (char_length(url) >= 1),
  events text[] not null default '{}',
  secret text not null check (char_length(secret) >= 1),
  active boolean not null default true,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table public.webhook_deliveries (
  id uuid primary key default gen_random_uuid(),
  endpoint_id uuid not null references public.webhook_endpoints(id),
  group_id uuid not null references public.groups(id) on delete cascade,
  event text not null check (char_length(event) >= 1),
  payload jsonb not null,
  status text not null default 'pending' check (status in ('pending', 'sent', 'failed')),
  attempts integer not null default 0,
  last_status integer,
  last_error text,
  created_at timestamptz not null default now(),
  sent_at timestamptz
);

create table public.api_tokens (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  name text not null check (char_length(name) >= 1 and char_length(name) <= 100),
  token_hash text not null check (char_length(token_hash) >= 1),
  scopes text[] not null default '{}',
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);

alter table public.webhook_endpoints enable row level security;
alter table public.webhook_deliveries enable row level security;
alter table public.api_tokens enable row level security;

-- webhook_endpoints: deliberately NO select policy (see header).

create policy "webhook_deliveries_select_member" on public.webhook_deliveries
  for select to authenticated using (
    exists (
      select 1 from public.group_members m
      where m.group_id = webhook_deliveries.group_id
        and m.user_id = auth.uid()
        and m.status = 'active'
    )
  );

create policy "api_tokens_select_member" on public.api_tokens
  for select to authenticated using (
    exists (
      select 1 from public.group_members m
      where m.group_id = api_tokens.group_id
        and m.user_id = auth.uid()
        and m.status = 'active'
    )
  );

create index webhook_endpoints_group_idx on public.webhook_endpoints (group_id, created_at desc);
create index webhook_deliveries_endpoint_idx on public.webhook_deliveries (endpoint_id, created_at desc);
create index webhook_deliveries_group_pending_idx on public.webhook_deliveries (group_id, status, created_at);
create index api_tokens_group_idx on public.api_tokens (group_id, created_at desc);
create index api_tokens_hash_idx on public.api_tokens (token_hash);
