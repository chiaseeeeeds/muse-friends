// Muse Friends V1 — Edge Function: invite-accept (IMPLEMENTED, NOT LIVE-TESTED)
// ---------------------------------------------------------------------------
// Purpose: the privileged invite-acceptance path in migration 001.
// RLS on group_invites is Admin/Owner only, and RLS on group_members
// only lets an Admin insert a member, so a joiner cannot accept an
// invite with the anon key alone. This server-side function does it
// in one step, using the service-role client.
//
// Request (POST, JSON):
//   { "token": "<plaintext invite token, as shown to the inviter>" }
// The plaintext token is NEVER stored. It is hashed here with
// SHA-256 (hex, lowercase) and only the hash is compared against
// group_invites.token_hash. The PWA hashes the same way when it
// creates an invite, so both sides agree on the hash format.
// Response (200, JSON):
//   { "group_id": "...", "already_member": false }
//   already_member is true when the caller was already an active
//   member: the invite is NOT consumed a second time in that case.
// Errors:
//   400 invalid_token — missing, empty, too long, or no invite row
//     matches the hash. Non-existent and malformed tokens share
//     this code on purpose, so the response does not confirm
//     whether a guessed token exists.
//   410 invite_expired — expires_at is in the past.
//   410 invite_exhausted — uses is already at max_uses.
//   403 invite_not_applicable — the caller already has a
//     non-active membership in this group (left, suspended, or
//     blocked). An Owner/Admin must re-add them; an invite does
//     not reactivate a removed member. A pending membership IS
//     activated (see below), because pending is the
//     Admin-created "invited, not yet joined" state.
//   403 invite_blocked — the caller has a blocked friendship with
//     an active member of this group (G13). Blocking is per-user:
//     a blocked user cannot re-join via a fresh invite without an
//     admin override (member-unblock, then re-add). The invite is
//     not consumed by this refusal.
//   401 unauthenticated — no valid caller JWT.
//   429 rate_limited — too many invite attempts from this address
//     (G14: 20/hour per IP, counted after token shape validation).
//   500 on server failures.
//
// Side effects, in order, via the service-role client:
//   1. If the caller has a pending membership row for the group,
//      it is updated to active. Otherwise a new group_members row
//      is inserted (caller, role Member, status active).
//   2. A sharing_scopes row for the caller in this group is
//      created if none exists (migration defaults: share_free_busy
//      true, others false). Missing scope rows are treated as
//      sharing by the other functions, so a scope failure here
//      is non-fatal and does not block joining.
//   3. group_invites.uses is incremented by one, guarded by
//      uses = <old uses> so two simultaneous accepts of a
//      single-use invite cannot both consume it. If that guarded
//      update applies to zero rows, the accept is re-checked:
//      a caller who is already an active member still succeeds
//      (step 1 already happened), otherwise the invite is
//      reported exhausted.
//   4. An audit_log row (action "invite_accepted", actor caller,
//      target the invite row) is written.
// Retry safety: if steps 3 or 4 fail after step 1, a client retry
// hits the already_member path and succeeds without consuming
// the invite again and without creating a second membership row.
// The membership itself is never undone by this function: there
// is no removal path in this file, by design.
// The response never returns other members' data, other groups,
// or the token hash — only the group_id of the joined group.
//
// Security: JWT validated server-side; the member user_id and the
// audit actor_id are ALWAYS the validated caller, never a body
// value. Service-role key ONLY from environment variables.

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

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

