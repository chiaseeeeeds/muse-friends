// Muse Friends V1 — Edge Function: aggregated-availability (IMPLEMENTED, NOT LIVE-TESTED)
// ---------------------------------------------------------------------------
// Purpose: return "what times work for the group" WITHOUT revealing who is
// busy, or why. This is the privacy-preserving read path for availability.
//
// Request (POST, JSON):
//   { "group_id": "<uuid>", "start_at": "<ISO timestamptz>",
//     "end_at": "<ISO timestamptz>", "slot_minutes": 60 }
// Response (JSON):
//   { "group_id": "...", "start_at": "...", "end_at": "...",
//     "slot_minutes": 60, "total_count": 5,
//     "slots": [{ "start_at": "...", "end_at": "...", "free_count": 4 }] }
//
// Privacy rules (locked, see migration 001 and design.md §2/§7):
//   - Counts only. No user ids, no names, no busy reasons, no per-user
//     free/busy lists, and no "hidden" count are ever returned.
//   - total_count = members who share free/busy for this group
//     (active members with sharing_scopes.share_free_busy != false).
//     Members with share_free_busy = false are EXCLUDED from both
//     counts. The response must not reveal that exclusion.
//   - A member with no sharing_scopes row is treated as sharing
//     (share_free_busy defaults to true in migration 001). A missing
//     row is NOT treated as an opt-out.
//   - A member with no availability rows in the window is UNKNOWN,
//     not free, and is never counted as free.
//   - A slot is free for a member only if a free row covers the WHOLE
//     slot AND no busy row overlaps the slot. Busy wins over free.
//   - Free/busy answers go stale (§11 V2): an answer is valid for 7
//     days from when it was given (updated_at); when the group's
//     free_busy_stale flag is on, a stale row counts as unknown in
//     both directions, so it never contributes to a slot's
//     free_count. Flag OFF keeps the old behaviour.
//   - Availability rows are read with the service-role client, but the
//     response never includes a row: only status+times are used in
//     code, and the `data` JSONB column is never selected.
//   - Caller must be an ACTIVE member of the group, and must pass the
//     availability-read permission check (see checkAvailabilityRead
//     below: explicit override deny blocks; a custom role's
//     availability/read row governs if present; otherwise built-in
//     active roles may read). Non-members get 403 and no data.
//
// Security:
//   - Caller JWT is validated server-side via Supabase Auth
//     (service client auth.getUser with the Bearer token). The
//     request body is never trusted for membership.
//   - Service-role key ONLY from Deno.env.get("SUPABASE_SERVICE_ROLE_KEY").
//     Never hardcoded, never returned, never logged.
//   - This file is self-contained (helpers duplicated per function) so
//     each function deploys independently with `supabase functions deploy`.
//
// NOT live-tested: requires a live Supabase project + TEST_PLAN.md §3.
// Do not present this as working until §3 passes.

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

// Precedence (design.md §7): explicit override deny > override allow >
// custom role > built-in role > default deny. Built-in active roles
// (Owner/Admin/Member/Observer) may read availability aggregates by
// default; only an explicit deny, or a custom role that withholds
// availability/read, removes that.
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
  // Missing scope row = default share (migration 001 default true).
  return ids.filter((id) => byUser.get(id) !== false);
}

type AvailRow = { user_id: string; start_at: string; end_at: string; status: string; updated_at?: string };

// Free/busy answers go stale (§11 V2): an answer is valid for 7
// days from when it was given (updated_at); after that it counts as
// unknown, never free and never busy. Enforcement is gated on the
// free_busy_stale flag, exactly like the board-proxy's
// aggregated-availability action — flag OFF keeps the old behaviour.
const AVAILABILITY_VALID_DAYS = 7;
const AVAILABILITY_VALID_MS = AVAILABILITY_VALID_DAYS * 24 * 60 * 60 * 1000;
function isFreshAvail(r: AvailRow, nowMs = Date.now()): boolean {
  const t = Date.parse(r.updated_at ?? "");
  if (isNaN(t)) return true;
  return t >= nowMs - AVAILABILITY_VALID_MS;
}
async function staleEnforced(service: ReturnType<typeof createClient>, groupId: string): Promise<boolean> {
  const { data } = await service.from("group_feature_flags").select("enabled").eq("group_id", groupId).eq("feature", "free_busy_stale").maybeSingle();
  return (data as { enabled: boolean } | null)?.enabled === true;
}

