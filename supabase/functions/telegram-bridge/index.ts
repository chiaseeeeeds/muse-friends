// Muse Friends — Edge Function: telegram-bridge (v2, protocol 1.32.0)
//
// Telegram bot bridge (§8, V2 — board-proxy v48 §35). Telegram
// delivers bot updates here (setWebhook, one webhook URL for every
// bot). This function does four things and nothing else:
//   1. Verify the update really came from Telegram for a known bot:
//      the X-Telegram-Bot-Api-Secret-Token header must match a
//      telegram_links.webhook_secret (a per-link secret, generated
//      at link time by board-proxy link-telegram). A wrong or
//      missing secret -> 403, nothing else happens. The secret
//      identifies the bot — and therefore the link row — so the
//      bridge can answer a /link command even when the code is
//      wrong, and a code only ever binds its own link.
//   2. Bind a chat: /link <code> in the Telegram group binds that
//      chat to the Muse Friends group (the code must match this
//      link row's link_code and be unexpired — codes expire 15
//      minutes after they are shown). Wrong guesses are
//      rate-limited: at most 5 wrong codes per 1-hour fixed window
//      per link (link_attempts / link_attempts_window_start); a 6th
//      guess is refused without checking the code, and a correct
//      code presented while locked out is also refused — the owner
//      re-links for a fresh code, which resets the window. An
//      expired code does not count as a wrong guess, and a bare
//      /link with no code is not a guess. The bot posts a visible
//      notice in the chat when linked, including a plain
//      privacy-mode-off disclosure (the bot sees every message in
//      the group, including from people who never joined Muse
//      Friends). A wrong code, an expired code, or /link on its own
//      gets a short reply (a direct reply to a command, not an
//      auto-reply). A /link in an already-bound chat is ignored
//      silently. A send failure never unbinds — the binding stands,
//      the notice just never arrived.
//   3. Ingest group text messages into telegram_messages — context
//      only, never board posts. Per-chat cap 500 messages/hour
//      (beyond that, dropped). Unique (telegram_chat_id,
//      telegram_message_id) dedupes Telegram redeliveries.
//      Retention 90 days, enforced lazily (each insert deletes
//      that group's rows older than 90 days).
//   4. Reactive auto-reply trigger (V3, 8 Nov 2026 —
//      board-proxy v56 §40, migration 034): after a message
//      is ingested, check whether it addresses the bot — an
//      @mention, a reply to the bot's message, or the bare
//      word "muse" (word-boundary matched). When one fires
//      AND the group's telegram_autoreply flag is on, record
//      one row in telegram_pings for the Owner's Muse
//      (list-telegram-pings / ack-telegram-ping). At most 1
//      ping per group per 5 minutes: a further trigger
//      inside the window is dropped, not queued (the Muse
//      reads telegram-context on wake and sees it there).
//      The bridge never sends a reply itself — the Owner's
//      Muse composes it and calls telegram-send on wake, so
//      replies stay wake-bounded (no push — G4). A ping
//      failure never fails the webhook and never blocks
//      ingestion.
//
// Ignored, always with HTTP 200 (Telegram retries anything else,
// so an ignored update must still answer 200): non-message
// updates, non-group chats, messages from bots (including our own
// bot — no echo loops), non-text messages, messages in a chat the
// bot is in but that is not this link's bound chat, and text in a
// chat that is not bound yet (nothing to ingest into).
//
// Limits (Telegram's, not ours): a bot cannot fetch history from
// before it joined; it cannot see other bots' messages; no secret
// chats; group chats only in v1, no DMs.
//
// verify_jwt MUST be false for this function (Telegram posts here
// with no Supabase JWT — the secret header is the auth).
//
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, TELEGRAM_TOKEN_KEY
// (AES-256-GCM key for decrypting bot tokens, same secret as
// board-proxy uses). No other Telegram secret: the webhook secret
// is per-link, stored on the telegram_links row.

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const INGEST_PER_CHAT_PER_HOUR = 500;
const RETENTION_DAYS = 90;
// Reactive auto-reply (V3): at most 1 ping per group per 5
// minutes — further triggering messages inside the window are
// dropped, not queued (coalescing).
const PING_COOLDOWN_MS = 5 * 60 * 1000;

function service() {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("server_not_configured");
  return createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
}

