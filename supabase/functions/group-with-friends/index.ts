// Muse Friends V1 — Edge Function: group-with-friends
// ---------------------------------------------------------------------------
// Purpose: "Make a group with these friends" in one step. The caller
// picks accepted friends; the function creates the group (caller as
// Owner) and adds each picked friend as an active Member, with a
// sharing_scopes row and an audit row each. This is allowed because
// friendship is mutual acceptance (design §3): an accepted friend is
// someone who already agreed to connect, and group membership is
// visible to them immediately — they can leave the group at any time,
// and the PWA notification centre shows them the new group.
//
// Request (POST, JSON, authenticated user JWT):
//   { "name": "trip crew", "handle": "trip-crew", "friend_ids": ["<uuid>", ...] }
//   name required (1..80 chars, no newlines). friend_ids: 1..20 uuids,
//   each must be an accepted friend of the caller in either direction.
// Response (201): { "group": {...}, "members": [{user_id, role, status}] }
// Errors: 400 invalid_name / invalid_friend_ids, 403 not_a_friend
// (any picked id is not an accepted friend — the whole creation is
// rejected, nothing is created), 409 handle_taken.
// Service-role key ONLY from environment variables.

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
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
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (name.length < 1 || name.length > 80 || /[\r\n\t]/.test(name)) return json({ error: "invalid_name" }, 400);
    const friendIds = Array.isArray(body?.friend_ids) ? body.friend_ids : [];
    if (friendIds.length < 1 || friendIds.length > 20 || !friendIds.every((id: unknown) => typeof id === "string" && UUID_RE.test(id))) {
      return json({ error: "invalid_friend_ids" }, 400);
    }
    const unique = [...new Set(friendIds as string[])];
    if (unique.includes(caller)) return json({ error: "invalid_friend_ids" }, 400);
    let handle: string | null = null;
    if (body?.handle) {
      handle = String(body.handle).trim().toLowerCase();
      if (!HANDLE_RE.test(handle)) return json({ error: "invalid_handle" }, 400);
      const { data: taken } = await db.from("groups").select("id").eq("handle", handle).is("deleted_at", null).maybeSingle();
      if (taken) return json({ error: "handle_taken" }, 409);
    }
    // Every picked id must be an accepted friend, either direction.
    const { data: friends } = await db.from("friendships").select("requester_id,addressee_id").eq("status", "accepted")
      .or(`requester_id.eq.${caller},addressee_id.eq.${caller}`);
    const friendSet = new Set<string>();
    for (const f of friends ?? []) friendSet.add(f.requester_id === caller ? f.addressee_id : f.requester_id);
    if (!unique.every((id) => friendSet.has(id))) return json({ error: "not_a_friend" }, 403);
    const { data: group, error: gErr } = await db.from("groups").insert({ name, handle, created_by: caller }).select("id,name,handle,visibility,created_by,created_at").single();
    if (gErr || !group) return json({ error: "group_failed" }, 500);
    const members: { user_id: string; role: string; status: string }[] = [];
    const cleanup = async () => { await db.from("groups").delete().eq("id", group.id); };
    const owner = await db.from("group_members").insert({ group_id: group.id, user_id: caller, role: "Owner", status: "active" }).select("user_id,role,status").single();
    if (owner.error) { await cleanup(); return json({ error: "group_failed" }, 500); }
    members.push(owner.data);
    await db.from("sharing_scopes").insert({ user_id: caller, group_id: group.id });
    await db.from("audit_log").insert({ group_id: group.id, actor_id: caller, action: "group_created" });
    for (const fid of unique) {
      const m = await db.from("group_members").insert({ group_id: group.id, user_id: fid, role: "Member", status: "active" }).select("user_id,role,status").single();
      if (m.error) { await cleanup(); return json({ error: "group_failed" }, 500); }
      members.push(m.data);
      await db.from("sharing_scopes").insert({ user_id: fid, group_id: group.id });
      await db.from("audit_log").insert({ group_id: group.id, actor_id: caller, action: "member_added" });
    }
    return json({ group, members }, 201);
  } catch (e) {
    return json({ error: "server_error", detail: String(e) }, 500);
  }
});
