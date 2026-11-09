// Muse Friends V1 — Edge Function: auth-signin (username sign-in)
// ---------------------------------------------------------------------------
// Purpose: sign in with a username + password. Supabase Auth signs in
// with an email, not a bare username, and a user's Auth email is their
// real email once they have set one (G2) or the synthetic
// <username>@muse-friends.test otherwise. The PWA cannot construct the
// email from the username for real-email accounts, and a public
// username -> email lookup would expose every user's real email to
// anyone who probes usernames — so the resolve happens here,
// server-side, and the email is NEVER returned to the caller.
//   POST { username, password } -> 200 { session, user: { id, username } }
// The session is a normal GoTrue session (access + refresh token);
// the PWA installs it with client.auth.setSession().
// Errors are deliberately generic: unknown username, ambiguous
// username, and wrong password are all 400 `invalid_login`, so a
// caller cannot probe which usernames exist or which have a real
// email. The password is never logged, never returned, and never
// stored anywhere except Auth's own credential store.
// The signInWithPassword call inside this function is still subject
// to GoTrue's own failed-login rate limits. Note the function calls
// GoTrue from the Edge Functions egress IP, which is shared across
// users — heavy failed-login abuse could trip GoTrue's per-IP limit
// for this path. The PWA falls back to direct synthetic-email
// sign-in if this function itself errors (network/5xx), so existing
// synthetic accounts keep working even if the function is down. G14:
// a per-username throttle, 20 attempts/hour, counted after shape
// validation and before the profile lookup. A 429 from this function
// is a hard failure in the PWA (no synthetic fallback), or the
// throttle would be bypassed for synthetic accounts.
// Service-role key ONLY from Deno.env, server-side. The anon key is
// used for the sign-in call itself, exactly as the PWA would.

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

function cors(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Content-Type": "application/json",
  };
}
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: cors() });
}
function clients() {
  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  if (!url || !serviceKey || !anonKey) throw new Error("server_not_configured");
  const opts = { auth: { autoRefreshToken: false, persistSession: false } };
  return {
    admin: createClient(url, serviceKey, opts),
    pub: createClient(url, anonKey, opts),
  };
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

serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  try {
    const body = await req.json().catch(() => null);
    const username = typeof body?.username === "string" ? body.username.trim().toLowerCase() : "";
    const password = typeof body?.password === "string" ? body.password : "";
    if (!/^[a-z0-9_-]{3,30}$/.test(username) || !password) {
      return json({ error: "invalid_login" }, 400);
    }
    const { admin, pub } = clients();
    // G14: per-username sign-in attempts, counted after shape validation.
    const limited = await checkRateLimit(admin, `si:user:${username}`, 20, "sign-in attempts");
    if (limited) return limited;
    // Resolve username -> user id via profiles (display_name is the
    // username). There is no unique index on display_name, so an
    // ambiguous match is treated as a failed login, not resolved.
    const { data: profiles, error: profileErr } = await admin.from("profiles")
      .select("id,display_name").eq("display_name", username).limit(2);
    if (profileErr || !profiles || profiles.length !== 1) {
      return json({ error: "invalid_login" }, 400);
    }
    const { data: userData, error: userErr } = await admin.auth.admin.getUserById(profiles[0].id);
    const email = userData?.user?.email;
    if (userErr || !email) return json({ error: "invalid_login" }, 400);
    const { data, error } = await pub.auth.signInWithPassword({ email, password });
    if (error || !data?.session) return json({ error: "invalid_login" }, 400);
    return json({ session: data.session, user: { id: data.user.id, username: profiles[0].display_name } }, 200);
  } catch (e) {
    if (e instanceof Error && e.message === "server_not_configured") return json({ error: "server_not_configured" }, 500);
    return json({ error: "internal_error" }, 500);
  }
});