async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
// G14 — rate limit via the check_rate_limit RPC (migration 012).
// Returns a 429 Response when the bucket is full, else null.
// Fail-open: an RPC error never blocks the call.
async function checkRateLimit(db: ReturnType<typeof createClient>, key: string, limit: number, label: string): Promise<Response | null> {
  const { data, error } = await db.rpc("check_rate_limit", { p_key: key, p_limit: limit });
  if (error || typeof data !== "number" || data <= limit) return null;
  const now = new Date();
  const retryAfter = 3600 - (now.getUTCMinutes() * 60 + now.getUTCSeconds());
  const mins = Math.max(1, Math.ceil(retryAfter / 60));
  return json({ error: "rate_limited", detail: `Too many ${label} in the last hour — try again in about ${mins} minute${mins === 1 ? "" : "s"}.`, retry_after_seconds: retryAfter }, 429);
}
// G14 — client IP, SHA-256-hashed so no raw IP is ever stored in a
// counter key. First x-forwarded-for hop is the client behind the
// Supabase proxy; "unknown" when the header is absent.
async function clientIpHash(req: Request): Promise<string> {
  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
  return await sha256Hex("g14:" + ip);
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  try {
    const body = await req.json().catch(() => null);
    const rawToken = body?.token;
    if (typeof rawToken !== "string") return json({ error: "invalid_token" }, 400);
    const token = rawToken.trim();
    if (token.length < 1 || token.length > 256) {
      return json({ error: "invalid_token" }, 400);
    }

    const service = getServiceClient();
    const callerId = await getCallerId(req, service);
    if (!callerId) return json({ error: "unauthenticated" }, 401);

    // G14: per-IP invite attempts, counted after token shape validation.
    const ipHash = await clientIpHash(req);
    const limited = await checkRateLimit(service, `ia:ip:${ipHash}`, 20, "invite attempts");
    if (limited) return limited;

    const tokenHash = await sha256Hex(token);
    const { data: invite, error: inviteError } = await service
      .from("group_invites")
      .select("id, group_id, expires_at, max_uses, uses")
      .eq("token_hash", tokenHash)
      .maybeSingle();
    if (inviteError || !invite) return json({ error: "invalid_token" }, 400);

    // Existing membership is checked BEFORE expiry / uses, so
    // re-presenting an invite is idempotent for someone already in:
    // an active member always gets already_member, even when the
    // single-use invite that let them in is now exhausted (the old
    // order returned 410 invite_exhausted for that case, which
    // contradicted this function's documented contract). Pending is
    // activated below; any other status is refused (Owner/Admin
    // re-adds, not an invite).
    const { data: existing } = await service
      .from("group_members")
      .select("status")
      .eq("group_id", invite.group_id)
      .eq("user_id", callerId)
      .maybeSingle();
    if (existing && existing.status === "active") {
      return json({ group_id: invite.group_id, already_member: true }, 200);
    }
    if (existing && existing.status !== "pending") {
      return json({ error: "invite_not_applicable" }, 403);
    }

    // G13 — a caller blocked by any active member of the group
    // cannot join via invite (design.md §7/§8: blocking is
    // per-user, and a blocked user cannot re-join via a fresh
    // invite without an admin override — member-unblock, or
    // member-readd after unblocking). Friendships record no
    // blocked_by column, so the check is symmetric, matching the
    // V1 friend-block rule: any blocked friendship between the
    // caller and an active member of the group counts. The invite
    // is NOT consumed on this refusal (uses increments only after
    // a membership is created below).
    const { data: members } = await service
      .from("group_members")
      .select("user_id")
      .eq("group_id", invite.group_id)
      .eq("status", "active");
    const memberIds = (members ?? []).map((m: { user_id: string }) => m.user_id);
    if (memberIds.length > 0) {
      const { data: b1 } = await service
        .from("friendships")
        .select("id")
        .eq("status", "blocked")
        .eq("requester_id", callerId)
        .in("addressee_id", memberIds)
        .maybeSingle();
      const { data: b2 } = await service
        .from("friendships")
        .select("id")
        .eq("status", "blocked")
        .eq("addressee_id", callerId)
        .in("requester_id", memberIds)
        .maybeSingle();
      if (b1 || b2) {
        return json({ error: "invite_blocked", detail: "you are blocked by a member of this group — ask a group Owner or Admin to re-add you" }, 403);
      }
    }

    if (invite.expires_at && new Date(invite.expires_at).getTime() < Date.now()) {
      return json({ error: "invite_expired" }, 410);
    }
    if (typeof invite.max_uses === "number" && invite.uses >= invite.max_uses) {
      return json({ error: "invite_exhausted" }, 410);
    }

    let memberError: unknown = null;
    if (existing && existing.status === "pending") {
      const res = await service
        .from("group_members")
        .update({ status: "active" })
        .eq("group_id", invite.group_id)
        .eq("user_id", callerId);
      memberError = res.error;
    } else {
      const res = await service
        .from("group_members")
        .insert({
          group_id: invite.group_id,
          user_id: callerId,
          role: "Member",
          status: "active",
        });
      memberError = res.error;
    }
    if (memberError) {
      // A simultaneous accept may have created the row first.
      const { data: recheck } = await service
        .from("group_members")
        .select("status")
        .eq("group_id", invite.group_id)
        .eq("user_id", callerId)
        .maybeSingle();
      if (recheck && recheck.status === "active") {
        return json({ group_id: invite.group_id, already_member: true }, 200);
      }
      return json({ error: "membership_failed" }, 500);
    }

    // Scope row: best effort, defaults from migration 001.
    const { data: scopeRow } = await service
      .from("sharing_scopes")
      .select("user_id")
      .eq("user_id", callerId)
      .eq("group_id", invite.group_id)
      .maybeSingle();
    if (!scopeRow) {
      await service
        .from("sharing_scopes")
        .insert({ user_id: callerId, group_id: invite.group_id });
    }

    // Guarded use increment: only one single-use accept wins.
    const { data: consumed } = await service
      .from("group_invites")
      .update({ uses: invite.uses + 1 })
      .eq("id", invite.id)
      .eq("uses", invite.uses)
      .select("id");
    if (!consumed || consumed.length === 0) {
      const { data: recheck } = await service
        .from("group_members")
        .select("status")
        .eq("group_id", invite.group_id)
        .eq("user_id", callerId)
        .maybeSingle();
      if (recheck && recheck.status === "active") {
        return json({ group_id: invite.group_id, already_member: true }, 200);
      }
      return json({ error: "invite_exhausted" }, 410);
    }

    const { error: auditError } = await service
      .from("audit_log")
      .insert({
        group_id: invite.group_id,
        actor_id: callerId,
        action: "invite_accepted",
        target_id: invite.id,
        details: { group_id: invite.group_id },
      });
    if (auditError) {
      // Membership already stands; a retry hits already_member.
      return json({ error: "audit_write_failed" }, 500);
    }

    return json({ group_id: invite.group_id, already_member: false }, 200);
  } catch (e) {
    if (e instanceof Error && e.message === "server_not_configured") {
      return json({ error: "server_not_configured" }, 500);
    }
    return json({ error: "internal_error" }, 500);
  }
});
