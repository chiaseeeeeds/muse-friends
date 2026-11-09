// Muse Friends V1 — Edge Function: waitlist-signup
// ---------------------------------------------------------------------------
// Purpose: the landing page's beta waitlist sign-up. verify_jwt FALSE —
// the caller is unauthenticated by definition.
// Behaviour:
//   - Validates email format, lowercases and trims it. Name (max 120
//     chars) and note (max 500 chars) are optional and trimmed.
//   - Inserts one row into public.waitlist with the service-role key.
//   - On a duplicate email (unique violation), returns the SAME
//     generic success as a new sign-up, so a caller cannot probe
//     whether an email is already listed.
//   - Returns ONLY {ok:true} on success. It never echoes the email,
//     name, or note back, and never returns other waitlist rows.
//   - On any other failure it returns a generic error, with no detail
//     that could leak waitlist contents.
// The service-role key is used ONLY from Deno.env, server-side; it is
// never returned, never logged, and never accepted from the caller.
// G14: 10 sign-ups per hour per IP (unauthenticated write flood).
// Live since the landing-page release (migration 006).

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

function cors(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "apikey, content-type",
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

serve(async (req) => {
  if (req.method === "OPTIONS") return json({});
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  try {
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") return json({ error: "invalid_input" }, 400);
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return json({ error: "invalid_email" }, 400);
    }
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 120) : null;
    const note = typeof body.note === "string" && body.note.trim() ? body.note.trim().slice(0, 500) : null;

    const url = Deno.env.get("SUPABASE_URL");
    const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!url || !key) return json({ error: "server_not_configured" }, 500);
    const db = createClient(url, key, { auth: { persistSession: false } });

    // G14: per-IP waitlist sign-ups, counted after email validation.
    const ipHash = await clientIpHash(req);
    const limited = await checkRateLimit(db, `wl:ip:${ipHash}`, 10, "waitlist sign-ups");
    if (limited) return limited;

    const { error } = await db.from("waitlist").insert({ email, name, note });
    if (error) {
      // Duplicate email: same generic success as a new sign-up.
      // Postgres unique-violation code 23505; PostgREST surfaces it
      // in the error code field.
      if (error.code === "23505") return json({ ok: true });
      return json({ error: "signup_failed" }, 500);
    }
    return json({ ok: true });
  } catch {
    return json({ error: "signup_failed" }, 500);
  }
});
