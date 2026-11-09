-- Migration 034: Telegram reactive auto-reply (V3, 8 Nov 2026)
--
-- The bot never auto-replied in v1; the user asked for it 8 Nov
-- 2026 after the bot stayed silent on a Suntec question in the
-- Telegram group. Reactive triggers only: an @mention of the bot,
-- a reply to the bot's message, or the bare word "muse"
-- (word-boundary matching — "museum" is not addressing the bot).
-- Detection runs at ingestion inside the telegram-bridge Edge
-- Function; when a trigger fires, the bridge records one row here
-- and the Owner's Muse (protocol §4ac) reads it on wake via
-- list-telegram-pings, composes a reply, sends it via
-- telegram-send, then marks it delivered with ack-telegram-ping.
--
-- The table is the queue, NOT pending-decisions: a ping has no
-- post, and QueueItem requires a non-null post_id, so the queue
-- (which is post-centric) cannot hold one. delivered_at is the
-- delivery mark; undelivered rows are the work list.
--
-- Columns: group_id (the Muse Friends group), telegram_message_id
-- (the triggering Telegram message), trigger (mention|reply|muse),
-- sender_name + message_text (so list-telegram-pings is
-- self-contained — the Muse can compose from the row, with
-- telegram-context for the surrounding discussion), created_at,
-- delivered_at (null until acked).
--
-- This is deliberately NOT the efficient-reads spec's table
-- (features.md §8, "Telegram bridge: efficient reads"): that spec
-- has (group_id, telegram_message_id, tier, created_at,
-- delivered_at) plus a telegram_read_watermarks table and
-- since_message_id/mark_read on telegram-context. The watermark
-- system is still future work. This table carries `trigger`
-- instead of `tier` (all reactive triggers are tier 0 in that
-- taxonomy, so a tier column would be constant) and the sender +
-- text so the ping is actionable without a second read.
--
-- Cooldown/coalescing (spec: at most 1 ping per group per 5
-- minutes) is enforced by the bridge at insert time: a further
-- triggering message inside the window is DROPPED, not attached
-- — the Muse reads telegram-context on wake and sees it there, so
-- nothing is lost. The unique (group_id, telegram_message_id)
-- constraint makes the insert redelivery-safe: a Telegram retry
-- of the same update can never double-queue.
--
-- Privacy is server-enforced: RLS is ON with NO policies —
-- board-proxy + telegram-bridge only (service role), like
-- telegram_messages. The trigger text and sender name are group
-- context the members already see in Telegram; no new disclosure.
-- No audit rows (like availability: the table is the record).
--
-- "Ship disabled": the `telegram_autoreply` flag is NOT seeded
-- here. Existing groups have no row for it, so it is OFF until
-- they opt in. A group created after it ships seeds the current
-- set ON (board-proxy seedGroupFeatures reads KNOWN_FEATURES;
-- group-creation v25 seeds the same list).
create table if not exists public.telegram_pings (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  telegram_message_id bigint not null,
  trigger text not null check (trigger in ('mention', 'reply', 'muse')),
  sender_name text not null default '',
  message_text text not null default '',
  created_at timestamptz not null default now(),
  delivered_at timestamptz,
  unique (group_id, telegram_message_id)
);
create index if not exists telegram_pings_group_live_idx on public.telegram_pings (group_id, delivered_at, created_at) where delivered_at is null;
create index if not exists telegram_pings_group_recent_idx on public.telegram_pings (group_id, created_at desc);
alter table public.telegram_pings enable row level security;
