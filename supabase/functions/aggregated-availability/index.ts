// Muse Friends V1 — Edge Function: aggregated-availability (STUB / SPEC)
// ---------------------------------------------------------------------------
// Purpose: return "what times work for the group" WITHOUT revealing who is
// busy, or why. This is the privacy-preserving read path for availability.
// Direct table reads of `availability` return free/busy rows only (no titles
// in V1 — see migration 001). This function is the ONLY path that should
// be used to answer "when are we all free?" in a group.
//
// Request (POST, JSON):
//   { "group_id": "<uuid>", "start_at": "<ISO timestamptz>",
//     "end_at": "<ISO timestamptz>", "slot_minutes": 60 }
// Response (JSON):
//   { "group_id": "...", "slots": [
//       { "start_at": "...", "end_at": "...", "free_count": 4,
//         "total_count": 5 }
//     ] }
//   Notes:
//   - free_count / total_count are counts only. No user ids, no names,
//     no busy reasons, no per-user free/busy lists are returned.
//   - Members whose sharing_scopes.share_free_busy = false for this group
//     are EXCLUDED from both counts, and the response must not reveal
//     that exclusion (do not return a per-user list, do not return a
//     "hidden" count). TODO (live test): decide whether total_count is
//     "members who shared" or "all active members" and document it —
//     the two choices leak different information. Default in this stub:
//     total_count = members who shared free/busy for this group.
//   - Slots are computed by intersecting free blocks; a member with no
//     availability rows in the window is treated as UNKNOWN, not free.
//     Unknown members are not counted as free.
//
// Security (must be implemented before any live use):
//   - Verify the caller's JWT (Supabase Auth). Reject unauthenticated calls.
//   - Re-check, server-side, that the caller is an ACTIVE member of
//     group_id (query group_members, do not trust the request body).
//   - Use the service-role key ONLY from environment variables
//     (Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")). NEVER hardcode it,
//     NEVER return it, NEVER log it, NEVER put it in the frontend.
//   - Rate-limit per caller per group (TODO: pick a limit in live config).
//
// TODO — live Supabase project needed to finish/test:
//   1. Implement the slot-intersection query against `availability` +
//      `sharing_scopes` + `group_members` (active only).
//   2. Test with two test accounts (see ../../TEST_PLAN.md §3):
//      A shares free/busy, B sets share_free_busy=false — B must not
//      affect any slot, and no response field may identify B.
//   3. Deploy with: supabase functions deploy aggregated-availability
//      (after: supabase link --project-ref $PROJECT_REF)
//
// This file is a reviewable spec + skeleton, not a finished function.
// It intentionally does NOT call a live database, so it can be read
// without credentials.

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";

serve(async (req: Request) => {
  // TODO: replace this stub with the real implementation described above.
  // Steps when implementing:
  //  1. Parse + validate group_id / start_at / end_at / slot_minutes.
  //  2. Authenticate the JWT, load the caller, check active membership.
  //  3. Query availability + scopes with the service-role client.
  //  4. Intersect free blocks, count only sharers, return counts only.
  return new Response(
    JSON.stringify({
      error: "not_implemented",
      message:
        "aggregated-availability is a V1 stub. See the header spec in this file and TEST_PLAN.md §3. A live Supabase project is required to implement and test it.",
    }),
    { status: 501, headers: { "Content-Type": "application/json" } },
  );
});
