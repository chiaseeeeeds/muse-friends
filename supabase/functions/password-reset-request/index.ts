// Muse Friends V1 — Edge Function: password-reset-request
// ---------------------------------------------------------------------------
// Purpose: start a password reset for a username. The caller only
// knows the username; the function resolves it server-side to the
// user's Auth email and, if that email is a real inbox, asks
// Supabase Auth to send the reset email (resetPasswordForEmail,
// redirect back to the PWA). No new email vendor: the reset goes
// through Supabase's built-in mailer to the Auth email, which is
// the real email for accounts that set one (G2).
//   POST { username } -> always 200 { message } (see below)
// Anti-enumeration: the response is IDENTICAL whether the username
// does not exist, the account has no recovery email (its Auth email
// is the synthetic <username>@muse-friends.test, which has no
// inbox), the request was throttled, or the email was sent. A
// caller learns nothing about any account from this endpoint.
// Throttle: at most one reset email per user per 5 minutes, tracked
// in user_metadata.last_reset_requested_at. This is abuse control
// for a public endpoint (a reset email per request would let anyone
// spam a user's inbox and burn the mailer's quota — the project
// Auth config caps sent mail at 2/hour per address). It is not a
// substitute for the per-endpoint rate limits in G14.
// The reset link itself is valid for 1 hour (mailer_otp_exp).
// Service-role key ONLY from Deno.env, server-side.

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const GENERIC_MESSAGE =
  "If that username has a recovery email, a reset link has been sent. Check your inbox (and spam folder) — the link works for 1 hour.";
const THROTTLE_MS = 5 * 60 * 1000;
const APP_URL = "https://muse-friends.pages.dev/app/";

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
function service() {
  const url = Deno.env.get("SUPABASE_URL");
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !key) throw new Error("server_not_configured");
  return createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
}
function isRealEmail(email: string): boolean {
  return email.length > 0 && !email.toLowerCase().endsWith("@muse-friends.test");
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  try {
    const body = await req.json().catch(() => null);
    const username = typeof body?.username === "string" ? body.username.trim().toLowerCase() : "";
    if (!/^[a-z0-9_-]{3,30}$/.test(username)) return json({ message: GENERIC_MESSAGE }, 200);
    const db = service();
    const { data: profiles } = await db.from("profiles")
      .select("id").eq("display_name", username).limit(2);
    if (!profiles || profiles.length !== 1) return json({ message: GENERIC_MESSAGE }, 200);
    const { data: userData } = await db.auth.admin.getUserById(profiles[0].id);
    const user = userData?.user;
    const email = user?.email ?? "";
    // No real inbox: nothing to send to. Same generic answer.
    if (!isRealEmail(email)) return json({ message: GENERIC_MESSAGE }, 200);
    // Throttle: one reset email per user per 5 minutes.
    const last = user?.user_metadata?.last_reset_requested_at;
    const lastMs = typeof last === "number" ? last : Date.parse(String(last ?? ""));
    if (Number.isFinite(lastMs) && Date.now() - lastMs < THROTTLE_MS) {
      return json({ message: GENERIC_MESSAGE }, 200);
    }
    const { error } = await db.auth.resetPasswordForEmail(email, { redirectTo: APP_URL });
    if (error) return json({ message: GENERIC_MESSAGE }, 200);
    // Record the send so the throttle applies. A failed metadata
    // write must not fail the request — the email is already sent.
    const meta = { ...(user?.user_metadata ?? {}), last_reset_requested_at: Date.now() };
    await db.auth.admin.updateUserById(profiles[0].id, { user_metadata: meta });
    return json({ message: GENERIC_MESSAGE }, 200);
  } catch (e) {
    if (e instanceof Error && e.message === "server_not_configured") return json({ error: "server_not_configured" }, 500);
    // Even on an unexpected failure, do not leak whether the
    // username exists: the generic message is the safe answer.
    return json({ message: GENERIC_MESSAGE }, 200);
  }
});
