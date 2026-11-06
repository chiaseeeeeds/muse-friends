// Muse Friends V1 — Edge Function: set-recovery-email
// ---------------------------------------------------------------------------
// Purpose: let a signed-in user set or change the real email their
// account uses (G2). The account's Auth email becomes that address,
// which is what makes password reset work: the reset email goes to
// the Auth email, and the synthetic <username>@muse-friends.test
// has no inbox. The PWA calls this with the user's own session JWT
// (verify_jwt true, and the function re-checks the token itself);
// a user can only ever change their OWN email.
//   POST { email } -> 200 { message, email, pending_confirmation }
// Two paths, because GoTrue treats the two cases differently:
//  1. Current email is real: the change goes through the USER-level
//     updateUser call on the caller's own token. GoTrue sends a
//     confirmation link to the new address, and the Auth email only
//     switches once the user clicks it (pending_confirmation true).
//     Until then the old email keeps working.
//  2. Current email is synthetic (@muse-friends.test): the
//     user-level call fails — GoTrue rejects the change because the
//     CURRENT address is invalid ("Email address ... is invalid").
//     There is no inbox to confirm from, so the function falls back
//     to the admin API, which switches the email immediately with
//     no confirmation and no email sent (found during the G2 build,
//     6 Nov 2026 — the admin API bypasses the secure email-change
//     flow entirely). The response says so plainly
//     (pending_confirmation false) and the PWA warns the user to
//     double-check the address, because password resets for the
//     account will go there from now on. After this first migration
//     the account has a real email, so every later change takes
//     path 1 and is confirmed.
// A confirmation link that is never clicked changes nothing, so a
// typo or someone else's address cannot lock the account on path 1.
// On path 2 there is no confirmation step — that is the honest
// trade-off for accounts whose current email has no inbox, and it
// is recorded in the test log. Before open testing, revisit it
// (custom SMTP + a pending-email table + a vendor mailer would be
// needed for a confirmed first migration).
// Errors: 401 unauthenticated, 400 invalid_email (bad format, or a
// @muse-friends.test address — that is not a real inbox), 400
// email_change_failed (includes the duplicate-email case: GoTrue
// returns only a generic error for it, so it cannot be told apart
// from any other update failure).
// The new email is never returned to anyone except the owner who
// set it. Service-role key ONLY from Deno.env, server-side.

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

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
function validRealEmail(email: string): boolean {
  if (email.length > 254) return false;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return false;
  if (email.toLowerCase().endsWith("@muse-friends.test")) return false;
  return true;
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  try {
    const url = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
    if (!url || !anonKey) throw new Error("server_not_configured");
    const db = service();
    const auth = req.headers.get("Authorization") ?? "";
    const token = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
    if (!token) return json({ error: "unauthenticated" }, 401);
    const { data: userData, error: userErr } = await db.auth.getUser(token);
    if (userErr || !userData?.user) return json({ error: "unauthenticated" }, 401);
    const caller = userData.user;
    const body = await req.json().catch(() => null);
    const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!validRealEmail(email)) return json({ error: "invalid_email" }, 400);
    if (caller.email && caller.email.toLowerCase() === email) {
      return json({ message: "That email is already your account email.", email, pending_confirmation: false }, 200);
    }
    // Path 1 — user-level change on the caller's own token, via a
    // direct GoTrue call (the JS client's header handling would
    // send the anon key instead of the user token). GoTrue sends a
    // confirmation link to the new address; the switch happens
    // only when it is clicked.
    let userRes: Response;
    try {
      userRes = await fetch(`${url}/auth/v1/user`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "apikey": anonKey,
          "Authorization": `Bearer ${token}`,
        },
        body: JSON.stringify({ email, redirect_to: APP_URL }),
      });
    } catch {
      return json({ error: "email_change_failed" }, 400);
    }
    if (userRes.ok) {
      return json({
        message: "Confirmation link sent. Click the link in that inbox to make it your recovery email — until then, your current sign-in keeps working.",
        email,
        pending_confirmation: true,
      }, 200);
    }
    let userErrBody: { error_code?: string } = {};
    try { userErrBody = await userRes.json(); } catch { /* ignore */ }
    // The project's mailer is rate-limited (2/hour per address in
    // the Auth config): a 429 means "try again later", not a bad
    // address, and it must not fall through to the admin fallback.
    if (userRes.status === 429 || userErrBody.error_code === "over_email_send_rate_limit") {
      return json({ error: "email_rate_limited" }, 429);
    }
    // Path 2 — the current email is synthetic and GoTrue refuses
    // the user-level change because the current address is
    // invalid. There is no inbox to confirm from, so the admin
    // API switches it immediately. Any other failure is a real
    // failure, not a fallback case.
    const currentInvalid = (caller.email ?? "").toLowerCase().endsWith("@muse-friends.test") ||
      userErrBody.error_code === "email_address_invalid";
    if (!currentInvalid) return json({ error: "email_change_failed" }, 400);
    const { data, error } = await db.auth.admin.updateUserById(caller.id, { email });
    if (error || !data?.user) return json({ error: "email_change_failed" }, 400);
    return json({
      message: "Recovery email set to " + email + " — it took effect immediately, because your previous sign-in email had no inbox to confirm from. Make sure this is an email you own: password resets for this account will go there from now on.",
      email,
      pending_confirmation: false,
    }, 200);
  } catch (e) {
    if (e instanceof Error && e.message === "server_not_configured") return json({ error: "server_not_configured" }, 500);
    return json({ error: "internal_error" }, 500);
  }
});
