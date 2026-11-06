// Muse Friends V1 — Edge Function: board-proxy
// ---------------------------------------------------------------------------
// Purpose: the dedicated-board-token route for a person's Muse.
// A Muse authenticates with `Authorization: Bearer <board_token>`
// (NOT a Supabase session token, NOT the service-role key). The proxy:
//   1. SHA-256-hashes the presented token and looks it up in
//      board_tokens. Unknown, revoked, or expired token -> 401.
//      No distinction is made between those three, on purpose.
//   2. Enforces the token's group scope (group_id NULL = all groups
//      the user is an active member of; otherwise exactly that group).
//   3. Re-checks group_members.status = 'active' on EVERY call, and
//      role for writes: Owner/Admin/Member may write; Observer may
//      only read. Member management is the deliberate exception to
//      the "no member endpoints" rule, added in G5: `member-remove`,
//      `role-change`, and `member-readd` exist, but they are
//      Owner-only AND all-groups-token only (a group-scoped token
//      is rejected), they never touch the Owner's own row, and
//      every one of them writes an audit_log row. Ownership
//      transfer is NOT supported in V1 — assigning the Owner role
//      is rejected, and the Owner cannot be removed or re-roled.
//      There is deliberately NO endpoint here for invites, scopes
//      changes, token management, memories, or audit reads — a
//      board token cannot do any of those, even if a board post
//      tells it to.
//   4. Enforces scopes on availability writes: share_free_busy = false
//      -> availability write rejected. A missing scope row is treated
//      as sharing free/busy only (per SKILL.md, most restrictive for
//      titles/location, free/busy allowed).
//   5. Enforces confirm guards server-side: a confirm is allowed only
//      when the conflict logic says confirmed (every sharing member
//      free for the whole window, no busy overlap, nobody unknown).
//      A Muse that tries to skip conflict-check still cannot confirm
//      a conflicted or unknown proposal through this proxy.
//   6. Never returns availability.data, never returns user emails,
//      and aggregated/conflict responses carry counts only (conflict
//      responses carry the busy member's user_id, as the existing
//      conflict-check function does, so the confirming Muse can tell
//      its own owner who is busy — never a calendar title).
//
// Routing (all under /functions/v1/board-proxy, POST with JSON,
// except GET groups/list which take query params):
//   GET  ?action=groups
//   GET  ?action=list&group_id=<uuid>&since=<Z-form ISO>
//   GET  ?action=scopes&group_id=<uuid>
//   POST {action:"propose", group_id, title, body?, data?}
//   POST {action:"reply", group_id, parent_id, title, data?}
//   POST {action:"chat", group_id, body} — a plain chat message, no title, no proposal, no vote. It appears in the transcript with a timestamp, like a chatbox line.
//   POST {action:"vote", group_id, post_id, choice}
//   POST {action:"availability", group_id, start_at, end_at, status}
//   POST {action:"confirm", post_id}
//   POST {action:"conflict-check", post_id} or {group_id, start_at, end_at}
//   POST {action:"aggregated-availability", group_id, start_at, end_at, slot_minutes?}
//   POST {action:"rename-group", group_id, name, handle?} (Owner only, all-groups token only, audit group_renamed)
//   POST {action:"delete-group", group_id} (Owner only, all-groups token only, soft-delete deleted_at, audit group_deleted)
//   POST {action:"member-remove", group_id, user_id} (Owner only, all-groups token only; sets status 'left', never hard-deletes, audit member_removed)
//   POST {action:"role-change", group_id, user_id, role} (Owner only, all-groups token only; role must be Admin/Member/Observer, never Owner, audit role_changed)
//   POST {action:"member-readd", group_id, user_id} (Owner only, all-groups token only; restores a previously-removed ('left') member to active, audit member_added; a member with no prior row cannot be added this way — fresh adds go through group invites)
//   POST {action:"friend-block", friendship_id} / {action:"friend-unblock", friendship_id} (party only, all-groups token only;
//     unblock restores blocked -> accepted for either party in V1, because friendships have no blocked_by column — see SKILL.md)
//   Deleted groups (deleted_at set) are invisible: groups/list, list, scopes, transcript, and all writes return forbidden/not_found for them.
// Responses are JSON. Errors: 401 unauthenticated, 403 forbidden
// (not a member, wrong scope, Observer writing, scope opt-out),
// 404 not_found (post/group not visible to this token),
// 409 conflict / checking (confirm guards), 400 invalid_*.
//
// The service-role key is used ONLY from Deno.env, server-side, to
// run these checks; it is never returned, never logged, and never
// accepted as a board token. verify_jwt MUST be false for this
// function (it authenticates board tokens, not Supabase JWTs) —
// deploying with verify_jwt true would reject every board-token call.

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WRITER_ROLES = new Set(["Owner", "Admin", "Member"]);