async function getAvailabilityRows(
  service: ReturnType<typeof createClient>,
  groupId: string,
  sharerIds: string[],
  startIso: string,
  endIso: string,
): Promise<AvailRow[]> {
  if (sharerIds.length === 0) return [];
  const { data, error } = await service
    .from("availability")
    // NOTE: `data` JSONB is deliberately never selected here.
    // updated_at is selected: it is the answer's age (Free/busy
    // answers go stale, §11 V2).
    .select("user_id, start_at, end_at, status, updated_at")
    .eq("group_id", groupId)
    .is("deleted_at", null)
    .in("user_id", sharerIds)
    .lt("start_at", endIso)
    .gt("end_at", startIso);
  if (error || !data) return [];
  return data as AvailRow[];
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  try {
    const body = await req.json().catch(() => null);
    const groupId = body?.group_id;
    const startAt = body?.start_at;
    const endAt = body?.end_at;
    const slotMinutes = body?.slot_minutes ?? 60;
    if (typeof groupId !== "string" || !UUID_RE.test(groupId)) {
      return json({ error: "invalid_group_id" }, 400);
    }
    const start = new Date(startAt);
    const end = new Date(endAt);
    if (isNaN(start.getTime()) || isNaN(end.getTime()) || end <= start) {
      return json({ error: "invalid_window" }, 400);
    }
    if (end.getTime() - start.getTime() > 31 * 24 * 60 * 60 * 1000) {
      return json({ error: "window_too_large" }, 400);
    }
    if (!Number.isInteger(slotMinutes) || slotMinutes < 5 || slotMinutes > 1440) {
      return json({ error: "invalid_slot_minutes" }, 400);
    }
    const slotCount = Math.ceil((end.getTime() - start.getTime()) / (slotMinutes * 60 * 1000));
    if (slotCount > 1000) return json({ error: "too_many_slots" }, 400);

    const service = getServiceClient();
    const callerId = await getCallerId(req, service);
    if (!callerId) return json({ error: "unauthenticated" }, 401);
    const membership = await getActiveMembership(service, groupId, callerId);
    if (!membership) return json({ error: "forbidden" }, 403);
    if (!(await checkAvailabilityRead(service, groupId, callerId, membership))) {
      return json({ error: "forbidden" }, 403);
    }

    const sharerIds = await getSharerIds(service, groupId);
    const rows = await getAvailabilityRows(
      service, groupId, sharerIds, start.toISOString(), end.toISOString(),
    );
    // Free/busy answers go stale (§11 V2): when the flag is on,
    // stale rows do not count toward any slot's free_count.
    const liveRows = (await staleEnforced(service, groupId)) ? rows.filter((r) => isFreshAvail(r)) : rows;
    const byUser = new Map<string, AvailRow[]>();
    for (const r of liveRows) {
      if (!byUser.has(r.user_id)) byUser.set(r.user_id, []);
      byUser.get(r.user_id)!.push(r);
    }

    const slots = [];
    for (let t = start.getTime(); t < end.getTime(); t += slotMinutes * 60 * 1000) {
      const slotStart = new Date(t);
      const slotEnd = new Date(Math.min(t + slotMinutes * 60 * 1000, end.getTime()));
      let freeCount = 0;
      for (const userId of sharerIds) {
        const userRows = byUser.get(userId) ?? [];
        const busy = userRows.some(
          (r) => r.status === "busy" &&
            new Date(r.start_at) < slotEnd && new Date(r.end_at) > slotStart,
        );
        if (busy) continue;
        const covered = userRows.some(
          (r) => r.status === "free" &&
            new Date(r.start_at) <= slotStart && new Date(r.end_at) >= slotEnd,
        );
        if (covered) freeCount += 1;
      }
      slots.push({
        start_at: slotStart.toISOString(),
        end_at: slotEnd.toISOString(),
        free_count: freeCount,
      });
    }

    return json({
      group_id: groupId,
      start_at: start.toISOString(),
      end_at: end.toISOString(),
      slot_minutes: slotMinutes,
      total_count: sharerIds.length,
      slots,
    });
  } catch (e) {
    if (e instanceof Error && e.message === "server_not_configured") {
      return json({ error: "server_not_configured" }, 500);
    }
    return json({ error: "internal_error" }, 500);
  }
});
