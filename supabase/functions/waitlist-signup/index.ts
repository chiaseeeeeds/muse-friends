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
// NOT DEPLOYED LIVE by the builder of this file — deploy only after
// review, together with migration 006_waitlist.sql, as part of the
// landing-page release.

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