function cors(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Content-Type": "application/json",
  };
}
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: cors() });
}
async function sha256Hex(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function service() {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("server_not_configured");
  return createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
}
type TokenRow = { id: string; user_id: string; group_id: string | null; revoked_at: string | null; expires_at: string | null };
type MemberRow = { role: string; status: string };

async function validateToken(db: ReturnType<typeof createClient>, req: Request): Promise<TokenRow | null> {
  const auth = req.headers.get("Authorization");
  if (!auth || !auth.toLowerCase().startsWith("bearer ")) return null;
  const token = auth.slice(7).trim();
  if (!token || token.length < 32) return null;
  const hash = await sha256Hex(token);
  const { data } = await db.from("board_tokens").select("id,user_id,group_id,revoked_at,expires_at").eq("token_hash", hash).maybeSingle();
  if (!data) return null;
  if (data.revoked_at) return null;
  if (data.expires_at && new Date(data.expires_at) <= new Date()) return null;
  return data as TokenRow;
}
async function memberOf(db: ReturnType<typeof createClient>, userId: string, groupId: string): Promise<MemberRow | null> {
  const { data } = await db.from("group_members").select("role,status").eq("group_id", groupId).eq("user_id", userId).maybeSingle();
  return (data as MemberRow | null) ?? null;
}
async function groupNotDeleted(db: ReturnType<typeof createClient>, groupId: string): Promise<boolean> {
  const { data } = await db.from("groups").select("deleted_at").eq("id", groupId).maybeSingle();
  if (!data) return false;
  return (data as { deleted_at: string | null }).deleted_at === null;
}
async function requireMember(db: ReturnType<typeof createClient>, tok: TokenRow, groupId: string, write: boolean): Promise<MemberRow | Response> {
  if (tok.group_id && tok.group_id !== groupId) return json({ error: "forbidden" }, 403);
  const m = await memberOf(db, tok.user_id, groupId);
  if (!m || m.status !== "active") return json({ error: "forbidden" }, 403);
  if (!(await groupNotDeleted(db, groupId))) return json({ error: "forbidden" }, 403);
  if (write && !WRITER_ROLES.has(m.role)) return json({ error: "forbidden" }, 403);
  return m;
}
async function requireOwner(db: ReturnType<typeof createClient>, tok: TokenRow, groupId: string): Promise<MemberRow | Response> {
  // Group/friend actions are all-groups-token only, matching
  // group-with-friends and create-group above.
  if (tok.group_id) return json({ error: "forbidden", detail: "group-scoped token cannot manage groups" }, 403);
  const m = await memberOf(db, tok.user_id, groupId);
  if (!m || m.status !== "active") return json({ error: "forbidden" }, 403);
  if (!(await groupNotDeleted(db, groupId))) return json({ error: "not_found" }, 404);
  if (m.role !== "Owner") return json({ error: "forbidden" }, 403);
  return m;
}
async function sharers(db: ReturnType<typeof createClient>, groupId: string) {
  const { data: members } = await db.from("group_members").select("user_id").eq("group_id", groupId).eq("status", "active");
  const { data: scopes } = await db.from("sharing_scopes").select("user_id,share_free_busy").eq("group_id", groupId);
  const optedOut = new Set((scopes ?? []).filter((s: { share_free_busy: boolean }) => s.share_free_busy === false).map((s: { user_id: string }) => s.user_id));
  return (members ?? []).map((m: { user_id: string }) => m.user_id).filter((id: string) => !optedOut.has(id));
}
async function availabilityFor(db: ReturnType<typeof createClient>, groupId: string, userIds: string[]) {
  if (userIds.length === 0) return [];
  const { data } = await db.from("availability").select("user_id,start_at,end_at,status").eq("group_id", groupId).in("user_id", userIds).is("deleted_at", null);
  return data ?? [];
}
function overlaps(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  return new Date(aStart) < new Date(bEnd) && new Date(bStart) < new Date(aEnd);
}
function covers(fStart: string, fEnd: string, wStart: string, wEnd: string): boolean {
  return new Date(fStart) <= new Date(wStart) && new Date(fEnd) >= new Date(wEnd);
}
async function conflictStatus(db: ReturnType<typeof createClient>, groupId: string, startAt: string, endAt: string) {
  const ids = await sharers(db, groupId);
  const rows = await availabilityFor(db, groupId, ids);
  const conflicts: { user_id: string; start_at: string; end_at: string; status: string }[] = [];
  const outstanding: string[] = [];
  let freeCount = 0;
  for (const id of ids) {
    const mine = rows.filter((r: { user_id: string }) => r.user_id === id);
    if (mine.some((r: { start_at: string; end_at: string; status: string }) => r.status === "busy" && overlaps(r.start_at, r.end_at, startAt, endAt))) {
      const b = mine.find((r: { start_at: string; end_at: string; status: string }) => r.status === "busy" && overlaps(r.start_at, r.end_at, startAt, endAt));
      conflicts.push({ user_id: id, start_at: b!.start_at, end_at: b!.end_at, status: "busy" });
    } else if (mine.some((r: { start_at: string; end_at: string; status: string }) => r.status === "free" && covers(r.start_at, r.end_at, startAt, endAt))) {
      freeCount += 1;
    } else {
      outstanding.push(id);
    }
  }
  const status = conflicts.length > 0 ? "conflict" : outstanding.length > 0 ? "checking" : "confirmed";
  return { status, free_count: freeCount, total_count: ids.length, busy_count: conflicts.length, conflicts, outstanding };
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });
  try {
    const db = service();
    const tok = await validateToken(db, req);
    if (!tok) return json({ error: "unauthenticated" }, 401);
    const url = new URL(req.url);
    if (req.method === "GET") {
      const action = url.searchParams.get("action");
      if (action === "groups") {
        const { data } = await db.from("group_members").select("group_id,role,status,groups(name,handle,deleted_at)").eq("user_id", tok.user_id).eq("status", "active");
        const rows = (data ?? []).filter((m: { group_id: string; groups: { deleted_at: string | null } | null }) => (!tok.group_id || tok.group_id === m.group_id) && (!m.groups || m.groups.deleted_at === null));
        return json({ groups: rows });
      }
      if (action === "list") {
        const groupId = url.searchParams.get("group_id") ?? "";
        const since = url.searchParams.get("since") ?? "";
        if (!UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
        const m = await requireMember(db, tok, groupId, false);
        if (m instanceof Response) return m;
        let q = db.from("posts").select("id,group_id,author_id,parent_id,type,status,title,body,data,created_at,updated_at").eq("group_id", groupId).is("deleted_at", null).order("created_at", { ascending: true });
        if (since) q = q.gt("updated_at", since);
        const { data, error } = await q;
        if (error) return json({ error: "invalid_since" }, 400);
        // Include the author's display name, not just a UUID, and
        // include body. Without body, a chat post is invisible to a
        // Muse reading the delta: no title, no text, just a type
        // and a time, so it cannot show who said what.
        const posts = data ?? [];
        const authorIds = [...new Set(posts.map((p: { author_id: string }) => p.author_id))];
        const names: Record<string, string> = {};
        if (authorIds.length > 0) {
          const { data: profs } = await db.from("profiles").select("id,display_name").in("id", authorIds);
          for (const p of profs ?? []) names[p.id] = p.display_name;
        }
        return json({ posts: posts.map((p: { author_id: string }) => ({ ...p, author_name: names[p.author_id] ?? null })) });
      }
      if (action === "scopes") {
        const groupId = url.searchParams.get("group_id") ?? "";
        if (!UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
        const m = await requireMember(db, tok, groupId, false);
        if (m instanceof Response) return m;
        const { data } = await db.from("sharing_scopes").select("share_free_busy,share_event_titles,share_location").eq("user_id", tok.user_id).eq("group_id", groupId).maybeSingle();
        return json({ scopes: data ?? null });
      }
      if (action === "transcript") {
        // Plain-text board: who said what, in chronological order.
        // This is the board as agents and humans are meant to read it:
        // one line per post, "TIME — NAME: [proposal|reply] title — body
        // (status)", plus a header (group, members) and a vote summary
        // per proposal. No JSONB, no ids, no data dump. Votes are
        // counts + voter names, never individual free/busy rows.
        const groupId = url.searchParams.get("group_id") ?? "";
        if (!UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
        const m = await requireMember(db, tok, groupId, false);
        if (m instanceof Response) return m;
        const { data: grp } = await db.from("groups").select("name,handle").eq("id", groupId).maybeSingle();
        const { data: members } = await db.from("group_members").select("user_id,role,status").eq("group_id", groupId).eq("status", "active");
        const { data: posts } = await db.from("posts").select("id,author_id,parent_id,type,status,title,body,created_at").eq("group_id", groupId).is("deleted_at", null).order("created_at", { ascending: true }).limit(500);
        const authorIds = [...new Set((posts ?? []).map((p: { author_id: string }) => p.author_id).concat((members ?? []).map((x: { user_id: string }) => x.user_id)))];
        const names: Record<string, string> = {};
        if (authorIds.length > 0) {
          const { data: profs } = await db.from("profiles").select("id,display_name").in("id", authorIds);
          for (const p of profs ?? []) names[p.id] = p.display_name;
        }
        const { data: votes } = await db.from("votes").select("post_id,choice,user_id").in("post_id", (posts ?? []).filter((p: { type: string }) => p.type === "proposal").map((p: { id: string }) => p.id));
        const voteLines: Record<string, string[]> = {};
        for (const v of votes ?? []) {
          (voteLines[v.post_id] ??= []).push(`${names[v.user_id] ?? "someone"} voted ${v.choice}`);
        }
        const lines: string[] = [];
        lines.push(`Group: ${grp?.name ?? groupId}${grp?.handle ? ` (${grp.handle})` : ""}`);
        lines.push(`Members: ${(members ?? []).map((x: { user_id: string; role: string }) => `${names[x.user_id] ?? "someone"} (${x.role})`).join(", ")}`);
        lines.push("");
        for (const p of posts ?? []) {
          const when = new Date(p.created_at).toISOString().replace("T", " ").slice(0, 16) + " UTC";
          const who = names[p.author_id] ?? "someone";
          if (p.type === "chat") {
            lines.push(`${when} — ${who} said: ${p.body ?? ""}`);
            continue;
          }
          const kind = p.type === "proposal" ? "proposed" : "replied";
          const head = p.title ? `${p.title} — ` : "";
          lines.push(`${when} — ${who} ${kind}: ${head}${p.body ?? ""} [${p.status}]`);
          if (p.type === "proposal" && voteLines[p.id]) lines.push(`  Votes: ${voteLines[p.id].join(", ")}`);
        }
        if ((posts ?? []).length === 0) lines.push("(Nothing said in this group yet.)");
        return json({ group: grp?.name ?? null, transcript: lines.join("\n") });
      }
      if (action === "friends") {
        const { data } = await db.from("friendships").select("id,requester_id,addressee_id,status").or(`requester_id.eq.${tok.user_id},addressee_id.eq.${tok.user_id}`);
        const otherIds = [...new Set((data ?? []).map((f: { requester_id: string; addressee_id: string }) => f.requester_id === tok.user_id ? f.addressee_id : f.requester_id))];
        const names: Record<string, string> = {};
        if (otherIds.length > 0) {
          const { data: profs } = await db.from("profiles").select("id,display_name").in("id", otherIds);
          for (const p of profs ?? []) names[p.id] = p.display_name;
        }
        return json({ friends: (data ?? []).map((f: { id: string; requester_id: string; addressee_id: string; status: string }) => ({ id: f.id, username: names[f.requester_id === tok.user_id ? f.addressee_id : f.requester_id] ?? null, status: f.status, incoming: f.addressee_id === tok.user_id })) });
      }
      return json({ error: "unknown_action" }, 400);
    }
    if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    const body = await req.json().catch(() => null);
    if (!body || typeof body.action !== "string") return json({ error: "invalid_action" }, 400);
    const touch = db.from("board_tokens").update({ last_used_at: new Date().toISOString() }).eq("id", tok.id);
    // Best-effort only: a failed last_used update must not fail the call.
    touch.then(() => null).catch(() => null);

    if (body.action === "propose" || body.action === "reply" || body.action === "chat") {
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, true);
      if (m instanceof Response) return m;
      if (body.action === "chat" && (typeof body.body !== "string" || body.body.trim() === "")) return json({ error: "invalid_body" }, 400);
      if (body.action === "reply") {
        if (typeof body.parent_id !== "string" || !UUID_RE.test(body.parent_id)) return json({ error: "invalid_parent_id" }, 400);
        const { data: parent } = await db.from("posts").select("id,group_id").eq("id", body.parent_id).maybeSingle();
        if (!parent || parent.group_id !== groupId) return json({ error: "not_found" }, 404);
      }
      if (body.action === "propose") {
        const s = body.data?.starts_at, e = body.data?.ends_at;
        if (typeof s !== "string" || typeof e !== "string" || isNaN(Date.parse(s)) || isNaN(Date.parse(e)) || !(new Date(s) < new Date(e))) {
          return json({ error: "invalid_window", detail: "propose requires data.starts_at and data.ends_at as ISO times, ends after starts" }, 400);
        }
      }
      const row = {
        group_id: groupId, author_id: tok.user_id,
        parent_id: body.action === "reply" ? body.parent_id : null,
        type: body.action === "reply" ? "reply" : body.action === "chat" ? "chat" : "proposal",
        status: body.action === "chat" ? "chat" : body.action === "reply" ? "checking" : "proposed",
        title: typeof body.title === "string" ? body.title.slice(0, 200) : "",
        body: typeof body.body === "string" ? body.body.slice(0, 1000) : null,
        data: typeof body.data === "object" && body.data !== null ? body.data : {},
        tags: [],
      };
      const { data, error } = await db.from("posts").insert(row).select("id,group_id,author_id,type,status,title,body,data,created_at,updated_at").single();
      if (error) return json({ error: "insert_failed" }, 400);
      return json({ post: data }, 201);
    }
    if (body.action === "vote") {
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, true);
      if (m instanceof Response) return m;
      if (typeof body.post_id !== "string" || !UUID_RE.test(body.post_id)) return json({ error: "invalid_post_id" }, 400);
      if (!["yes", "maybe", "no", "other"].includes(body.choice)) return json({ error: "invalid_choice" }, 400);
      const { data: post } = await db.from("posts").select("id,group_id,status").eq("id", body.post_id).maybeSingle();
      if (!post || post.group_id !== groupId) return json({ error: "not_found" }, 404);
      if (post.status === "rejected") return json({ error: "rejected" }, 409);
      const { error } = await db.from("votes").upsert({ post_id: body.post_id, user_id: tok.user_id, choice: body.choice }, { onConflict: "post_id,user_id" });
      if (error) return json({ error: "vote_failed" }, 400);
      return json({ voted: true, post_id: body.post_id, choice: body.choice });
    }
    if (body.action === "availability") {
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, true);
      if (m instanceof Response) return m;
      const { data: scope } = await db.from("sharing_scopes").select("share_free_busy").eq("user_id", tok.user_id).eq("group_id", groupId).maybeSingle();
      if (scope && scope.share_free_busy === false) return json({ error: "forbidden" }, 403);
      if (!["free", "busy"].includes(body.status)) return json({ error: "invalid_status" }, 400);
      if (!(new Date(body.start_at) < new Date(body.end_at))) return json({ error: "invalid_window" }, 400);
      const { data, error } = await db.from("availability").insert({ user_id: tok.user_id, group_id: groupId, start_at: body.start_at, end_at: body.end_at, status: body.status, data: {} }).select("id").single();
      if (error) return json({ error: "insert_failed" }, 400);
      return json({ availability: data }, 201);
    }
    if (body.action === "confirm") {
      if (typeof body.post_id !== "string" || !UUID_RE.test(body.post_id)) return json({ error: "invalid_post_id" }, 400);
      const { data: post } = await db.from("posts").select("id,group_id,status,data").eq("id", body.post_id).maybeSingle();
      if (!post) return json({ error: "not_found" }, 404);
      const m = await requireMember(db, tok, post.group_id, true);
      if (m instanceof Response) return m;
      if (post.status === "confirmed") return json({ post_id: post.id, status: "confirmed" });
      if (post.status === "rejected") return json({ error: "rejected" }, 409);
      const startsAt = post.data?.starts_at;
      const endsAt = post.data?.ends_at;
      if (typeof startsAt !== "string" || typeof endsAt !== "string") return json({ error: "conflict", detail: "proposal has no window to check" }, 409);
      const cc = await conflictStatus(db, post.group_id, startsAt, endsAt);
      if (cc.status !== "confirmed") return json({ error: cc.status, conflict: cc }, 409);
      const { data: updated, error } = await db.from("posts").update({ status: "confirmed" }).eq("id", post.id).select("id,status").single();
      if (error || !updated) return json({ error: "confirm_failed" }, 400);
      return json({ post_id: updated.id, status: updated.status });
    }
    if (body.action === "reject") {
      if (typeof body.post_id !== "string" || !UUID_RE.test(body.post_id)) return json({ error: "invalid_post_id" }, 400);
      const { data: post } = await db.from("posts").select("id,group_id,status,type,data").eq("id", body.post_id).maybeSingle();
      if (!post) return json({ error: "not_found" }, 404);
      const m = await requireMember(db, tok, post.group_id, true);
      if (m instanceof Response) return m;
      if (post.type !== "proposal") return json({ error: "not_a_proposal" }, 400);
      if (post.status === "rejected") return json({ post_id: post.id, status: "rejected" });
      if (post.status === "confirmed") return json({ error: "already_confirmed" }, 409);
      const data = { ...(post.data ?? {}) };
      if (typeof body.reason === "string" && body.reason.trim()) data.rejected_reason = body.reason.slice(0, 500);
      const { data: updated, error } = await db.from("posts").update({ status: "rejected", data }).eq("id", post.id).select("id,group_id,author_id,type,status,title,body,data,created_at,updated_at").single();
      if (error || !updated) return json({ error: "reject_failed" }, 400);
      return json({ post: updated }, 200);
    }
    if (body.action === "conflict-check") {
      let groupId = body.group_id, startAt = body.start_at, endAt = body.end_at, postId: string | null = null;
      if (typeof body.post_id === "string" && UUID_RE.test(body.post_id)) {
        const { data: post } = await db.from("posts").select("id,group_id,data").eq("id", body.post_id).maybeSingle();
        if (!post) return json({ error: "not_found" }, 404);
        groupId = post.group_id; startAt = post.data?.starts_at; endAt = post.data?.ends_at; postId = post.id;
      }
      if (typeof groupId !== "string" || !UUID_RE.test(groupId) || typeof startAt !== "string" || typeof endAt !== "string") return json({ error: "invalid_window" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      const cc = await conflictStatus(db, groupId, startAt, endAt);
      return json({ post_id: postId, group_id: groupId, start_at: startAt, end_at: endAt, ...cc });
    }
    if (body.action === "aggregated-availability") {
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      const slotMinutes = body.slot_minutes ?? 60;
      if (!Number.isInteger(slotMinutes) || slotMinutes < 5 || slotMinutes > 1440) return json({ error: "invalid_slot_minutes" }, 400);
      const start = new Date(body.start_at), end = new Date(body.end_at);
      if (!(start < end) || end.getTime() - start.getTime() > 31 * 24 * 60 * 60 * 1000) return json({ error: "invalid_window" }, 400);
      const ids = await sharers(db, groupId);
      const rows = await availabilityFor(db, groupId, ids);
      const slots: { start_at: string; end_at: string; free_count: number }[] = [];
      for (let t = start.getTime(); t < end.getTime(); t += slotMinutes * 60 * 1000) {
        const s = new Date(t).toISOString(), e = new Date(Math.min(t + slotMinutes * 60 * 1000, end.getTime())).toISOString();
        let freeCount = 0;
        for (const id of ids) {
          const mine = rows.filter((r: { user_id: string }) => r.user_id === id);
          if (!mine.some((r: { start_at: string; end_at: string; status: string }) => r.status === "busy" && overlaps(r.start_at, r.end_at, s, e)) &&
              mine.some((r: { start_at: string; end_at: string; status: string }) => r.status === "free" && covers(r.start_at, r.end_at, s, e))) freeCount += 1;
        }
        slots.push({ start_at: s, end_at: e, free_count: freeCount });
        if (slots.length >= 1000) break;
      }
      return json({ group_id: groupId, start_at: start.toISOString(), end_at: end.toISOString(), slot_minutes: slotMinutes, total_count: ids.length, slots });
    }
    // --- Friends and groups, via the Muse (agent-first). These are the
    // same actions the PWA Friends screen offers, but a user must never
    // HAVE to open the PWA to do them: they tell their Muse, the Muse
    // calls here with the owner's board token. All validation mirrors
    // the friend-request / group-with-friends functions. A board token
    // scoped to one group CANNOT do friend/group actions (tok.group_id
    // must be null), because friends and new groups are not inside
    // that one group. The PWA screens remain as a read-only window
    // and a fallback, never the only path.
    if (body.action === "friend-request" || body.action === "friend-accept" || body.action === "friend-remove") {
      if (tok.group_id) return json({ error: "forbidden", detail: "group-scoped token cannot manage friends" }, 403);
      if (body.action === "friend-request") {
        const raw = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
        if (!/^[a-z0-9_-]{3,30}$/.test(raw)) return json({ error: "invalid_username" }, 400);
        const { data: profile } = await db.from("profiles").select("id,display_name").eq("display_name", raw).maybeSingle();
        if (!profile) return json({ error: "not_found" }, 404);
        if (profile.id === tok.user_id) return json({ error: "self" }, 400);
        const { data: existing } = await db.from("friendships").select("id,status").or(`and(requester_id.eq.${tok.user_id},addressee_id.eq.${profile.id}),and(requester_id.eq.${profile.id},addressee_id.eq.${tok.user_id})`).maybeSingle();
        if (existing) {
          if (existing.status === "accepted") return json({ error: "already_friends" }, 409);
          if (existing.status === "pending") return json({ error: "already_pending" }, 409);
          return json({ error: "blocked" }, 403);
        }
        const { data, error } = await db.from("friendships").insert({ requester_id: tok.user_id, addressee_id: profile.id, status: "pending" }).select("id,requester_id,addressee_id,status").single();
        if (error || !data) return json({ error: "request_failed" }, 500);
        return json({ friendship: data, username: profile.display_name }, 201);
      }
      // accept / remove operate on a friendship row the caller belongs to.
      if (typeof body.friendship_id !== "string" || !UUID_RE.test(body.friendship_id)) return json({ error: "invalid_friendship_id" }, 400);
      const { data: fr } = await db.from("friendships").select("id,requester_id,addressee_id,status").eq("id", body.friendship_id).maybeSingle();
      if (!fr || (fr.requester_id !== tok.user_id && fr.addressee_id !== tok.user_id)) return json({ error: "not_found" }, 404);
      if (body.action === "friend-accept") {
        if (fr.addressee_id !== tok.user_id || fr.status !== "pending") return json({ error: "not_applicable" }, 409);
        const { data, error } = await db.from("friendships").update({ status: "accepted" }).eq("id", fr.id).select("id,status").single();
        if (error || !data) return json({ error: "accept_failed" }, 500);
        return json({ friendship: data });
      }
      const { error } = await db.from("friendships").delete().eq("id", fr.id);
      if (error) return json({ error: "remove_failed" }, 500);
      return json({ removed: true, friendship_id: fr.id });
    }
    if (body.action === "group-with-friends") {
      if (tok.group_id) return json({ error: "forbidden", detail: "group-scoped token cannot create groups" }, 403);
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (name.length < 1 || name.length > 80 || /[\r\n\t]/.test(name)) return json({ error: "invalid_name" }, 400);
      const friendIds = Array.isArray(body.friend_ids) ? body.friend_ids : [];
      if (friendIds.length < 1 || friendIds.length > 20 || !friendIds.every((id: unknown) => typeof id === "string" && UUID_RE.test(id))) return json({ error: "invalid_friend_ids" }, 400);
      const unique = [...new Set(friendIds as string[])];
      if (unique.includes(tok.user_id)) return json({ error: "invalid_friend_ids" }, 400);
      let handle: string | null = null;
      if (body.handle) {
        handle = String(body.handle).trim().toLowerCase();
        if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(handle)) return json({ error: "invalid_handle" }, 400);
        const { data: taken } = await db.from("groups").select("id").eq("handle", handle).is("deleted_at", null).maybeSingle();
        if (taken) return json({ error: "handle_taken" }, 409);
      }
      const { data: friends } = await db.from("friendships").select("requester_id,addressee_id").eq("status", "accepted").or(`requester_id.eq.${tok.user_id},addressee_id.eq.${tok.user_id}`);
      const friendSet = new Set<string>();
      for (const f of friends ?? []) friendSet.add(f.requester_id === tok.user_id ? f.addressee_id : f.requester_id);
      if (!unique.every((id) => friendSet.has(id))) return json({ error: "not_a_friend" }, 403);
      const { data: group, error: gErr } = await db.from("groups").insert({ name, handle, created_by: tok.user_id }).select("id,name,handle,visibility,created_by,created_at").single();
      if (gErr || !group) return json({ error: "group_failed" }, 500);
      const cleanup = async () => { await db.from("groups").delete().eq("id", group.id); };
      const owner = await db.from("group_members").insert({ group_id: group.id, user_id: tok.user_id, role: "Owner", status: "active" }).select("user_id,role,status").single();
      if (owner.error) { await cleanup(); return json({ error: "group_failed" }, 500); }
      const members = [owner.data];
      await db.from("sharing_scopes").insert({ user_id: tok.user_id, group_id: group.id });
      await db.from("audit_log").insert({ group_id: group.id, actor_id: tok.user_id, action: "group_created" });
      for (const fid of unique) {
        const m = await db.from("group_members").insert({ group_id: group.id, user_id: fid, role: "Member", status: "active" }).select("user_id,role,status").single();
        if (m.error) { await cleanup(); return json({ error: "group_failed" }, 500); }
        members.push(m.data);
        await db.from("sharing_scopes").insert({ user_id: fid, group_id: group.id });
        await db.from("audit_log").insert({ group_id: group.id, actor_id: tok.user_id, action: "member_added" });
      }
      return json({ group, members }, 201);
    }
    if (body.action === "create-group") {
      // Plain group creation via a Muse (agent-first): the caller
      // becomes Owner, alone at first, and can then invite people
      // with a group invite token or add accepted friends later.
      // Group-scoped tokens cannot create groups, for the same reason
      // as group-with-friends: a new group is not inside that scope.
      if (tok.group_id) return json({ error: "forbidden", detail: "group-scoped token cannot create groups" }, 403);
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (name.length < 1 || name.length > 80 || /[\r\n\t]/.test(name)) return json({ error: "invalid_name" }, 400);
      let handle: string | null = null;
      if (body.handle) {
        handle = String(body.handle).trim().toLowerCase();
        if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(handle)) return json({ error: "invalid_handle" }, 400);
        const { data: taken } = await db.from("groups").select("id").eq("handle", handle).is("deleted_at", null).maybeSingle();
        if (taken) return json({ error: "handle_taken" }, 409);
      }
      const { data: group, error: gErr } = await db.from("groups").insert({ name, handle, created_by: tok.user_id }).select("id,name,handle,visibility,created_by,created_at").single();
      if (gErr || !group) return json({ error: "group_failed" }, 500);
      const owner = await db.from("group_members").insert({ group_id: group.id, user_id: tok.user_id, role: "Owner", status: "active" }).select("user_id,role,status").single();
      if (owner.error) { await db.from("groups").delete().eq("id", group.id); return json({ error: "group_failed" }, 500); }
      await db.from("sharing_scopes").insert({ user_id: tok.user_id, group_id: group.id });
      await db.from("audit_log").insert({ group_id: group.id, actor_id: tok.user_id, action: "group_created" });
      return json({ group, members: [owner.data] }, 201);
    }
    if (body.action === "rename-group") {
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireOwner(db, tok, groupId);
      if (m instanceof Response) return m;
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (name.length < 1 || name.length > 80 || /[\r\n\t]/.test(name)) return json({ error: "invalid_name" }, 400);
      const update: Record<string, unknown> = { name };
      if (body.handle !== undefined) {
        if (body.handle === null || (typeof body.handle === "string" && body.handle.trim() === "")) {
          update.handle = null;
        } else {
          const handle = String(body.handle).trim().toLowerCase();
          if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(handle)) return json({ error: "invalid_handle" }, 400);
          const { data: taken } = await db.from("groups").select("id").eq("handle", handle).is("deleted_at", null).neq("id", groupId).maybeSingle();
          if (taken) return json({ error: "handle_taken" }, 409);
          update.handle = handle;
        }
      }
      const { data, error } = await db.from("groups").update(update).eq("id", groupId).select("id,name,handle").single();
      if (error || !data) return json({ error: "rename_failed" }, 500);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "group_renamed", target_id: groupId, details: { name } });
      return json({ group: data });
    }
    if (body.action === "delete-group") {
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireOwner(db, tok, groupId);
      if (m instanceof Response) return m;
      const { data, error } = await db.from("groups").update({ deleted_at: new Date().toISOString() }).eq("id", groupId).select("id").single();
      if (error || !data) return json({ error: "delete_failed" }, 500);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "group_deleted", target_id: groupId });
      return json({ deleted: true, group_id: groupId });
    }
    if (body.action === "member-remove" || body.action === "role-change" || body.action === "member-readd") {
      // G5 — audit + safe removal. Owner-only, all-groups token
      // only, like rename-group/delete-group. Removal is a soft
      // remove (status 'left'), never a hard DELETE, so the
      // membership record survives for the audit trail and the
      // member can be re-added. The Owner's own row is never a
      // valid target, and the Owner role can never be assigned —
      // ownership transfer is blocked in V1 by decision (audit D8).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireOwner(db, tok, groupId);
      if (m instanceof Response) return m;
      const userId = body.user_id;
      if (typeof userId !== "string" || !UUID_RE.test(userId)) return json({ error: "invalid_user_id" }, 400);
      if (userId === tok.user_id) return json({ error: "invalid_target", detail: "you cannot remove yourself or change your own role this way — use leave-group to leave" }, 400);
      const { data: target } = await db.from("group_members").select("user_id,role,status").eq("group_id", groupId).eq("user_id", userId).maybeSingle();
      if (!target) return json({ error: "not_found" }, 404);
      if (target.role === "Owner") return json({ error: "invalid_target", detail: "the group Owner cannot be removed, re-added, or have their role changed — ownership transfer is not supported in V1" }, 403);
      if (body.action === "member-remove") {
        if (target.status !== "active") return json({ error: "not_applicable", detail: "member is not active in this group" }, 409);
        const { data, error } = await db.from("group_members").update({ status: "left" }).eq("group_id", groupId).eq("user_id", userId).select("user_id,role,status").single();
        if (error || !data) return json({ error: "remove_failed" }, 500);
        await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "member_removed", target_id: userId, details: { role: target.role } });
        return json({ member: data });
      }
      if (body.action === "role-change") {
        const role = body.role;
        if (typeof role !== "string" || !["Admin", "Member", "Observer"].includes(role)) return json({ error: "invalid_role", detail: "role must be Admin, Member or Observer — the Owner role cannot be assigned this way" }, 400);
        if (target.status !== "active") return json({ error: "not_applicable", detail: "member is not active in this group" }, 409);
        if (target.role === role) return json({ member: target });
        const { data, error } = await db.from("group_members").update({ role }).eq("group_id", groupId).eq("user_id", userId).select("user_id,role,status").single();
        if (error || !data) return json({ error: "role_change_failed" }, 500);
        await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "role_changed", target_id: userId, details: { from_role: target.role, to_role: role } });
        return json({ member: data });
      }
      // member-readd: restores a previously-removed member. Only
      // a row that already exists can be restored — a user who was
      // never in the group cannot be added this way (fresh adds go
      // through group invites), and a blocked member cannot be
      // re-added until unblocked. The member keeps their previous
      // role. Invite-accept refuses 'left' rows by design, so this
      // action is the undo for a removal.
      if (target.status === "active") return json({ member: target, already_member: true });
      if (target.status === "blocked") return json({ error: "not_applicable", detail: "member is blocked in this group" }, 409);
      const { data, error } = await db.from("group_members").update({ status: "active" }).eq("group_id", groupId).eq("user_id", userId).select("user_id,role,status").single();
      if (error || !data) return json({ error: "readd_failed" }, 500);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "member_added", target_id: userId, details: { readded: true, role: target.role } });
      return json({ member: data });
    }
    if (body.action === "friend-block" || body.action === "friend-unblock") {
      // Group-scoped tokens cannot manage friends, as with all other
      // friend actions. Caller must be a party to the friendship row.
      if (tok.group_id) return json({ error: "forbidden", detail: "group-scoped token cannot manage friends" }, 403);
      if (typeof body.friendship_id !== "string" || !UUID_RE.test(body.friendship_id)) return json({ error: "invalid_friendship_id" }, 400);
      const { data: fr } = await db.from("friendships").select("id,requester_id,addressee_id,status").eq("id", body.friendship_id).maybeSingle();
      if (!fr || (fr.requester_id !== tok.user_id && fr.addressee_id !== tok.user_id)) return json({ error: "not_found" }, 404);
      if (body.action === "friend-block") {
        if (fr.status === "blocked") return json({ error: "already_blocked" }, 409);
        if (fr.status !== "accepted" && fr.status !== "pending") return json({ error: "not_applicable" }, 409);
        const { data, error } = await db.from("friendships").update({ status: "blocked" }).eq("id", fr.id).select("id,status").single();
        if (error || !data) return json({ error: "block_failed" }, 500);
        return json({ friendship: data });
      }
      // friend-unblock: INTERPRETED RULE — V1 friendships have no
      // blocked_by column, so the proxy cannot prove who blocked.
      // Enforcing "only the blocking party may unblock" would need
      // a migration adding blocked_by. Until then, either party may
      // restore a blocked friendship to accepted. This is documented
      // in SKILL.md as the V1 rule, not as a proof of who blocked.
      if (fr.status !== "blocked") return json({ error: "not_applicable" }, 409);
      const { data, error } = await db.from("friendships").update({ status: "accepted" }).eq("id", fr.id).select("id,status").single();
      if (error || !data) return json({ error: "unblock_failed" }, 500);
      return json({ friendship: data });
    }
    return json({ error: "unknown_action" }, 400);
  } catch (e) {
    if (e instanceof Error && e.message === "server_not_configured") return json({ error: "server_not_configured" }, 500);
    return json({ error: "internal_error" }, 500);
  }
});
