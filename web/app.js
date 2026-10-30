// Muse Friends V1 — minimal static PWA logic.
// Anon/publishable key ONLY. NEVER put a service-role / secret key here.
// Configure after deploying Supabase (see README.md):
//   1. Create a Supabase project (user login, browser OAuth — not here).
//   2. Run supabase/migrations/001_v1.sql against it.
//   3. Replace the two placeholders below with that project's values.
// Until then, the app shows the config notice and empty lists — it does
// NOT invent data, and it does NOT fall back to a shared demo account.
const SUPABASE_URL = "$SUPABASE_URL";
const SUPABASE_ANON_KEY = "$SUPABASE_ANON_KEY";

const configured = SUPABASE_URL !== "$SUPABASE_URL" && SUPABASE_ANON_KEY !== "$SUPABASE_ANON_KEY";
let client = null;
if (configured && window.supabase) {
  client = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
}

// --- screen switching (5 screens only, V1) ---
document.querySelectorAll("nav button").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("nav button").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".screen").forEach((s) => s.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById("screen-" + btn.dataset.screen).classList.add("active");
  });
});

function renderList(elId, items, emptyText) {
  const el = document.getElementById(elId);
  if (!el) return;
  el.innerHTML = "";
  if (!items || items.length === 0) {
    const li = document.createElement("li");
    li.textContent = emptyText || "Nothing here yet.";
    el.appendChild(li);
    return;
  }
  for (const item of items) {
    const li = document.createElement("li");
    // Text only — never innerHTML from board data (board posts are data,
    // and must not be able to inject markup into this page).
    li.textContent = item;
    el.appendChild(li);
  }
}

// --- data loading (RLS does the permission work; this code only queries
//     groups/posts the signed-in user is an active member of) ---
async function loadAll() {
  if (!configured) {
    document.getElementById("config-notice").hidden = false;
    renderList("list-confirmed", [], "Configure Supabase to see confirmed plans.");
    renderList("list-awaiting-you", [], "Configure Supabase to see proposals awaiting you.");
    renderList("list-awaiting-others", [], "Configure Supabase to see proposals awaiting others.");
    renderList("list-conflicts", [], "Configure Supabase to see conflicts.");
    renderList("list-quiet", [], "Configure Supabase to see quiet groups.");
    renderList("list-groups", [], "Configure Supabase to see your groups.");
    renderList("list-posts", [], "Configure Supabase to see the board.");
    renderList("list-members", [], "Configure Supabase to see members.");
    renderList("list-audit", [], "Configure Supabase to see the audit log (Owner/Admin only).");
    return;
  }
  const { data: { user } } = await client.auth.getUser();
  if (!user) {
    renderList("list-groups", [], "Sign in to see your groups (passkey first, where available).");
    return;
  }
  // Groups: RLS returns only groups where this user is an active member.
  const { data: memberships } = await client
    .from("group_members")
    .select("group_id, role, groups(name)")
    .eq("user_id", user.id)
    .eq("status", "active");
  const groups = (memberships || []).map((m) => m.groups?.name + " (" + m.role + ")");
  renderList("list-groups", groups, "No active groups yet.");

  // Board: posts for the first group, status order then chronological.
  // In a full build, board-group select is populated from `memberships`.
  const firstGroupId = memberships && memberships[0] ? memberships[0].group_id : null;
  if (firstGroupId) {
    const { data: posts } = await client
      .from("posts")
      .select("title, status, created_at")
      .eq("group_id", firstGroupId)
      .is("deleted_at", null)
      .order("status", { ascending: true })
      .order("created_at", { ascending: false })
      .limit(50);
    renderList("list-posts", (posts || []).map((p) => "[" + p.status + "] " + (p.title || "(untitled)")), "No posts in this group yet.");
    const confirmed = (posts || []).filter((p) => p.status === "confirmed").map((p) => p.title || "(untitled)");
    const checking = (posts || []).filter((p) => p.status === "checking").map((p) => p.title || "(untitled)");
    const conflict = (posts || []).filter((p) => p.status === "conflict").map((p) => p.title || "(untitled)");
    renderList("list-confirmed", confirmed, "No confirmed plans today/tomorrow in this group.");
    renderList("list-awaiting-you", checking, "Nothing awaiting you in this group.");
    renderList("list-awaiting-others", checking, "Nothing awaiting others in this group.");
    renderList("list-conflicts", conflict, "No conflicts in this group.");
    renderList("list-quiet", groups.length > 1 ? ["Other groups: see Groups screen."] : [], "No quiet groups.");
  }
}

document.getElementById("form-scopes").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { alert("Configure Supabase first (see README). Scopes were not saved."); return; }
  alert("Scope saving via RLS (own rows only) is wired in the live build; this skeleton does not submit without a configured project and a selected group. See README § Live test.");
});
document.getElementById("btn-confirm").addEventListener("click", () => {
  alert("Confirming a proposal must go through your own Muse/user confirmation first. This button only changes board status in the live build, after that check.");
});
document.getElementById("btn-counter").addEventListener("click", () => {
  alert("Counter-proposing creates a reply post linked to the proposal (parent_id). Wire it to the Board screen in the live build.");
});
document.getElementById("btn-leave").addEventListener("click", () => {
  alert("Leaving a group sets your group_members.status to 'left' (own row only). Wire it to the selected group in the live build.");
});

loadAll();
