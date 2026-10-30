// Muse Friends V1 — Edge Function: friend-list
// ---------------------------------------------------------------------------
// Purpose: list the caller's friendships WITH the other person's
// username. Profiles RLS only lets a user read profiles of people in
// a shared group, so a friend with no shared group would otherwise
// show up as a bare UUID in the Friends screen. This function resolves
// display names server-side and returns only the caller's own rows.
// Request: POST {} with an authenticated user JWT. No body fields.
// Response: { friends: [{ id, user_id, username, status, incoming }] }
//   incoming = true when the other person sent the request to the
//   caller (caller is addressee). Service-role key ONLY from env.

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

function cors(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Content-Type": "application/json",
  };
}
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: cors() });
}
function service() {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("server_not_configured");
  return createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  try {
    const db = service();
    const auth = req.headers.get("Authorization") ?? "";
    const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
    if (!token) return json({ error: "unauthenticated" }, 401);
    const { data: userData, error: userErr } = await db.auth.getUser(token);
    if (userErr || !userData?.user) return json({ error: "unauthenticated" }, 401);
    const caller = userData.user.id;
    const { data } = await db.from("friendships").select("id,requester_id,addressee_id,status").or(`requester_id.eq.${caller},addressee_id.eq.${caller}`);
    const otherIds = [...new Set((data ?? []).map((f: { requester_id: string; addressee_id: string }) => f.requester_id === caller ? f.addressee_id : f.requester_id))];
    const names: Record<string, string> = {};
    if (otherIds.length > 0) {
      const { data: profs } = await db.from("profiles").select("id,display_name").in("id", otherIds);
      for (const p of profs ?? []) names[p.id] = p.display_name;
    }
    return json({ friends: (data ?? []).map((f: { id: string; requester_id: string; addressee_id: string; status: string }) => {
      const other = f.requester_id === caller ? f.addressee_id : f.requester_id;
      return { id: f.id, user_id: other, username: names[other] ?? null, status: f.status, incoming: f.addressee_id === caller };
    }) });
  } catch (e) {
    return json({ error: "server_error", detail: String(e) }, 500);
  }
});
