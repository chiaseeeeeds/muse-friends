// Muse Friends V1 — Edge Function: conflict-check (STUB / SPEC)
// ---------------------------------------------------------------------------
// Purpose: given a proposal (a posts row of type 'proposal'), check it
// against every active member's availability in that group and decide
// whether it can move from Checking -> Confirmed, or must become Conflict.
//
// Request (POST, JSON):
//   { "post_id": "<uuid>" }
//   The function loads the proposal itself (group_id, data.starts_at,
//   data.ends_at) from the database — it does NOT trust times supplied
//   in the request body, which a caller could forge.
// Response (JSON):
//   { "post_id": "...", "group_id": "...", "status": "confirmed|conflict|checking",
//     "free_count": 3, "total_count": 4, "outstanding": ["<user_id>", "..."] }
//   - "outstanding" lists user ids who have NOT answered / have no
//     availability covering the proposal window. It is returned ONLY to
//     a caller who is an active member of the group, and it contains ids
//     only — no busy reasons, no calendar titles.
//   - If any member is busy overlapping the proposal window, status =
//     'conflict' and the function must NOT update the post to 'confirmed'.
//   - If every member is free, or covered by an auto-confirm rule in
//     sharing_scopes.auto_confirm_rules, status = 'confirmed'.
//   - If any member is unknown (no availability, or their Muse has no
//     calendar access and has not answered), status stays 'checking'.
//     This is the no-calendar fallback: unknown is NEVER treated as free,
//     and NEVER treated as a silent confirmation.
//
// Rules this function must enforce (see design.md §2, §15):
//   - Verify caller JWT, re-check active membership server-side.
//   - Never guess availability. Never confirm on an unknown.
//   - A proposal may only become 'confirmed' here, or by its own Muse
//     after its own user confirmed — never by another member's Muse.
//   - On a status change to 'confirmed' or 'conflict', write an
//     audit_log row via the service-role client (server only).
//   - Service-role key ONLY from environment variables. Never hardcoded,
//     never returned, never logged.
//
// TODO — live Supabase project needed to finish/test:
//   1. Implement the overlap query (availability.start_at < proposal.end
//      AND availability.end_at > proposal.start, status='busy').
//   2. Implement auto_confirm_rules evaluation (empty = ask first).
//   3. Test: free-all -> confirmed; one busy -> conflict; one unknown
//      -> checking (see TEST_PLAN.md §4).
//   4. Deploy with: supabase functions deploy conflict-check

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";

serve(async (_req: Request) => {
  // TODO: replace this stub with the real implementation described above.
  return new Response(
    JSON.stringify({
      error: "not_implemented",
      message:
        "conflict-check is a V1 stub. See the header spec in this file and TEST_PLAN.md §4. A live Supabase project is required to implement and test it.",
    }),
    { status: 501, headers: { "Content-Type": "application/json" } },
  );
});
