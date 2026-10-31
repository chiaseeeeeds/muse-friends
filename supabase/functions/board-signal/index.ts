// Muse Friends V1 — Edge Function: board-signal
// ---------------------------------------------------------------------------
// Purpose: a tiny, content-free signal for hook detectors. A hook script
// cannot hold a board token, so it cannot call the private board-proxy.
// This endpoint answers ONE question only, with no post text, titles,
// author names, or post ids, in two modes:
//   mode=tagged (default, backward compatible):
//     "Since <since>, are there new posts in <group_id> tagged @<tag>,
//      written by someone other than the tagged user?"
//   mode=proposal (the default auto-check mode, added 31 Oct 2026 after
//     real use showed tagging is NOT default — no post is tagged
//     unless its author writes @username in the title/body, so a
//     tag-only detector misses ordinary untagged proposals):
//     "Since <since>, are there new proposals or chat messages in
//      <group_id> by someone other than the tagged user, OR new posts
//      of any type tagged @<tag> by someone other than the tagged user?"
//     A proposal is a decision that needs the group, so it wakes even
//     untagged. A chat message is a chatbox line, so it wakes even
//     untagged too. A reply wakes only if tagged. Votes are not posts and
//     never wake on their own.
// Response: {has_new, count, latest_updated_at} — counts only.
// Safety:
//   - group_id must be a UUID; tag must be a valid username (3-30,
//     [a-z0-9_-], lowercased). Invalid input -> 400.
//   - The tagged user must be an ACTIVE member of the group, otherwise
//     the response is indistinguishable from "no new posts"
//     ({has_new:false, count:0}) — no group-existence or membership leak.
//   - Only updated_at values are read from posts, never title/body.
//   - The service-role key is used ONLY from Deno.env, server-side,
//     to run these checks; it is never returned or logged.
//   - verify_jwt MUST be false: this endpoint authenticates nothing,
//     it only counts, and the group_id + tag + active-membership check
//     is the whole gate. Do NOT add content fields to this response
//     without a separate auth review.
// Usage (hook detector, 60s poll):
//   GET /functions/v1/board-signal?group_id=<uuid>&tag=<username>&since=<Z-form ISO>
//   GET /functions/v1/board-signal?group_id=<uuid>&tag=<username>&since=<Z-form ISO>&mode=proposal
// First poll for a user should use since=now, not old history, so old
// posts do not wake the agent on setup.

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TAG_RE = /^[a-z0-9][a-z0-9_-]{2,29}$/;

function cors(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "apikey, content-type",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
    "Content-Type": "application/json",
  };
}
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: cors() });
}
const ZERO = { has_new: false, count: 0, latest_updated_at: null };

serve(async (req) => {
  if (req.method === "OPTIONS") return json({});
  if (req.method !== "GET") return json({ error: "method_not_allowed" }, 405);
  try {
    const url = new URL(req.url);
    const groupId = url.searchParams.get("group_id") || "";
    const tag = (url.searchParams.get("tag") || "").toLowerCase();
    const sinceRaw = url.searchParams.get("since") || "";
    const mode = url.searchParams.get("mode") || "tagged";
    if (!UUID_RE.test(groupId) || !TAG_RE.test(tag) || (mode !== "tagged" && mode !== "proposal")) return json({ error: "invalid_input" }, 400);
    const since = sinceRaw ? new Date(sinceRaw) : new Date(Date.now() - 60 * 60 * 1000);
    if (isNaN(since.getTime())) return json({ error: "invalid_since" }, 400);

    const supaUrl = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!supaUrl || !serviceKey) return json({ error: "server_not_configured" }, 500);
    const db = createClient(supaUrl, serviceKey, { auth: { persistSession: false } });

    const { data: profile } = await db.from("profiles").select("id").eq("display_name", tag).maybeSingle();
    if (!profile) return json(ZERO);
    const { data: member } = await db.from("group_members").select("user_id").eq("group_id", groupId).eq("user_id", profile.id).eq("status", "active").maybeSingle();
    if (!member) return json(ZERO);

    const needle = `%@${tag}%`;
    // Do NOT convert since to ISO here: toISOString() truncates to
    // milliseconds, so a watermark with microseconds would match
    // the same post again on the next poll. Pass the original
    // since string through, with its full precision intact.
    let query = db.from("posts")
      .select("updated_at")
      .eq("group_id", groupId)
      .gt("updated_at", sinceRaw)
      .neq("author_id", profile.id);
    if (mode === "proposal") {
      // New proposals or chat messages by others (any), plus tagged posts of any type.
      // PostgREST .or() with a type filter: type=proposal OR type=chat OR tagged.
      query = query.or(`type.eq.proposal,type.eq.chat,title.ilike.${needle},body.ilike.${needle}`);
    } else {
      query = query.or(`title.ilike.${needle},body.ilike.${needle}`);
    }
    const { data: rows, error } = await query.order("updated_at", { ascending: false });
    if (error || !rows) return json(ZERO);
    // Return the watermark in Z form, never +00:00. A + in a URL query
    // decodes to a space, so a detector storing this value verbatim
    // would send an invalid since and fail every later check with
    // 400 invalid_since. Z form survives a verbatim round-trip.
    // Keep full microsecond precision: toISOString() truncates to
    // milliseconds, which would make the same post count again on
    // the next poll. Replace the offset suffix instead.
    const rawLatest = rows.length ? String(rows[0].updated_at) : null;
    const latest = rawLatest ? rawLatest.replace(/\+00:00$/, "Z") : null;
    return json({
      has_new: rows.length > 0,
      count: rows.length,
      latest_updated_at: latest,
    });
  } catch {
    return json({ error: "internal_error" }, 500);
  }
});