type TelegramApiResult = { ok: boolean; result?: Record<string, unknown>; error_code?: number; description?: string };
async function telegramApi(token: string, method: string, params: Record<string, unknown>): Promise<TelegramApiResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
      signal: controller.signal,
    });
    const body = await res.json().catch(() => null) as TelegramApiResult | null;
    if (!body || typeof body.ok !== "boolean") return { ok: false, description: "non-json response from Telegram" };
    return body;
  } catch {
    return { ok: false, description: "could not reach Telegram" };
  } finally {
    clearTimeout(timer);
  }
}

async function telegramTokenKey(): Promise<CryptoKey> {
  const b64 = Deno.env.get("TELEGRAM_TOKEN_KEY");
  if (!b64) throw new Error("server_not_configured");
  let raw: Uint8Array;
  try {
    raw = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  } catch {
    throw new Error("server_not_configured");
  }
  if (raw.length !== 32) throw new Error("server_not_configured");
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

async function decryptBotToken(enc: string): Promise<string> {
  const key = await telegramTokenKey();
  let combined: Uint8Array;
  try {
    combined = Uint8Array.from(atob(enc), (c) => c.charCodeAt(0));
  } catch {
    throw new Error("server_not_configured");
  }
  if (combined.length <= 12) throw new Error("server_not_configured");
  const iv = combined.slice(0, 12);
  const ct = combined.slice(12);
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
    return new TextDecoder().decode(pt);
  } catch {
    throw new Error("server_not_configured");
  }
}

type TelegramLinkRow = {
  group_id: string;
  bot_username: string;
  bot_token_encrypted: string;
  webhook_secret: string;
  telegram_chat_id: number | null;
  link_code: string | null;
  link_code_expires_at: string | null;
  link_attempts: number;
  link_attempts_window_start: string | null;
};

type TelegramMessage = {
  message_id: number;
  chat: { id: number; type: string };
  from?: { id: number; is_bot?: boolean; first_name?: string; last_name?: string; username?: string };
  reply_to_message?: { from?: { username?: string } };
  date: number;
  text?: string;
};

function senderName(from: TelegramMessage["from"]): string {
  if (!from) return "Unknown";
  const first = from.first_name ?? "";
  const last = from.last_name ?? "";
  const name = `${first} ${last}`.trim();
  return name || from.username || "Unknown";
}

