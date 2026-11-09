// Muse Friends V1 — Edge Function: conflict-check (IMPLEMENTED, NOT LIVE-TESTED)
// ---------------------------------------------------------------------------
// Purpose: given a proposal window, decide whether it is free, in
// conflict, or still unknown for the group — WITHOUT guessing, and
// WITHOUT mutating the proposal.
//
// Request (POST, JSON) — either form:
//   A) { "post_id": "<uuid>" }
//      Times are loaded from the post itself (posts.data.starts_at /
//      posts.data.ends_at) and the post's group_id. Body-supplied times
//      are IGNORED in this form, so a caller cannot forge a window.
//   B) { "group_id": "<uuid>", "start_at": "<ISO>", "end_at": "<ISO>" }
//
// Response (JSON):
//   { "post_id": "<uuid>" | null, "group_id": "...",
//     "start_at": "...", "end_at": "...",
//     "status": "confirmed" | "conflict" | "checking",
//     "free_count": 3, "total_count": 4, "busy_count": 1,
//     "conflicts": [{ "user_id": "...", "start_at": "...",
//                     "end_at": "...", "status": "busy" }],
//     "outstanding": ["<user_id>", "..."] }
//
// Rules (migration 001, design.md §2/§7, TEST_PLAN.md §4):
//   - Status: any sharer busy overlapping the window => "conflict".
//     No busy, but any sharer unknown => "checking". No busy and no
//     unknown => "confirmed" (as a RETURNED status only).
//   - Unknown = an active sharer with no availability row covering the
//     whole window and no busy overlap. Partial free cover counts as
//     unknown, not free: unknown is NEVER treated as free, and never
//     as a silent confirmation. This is the no-calendar fallback.
//   - Free/busy answers go stale (§11 V2): an answer is valid for 7
//     days from when it was given (updated_at); when the group's
//     free_busy_stale flag is on, a stale row counts as unknown in
//     both directions — a stale free does not make anyone free, a
//     stale busy does not make anyone busy — and the response lists
//     those sharers in `stale` beside `outstanding`. Flag OFF keeps
//     the old behaviour (any age counts, `stale` is empty).
//   - Conflicts/outstanding list user ids only, to an ACTIVE member
//     caller only. No busy reasons, no calendar titles, and the
//     availability `data` JSONB column is never selected.
//   - Sharing scopes: members with sharing_scopes.share_free_busy =
//     false are EXCLUDED from conflicts, counts, and outstanding
//     entirely. Missing scope row = default share (migration 001).
//   - auto_confirm_rules (sharing_scopes.auto_confirm_rules JSONB) are
//     deliberately NOT evaluated here: the rule belongs to that
//     member's own Muse, its JSONB shape is free-form, and this
//     function must not confirm on another member's behalf. The
//     caller's Muse applies its own owner's rule, if any, after this
//     check. (Gap documented in README.)
//   - NO POST MUTATION in V1: this function does not update posts
//     status and does not write audit_log, because a status change
//     to Confirmed requires each person's own Muse/human approval
//     (design.md §2 Layer 4). The stub spec's "function sets the post
//     to confirmed" step is intentionally deferred to the caller.
//     TEST_PLAN §4 is therefore satisfied by the RETURNED status;
//     live tests must assert the post row is unchanged by this call.
//   - Caller must be an ACTIVE member with availability/read
//     permission (same precedence check as aggregated-availability).
//
// Security: JWT validated server-side; membership re-checked
// server-side; service-role key ONLY from environment variables.

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function corsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Content-Type": "application/json",
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders() });
}

