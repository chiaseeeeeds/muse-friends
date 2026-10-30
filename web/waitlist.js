// Muse Friends — beta waitlist form (landing page only).
// Anon/publishable key ONLY. NEVER put a service-role / secret key here.
// The two placeholders below are replaced at Netlify build time by
// scripts/inject-config.js — the same pattern as the app's app.js.
// If they are still placeholders, the waitlist is not configured yet
// and the form says so instead of pretending to submit.
const SUPABASE_URL = "$SUPABASE_URL";
const SUPABASE_ANON_KEY = "$SUPABASE_ANON_KEY";

const configured = SUPABASE_URL !== "$SUPABASE_URL" && SUPABASE_ANON_KEY !== "$SUPABASE_ANON_KEY";

function waitlistSetText(text) {
  const el = document.getElementById("waitlist-status");
  if (el) el.textContent = text;
}

document.addEventListener("DOMContentLoaded", () => {
  const form = document.getElementById("waitlist-form");
  if (!form) return;
  if (!configured) {
    const btn = document.getElementById("waitlist-submit");
    if (btn) btn.disabled = true;
    waitlistSetText("The beta waitlist is not open yet on this site. Please check back later.");
    return;
  }
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = document.getElementById("waitlist-submit");
    if (btn && btn.disabled) return;
    const email = (document.getElementById("waitlist-email").value || "").trim().toLowerCase();
    const name = (document.getElementById("waitlist-name").value || "").trim();
    const note = (document.getElementById("waitlist-note").value || "").trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      waitlistSetText("Please enter a valid email address.");
      return;
    }
    if (btn) btn.disabled = true;
    waitlistSetText("Joining the waitlist…");
    try {
      const res = await fetch(SUPABASE_URL + "/functions/v1/waitlist-signup", {
        method: "POST",
        headers: { "Content-Type": "application/json", "apikey": SUPABASE_ANON_KEY },
        body: JSON.stringify({ email, name: name || null, note: note || null }),
      });
      if (!res.ok) throw new Error("signup failed");
      waitlistSetText("You're on the waitlist. We'll be in touch when a beta place opens — no date is promised, and this is not an invite by itself.");
      form.reset();
    } catch (err) {
      waitlistSetText("Something went wrong joining the waitlist. Please try again later.");
      if (btn) btn.disabled = false;
    }
  });
});
