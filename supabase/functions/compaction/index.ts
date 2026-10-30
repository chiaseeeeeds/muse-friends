// Muse Friends V1 — Edge Function: compaction (SPEC ONLY, NO DELETION)
// ---------------------------------------------------------------------------
// Purpose: implement the auto-compaction tiers from design.md §12,
// WITHOUT deleting anything in V1. V1 ships the schema + this spec;
// deletion is explicitly deferred (see below), so a review can approve
// the summary format before any raw data is ever removed.
//
// Tiers (locked):
//   Hot  0–30 days:  full threads, replies, votes. Normal reads.
//   Warm 30–90 days, or on close (Confirmed/Cancelled): write ONE
//        summary post (type='summary', status='archived') for the thread.
//   Cold 90+ days:   summary only. Raw replies are deleted from the live
//        DB ONLY after (a) a summary exists, (b) the group Owner was
//        offered an export (JSON/CSV), and (c) the summary was previewed.
//        V1 does NOT implement step (c)'s deletion. It implements (a)
//        and the export format, and logs what WOULD be deleted.
//
// A valid summary MUST answer (design.md §12 checklist):
//   what was decided, who decided it, when/where, cost/split (V1: cost
//   only if present in data — no expenses table in V1), who could not
//   attend and why in ONE line (no calendar titles), what was tried
//   and rejected, and what is still open. If a summary cannot answer
//   those, it is not valid — keep the raw thread.
//
// Request (POST, JSON):
//   { "group_id": "<uuid>", "dry_run": true }
//   dry_run=true is the ONLY mode in V1. It returns the summaries that
//   WOULD be written and the raw post ids that WOULD be archived,
//   without writing or deleting anything.
// Response (dry_run, JSON):
//   { "group_id": "...", "would_summarise": [ { "post_id": "...",
//       "summary": { "decided": "...", "who": ["..."], "when": "...",
//       "where": "...", "dissent": "...", "still_open": "..." } } ],
//     "would_archive_post_ids": ["..."], "deleted": [] }
//
// Security:
//   - Caller must be an active member; dry-run summaries are returned
//     only for groups the caller belongs to. Full compaction (future)
//     must be Owner-only, via a separate authenticated call.
//   - Service-role key ONLY from environment variables, server only.
//
// TODO — live project needed to finish/test:
//   1. Implement deterministic summarisation (final state, votes,
//      decisions — no LLM needed for V1 summaries).
//   2. Test compaction fidelity (TEST_PLAN.md §7): a human must be able
//      to answer the checklist from the summary alone.
//   3. Do NOT implement deletion until the parent agent / user explicitly
//      approves it after reviewing dry-run output.

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";

serve(async (_req: Request) => {
  return new Response(
    JSON.stringify({
      error: "not_implemented",
      message:
        "compaction is a V1 spec-only stub, dry_run only, with NO deletion. See the header spec in this file and TEST_PLAN.md §7. A live Supabase project is required to implement and test it.",
      deleted: [],
    }),
    { status: 501, headers: { "Content-Type": "application/json" } },
  );
});
