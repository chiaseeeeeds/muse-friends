// Muse Friends V1 — Edge Function: platform-signup (invite-only admission)
// ---------------------------------------------------------------------------
// Purpose: the ONLY way to create a Muse Friends account once public
// Auth signups are disabled. The PWA sign-up form calls this function
// (verify_jwt FALSE — the caller is unauthenticated by definition),
// then signs the new user in with the normal Auth sign-in endpoint.
// Admission requires ONE of:
//   (a) a platform invite code: SHA-256 hex of the presented code
//       matches a platform_invites row that is not revoked, not
//       expired, and has uses < max_uses. On success the code's uses
//       are incremented with a guarded update (uses = <old uses>),
//       so two simultaneous signups cannot both win a single-use code.
//   (b) a group invite token: SHA-256 hex matches a group_invites
//       row that is not expired and has uses < max_uses. Using it
//       here does NOT consume it — invite-accept is what consumes a
//       group invite, so the new user can still join that group after
//       signing up. (A group invite token is checked, never returned.)
// Errors are deliberately generic: every admission failure is 400
// `invalid_invite`, whether the code does not exist, is revoked,
// expired, or exhausted — so a caller cannot probe which codes exist.
// The one exception is a taken username, which returns 409
// `username_taken` (usernames are already public-ish: the PWA shows
// member display names, and Auth rejects duplicate emails anyway).
//
// Username rules (same as the PWA test-phase mapping):
//   3–30 chars, [a-z0-9_-], lowercased. The account email is
//   <username>@muse-friends.test behind the scenes, because Supabase
//   Auth is email-based. Real-email login (G2): the caller may pass
//   an optional `email` — a real inbox. If it is given and valid,
//   the Auth user is created with THAT email instead of the
//   synthetic one, which is what makes password reset work (the
//   reset email goes to the Auth email). If it is omitted, the
//   synthetic email is used exactly as before, and the account has
//   no recovery path until the owner adds one in Settings
//   (set-recovery-email). A @muse-friends.test address is rejected
//   as an `email` value — it is not a real inbox.
// Password: at least 8 characters; Supabase Auth also enforces its
// own rules. The password is never logged, never returned, and never
// stored anywhere except Auth's own credential store.
// The created user is email-confirmed at creation (admin createUser
// with email_confirm: true), matching the test-phase autoconfirm
// behaviour. Review before real users: real-email accounts should
// confirm via email instead — as it stands, anyone could sign up
// with someone else's email and the reset link would go to that
// person. For the test phase this matches the existing behaviour
// and is recorded in STATUS.md; do not open sign-up to strangers
// without fixing it.
// A profiles row (display_name = username) is created for the new
// user, so member lists show a name instead of a raw uuid.
// Username uniqueness is checked explicitly against profiles:
// there is no unique index on profiles.display_name, and with real
// emails the old implicit check (duplicate synthetic email) no
// longer covers the same-username/different-email case.
// This function does NOT return a session: the PWA signs in
// afterwards with signInWithPassword, which works even when public
// signups are disabled (only the signUp endpoint is blocked).
// Rate limiting (G14): 10 sign-up attempts per hour per IP, counted
// after shape validation and before the invite lookup, so a flood of
// bad codes still counts. Codes have 256 bits of entropy, so guessing
// is not a practical route; the per-IP cap bounds a mass-account
// flood and a code-probing flood. A refusal is 429 rate_limited.
// The service-role key is used ONLY from Deno.env, server-side.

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
// G14 — client IP, SHA-256-hashed so no raw IP is ever stored in a
// counter key. First x-forwarded-for hop is the client behind the
// Supabase proxy; "unknown" when the header is absent.
async function clientIpHash(req: Request): Promise<string> {
  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
  return await sha256Hex("g14:" + ip);
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  try {
    const body = await req.json().catch(() => null);
    const rawUsername = typeof body?.username === "string" ? body.username.trim().toLowerCase() : "";
    const password = typeof body?.password === "string" ? body.password : "";
    const code = typeof body?.invite_code === "string" ? body.invite_code.trim() : "";
    const rawEmail = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!/^[a-z0-9_-]{3,30}$/.test(rawUsername)) return json({ error: "invalid_username" }, 400);
    if (password.length < 8) return json({ error: "invalid_password" }, 400);
    if (!code || code.length < 5) return json({ error: "invalid_invite" }, 400);
    // Optional real email (G2). Validated, never trusted blindly:
    // a synthetic address is not a real inbox.
    let realEmail: string | null = null;
    if (rawEmail) {
      if (rawEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail) || rawEmail.endsWith("@muse-friends.test")) {
        return json({ error: "invalid_email" }, 400);
      }
      realEmail = rawEmail;
    }

    const db = service();
    // G14: per-IP sign-up attempts, counted after shape validation.
    const ipHash = await clientIpHash(req);
    const limited = await checkRateLimit(db, `su:ip:${ipHash}`, 10, "sign-up attempts");
    if (limited) return limited;
    // Platform codes are 5 characters (unambiguous alphabet, see PWA
    // generator) and are case-insensitive for typing: try the code as
    // given and uppercased. Long group-invite tokens are hex and are
    // matched as given only (their uppercased hash will simply not
    // match, which is harmless).
    const hashes = [...new Set([await sha256Hex(code), await sha256Hex(code.toUpperCase())])];
    let platformInvite: { id: string; uses: number; max_uses: number } | null = null;
    const { data: pi } = await db.from("platform_invites").select("id,uses,max_uses,expires_at,revoked_at").in("code_hash", hashes).maybeSingle();
    if (pi && !pi.revoked_at && new Date(pi.expires_at) > new Date() && pi.uses < pi.max_uses) {
      platformInvite = pi;
    } else {
      const { data: gi } = await db.from("group_invites").select("id,uses,max_uses,expires_at").eq("token_hash", hashes[0]).maybeSingle();
      if (!gi || new Date(gi.expires_at) <= new Date() || gi.uses >= gi.max_uses) {
        return json({ error: "invalid_invite" }, 400);
      }
      // Group invite path: admission granted, invite NOT consumed here.
    }

    // Username availability, checked explicitly AFTER the invite
    // is validated, so a caller without a valid code cannot probe
    // which usernames exist. With real emails the synthetic-email
    // uniqueness no longer implies username uniqueness.
    const { data: taken } = await db.from("profiles").select("id").eq("display_name", rawUsername).limit(1);
    if (taken && taken.length > 0) return json({ error: "username_taken" }, 409);
    const email = realEmail ?? `${rawUsername}@muse-friends.test`;
    const { data: created, error: createError } = await db.auth.admin.createUser({
      email, password, email_confirm: true,
      user_metadata: { username: rawUsername },
    });
    if (createError || !created?.user) {
      const msg = String(createError?.message ?? "");
      if (msg.toLowerCase().includes("already") || msg.toLowerCase().includes("exists")) {
        // Either the username (checked above, but a race can still
        // slip through) or the real email is already in use. The
        // caller cannot tell which — and must not be able to probe
        // emails — so both map to username_taken.
        return json({ error: "username_taken" }, 409);
      }
      return json({ error: "signup_failed" }, 400);
    }
    const userId = created.user.id;
    // Consume a platform code only AFTER the user exists, guarded.
    if (platformInvite) {
      const { data: consumed } = await db.from("platform_invites")
        .update({ uses: platformInvite.uses + 1 })
        .eq("id", platformInvite.id)
        .eq("uses", platformInvite.uses)
        .select("id");
      if (!consumed || consumed.length === 0) {
        // Lost the race for a single-use code: roll the user back so
        // the code is not spent twice and no uninvited account stands.
        await db.auth.admin.deleteUser(userId);
        return json({ error: "invalid_invite" }, 400);
      }
    }
    await db.from("profiles").upsert({ id: userId, display_name: rawUsername }, { onConflict: "id" });
    return json({ user_id: userId, username: rawUsername }, 201);
  } catch (e) {
    if (e instanceof Error && e.message === "server_not_configured") return json({ error: "server_not_configured" }, 500);
    return json({ error: "internal_error" }, 500);
  }
});
