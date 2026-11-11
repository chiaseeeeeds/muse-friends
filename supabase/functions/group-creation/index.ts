// Muse Friends V1 — Edge Function: group-creation (IMPLEMENTED, NOT LIVE-TESTED)
// ---------------------------------------------------------------------------
// Purpose: solve the group-creation chicken-and-egg in migration 001.
// A creator may INSERT a groups row (groups_insert_creator policy), but
// cannot READ it until a group_members row makes them an active member
// (groups_select_members policy uses is_group_member). This server-side
// function creates the group AND the creator's Owner membership in one
// step, using the service-role client, so the group is usable at once.
//
// Request (POST, JSON):
//   { "name": "trip crew", "handle": "trip-crew",
//     "visibility": "invite_only", "allow_member_invites": false,
//     "history_after_leave": false }
//   Only `name` is required. All other fields are optional.
// Response (201, JSON):
//   { "group": { "id": "...", "name": "...", "handle": "..." | null,
//               "visibility": "invite_only", "allow_member_invites": false,
//               "history_after_leave": false, "created_by": "<uuid>",
//               "created_at": "..." },
//     "member": { "group_id": "...", "user_id": "<uuid>",
//                 "role": "Owner", "status": "active" } }
//
// Validation (implementation rules — the design doc names handles but
// sets no regex, so these rules are documented here, not claimed as
// design-mandated):
//   - name: trimmed, 1..80 characters, no newline/control characters.
//   - handle: optional. If given, trimmed and lowercased, matching
//     ^[a-z0-9][a-z0-9_-]{0,31}$ (1..32 chars). Handles are the short
//     group index keys in the Muse skill ("gf", "bboy", "trip crew"
//     in the design doc is a NAME; its handle form would be
//     "trip-crew"). A handle already used by a non-removed group
//     (deleted_at IS NULL) is rejected with 409 handle_taken, so two
//     groups cannot share a skill-index handle.
//   - visibility: "invite_only" (default) or "discoverable" only.
//   - allow_member_invites / history_after_leave: booleans, default false.
//   - Names are NOT required to be unique; handles are.
//   - Caller must be authenticated. Any authenticated user may create
//     a group; no prior group membership is required (by definition).
//
// Side effects, in order, via the service-role client:
//   1. groups row (created_by = caller).
//   2. group_members row (caller, role Owner, status active).
//   3. sharing_scopes row for the caller in this group, using the
//      migration defaults (share_free_busy true, others false), so
//      scope checks are deterministic from creation.
//   4. audit_log row (action "group_created", actor caller).
//   5. group_feature_flags rows: the current feature set ON (Feature
//      flags, V2) — a new group was not an "old group" when any of
//      these features shipped, so it starts with them enabled. A
//      feature that ships later has no row for the group and stays
//      OFF until the group opts in.
// Rollback: if step 2, 3, 4, or 5 fails after step 1, the groups row is
// removed again and a 500 is returned. This is NOT a database
// transaction across REST calls — a crash between steps could still
// leave a group without an Owner member; the live deploy must
// re-check for orphan groups (see README gap list).
//
// Security: JWT validated server-side; created_by / member user_id /
// audit actor_id are ALWAYS the validated caller, never a body value.
// Service-role key ONLY from environment variables.

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HANDLE_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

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

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  try {
    const body = await req.json().catch(() => null);
    const rawName = body?.name;
    if (typeof rawName !== "string") return json({ error: "invalid_name" }, 400);
    const name = rawName.trim();
    if (name.length < 1 || name.length > 80 || /[\r\n\t]/.test(name)) {
      return json({ error: "invalid_name" }, 400);
    }
    let handle: string | null = null;
    if (body?.handle !== undefined && body?.handle !== null && body?.handle !== "") {
      if (typeof body.handle !== "string") return json({ error: "invalid_handle" }, 400);
      handle = body.handle.trim().toLowerCase();
      if (!HANDLE_RE.test(handle)) return json({ error: "invalid_handle" }, 400);
    }
    const visibility = body?.visibility ?? "invite_only";
    if (visibility !== "invite_only" && visibility !== "discoverable") {
      return json({ error: "invalid_visibility" }, 400);
    }
    const allowMemberInvites = body?.allow_member_invites ?? false;
    const historyAfterLeave = body?.history_after_leave ?? false;
    if (typeof allowMemberInvites !== "boolean" || typeof historyAfterLeave !== "boolean") {
      return json({ error: "invalid_flags" }, 400);
    }

    const service = getServiceClient();
    const callerId = await getCallerId(req, service);
    if (!callerId) return json({ error: "unauthenticated" }, 401);

    if (handle) {
      const { data: clash } = await service
        .from("groups")
        .select("id")
        .eq("handle", handle)
        .is("deleted_at", null)
        .maybeSingle();
      if (clash) return json({ error: "handle_taken" }, 409);
    }

    const { data: group, error: groupError } = await service
      .from("groups")
      .insert({
        name,
        handle,
        visibility,
        allow_member_invites: allowMemberInvites,
        history_after_leave: historyAfterLeave,
        created_by: callerId,
      })
      .select("id, name, handle, visibility, allow_member_invites, history_after_leave, created_by, created_at")
      .single();
    if (groupError || !group) return json({ error: "group_create_failed" }, 500);

    // Rollback helper: best-effort removal of the just-created group.
    const rollback = async () => {
      await service.from("groups").delete().eq("id", group.id);
    };

    const { error: memberError } = await service
      .from("group_members")
      .insert({
        group_id: group.id,
        user_id: callerId,
        role: "Owner",
        status: "active",
      });
    if (memberError) {
      await rollback();
      return json({ error: "owner_membership_failed" }, 500);
    }

    const { error: scopeError } = await service
      .from("sharing_scopes")
      .insert({ user_id: callerId, group_id: group.id });
    if (scopeError) {
      await rollback();
      return json({ error: "scope_create_failed" }, 500);
    }

    const { error: auditError } = await service
      .from("audit_log")
      .insert({
        group_id: group.id,
        actor_id: callerId,
        action: "group_created",
        target_id: group.id,
        details: { name, handle, visibility },
      });
    if (auditError) {
      await rollback();
      return json({ error: "audit_write_failed" }, 500);
    }

    // Feature flags (V2): seed the current feature set ON.
    // Private limits (V2, 7 Nov 2026): the seed list gains
    // `private_limits`, so a PWA-created group starts with all 16 ON.
    // Free is not the same as willing (§11 V2, 7 Nov 2026): the seed
    // list gains `free_vs_willing`, so a PWA-created group starts
    // with all 17 ON. Existing groups stay ship-disabled (no row).
    // Permission per request (§11 V2, 7 Nov 2026): the seed list
    // gains `permission_per_request`, so a PWA-created group starts
    // with all 18 ON. Existing groups stay ship-disabled (no row).
    // "I can come if…" plans (§11 V2, 7 Nov 2026): the seed list
    // gains `conditional_yes`, so a PWA-created group starts with
    // all 19 ON. Existing groups stay ship-disabled (no row).
    // Short holds while deciding (§11 V2, 7 Nov 2026): the seed list
    // gains `short_holds`, so a PWA-created group starts with
    // all 20 ON. Existing groups stay ship-disabled (no row).
    // Free/busy answers go stale (§11 V2, 7 Nov 2026): the seed list
    // gains `free_busy_stale`, so a PWA-created group starts with
    // all 21 ON. Existing groups stay ship-disabled (no row).
    // Plans that change get re-checked (§11 V2, 7 Nov 2026): the
    // seed list gains `plans_rechecked`, so a PWA-created group
    // starts with all 22 ON. Existing groups stay ship-disabled
    // (no row).
    // Telegram bot bridge (§8, V2, 7 Nov 2026): the seed list
    // gains `telegram_bridge`, so a PWA-created group starts with
    // all 23 ON. Existing groups stay ship-disabled (no row).
    // Agree a backup plan in advance (§11 V2, 8 Nov 2026): the
    // seed list gains `backup_plan`, so a PWA-created group
    // starts with all 24 ON. Existing groups stay ship-disabled
    // (no row).
    // When talks stall, suggest a way forward (§11 V2, 8 Nov
    // 2026): the seed list gains `talks_stalled`, so a
    // PWA-created group starts with all 25 ON. Existing groups
    // stay ship-disabled (no row).
    // Short-notice openings (V3, 8 Nov 2026): the seed list
    // gains `short_notice`, so a PWA-created group starts with
    // all 26 ON. Existing groups stay ship-disabled (no row).
    // Shared interests, kept private until they match (V3, 8 Nov
    // 2026): the seed list gains `shared_interests`, so a
    // PWA-created group starts with all 27 ON. Existing groups
    // stay ship-disabled (no row).
    // Telegram reactive auto-reply (V3, 8 Nov 2026): the seed
    // list gains `telegram_autoreply`, so a PWA-created group
    // starts with all 28 ON. Existing groups stay
    // ship-disabled (no row).
    // Share the effort fairly (V3, 8 Nov 2026): the seed
    // list gains `fair_effort`, so a PWA-created group
    // starts with all 29 ON. Existing groups stay
    // ship-disabled (no row).
    // Someone has to stay home (V3, 8 Nov 2026): the seed
    // list gains `household_limits`, so a PWA-created group
    // starts with all 30 ON. Existing groups stay
    // ship-disabled (no row).
    // Linked swaps (V3, 8 Nov 2026): the seed
    // list gains `linked_swaps`, so a PWA-created group
    // starts with all 31 ON. Existing groups stay
    // ship-disabled (no row).
    // Handovers with a named backup (V3, 9 Nov 2026): the seed
    // list gains `handovers`, so a PWA-created group
    // starts with all 32 ON. Existing groups stay
    // ship-disabled (no row).
    // Help matching (V3, 9 Nov 2026): the seed
    // list gains `help_matching`, so a PWA-created group
    // starts with all 33 ON. Existing groups stay
    // ship-disabled (no row).
    // Shared errands (V3, 9 Nov 2026): the seed
    // list gains `shared_errands`, so a PWA-created group
    // starts with all 34 ON. Existing groups stay
    // ship-disabled (no row).
    // Carpooling (V3, 9 Nov 2026): the seed
    // list gains `carpooling`, so a PWA-created group
    // starts with all 35 ON. Existing groups stay
    // ship-disabled (no row).
    // Borrowing and lending (V3, 9 Nov 2026): the seed
    // list gains `borrowing`, so a PWA-created group
    // starts with all 36 ON. Existing groups stay
    // ship-disabled (no row).
    // Shared things, booked fairly (V3, 9 Nov 2026):
    // the seed list gains `shared_things`, so a
    // PWA-created group starts with all 37 ON. Existing
    // groups stay ship-disabled (no row).
    // Group orders (V3, 9 Nov 2026): the seed list
    // gains `group_orders`, so a PWA-created group
    // starts with all 38 ON. Existing groups stay
    // ship-disabled (no row).
    // Gifts and surprises (V3, 9 Nov 2026): the
    // seed list gains `gifts`, so a PWA-created
    // group starts with all 39 ON. Existing groups
    // stay ship-disabled (no row).
    // Mutual introductions (V3, 10 Nov 2026): the
    // seed list gains `introductions`, so a
    // PWA-created group starts with all 40 ON.
    // Existing groups stay ship-disabled (no row).
    const { error: flagsError } = await service
      .from("group_feature_flags")
      .insert(["polls", "rsvp", "threads", "structured_pings", "search", "recurring", "smart_slots", "digest", "shared_lists", "tasks", "expenses", "trip_itineraries", "reminders", "memories", "webhooks", "private_limits", "free_vs_willing", "permission_per_request", "conditional_yes", "short_holds", "free_busy_stale", "plans_rechecked", "telegram_bridge", "backup_plan", "talks_stalled", "short_notice", "shared_interests", "telegram_autoreply", "fair_effort", "household_limits", "linked_swaps", "handovers", "help_matching", "shared_errands", "carpooling", "borrowing", "shared_things", "group_orders", "gifts", "introductions"].map((f) => ({ group_id: group.id, feature: f, enabled: true, updated_by: callerId })));
    if (flagsError) {
      await rollback();
      return json({ error: "flags_seed_failed" }, 500);
    }

    return json(
      {
        group,
        member: {
          group_id: group.id,
          user_id: callerId,
          role: "Owner",
          status: "active",
        },
      },
      201,
    );
  } catch (e) {
    if (e instanceof Error && e.message === "server_not_configured") {
      return json({ error: "server_not_configured" }, 500);
    }
    return json({ error: "internal_error" }, 500);
  }
});
