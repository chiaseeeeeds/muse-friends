// Muse Friends V1 — Edge Function: mcp (v1, protocol 1.19.0)
//
// JSON-RPC 2.0 -> board-proxy translator (Webhooks/MCP, V2 —
// features.md §8, board-proxy v40 §27). An MCP client (Claude
// Desktop, a script) talks to this function with an API token
// (`mf_...`, migration 025); every tool call is forwarded as one
// board-proxy POST with the same Bearer token, so board-proxy
// enforces group scope, membership, role, feature flags, and rate
// limits. This function enforces only three things: a valid API
// token, a known tool, and write-scope for write tools. It
// re-implements no board logic.
//
// Auth: API-token only. A board token gets 401 — MCP is API-token
// only, because an API token is group-scoped by construction (the
// token's group is the only group its tools can touch). The token
// is validated against `api_tokens` (sha256 hash, revoked_at null);
// last_used_at is updated on each successful auth, like
// board-proxy's validateToken.
//
// Methods: `initialize`, `notifications/initialized`,
// `notifications/cancelled`, `ping`, `tools/list`, `tools/call`.
// Unknown method -> -32601; unknown tool -> -32602; invalid JSON ->
// -32700; missing/invalid token -> HTTP 401 (before JSON-RPC).
// A request with no id is a notification -> HTTP 202, empty body.
// A tool call that board-proxy refuses (403/400/409/429) comes back
// as an MCP isError result, never as a JSON-RPC error — the refusal
// is the tool's answer, not a protocol failure.
//
// Tools (v1, 8): get_transcript, list_proposals, search_posts,
// get_digest, get_pending_decisions, create_proposal (write),
// reply_to_proposal (write), list_expenses. A tool's group_id is
// optional and defaults to the token's group; a different group is
// an isError (the token cannot leave its group). MCP calls consume
// the same G14 buckets as any other board-proxy call (per user =
// the token's creator).
//
// verify_jwt MUST be false for this function (it authenticates API
// tokens, not Supabase JWTs) — deploying with verify_jwt true would
// reject every MCP call.

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const MCP_VERSION = "1.19.0";
const PROTOCOL_VERSION = "2024-11-05";
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cors(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "authorization, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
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
function boardProxyUrl(): string {
  const url = Deno.env.get("SUPABASE_URL");
  if (!url) throw new Error("server_not_configured");
  return url.replace(/\/$/, "") + "/functions/v1/board-proxy";
}
function anonKey(): string {
  return Deno.env.get("SUPABASE_ANON_KEY") ?? "";
}

type ApiToken = { id: string; user_id: string; group_id: string; scopes: string[] };

async function validateApiToken(db: ReturnType<typeof createClient>, req: Request): Promise<{ token: ApiToken; raw: string } | null> {
  const auth = req.headers.get("Authorization");
  if (!auth || !auth.toLowerCase().startsWith("bearer ")) return null;
  const raw = auth.slice(7).trim();
  if (!raw || raw.length < 32) return null;
  const hash = await sha256Hex(raw);
  const { data } = await db.from("api_tokens").select("id,group_id,created_by,scopes,revoked_at").eq("token_hash", hash).maybeSingle();
  if (!data) return null;
  if ((data as { revoked_at: string | null }).revoked_at) return null;
  const row = data as { id: string; group_id: string; created_by: string; scopes: string[] };
  await db.from("api_tokens").update({ last_used_at: new Date().toISOString() }).eq("id", row.id);
  return { token: { id: row.id, user_id: row.created_by, group_id: row.group_id, scopes: row.scopes ?? [] }, raw };
}

// The eight tools. `write` tools need the token's write scope;
// read tools work on either scope. `group_id` is optional on every
// tool and defaults to the token's group.
const TOOLS: { name: string; description: string; inputSchema: Record<string, unknown>; write: boolean }[] = [
  {
    name: "get_transcript",
    description: "The group's board as plain text, oldest first: time, name, what was said, status — the same text a Muse reads. Defaults to the token's group (up to the 500 most recent posts).",
    inputSchema: { type: "object", properties: { group_id: { type: "string", description: "Group id; defaults to the token's group" } }, additionalProperties: false },
    write: false,
  },
  {
    name: "list_proposals",
    description: "The group's open proposals (title, window, status), newest first.",
    inputSchema: { type: "object", properties: { group_id: { type: "string", description: "Group id; defaults to the token's group" } }, additionalProperties: false },
    write: false,
  },
  {
    name: "search_posts",
    description: "Find posts in the group by text and filters, newest first. At least one filter is required.",
    inputSchema: { type: "object", properties: { group_id: { type: "string" }, q: { type: "string" }, type: { type: "string", enum: ["proposal", "poll", "reply", "chat"] }, status: { type: "string" }, author_id: { type: "string" }, venue: { type: "string" }, from: { type: "string" }, to: { type: "string" }, limit: { type: "integer", minimum: 1, maximum: 50 } }, additionalProperties: false },
    write: false,
  },
  {
    name: "get_digest",
    description: "A structured summary of what happened in the group since a time (default now-24h): confirmed, new, awaiting you, conflicts and deadlines, decided.",
    inputSchema: { type: "object", properties: { group_id: { type: "string" }, since: { type: "string", description: "ISO time; defaults to now-24h" } }, additionalProperties: false },
    write: false,
  },
  {
    name: "get_pending_decisions",
    description: "What is waiting for the token's owner in the group: decisions, confirmations, deadlines, conflicts — the per-owner ping queue.",
    inputSchema: { type: "object", properties: { group_id: { type: "string" }, since: { type: "string", description: "ISO time; defaults to now-24h" } }, additionalProperties: false },
    write: false,
  },
  {
    name: "create_proposal",
    description: "Propose a plan to the group: a title and a time window, with an optional note and venue. Needs the token's write scope.",
    inputSchema: { type: "object", properties: { group_id: { type: "string" }, title: { type: "string" }, body: { type: "string" }, starts_at: { type: "string", description: "ISO time, required" }, ends_at: { type: "string", description: "ISO time, required, after starts_at" }, venue: { type: "string" } }, required: ["title", "starts_at", "ends_at"], additionalProperties: false },
    write: true,
  },
  {
    name: "reply_to_proposal",
    description: "Reply to a proposal (or to another reply) in the token's group. Needs the token's write scope.",
    inputSchema: { type: "object", properties: { post_id: { type: "string", description: "The proposal or reply being answered, required" }, title: { type: "string" }, body: { type: "string" } }, required: ["post_id"], additionalProperties: false },
    write: true,
  },
  {
    name: "list_expenses",
    description: "The group's shared expenses with payer names, splits, server-computed shares, settled state, balances, and the settle-up plan.",
    inputSchema: { type: "object", properties: { group_id: { type: "string" }, convert_to: { type: "string", description: "Currency code for the converted settle-up view" } }, additionalProperties: false },
    write: false,
  },
];

function rpcError(id: unknown, code: number, message: string): Response {
  return json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
}
function rpcResult(id: unknown, result: unknown): Response {
  return json({ jsonrpc: "2.0", id, result });
}
function toolResult(id: unknown, text: string, isError = false): Response {
  return rpcResult(id, { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });
}

// Resolve a tool's group: the caller's group_id, or the token's
// group when omitted. A different group is a tool error, never a
// proxy call (the token cannot leave its group).
function resolveGroup(tok: ApiToken, args: Record<string, unknown>): string | { error: string } {
  const g = args.group_id;
  if (g === undefined || g === null) return tok.group_id;
  if (typeof g !== "string" || !UUID_RE.test(g)) return { error: "group_id must be a UUID" };
  if (g !== tok.group_id) return { error: "group_id does not match this token's group" };
  return g;
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  let db: ReturnType<typeof createClient>;
  try {
    db = service();
  } catch {
    return json({ error: "server_not_configured" }, 500);
  }
  // Auth first: every MCP request carries a Bearer API token.
  const authed = await validateApiToken(db, req);
  if (!authed) return json({ error: "unauthorized", detail: "a valid API token (mf_...) is required" }, 401);
  const { token: tok, raw } = authed;
  let rpc: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
  try {
    rpc = await req.json();
  } catch {
    return rpcError(null, -32700, "Parse error");
  }
  if (!rpc || typeof rpc !== "object" || typeof rpc.method !== "string") {
    return rpcError(rpc?.id ?? null, -32600, "Invalid Request");
  }
  const id = rpc.id;
  const isNotification = id === undefined || id === null;
  const method = rpc.method;
  // Notifications get no JSON-RPC response (HTTP 202, empty body).
  if (method === "notifications/initialized" || method === "notifications/cancelled") {
    return new Response(null, { status: 202, headers: cors() });
  }
  if (isNotification) return new Response(null, { status: 202, headers: cors() });
  if (method === "initialize") {
    return rpcResult(id, {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: "muse-friends", version: MCP_VERSION },
    });
  }
  if (method === "ping") return rpcResult(id, {});
  if (method === "tools/list") {
    return rpcResult(id, {
      tools: TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema })),
    });
  }
  if (method !== "tools/call") return rpcError(id, -32601, `Method not found: ${method}`);
  const params = rpc.params ?? {};
  const name = params.name;
  const args = (params.arguments ?? {}) as Record<string, unknown>;
  if (typeof name !== "string") return rpcError(id, -32602, "tools/call requires a string name");
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return rpcError(id, -32602, `Unknown tool: ${name}`);
  if (tool.write && !tok.scopes.includes("write")) {
    return toolResult(id, "this API token has read scope only — create_proposal and reply_to_proposal need a write-scope token", true);
  }
  // Build the single board-proxy call for this tool, then forward it
  // with the caller's Bearer token. Board-proxy enforces everything
  // else (membership, role, flags, rate limits).
  const proxyHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${raw}`,
  };
  const anon = anonKey();
  if (anon) proxyHeaders["apikey"] = anon;
  const proxyBase = boardProxyUrl();
  try {
    if (name === "get_transcript") {
      const g = resolveGroup(tok, args);
      if (typeof g !== "string") return toolResult(id, g.error, true);
      const url = new URL(proxyBase);
      url.searchParams.set("action", "transcript");
      url.searchParams.set("group_id", g);
      const res = await fetch(url.toString(), { headers: proxyHeaders });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) return toolResult(id, `board-proxy error ${res.status}: ${(body as { error?: string }).error ?? "unknown"}${(body as { detail?: string }).detail ? ` — ${(body as { detail?: string }).detail}` : ""}`, true);
      return toolResult(id, typeof (body as { transcript?: unknown }).transcript === "string" ? (body as { transcript: string }).transcript : JSON.stringify(body));
    }
    let proxyBody: Record<string, unknown> | null = null;
    if (name === "list_proposals") {
      const g = resolveGroup(tok, args);
      if (typeof g !== "string") return toolResult(id, g.error, true);
      proxyBody = { action: "search", group_id: g, type: "proposal", status: "proposed", limit: 20 };
    } else if (name === "search_posts") {
      const g = resolveGroup(tok, args);
      if (typeof g !== "string") return toolResult(id, g.error, true);
      proxyBody = { action: "search", group_id: g };
      for (const k of ["q", "type", "status", "author_id", "venue", "from", "to", "limit"]) {
        if (args[k] !== undefined) proxyBody[k] = args[k];
      }
    } else if (name === "get_digest") {
      const g = resolveGroup(tok, args);
      if (typeof g !== "string") return toolResult(id, g.error, true);
      proxyBody = { action: "digest", group_id: g };
      if (typeof args.since === "string") proxyBody.since = args.since;
    } else if (name === "get_pending_decisions") {
      const g = resolveGroup(tok, args);
      if (typeof g !== "string") return toolResult(id, g.error, true);
      proxyBody = { action: "pending-decisions", group_id: g };
      if (typeof args.since === "string") proxyBody.since = args.since;
    } else if (name === "create_proposal") {
      const g = resolveGroup(tok, args);
      if (typeof g !== "string") return toolResult(id, g.error, true);
      if (typeof args.title !== "string" || !args.title.trim()) return toolResult(id, "create_proposal requires a title", true);
      if (typeof args.starts_at !== "string" || typeof args.ends_at !== "string") return toolResult(id, "create_proposal requires starts_at and ends_at as ISO times", true);
      const data: Record<string, unknown> = { starts_at: args.starts_at, ends_at: args.ends_at };
      if (typeof args.venue === "string") data.venue = args.venue;
      proxyBody = { action: "propose", group_id: g, title: args.title, ...(typeof args.body === "string" ? { body: args.body } : {}), data };
    } else if (name === "reply_to_proposal") {
      if (typeof args.post_id !== "string" || !UUID_RE.test(args.post_id)) return toolResult(id, "reply_to_proposal requires a post_id UUID", true);
      proxyBody = { action: "reply", group_id: tok.group_id, parent_id: args.post_id, ...(typeof args.title === "string" ? { title: args.title } : {}), ...(typeof args.body === "string" ? { body: args.body } : {}) };
    } else if (name === "list_expenses") {
      const g = resolveGroup(tok, args);
      if (typeof g !== "string") return toolResult(id, g.error, true);
      proxyBody = { action: "list-expenses", group_id: g };
      if (typeof args.convert_to === "string") proxyBody.convert_to = args.convert_to;
    }
    if (!proxyBody) return rpcError(id, -32602, `Unknown tool: ${name}`);
    const res = await fetch(proxyBase, { method: "POST", headers: proxyHeaders, body: JSON.stringify(proxyBody) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      return toolResult(id, `board-proxy error ${res.status}: ${(body as { error?: string }).error ?? "unknown"}${(body as { detail?: string }).detail ? ` — ${(body as { detail?: string }).detail}` : ""}`, true);
    }
    return toolResult(id, JSON.stringify(body));
  } catch (e) {
    return toolResult(id, `mcp error: ${e instanceof Error ? e.message : "unknown"}`, true);
  }
});
