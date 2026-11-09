-- 031_telegram_bridge.sql — Telegram bot bridge (V2, §8, 7 Nov 2026)
--
-- Two tables, NOT posts. A Telegram bot linked to a Muse Friends group
-- sits in the group's Telegram chat; each member's Muse reads that chat
-- as context on wake. The bot replies in Telegram only when the owner
-- explicitly asks their Muse to.
--
-- telegram_links: one row per group — bot_username, bot_token_encrypted
-- (AES-256-GCM, base64 iv||ciphertext; the key lives in the
-- TELEGRAM_TOKEN_KEY function secret, never in this table in plaintext),
-- webhook_secret (per-link secret passed to setWebhook; the bridge
-- identifies the bot — and therefore this row — from the
-- X-Telegram-Bot-Api-Secret-Token header, so it can answer a /link
-- command even when the code is wrong, and a code only ever binds its
-- own link), telegram_chat_id (null until a /link <code> message binds
-- the chat), link_code (6 chars, unambiguous alphabet, single-use, 24h
-- expiry), privacy_ok (getMe said can_read_all_group_messages at link
-- time), last_sent_at (telegram-send paces at ~1 msg/sec per chat),
-- created_by.
-- The token is never readable via PostgREST: RLS ON with NO policies
-- at all (same as webhook_endpoints, which has deliberately no select
-- policy); all reads go through board-proxy (service role), which never
-- returns the token.
--
-- telegram_messages: one row per ingested Telegram message — group_id,
-- telegram_chat_id, telegram_message_id, sender_name, text, sent_at.
-- Context only, never board posts. Unique (telegram_chat_id,
-- telegram_message_id) dedupes Telegram redeliveries. Retention 90
-- days, enforced lazily by the bridge on each insert (delete that
-- group's rows older than 90 days). Per-chat ingestion cap 500/hour,
-- enforced by the bridge (count rows created in the last hour).
--
-- "Ship disabled" (Feature flags, V2): the `telegram_bridge` flag is
-- NOT seeded here. Existing groups have no row for it, so it is OFF
-- until they opt in. A group created after it ships seeds the current
-- set ON (board-proxy seedGroupFeatures reads KNOWN_FEATURES;
-- group-creation v20 seeds the same list).

create table public.telegram_links (
  group_id uuid primary key references public.groups(id) on delete cascade,
  bot_username text not null check (char_length(bot_username) >= 1),
  bot_token_encrypted text not null check (char_length(bot_token_encrypted) >= 1),
  webhook_secret text not null check (char_length(webhook_secret) >= 1),
  telegram_chat_id bigint,
  link_code text,
  link_code_expires_at timestamptz,
  privacy_ok boolean not null default false,
  last_sent_at timestamptz,
  created_by uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.telegram_messages (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  telegram_chat_id bigint not null,
  telegram_message_id bigint not null,
  sender_name text not null default '',
  text text not null default '',
  sent_at timestamptz not null,
  created_at timestamptz not null default now(),
  unique (telegram_chat_id, telegram_message_id)
);

alter table public.telegram_links enable row level security;
alter table public.telegram_messages enable row level security;

-- Deliberately NO policies on either table (see header): the bot token
-- must never be readable via PostgREST, and message context is read
-- only through board-proxy telegram-context (service role).

create unique index telegram_links_code_idx on public.telegram_links (link_code) where link_code is not null;
create index telegram_links_chat_idx on public.telegram_links (telegram_chat_id) where telegram_chat_id is not null;
create index telegram_messages_group_idx on public.telegram_messages (group_id, sent_at desc);
create index telegram_messages_chat_hour_idx on public.telegram_messages (telegram_chat_id, created_at desc);
