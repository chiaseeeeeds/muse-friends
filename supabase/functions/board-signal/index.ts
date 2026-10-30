// Muse Friends V1 — Edge Function: board-signal
// ---------------------------------------------------------------------------
// Purpose: a tiny, content-free signal for hook detectors. A hook script
// cannot hold a board token, so it cannot call the private board-proxy.
// This endpoint answers ONE question only, with no post text, titles,
// author names, or post ids:
//   "Since <since>, are there new posts in <group_id> tagged @<tag>,
//    written by someone other than the tagged user?"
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
// First poll for a user should use since=now, not old history, so old
// tagged posts do not wake the agent on setup.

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
    if (!UUID_RE.test(groupId) || !TAG_RE.test(tag)) return json({ error: "invalid_input" }, 400);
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
    const { data: rows, error } = await db.from("posts")
      .select("updated_at")
      .eq("group_id", groupId)
      .gt("updated_at", since.toISOString())
      .neq("author_id", profile.id)
      .or(`title.ilike.${needle},body.ilike.${needle}`)
      .order("updated_at", { ascending: false });
    if (error || !rows) return json(ZERO);
    return json({
      has_new: rows.length > 0,
      count: rows.length,
      latest_updated_at: rows.length ? rows[0].updated_at : null,
    });
  } catch {
    return json({ error: "internal_error" }, 500);
  }
});
