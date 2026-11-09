// Muse Friends V1 — Edge Function: friend-request
// ---------------------------------------------------------------------------
// Purpose: add a friend by username. Profiles RLS only lets a user read
// their own profile or profiles of people already in a shared group, so
// a username lookup for a stranger cannot go through PostgREST — this
// server-side function resolves the username and creates the pending
// friendships row instead.
//
// Request (POST, JSON, authenticated user JWT):
//   { "username": "girlfriend-username" }
// Response (201): { "friendship": { "id", "requester_id", "addressee_id",
//   "status": "pending" }, "username": "<resolved display name>" }
// Errors: 400 invalid_username, 404 not_found (no profile with that
// display name — usernames are display names, not secret, so this is
// the same information a group member list would show), 409
// already_friends, 409 already_pending, 403 blocked, 400 self.
// Accept/decline/cancel/remove are plain PostgREST updates/deletes on
// friendships (migration 005 adds the delete policy): the addressee
// updates pending -> accepted to accept; either party deletes the row
// to decline, cancel, or remove. No function is needed for those, and
// RLS restricts every one to the two parties.
// Service-role key ONLY from environment variables.

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

function cors(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Content-Type": "application/json",
  };
}
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: cors() });
}
function service() {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("server_not_configured");
  return createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
}
// G14 — rate limit via the check_rate_limit RPC (migration 012).
// Returns a 429 Response when the bucket is full, else null.
// Fail-open: an RPC error never blocks the call. The key matches the
// board-proxy friend bucket, so the two paths to a friend request
// share one budget.
async function checkRateLimit(db: ReturnType<typeof createClient>, key: string, limit: number, label: string): Promise<Response | null> {
  const { data, error } = await db.rpc("check_rate_limit", { p_key: key, p_limit: limit });
  if (error || typeof data !== "number" || data <= limit) return null;
  const now = new Date();
  const retryAfter = 3600 - (now.getUTCMinutes() * 60 + now.getUTCSeconds());
  const mins = Math.max(1, Math.ceil(retryAfter / 60));
  return json({ error: "rate_limited", detail: `Too many ${label} in the last hour — try again in about ${mins} minute${mins === 1 ? "" : "s"}.`, retry_after_seconds: retryAfter }, 429);
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  try {
    const db = service();
    const auth = req.headers.get("Authorization") ?? "";
    const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
    if (!token) return json({ error: "unauthenticated" }, 401);
    const { data: userData, error: userErr } = await db.auth.getUser(token);
    if (userErr || !userData?.user) return json({ error: "unauthenticated" }, 401);
    const caller = userData.user.id;
    const body = await req.json().catch(() => null);
    const raw = typeof body?.username === "string" ? body.username.trim().toLowerCase() : "";
    if (!/^[a-z0-9_-]{3,30}$/.test(raw)) return json({ error: "invalid_username" }, 400);
    const { data: profile } = await db.from("profiles").select("id,display_name").eq("display_name", raw).maybeSingle();
    if (!profile) return json({ error: "not_found" }, 404);
    if (profile.id === caller) return json({ error: "self" }, 400);
    const { data: existing } = await db.from("friendships").select("id,requester_id,addressee_id,status")
      .or(`and(requester_id.eq.${caller},addressee_id.eq.${profile.id}),and(requester_id.eq.${profile.id},addressee_id.eq.${caller})`).maybeSingle();
    if (existing) {
      if (existing.status === "accepted") return json({ error: "already_friends" }, 409);
      if (existing.status === "pending") return json({ error: "already_pending" }, 409);
      return json({ error: "blocked" }, 403);
    }
    // G14: friend bucket, 10/hour per user — same key as the
    // board-proxy friend-request action, so the two paths share it.
    const limited = await checkRateLimit(db, `bp:friend:u:${caller}`, 10, "friend requests");
    if (limited) return limited;
    const { data, error } = await db.from("friendships").insert({ requester_id: caller, addressee_id: profile.id, status: "pending" }).select("id,requester_id,addressee_id,status").single();
    if (error || !data) return json({ error: "request_failed" }, 500);
    return json({ friendship: data, username: profile.display_name }, 201);
  } catch (e) {
    return json({ error: "server_error", detail: String(e) }, 500);
  }
});
