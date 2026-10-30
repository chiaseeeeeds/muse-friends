// Muse Friends V1 — Edge Function: compaction (DRY-RUN ONLY, IMPLEMENTED, NOT LIVE-TESTED)
// ---------------------------------------------------------------------------
// Purpose: deterministic, dry-run compaction summaries for closed/old
// board threads (design.md §12), WITHOUT writing or removing anything
// in V1. This function only RETURNS what WOULD be summarised and what
// WOULD be archived. There is no removal path in this file, and no
// summary row is inserted by this call. A future, separately approved
// function would be needed before any raw thread is ever archived
// away, and only after a summary exists, an export is offered to the
// group Owner, and the summary is previewed.
//
// Request (POST, JSON):
//   { "group_id": "<uuid>", "dry_run": true, "cutoff_days": 30 }
//   dry_run MUST be exactly true; any other value is rejected.
//   cutoff_days is optional, integer 1..365, default 30.
// Response (dry-run, JSON):
//   { "group_id": "...", "dry_run": true, "cutoff_days": 30,
//     "cutoff_at": "<ISO>",
//     "would_summarise": [{ "post_id": "...", "summary": {
//       "decided": "...", "who": ["<author_id>"], "when": "...",
//       "where": "..." | null, "cost": ... | null,
//       "dissent": "...", "still_open": "...",
//       "tried_and_rejected": "...", "thread_status": "...",
//       "reply_count": 0, "vote_counts": { "yes": 0, "maybe": 0, "no": 0 },
//       "source_post_ids": ["..."] } }],
//     "would_archive_post_ids": ["..."],
//     "deleted": [] }
//
// Eligibility (deterministic, no LLM):
//   - Root posts only: parent_id IS NULL, type proposal|poll,
//     posts already of type summary are excluded.
//   - Eligible if status is confirmed|conflict|archived, OR
//     created_at is at or before (now - cutoff_days).
//   - A thread = the root post plus all direct replies (parent_id =
//     root id). Soft-removed rows (deleted_at NOT NULL) are excluded
//     from threads and from would_archive_post_ids.
//   - Summaries are built ONLY from stored columns and data JSONB
//     keys that are actually present (title, data.venue,
//     data.location, data.starts_at, data.ends_at, data.budget,
//     data.cost, data.options, votes). Nothing is invented: a field
//     with no source data is null / "not recorded in thread data".
//   - V1 has no expenses table (see migration 001), so cost comes
//     only from posts.data.budget / posts.data.cost if present.
//   - Votes are counted from the votes table for posts in the thread.
//     Dissent is reported as vote counts only, not as attributed
//     reasons, and no calendar titles are used.
//
// Security: caller must be an ACTIVE member of the group. Dry-run
// summaries are returned only for that caller's own group. A future
// non-dry-run compaction must be Owner-only; that mode does not
// exist here. Service-role key ONLY from environment variables.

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