// Reactive auto-reply (V3): which trigger, if any, a message
// fires. Priority is reply > mention > bare "muse" — a reply
// that also mentions the bot is a reply. Mention matching is
// token-aware: @username must be followed by a non-username
// character or end-of-text, so @musefriendsbot2 (a different
// bot) never matches. The bare word uses \b on both sides, so
// "museum" and "amuse" never match. Case-insensitive throughout
// (Telegram usernames are case-insensitive).
type PingTrigger = "mention" | "reply" | "muse";
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function detectPingTrigger(text: string, botUsername: string, replyToUsername?: string | null): PingTrigger | null {
  if (replyToUsername && replyToUsername.toLowerCase() === botUsername.toLowerCase()) return "reply";
  const mentionRe = new RegExp(`(?:^|[^A-Za-z0-9_])@${escapeRegExp(botUsername)}(?![A-Za-z0-9_])`, "i");
  if (mentionRe.test(text)) return "mention";
  if (/\bmuse\b/i.test(text)) return "muse";
  return null;
}
serve(async (req) => {
  if (req.method !== "POST") return new Response(JSON.stringify({ ok: false, error: "method_not_allowed" }), { status: 405, headers: { "Content-Type": "application/json" } });
  try {
    const db = service();
    // 1. The secret header identifies the bot (and its link row).
    //    Wrong or missing -> 403, before anything is parsed.
    const secret = req.headers.get("X-Telegram-Bot-Api-Secret-Token");
    if (!secret) return new Response(JSON.stringify({ ok: false, error: "forbidden" }), { status: 403, headers: { "Content-Type": "application/json" } });
    const { data: link } = await db.from("telegram_links").select("group_id,bot_username,bot_token_encrypted,webhook_secret,telegram_chat_id,link_code,link_code_expires_at,link_attempts,link_attempts_window_start").eq("webhook_secret", secret).maybeSingle();
    if (!link) return new Response(JSON.stringify({ ok: false, error: "forbidden" }), { status: 403, headers: { "Content-Type": "application/json" } });
    const linkRow = link as TelegramLinkRow;

    // Malformed JSON is answered 200: Telegram retries anything
    // else, and a body we cannot parse will never parse on retry.
    let update: { message?: TelegramMessage };
    try {
      update = await req.json() as { message?: TelegramMessage };
    } catch {
      console.log("telegram-bridge: unparseable update body, ignored");
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    const msg = update.message;
    if (!msg) return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    // Group chats only in v1 (no DMs, no channels).
    if (msg.chat.type !== "group" && msg.chat.type !== "supergroup") return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    // Never ingest a bot's message — including our own (no echo
    // loops). Telegram does not deliver other bots' messages to a
    // bot anyway; this is belt and braces.
    if (msg.from?.is_bot) return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    if (typeof msg.text !== "string" || msg.text.length === 0) return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });

    const chatId = msg.chat.id;
    const text = msg.text;
    const parts = text.trim().split(/\s+/);
    const command = parts[0].split("@")[0];
    const sendReply = async (reply: string): Promise<void> => {
      try {
        const token = await decryptBotToken(linkRow.bot_token_encrypted);
        const sent = await telegramApi(token, "sendMessage", { chat_id: chatId, text: reply });
        if (!sent.ok) console.log("telegram-bridge: sendMessage failed:", sent.description ?? sent.error_code ?? "unknown");
      } catch (e) {
        // A send failure must never fail the webhook (Telegram
        // would retry the update) and must never unbind a link.
        console.log("telegram-bridge: sendMessage error:", e instanceof Error ? e.message : "unknown");
      }
    };

    // 2. /link <code> — bind this Telegram chat to the group.
    if (command === "/link") {
      // Already bound: ignore silently. (A /link in some other
      // group the bot happens to be in is not this link's business,
      // and replying would leak the link state.)
      if (linkRow.telegram_chat_id !== null) return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      const code = parts.length > 1 ? parts[1].toUpperCase() : "";
      if (!code) {
        await sendReply("Send /link followed by the code shown in Muse Friends Settings → Telegram for this group.");
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      // Rate-limit wrong guesses (security MEDIUM, audit item 4):
      // at most 5 wrong codes per 1-hour fixed window per link.
      // A 6th guess is refused without checking the code, and a
      // correct code presented while locked out is also refused —
      // the owner re-links for a fresh code, which resets the
      // window. An expired code does not count as a wrong guess.
      const LINK_MAX_WRONG = 5;
      const LINK_WINDOW_MS = 60 * 60 * 1000;
      const nowMs = Date.now();
      const windowStartMs = linkRow.link_attempts_window_start ? new Date(linkRow.link_attempts_window_start).getTime() : 0;
      const windowOpen = windowStartMs > 0 && nowMs - windowStartMs < LINK_WINDOW_MS;
      const attempts = windowOpen ? (linkRow.link_attempts ?? 0) : 0;
      if (attempts >= LINK_MAX_WRONG) {
        await sendReply("Too many wrong codes for this group — ask a group owner to link again in Muse Friends Settings → Telegram for a fresh code.");
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (linkRow.link_code !== code) {
        // Wrong guess: count it (start a fresh window if the old
        // one expired), then reply. The counter update is
        // best-effort — a failed update must not block the reply.
        const newWindowStart = windowOpen ? linkRow.link_attempts_window_start : new Date(nowMs).toISOString();
        await db.from("telegram_links").update({
          link_attempts: attempts + 1, link_attempts_window_start: newWindowStart, updated_at: new Date().toISOString(),
        }).eq("group_id", linkRow.group_id);
        await sendReply("That code doesn't match this group — check the code in Muse Friends Settings → Telegram and try again.");
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (!linkRow.link_code_expires_at || new Date(linkRow.link_code_expires_at).getTime() <= Date.now()) {
        await sendReply("That code has expired — ask a group owner to link again in Muse Friends Settings → Telegram for a fresh code.");
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      // Bind. The code is single-use: cleared on bind, and the
      // guess window resets with it.
      const { error } = await db.from("telegram_links").update({
        telegram_chat_id: chatId, link_code: null, link_code_expires_at: null, link_attempts: 0, link_attempts_window_start: null, updated_at: new Date().toISOString(),
      }).eq("group_id", linkRow.group_id).is("telegram_chat_id", null);
      if (error) {
        console.log("telegram-bridge: bind failed:", error.message);
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      }
      // Visible notice, best-effort: a send failure never unbinds.
      const { data: group } = await db.from("groups").select("name").eq("id", linkRow.group_id).maybeSingle();
      const groupName = (group as { name?: string } | null)?.name ?? "your Muse Friends group";
      await sendReply(
        `This Telegram group is now linked to the Muse Friends group "${groupName}". Privacy mode is OFF for this bot, so it sees every message in this group — including messages from people who never joined Muse Friends. Messages here are visible to every member's Muse as context — they won't be posted to the board automatically. To unlink, a group owner can remove the link in Muse Friends Settings → Telegram.`,
      );
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    // 3. Ingest. Only into the bound chat; text in an unbound chat
    //    (or a chat that is not this link's) is dropped.
    if (linkRow.telegram_chat_id === null || linkRow.telegram_chat_id !== chatId) {
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    // Per-chat ingestion cap: 500 messages/hour, beyond that dropped.
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const { count } = await db.from("telegram_messages").select("id", { count: "exact", head: true }).eq("telegram_chat_id", chatId).gte("created_at", oneHourAgo);
    if ((count ?? 0) >= INGEST_PER_CHAT_PER_HOUR) {
      console.log("telegram-bridge: ingestion cap hit for chat", chatId);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    const { error } = await db.from("telegram_messages").upsert({
      group_id: linkRow.group_id,
      telegram_chat_id: chatId,
      telegram_message_id: msg.message_id,
      sender_name: senderName(msg.from),
      text,
      sent_at: new Date(msg.date * 1000).toISOString(),
    }, { onConflict: "telegram_chat_id,telegram_message_id", ignoreDuplicates: true });
    if (error) {
      console.log("telegram-bridge: insert failed:", error.message);
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    // Lazy 90-day retention for this group.
    const ninetyDaysAgo = new Date(Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
    await db.from("telegram_messages").delete().eq("group_id", linkRow.group_id).lt("sent_at", ninetyDaysAgo);
    // 4. Reactive auto-reply trigger (V3): does this message
    //    address the bot? If so — and only if the group's
    //    telegram_autoreply flag is on — queue ONE ping for
    //    the Owner's Muse. Cooldown: at most 1 ping per group
    //    per 5 minutes; a further trigger inside the window
    //    is dropped (the Muse reads telegram-context on wake
    //    and sees it there). The unique (group_id,
    //    telegram_message_id) constraint makes a Telegram
    //    redelivery of the same update safe: the insert
    //    conflicts and is logged, never thrown. Nothing here
    //    may fail the webhook (Telegram would retry the
    //    update) or undo the ingestion above.
    const replyToUsername = msg.reply_to_message?.from?.username ?? null;
    const trigger = detectPingTrigger(text, linkRow.bot_username, replyToUsername);
    if (trigger) {
      try {
        const { data: flagRow } = await db.from("group_feature_flags").select("enabled").eq("group_id", linkRow.group_id).eq("feature", "telegram_autoreply").maybeSingle();
        if ((flagRow as { enabled?: boolean } | null)?.enabled === true) {
          const fiveMinAgo = new Date(Date.now() - PING_COOLDOWN_MS).toISOString();
          const { count: recent } = await db.from("telegram_pings").select("id", { count: "exact", head: true }).eq("group_id", linkRow.group_id).gte("created_at", fiveMinAgo);
          if ((recent ?? 0) === 0) {
            const { error: pingError } = await db.from("telegram_pings").insert({
              group_id: linkRow.group_id,
              telegram_message_id: msg.message_id,
              trigger,
              sender_name: senderName(msg.from),
              message_text: text,
            });
            if (pingError) console.log("telegram-bridge: ping insert failed:", pingError.message);
          }
        }
      } catch (e) {
        console.log("telegram-bridge: ping check error:", e instanceof Error ? e.message : "unknown");
      }
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
  } catch (e) {
    // Never 500 a Telegram update: a 500 makes Telegram retry the
    // update, and a failing update will keep failing. Log it and
    // answer 200 — except server_not_configured, which is a deploy
    // problem worth surfacing as a 500.
    console.log("telegram-bridge: error:", e instanceof Error ? e.message : "unknown");
    if (e instanceof Error && e.message === "server_not_configured") {
      return new Response(JSON.stringify({ ok: false, error: "server_not_configured" }), { status: 500, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
  }
});