function getServiceClient() {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("server_not_configured");
  return createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

async function getCallerId(req: Request, service: ReturnType<typeof createClient>): Promise<string | null> {
  const auth = req.headers.get("Authorization");
  if (!auth || !auth.toLowerCase().startsWith("bearer ")) return null;
  const token = auth.slice(7).trim();
  if (!token) return null;
  const { data, error } = await service.auth.getUser(token);
  if (error || !data?.user) return null;
  return data.user.id;
}

type Membership = { role: string; custom_role_id: string | null; status: string };

async function getActiveMembership(
  service: ReturnType<typeof createClient>,
  groupId: string,
  userId: string,
): Promise<Membership | null> {
  const { data, error } = await service
    .from("group_members")
    .select("role, custom_role_id, status")
    .eq("group_id", groupId)
    .eq("user_id", userId)
    .maybeSingle();
  if (error || !data || data.status !== "active") return null;
  return data as Membership;
}

async function checkAvailabilityRead(
  service: ReturnType<typeof createClient>,
  groupId: string,
  callerId: string,
  membership: Membership,
): Promise<boolean> {
  const { data: override } = await service
    .from("member_overrides")
    .select("allowed")
    .eq("group_id", groupId)
    .eq("user_id", callerId)
    .eq("feature", "availability")
    .eq("action", "read")
    .maybeSingle();
  if (override) return override.allowed === true;
  if (membership.custom_role_id) {
    const { data: perm } = await service
      .from("role_permissions")
      .select("allowed")
      .eq("role_id", membership.custom_role_id)
      .eq("feature", "availability")
      .eq("action", "read")
      .maybeSingle();
    if (perm) return perm.allowed === true;
  }
  // G8 built-in default, stated explicitly: every active built-in
  // role (Owner/Admin/Member/Observer) may read availability.
  // Only an explicit deny, or a custom role that withholds
  // availability/read, removes that.
  return membership.role === "Owner" || membership.role === "Admin" ||
    membership.role === "Member" || membership.role === "Observer";
}

async function getSharerIds(
  service: ReturnType<typeof createClient>,
  groupId: string,
): Promise<string[]> {
  const { data, error } = await service
    .from("group_members")
    .select("user_id")
    .eq("group_id", groupId)
    .eq("status", "active");
  if (error || !data) return [];
  const ids = data.map((m: { user_id: string }) => m.user_id);
  if (ids.length === 0) return [];
  const { data: scopes } = await service
    .from("sharing_scopes")
    .select("user_id, share_free_busy")
    .eq("group_id", groupId)
    .in("user_id", ids);
  const byUser = new Map<string, boolean>();
  for (const s of scopes ?? []) byUser.set(s.user_id, s.share_free_busy);
  return ids.filter((id) => byUser.get(id) !== false);
}

type AvailRow = { user_id: string; start_at: string; end_at: string; status: string; updated_at?: string };

// Free/busy answers go stale (§11 V2): an answer is valid for 7
// days from when it was given (updated_at); after that it counts as
// unknown, never free and never busy. Enforcement is gated on the
// free_busy_stale flag, exactly like the board-proxy's
// conflictStatus — flag OFF keeps the old behaviour.
const AVAILABILITY_VALID_DAYS = 7;
const AVAILABILITY_VALID_MS = AVAILABILITY_VALID_DAYS * 24 * 60 * 60 * 1000;
function isFreshAvail(r: AvailRow, nowMs = Date.now()): boolean {
  const t = Date.parse(r.updated_at ?? "");
  if (isNaN(t)) return true; // a row with no timestamp predates the rule: do not strand it
  return t >= nowMs - AVAILABILITY_VALID_MS;
}
async function staleEnforced(service: ReturnType<typeof createClient>, groupId: string): Promise<boolean> {
  const { data } = await service.from("group_feature_flags").select("enabled").eq("group_id", groupId).eq("feature", "free_busy_stale").maybeSingle();
  return (data as { enabled: boolean } | null)?.enabled === true;
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  try {
    const body = await req.json().catch(() => null);
    let groupId: string | undefined;
    let postId: string | null = null;
    let start: Date | null = null;
    let end: Date | null = null;

    if (typeof body?.post_id === "string") {
      if (!UUID_RE.test(body.post_id)) return json({ error: "invalid_post_id" }, 400);
      postId = body.post_id;
    } else if (typeof body?.group_id === "string") {
      if (!UUID_RE.test(body.group_id)) return json({ error: "invalid_group_id" }, 400);
      groupId = body.group_id;
      start = new Date(body.start_at);
      end = new Date(body.end_at);
      if (isNaN(start.getTime()) || isNaN(end.getTime()) || end <= start) {
        return json({ error: "invalid_window" }, 400);
      }
    } else {
      return json({ error: "post_id_or_group_window_required" }, 400);
    }

    const service = getServiceClient();
    const callerId = await getCallerId(req, service);
    if (!callerId) return json({ error: "unauthenticated" }, 401);

    if (postId) {
      const { data: post, error } = await service
        .from("posts")
        .select("id, group_id, type, status, data")
        .eq("id", postId)
        .is("deleted_at", null)
        .maybeSingle();
      if (error || !post) return json({ error: "post_not_found" }, 404);
      if (post.type !== "proposal" && post.type !== "poll") {
        return json({ error: "not_a_proposal" }, 400);
      }
      groupId = post.group_id;
      const s = new Date(post.data?.starts_at);
      const e = new Date(post.data?.ends_at);
      if (isNaN(s.getTime()) || isNaN(e.getTime()) || e <= s) {
        return json({ error: "proposal_has_no_window" }, 400);
      }
      start = s;
      end = e;
    }

    const membership = await getActiveMembership(service, groupId!, callerId);
    if (!membership) return json({ error: "forbidden" }, 403);
    if (!(await checkAvailabilityRead(service, groupId!, callerId, membership))) {
      return json({ error: "forbidden" }, 403);
    }

    const sharerIds = await getSharerIds(service, groupId!);
    let rows: AvailRow[] = [];
    if (sharerIds.length > 0) {
      const { data } = await service
        .from("availability")
        // NOTE: `data` JSONB is deliberately never selected here.
        // updated_at is selected: it is the answer's age (Free/busy
        // answers go stale, §11 V2).
        .select("user_id, start_at, end_at, status, updated_at")
        .eq("group_id", groupId!)
        .is("deleted_at", null)
        .in("user_id", sharerIds)
        .lt("start_at", end!.toISOString())
        .gt("end_at", start!.toISOString());
      rows = (data ?? []) as AvailRow[];
    }

    // Free/busy answers go stale (§11 V2): when the flag is on,
    // only fresh rows decide; a stale row counts as if it did not
    // exist. `stale` lists the sharers whose only cover for this
    // window is stale.
    const enforceStale = await staleEnforced(service, groupId!);
    const nowMs = Date.now();
    const liveRows = enforceStale ? rows.filter((r) => isFreshAvail(r, nowMs)) : rows;
    const conflicts = liveRows
      .filter((r) => r.status === "busy")
      .map((r) => ({
        user_id: r.user_id,
        start_at: r.start_at,
        end_at: r.end_at,
        status: "busy" as const,
      }))
      .sort((a, b) =>
        a.start_at.localeCompare(b.start_at) || a.user_id.localeCompare(b.user_id)
      );
    const busyUserIds = new Set(conflicts.map((c) => c.user_id));

    let freeCount = 0;
    const outstanding: string[] = [];
    const stale: string[] = [];
    for (const userId of sharerIds) {
      if (busyUserIds.has(userId)) continue;
      const userRows = liveRows.filter((r) => r.user_id === userId);
      const covered = userRows.some(
        (r) => r.status === "free" &&
          new Date(r.start_at) <= start! && new Date(r.end_at) >= end!,
      );
      if (covered) freeCount += 1;
      else {
        outstanding.push(userId);
        if (enforceStale) {
          const mine = rows.filter((r) => r.user_id === userId);
          const decides = (r: AvailRow) =>
            (r.status === "busy" && new Date(r.start_at) < end! && new Date(r.end_at) > start!) ||
            (r.status === "free" && new Date(r.start_at) <= start! && new Date(r.end_at) >= end!);
          if (mine.some((r) => !isFreshAvail(r, nowMs) && decides(r)) && !userRows.some(decides)) stale.push(userId);
        }
      }
    }

    const status = conflicts.length > 0
      ? "conflict"
      : outstanding.length > 0
      ? "checking"
      : "confirmed";

    return json({
      post_id: postId,
      group_id: groupId,
      start_at: start!.toISOString(),
      end_at: end!.toISOString(),
      status,
      free_count: freeCount,
      total_count: sharerIds.length,
      busy_count: busyUserIds.size,
      conflicts,
      outstanding,
      stale,
    });
  } catch (e) {
    if (e instanceof Error && e.message === "server_not_configured") {
      return json({ error: "server_not_configured" }, 500);
    }
    return json({ error: "internal_error" }, 500);
  }
});