type PostRow = {
  id: string;
  group_id: string;
  author_id: string;
  parent_id: string | null;
  type: string;
  status: string;
  title: string | null;
  body: string | null;
  data: Record<string, unknown>;
  created_at: string;
  updated_at: string;
};

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  try {
    const body = await req.json().catch(() => null);
    const groupId = body?.group_id;
    if (typeof groupId !== "string" || !UUID_RE.test(groupId)) {
      return json({ error: "invalid_group_id" }, 400);
    }
    if (body?.dry_run !== true) {
      return json({ error: "dry_run_required" }, 400);
    }
    const cutoffDays = body?.cutoff_days ?? 30;
    if (!Number.isInteger(cutoffDays) || cutoffDays < 1 || cutoffDays > 365) {
      return json({ error: "invalid_cutoff_days" }, 400);
    }
    const cutoffAt = new Date(Date.now() - cutoffDays * 24 * 60 * 60 * 1000);

    const service = getServiceClient();
    const callerId = await getCallerId(req, service);
    if (!callerId) return json({ error: "unauthenticated" }, 401);
    const { data: membership } = await service
      .from("group_members")
      .select("status")
      .eq("group_id", groupId)
      .eq("user_id", callerId)
      .maybeSingle();
    if (!membership || membership.status !== "active") {
      return json({ error: "forbidden" }, 403);
    }

    const { data: roots } = await service
      .from("posts")
      .select("id, group_id, author_id, parent_id, type, status, title, body, data, created_at, updated_at")
      .eq("group_id", groupId)
      .is("parent_id", null)
      .is("deleted_at", null)
      .in("type", ["proposal", "poll"])
      .order("created_at", { ascending: true });
    const eligible = (roots ?? []).filter((p: PostRow) =>
      p.status === "confirmed" || p.status === "conflict" ||
      p.status === "archived" || new Date(p.created_at) <= cutoffAt
    );

    const wouldSummarise = [];
    const wouldArchivePostIds: string[] = [];
    for (const root of eligible as PostRow[]) {
      const { data: replies } = await service
        .from("posts")
        .select("id, group_id, author_id, parent_id, type, status, title, body, data, created_at, updated_at")
        .eq("group_id", groupId)
        .eq("parent_id", root.id)
        .is("deleted_at", null)
        .order("created_at", { ascending: true });
      const threadIds = [root.id, ...((replies ?? []).map((r: PostRow) => r.id))];
      let voteCounts: Record<string, number> = { yes: 0, maybe: 0, no: 0, other: 0 };
      if (threadIds.length > 0) {
        const { data: votes } = await service
          .from("votes")
          .select("choice")
          .in("post_id", threadIds);
        for (const v of votes ?? []) {
          const c = String(v.choice);
          if (c in voteCounts) voteCounts[c] += 1;
          else voteCounts.other += 1;
        }
      }
      const data = root.data ?? {};
      const venue = data.venue ?? data.location ?? null;
      const when = data.starts_at ?? data.ends_at ?? root.created_at;
      const cost = data.budget ?? data.cost ?? null;
      const options = Array.isArray(data.options) ? data.options : null;
      const decided = root.title ?? `${root.type} (${root.status})`;
      const stillOpen = (root.status === "proposed" || root.status === "checking")
        ? `open: status is ${root.status}`
        : "none";
      const dissent = (voteCounts.yes + voteCounts.maybe + voteCounts.no + voteCounts.other) === 0
        ? "no votes recorded"
        : `votes: ${voteCounts.yes} yes / ${voteCounts.maybe} maybe / ${voteCounts.no} no` +
          (voteCounts.other > 0 ? ` / ${voteCounts.other} other` : "");
      // T7.3 fidelity: a summary must answer, from itself alone, who took
      // part, what was tried and rejected, and why anyone dissented.
      // Reply titles are board content (short, user-written), not
      // calendar titles, so they are safe to quote in a summary.
      const replyList = replies ?? [];
      const whoIds = [...new Set([root.author_id, ...replyList.map((r: PostRow) => r.author_id)])];
      const replyNotes = replyList.slice(0, 8).map((r: PostRow) =>
        (r.title ?? "").slice(0, 120));
      const counters = replyList.filter((r: PostRow) =>
        (r.title ?? "").toLowerCase().includes("counter") ||
        (r.data?.counter_starts_at != null));
      const triedAndRejected = counters.length > 0
        ? counters.map((r: PostRow) => (r.title ?? "").slice(0, 120)).join(" | ")
        : options
          ? "options recorded in proposal data; vote counts above show which were chosen"
          : "not recorded in thread data";
      wouldSummarise.push({
        post_id: root.id,
        summary: {
          decided,
          who: whoIds,
          when,
          where: venue,
          cost,
          dissent,
          still_open: stillOpen,
          tried_and_rejected: triedAndRejected,
          thread_status: root.status,
          reply_count: replyList.length,
          reply_notes: replyNotes,
          vote_counts: voteCounts,
          source_post_ids: threadIds,
        },
      });
      wouldArchivePostIds.push(...threadIds);
    }

    return json({
      group_id: groupId,
      dry_run: true,
      cutoff_days: cutoffDays,
      cutoff_at: cutoffAt.toISOString(),
      would_summarise: wouldSummarise,
      would_archive_post_ids: wouldArchivePostIds,
      deleted: [],
    });
  } catch (e) {
    if (e instanceof Error && e.message === "server_not_configured") {
      return json({ error: "server_not_configured" }, 500);
    }
    return json({ error: "internal_error" }, 500);
  }
});
