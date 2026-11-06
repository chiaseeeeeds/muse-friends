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

// --- shared state ---
// selectedGroupId / selectedProposalId are the PWA's only selection
// state. Everything else is re-read from Supabase on loadAll(), so
// the board never drifts from what RLS actually permits.
let selectedGroupId = null;
let selectedProposalId = null;
// G3 fix round 2: true once the user has explicitly picked a group in
// this page session (group list, board selector, create, join). The
// restore in loadAllInner only overrides the in-memory group when this
// is false — otherwise a refresh after an explicit switch would snap
// the user back to the stored group. Reset on sign-out and on a fresh
// page load (module init), so a new session always restores from storage.
let groupChosenExplicitly = false;
let membershipsCache = [];
let postsCache = [];
let allGroupsPostsCache = [];
// Canonical author names for loaded posts, resolved once in loadAll
// so the board list and the transcript show the same who-said-what.
// A post without a resolved name shows as "someone", never a UUID.
let postAuthorNames = {};
let currentUserId = null;
let catchupFilter = "all";
let deleteGroupArmed = false;

// --- G3: realtime / refresh state ---
// Realtime is the live path; polling is the fallback and the safety
// net. loadSeq guards rendering: an older load that finishes late
// must never overwrite a newer load's screens (the mixed-data bug
// from the G1 browser test). loadAll() itself is coalesced — see the
// wrapper below loadAllInner.
let realtimeChannel = null;
let realtimeStatus = "off"; // off | live | polling
let pollingTimer = null;
let refreshTimer = null;
let loadSeq = 0;
let loadRunning = false;
let pendingRefresh = false;
let lastRefreshAt = null;
// G3 fix round: board reply/vote counts, computed in loadAllInner
// from the posts already loaded plus one votes query for the
// selected group's root posts.
let boardReplyCounts = {};
let boardVoteCounts = {};

// G3 fix round 2: the slot summary is loaded on demand, not on every
// refresh (see loadAllInner and refreshSlotSummary). proposalScreenActive
// tracks whether the Proposal screen is showing; slotSummaryForProposal
// records which proposal the summary was last loaded for, so switching
// screens does not re-load the same summary.
let proposalScreenActive = false;
let slotSummaryForProposal = null;

// G3 fix round: remember the last screen too, not just the group.
// A reload used to drop you back to Catchup even though the group
// survived. Stored per user, like the selected group.
// G3 fix round 3: the key is per user (one key per user id), not one
// shared key holding {user_id, screen}. The shared key was clobbered
// whenever a second account signed in on the same browser profile
// (the test tabs share one profile), so one user's screen overwrote
// the other's. The old shared key is still read once and migrated,
// so an existing stored screen is not lost.
const SELECTED_SCREEN_KEY = "muse-friends.selected-screen";
function selectedScreenKey(userId) { return SELECTED_SCREEN_KEY + ":" + userId; }
function rememberScreen(userId, screen) {
  try {
    if (!window.localStorage || !userId) return;
    window.localStorage.setItem(selectedScreenKey(userId), JSON.stringify({ screen }));
    // Drop the legacy shared key once this user has their own — it
    // must never again overwrite another user's screen.
    const legacy = window.localStorage.getItem(SELECTED_SCREEN_KEY);
    if (legacy) {
      try { const p = JSON.parse(legacy); if (p && p.user_id === userId) window.localStorage.removeItem(SELECTED_SCREEN_KEY); } catch (e) { /* leave it */ }
    }
  } catch (e) { /* screen just won't survive a reload */ }
}
function restoreScreen(userId) {
  try {
    if (!window.localStorage || !userId) return null;
    const raw = window.localStorage.getItem(selectedScreenKey(userId));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.screen === "string") return parsed.screen;
    }
    // Legacy shared key: adopt it once if it belongs to this user.
    const legacy = window.localStorage.getItem(SELECTED_SCREEN_KEY);
    if (!legacy) return null;
    const parsed = JSON.parse(legacy);
    if (parsed && parsed.user_id === userId && typeof parsed.screen === "string") {
      window.localStorage.setItem(selectedScreenKey(userId), JSON.stringify({ screen: parsed.screen }));
      window.localStorage.removeItem(SELECTED_SCREEN_KEY);
      return parsed.screen;
    }
    return null;
  } catch (e) { return null; }
}
// G3 fix round 2: the last signed-in user, so boot can restore the
// screen (and, through loadAllInner, the group) before the session is
// known. The screen is only a tab — which screen was open — and the
// group is only ever applied after the membership check in
// loadAllInner, so a different user signing in never inherits the
// previous user's group.
const LAST_USER_KEY = "muse-friends.last-user";
function rememberLastUser(userId) {
  try { if (window.localStorage) window.localStorage.setItem(LAST_USER_KEY, JSON.stringify({ user_id: userId })); } catch (e) { /* screen/group just won't restore */ }
}
function restoreLastUser() {
  try {
    if (!window.localStorage) return null;
    const raw = window.localStorage.getItem(LAST_USER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed.user_id === "string" ? parsed.user_id : null;
  } catch (e) { return null; }
}
// Apply the stored screen once per page session. Boot calls this
// synchronously from storage; the auth handlers and loadAllInner call
// it again once the user is known, in case boot could not (no last
// user stored yet). After it has run once, later loads must not snap
// the user back to the stored screen — they may have navigated away,
// and nav clicks already keep the stored screen current.
let screenRestored = false;
function applyStoredScreen(userId) {
  if (screenRestored || !userId) return false;
  const stored = restoreScreen(userId);
  if (stored && document.getElementById("screen-" + stored)) {
    showScreen(stored);
    screenRestored = true;
    return true;
  }
  return false;
}
function showScreen(name) {
  document.querySelectorAll("nav button").forEach((b) => b.classList.toggle("active", b.dataset.screen === name));
  document.querySelectorAll(".screen").forEach((sc) => sc.classList.toggle("active", sc.id === "screen-" + name));
  persistScreenSelection(name);
  // G3 fix round 2: the slot summary is only visible on the Proposal
  // screen, so only load it when that screen is shown (see
  // refreshSlotSummary). Loading it on every refresh cost two cold
  // Edge Function calls even when the user was only looking at the board.
  proposalScreenActive = (name === "proposal");
  if (proposalScreenActive) refreshSlotSummary();
}
// Load the slot summary for the currently selected proposal, but only
// while the Proposal screen is showing and only once per proposal.
// Called from showScreen and from loadAllInner; never from anywhere
// else, so a board refresh cannot pay for two Edge Function calls
// the user cannot even see.
async function refreshSlotSummary() {
  if (!proposalScreenActive || !selectedProposalId) return;
  if (slotSummaryForProposal === selectedProposalId) return;
  const proposal = postsCache.find((p) => p.id === selectedProposalId) || null;
  if (!proposal) return;
  slotSummaryForProposal = selectedProposalId;
  await loadSlotSummary(proposal, loadSeq);
}

// G3 fix round: one helper for in-flight feedback on every board
// write button. The Create button used to look dead for 10-40s
// while the proxy call ran, so a second tap created a duplicate
// proposal. A busy button is disabled and says what it is doing;
// it is always restored, even on error.
async function withBusy(btn, busyText, fn) {
  if (!btn) return fn();
  if (btn.disabled) return undefined;
  const original = btn.textContent;
  btn.disabled = true;
  btn.textContent = busyText;
  try { return await fn(); }
  finally { btn.disabled = false; btn.textContent = original; }
}
// G3 fix round: clear the board at once when the group changes,
// instead of leaving the old group's posts on screen until the
// next refresh (they stayed for 60-90s). Bumping loadSeq also
// aborts any in-flight load's renders.
function clearBoardForGroupSwitch() {
  loadSeq++;
  postsCache = [];
  boardReplyCounts = {};
  boardVoteCounts = {};
  renderList("list-posts", [], "Loading board…");
  // G3 fix round 2: the "Showing N of N posts" count line is set by
  // renderBoardPosts, not by renderList, so it used to keep showing
  // the old group's count while the board said "Loading board…".
  setText("board-filter-status", "Loading board…");
  const transcriptEl = document.getElementById("board-transcript");
  if (transcriptEl) transcriptEl.textContent = "Loading…";
  const detailEl = document.getElementById("proposal-detail");
  if (detailEl) detailEl.textContent = "Loading proposal…";
  clearProposalPanels();
  setBoardChecking();
}
// G3 fix round: clear every per-proposal panel, including the slot
// summary and the "Voted: …" line. Switching proposals used to
// clear the title but leave the old slot summary and vote line
// showing as if they belonged to the new proposal.
function clearProposalPanels() {
  renderList("list-replies", [], "Loading replies…");
  renderList("list-votes", [], "Loading votes…");
  renderList("list-slot-summary", [], "No slots to show.");
  setText("proposal-slot-status", "Loading slot summary…");
  setText("proposal-conflict-status", "");
  setText("proposal-status", "");
  // G3 fix round 2: the panels are cleared, so the slot summary must
  // load again for the new proposal when its screen opens.
  slotSummaryForProposal = null;
}
// G3 fix round: keep the last-updated line visible while a refresh
// runs, with a "checking…" state, instead of hiding it. The old
// Refresh handler replaced the line with a bare "Checking…" and
// a slow load left it looking blank.
function setBoardChecking() {
  const el = document.getElementById("board-updated-at");
  if (!el) return;
  el.textContent = lastRefreshAt
    ? ("Checking for changes… (last updated " + lastRefreshAt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) + ")")
    : "Checking for changes…";
}

// Selected group, remembered across reloads (per user). G1 finding:
// a reload silently reset the group to the first membership (gf & me),
// which risks posting to the real group while looking at testgroup.
// G3 fix round 3: the key is per user (one key per user id), not one
// shared key holding {user_id, group_id}. The shared key was clobbered
// whenever a second account signed in on the same browser profile
// (the test tabs share one profile), so one user's selection overwrote
// the other's and the next reload reverted to the first group. The old
// shared key is still read once and migrated, so an existing stored
// selection is not lost.
const SELECTED_GROUP_KEY = "muse-friends.selected-group";
function selectedGroupKey(userId) { return SELECTED_GROUP_KEY + ":" + userId; }
function rememberSelectedGroup(userId, groupId) {
  try {
    if (!window.localStorage || !userId) return;
    window.localStorage.setItem(selectedGroupKey(userId), JSON.stringify({ group_id: groupId }));
    const legacy = window.localStorage.getItem(SELECTED_GROUP_KEY);
    if (legacy) {
      try { const p = JSON.parse(legacy); if (p && p.user_id === userId) window.localStorage.removeItem(SELECTED_GROUP_KEY); } catch (e) { /* leave it */ }
    }
  } catch (e) { /* selection just won't survive a reload */ }
}
function restoreSelectedGroup(userId) {
  try {
    if (!window.localStorage || !userId) return null;
    const raw = window.localStorage.getItem(selectedGroupKey(userId));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.group_id === "string") return parsed.group_id;
    }
    // Legacy shared key: adopt it once if it belongs to this user.
    const legacy = window.localStorage.getItem(SELECTED_GROUP_KEY);
    if (!legacy) return null;
    const parsed = JSON.parse(legacy);
    if (parsed && parsed.user_id === userId && typeof parsed.group_id === "string") {
      window.localStorage.setItem(selectedGroupKey(userId), JSON.stringify({ group_id: parsed.group_id }));
      window.localStorage.removeItem(SELECTED_GROUP_KEY);
      return parsed.group_id;
    }
    return null;
  } catch (e) { return null; }
}
// Forget a stored group selection (leave/delete group): only clears
// the key when it holds that group, so another user's selection —
// or this user's selection of a different group — is never touched.
function forgetSelectedGroup(userId, groupId) {
  try {
    if (!window.localStorage || !userId) return;
    const raw = window.localStorage.getItem(selectedGroupKey(userId));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.group_id === groupId) window.localStorage.removeItem(selectedGroupKey(userId));
    }
    const legacy = window.localStorage.getItem(SELECTED_GROUP_KEY);
    if (legacy) {
      const parsed = JSON.parse(legacy);
      if (parsed && parsed.user_id === userId && parsed.group_id === groupId) window.localStorage.removeItem(SELECTED_GROUP_KEY);
    }
  } catch (e) { /* selection just won't be forgotten */ }
}
// G3 fix round 3: persist a selection even when the user id is not
// known yet at click time. The old handlers silently skipped the
// write when currentUserId was null (a click landing before the first
// load finished, or after a signed-out load nulled it), so the board
// showed the new group while storage still held the old one — and the
// next reload silently reverted. The cached session user is a second
// source for the id; if neither is known yet, the pick is queued and
// flushed by the next load once the user is known.
let pendingGroupSelection = null;
let pendingScreenSelection = null;
function resolvePersistUserId() {
  // Called only after the module has loaded, so cachedSessionUser
  // (declared below) is already initialised by then.
  if (currentUserId) return currentUserId;
  if (cachedSessionUser && cachedSessionUser.id) return cachedSessionUser.id;
  return null;
}
function persistGroupSelection(groupId) {
  const uid = resolvePersistUserId();
  if (uid) { rememberSelectedGroup(uid, groupId); pendingGroupSelection = null; }
  else pendingGroupSelection = groupId;
}
function persistScreenSelection(screen) {
  const uid = resolvePersistUserId();
  if (uid) { rememberScreen(uid, screen); pendingScreenSelection = null; }
  else pendingScreenSelection = screen;
}

// --- screen switching (Setup + Friends + board screens, V1) ---
document.querySelectorAll("nav button").forEach((btn) => {
  btn.addEventListener("click", () => showScreen(btn.dataset.screen));
});

function setText(elId, text) {
  const el = document.getElementById(elId);
  if (el) el.textContent = text;
}

// Text only — board data is inserted as text nodes, never as markup,
// and must not be able to inject markup into this page.
function renderList(elId, items, emptyText) {
  const el = document.getElementById(elId);
  if (!el) return;
  el.replaceChildren();
  if (!items || items.length === 0) {
    const li = document.createElement("li");
    li.textContent = emptyText || "Nothing here yet.";
    el.appendChild(li);
    return;
  }
  for (const item of items) {
    const li = document.createElement("li");
    li.textContent = item;
    el.appendChild(li);
  }
}

// Like renderList, but each item is a button (text only) that selects
// something when tapped. Used for groups and board posts.
function renderClickableList(elId, items, emptyText) {
  const el = document.getElementById(elId);
  if (!el) return;
  el.replaceChildren();
  if (!items || items.length === 0) {
    const li = document.createElement("li");
    li.textContent = emptyText || "Nothing here yet.";
    el.appendChild(li);
    return;
  }
  for (const item of items) {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = item.label;
    btn.addEventListener("click", item.onClick);
    li.appendChild(btn);
    el.appendChild(li);
  }
}

function localDateString(d) {
  const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, "0"), day = String(d.getDate()).padStart(2, "0");
  return y + "-" + m + "-" + day;
}
function formatDeadline(iso) {
  try { return new Date(iso).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }); } catch (e) { return iso; }
}
function formatSlotTime(iso) {
  try { return new Date(iso).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" }); } catch (e) { return iso; }
}

// Board filters (feature 5): client-side only, over posts already
// loaded for the selected group. No new API call, no new endpoint.
function renderBoardPosts() {
  const search = (document.getElementById("board-search") ? document.getElementById("board-search").value.trim().toLowerCase() : "");
  const statusFilter = document.getElementById("board-status-filter") ? document.getElementById("board-status-filter").value : "all";
  const tag = (document.getElementById("board-tag-filter") ? document.getElementById("board-tag-filter").value.trim().toLowerCase() : "");
  const rootPosts = postsCache.filter((p) => !p.parent_id);
  const filtered = rootPosts.filter((p) => {
    if (statusFilter !== "all" && p.status !== statusFilter) return false;
    const hay = ((p.title || "") + " " + (p.body || "")).toLowerCase();
    if (search && !hay.includes(search)) return false;
    if (tag && !hay.includes("@" + tag)) return false;
    return true;
  });
  renderClickableList("list-posts", filtered.map((p) => {
    const who = postAuthorNames[p.author_id] || "someone";
    const when = p.created_at ? new Date(p.created_at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
    // Chat is not a proposal: show who said what, never "[proposed] (untitled)".
    // G3 fix round: the board list used to show no replies and no
    // vote counts at all — they were only visible in Proposal
    // detail. Counts come from boardReplyCounts / boardVoteCounts,
    // computed in loadAllInner from the loaded posts plus one
    // votes query, so they update live with the list.
    const replyCount = boardReplyCounts[p.id] || 0;
    const vc = boardVoteCounts[p.id] || { yes: 0, maybe: 0, no: 0 };
    const countsText = p.type === "proposal"
      ? " · " + replyCount + (replyCount === 1 ? " reply" : " replies") + " · votes yes " + vc.yes + " / maybe " + vc.maybe + " / no " + vc.no
      : "";
    const label = p.type === "chat"
      ? "chat — " + who + ": " + (p.body || "") + (when ? " (" + when + ")" : "")
      : "[" + p.status + "] " + (p.title || "(untitled)") + " — " + who + (when ? " (" + when + ")" : "") + countsText;
    return {
      label,
      onClick: async () => {
        selectedProposalId = p.id;
        // G3: clear the old proposal's detail first, so a slow load
        // never shows the previous proposal's title with the new
        // proposal's slot summary or votes (the mixed-data bug).
        // G3 fix round: clear the slot summary and the "Voted: …"
        // line too — they used to survive the switch and look like
        // they belonged to the new proposal.
        const detailEl = document.getElementById("proposal-detail");
        if (detailEl) detailEl.textContent = "Loading proposal…";
        clearProposalPanels();
        await loadAll();
      },
    };
  }), "No posts in this group yet.");
  setText("board-filter-status", "Showing " + filtered.length + " of " + rootPosts.length + " posts in this group." + (search || statusFilter !== "all" || tag ? " Filters run over already-loaded posts only." : " Search, status, and tag filters run only over posts already loaded for the selected group — no new request is made."));
}

// All-groups catchup (feature 2): one combined list across every
// active group the user is in. Left/blocked groups are never in
// membershipsCache (status filter) and deleted groups are filtered
// out there too, so they never appear here. The per-group view is
// kept as the catchup scope filter — it is not removed.
function renderCatchup() {
  const groupsToShow = catchupFilter === "all"
    ? allGroupsPostsCache
    : allGroupsPostsCache.filter((g) => g.group_id === catchupFilter);
  const today = new Date(), tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const todayStr = localDateString(today), tomorrowStr = localDateString(tomorrow);
  const confirmed = [], awaitingYou = [], awaitingOthers = [], conflicts = [];
  const quietNames = [];
  for (const g of groupsToShow) {
    const roots = (g.posts || []).filter((p) => !p.parent_id);
    if (roots.length === 0) { quietNames.push(g.group_name); continue; }
    const prefix = catchupFilter === "all" ? ("[" + g.group_name + "] ") : "";
    for (const p of roots) {
      const title = prefix + (p.title || "(untitled)");
      const deadline = p.data && p.data.deadline_at ? (" — Needs reply by " + formatDeadline(p.data.deadline_at)) : "";
      if (p.status === "confirmed") {
        const startDate = p.data && p.data.starts_at ? localDateString(new Date(p.data.starts_at)) : null;
        if (startDate === todayStr || startDate === tomorrowStr || !startDate) confirmed.push(title + (startDate ? "" : " (date not recorded)"));
      } else if (p.status === "conflict") {
        conflicts.push(title + deadline);
      } else if (p.status === "proposed" || p.status === "checking") {
        if (p.author_id === currentUserId) awaitingOthers.push(title + deadline);
        else awaitingYou.push(title + deadline);
        if (p.data && p.data.deadline_at) conflicts.push(title + deadline);
      }
    }
  }
  renderList("list-confirmed", confirmed, "No confirmed plans today/tomorrow.");
  renderList("list-awaiting-you", awaitingYou, "Nothing awaiting you.");
  renderList("list-awaiting-others", awaitingOthers, "Nothing awaiting others.");
  renderList("list-conflicts", conflicts, "No conflicts or deadlines.");
  renderList("list-quiet", quietNames.length > 0 ? ["Quiet groups: " + quietNames.join(", ")] : [], "No quiet groups.");
  setText("catchup-filter-status", catchupFilter === "all" ? "Showing all groups. Pick one group above to filter to that group only." : "Showing one group only. Pick All groups above to see everything again.");
}

// Scopes explainer (feature 6c): plain language, from the SAVED
// scopes row loaded for the selected group — never hardcoded, and
// never claiming a toggled-but-unsaved change is live.
function updateScopesExplainer(scope) {
  if (!scope) {
    setText("scopes-explainer", "This group can see: free/busy only (no scopes row yet, so defaults apply). This group cannot see: event titles, location, photos. Quiet hours: none set.");
    return;
  }
  const can = [], cannot = [];
  if (scope.share_free_busy) can.push("free/busy"); else cannot.push("free/busy");
  if (scope.share_event_titles) can.push("event titles"); else cannot.push("event titles");
  if (scope.share_location) can.push("location"); else cannot.push("location");
  if (scope.share_photos) can.push("photos"); else cannot.push("photos");
  const quiet = (scope.quiet_hours_start && scope.quiet_hours_end) ? (scope.quiet_hours_start + " to " + scope.quiet_hours_end) : "none set";
  setText("scopes-explainer", "This group can see: " + (can.length ? can.join(", ") : "nothing") + ". This group cannot see: " + (cannot.length ? cannot.join(", ") : "nothing") + ". Quiet hours: " + quiet + ".");
}

// Slot summary (feature 1): counts only, via the signed-in user's
// JWT to the existing aggregated-availability and conflict-check
// functions. NEVER renders who is busy or why: conflicts[] from
// conflict-check (user ids) are deliberately ignored, and only
// outstanding (not-yet-answered) names are shown.
async function loadSlotSummary(proposal, seq) {
  // G3: seq is the loadAll() sequence that asked for this summary.
  // If a newer load has started since, this summary is stale and
  // must not render — it would overwrite the newer load's numbers.
  const stale = () => seq !== undefined && seq !== loadSeq;
  const statusEl = document.getElementById("proposal-slot-status");
  if (stale()) return;
  if (!proposal || !proposal.data || !proposal.data.starts_at || !proposal.data.ends_at) {
    if (statusEl) statusEl.textContent = "Select a proposal with a start and end time to see its slot summary.";
    renderList("list-slot-summary", [], "No slots to show.");
    setText("proposal-conflict-status", "");
    return;
  }
  if (statusEl) statusEl.textContent = "Loading slot summary…";
  // G3 fix round: the two summary calls used to run one after the
  // other; they are independent, so run them together — a refresh
  // was spending seconds here for no reason.
  const [agg, cc] = await Promise.all([
    callFunction("aggregated-availability", { group_id: selectedGroupId, start_at: proposal.data.starts_at, end_at: proposal.data.ends_at, slot_minutes: 60 }),
    callFunction("conflict-check", { post_id: proposal.id }),
  ]);
  if (stale()) return;
  if ((agg.error && !agg.data) || (cc.error && !cc.data)) {
    if (statusEl) statusEl.textContent = "Slot summary is not available right now. This can happen if you opted out of free/busy sharing, if the summary functions are not available, or if you are not an active member of this group — it does not mean the proposal is broken.";
    renderList("list-slot-summary", [], "No slots to show.");
    setText("proposal-conflict-status", "");
    return;
  }
  const slots = (agg.data && agg.data.slots) || [];
  const total = (agg.data && agg.data.total_count !== undefined) ? agg.data.total_count : ((cc.data && cc.data.total_count) || 0);
  renderList("list-slot-summary", slots.map((s) => formatSlotTime(s.start_at) + " – " + formatSlotTime(s.end_at) + ": " + s.free_count + " of " + total + " sharers free"), "No slots in this window.");
  if (statusEl) statusEl.textContent = "Hourly slots for this proposal window, counts only. Members who turned off free/busy sharing are not counted.";
  if (cc.data) {
    const st = cc.data.status || "checking";
    const freeCount = cc.data.free_count || 0;
    let outstandingText = "";
    const outstandingIds = cc.data.outstanding || [];
    if (outstandingIds.length > 0) {
      let names = {};
      try {
        const { data: profs } = await client.from("profiles").select("id, display_name").in("id", outstandingIds);
        for (const pr of (profs || [])) names[pr.id] = pr.display_name;
      } catch (e) { /* names stay as ids fallback below */ }
      outstandingText = " Outstanding (not yet answered): " + outstandingIds.map((id) => names[id] || "someone").join(", ") + ".";
    }
    // G3 fix round: this render happens after another await, so
    // re-check staleness here too — a quick proposal switch used
    // to let the old proposal's slot text land on the new one.
    if (stale()) return;
    if (st === "confirmed") setText("proposal-conflict-status", "Conflict status: confirmed — all sharers are free for the whole window (" + freeCount + " of " + total + ").");
    else if (st === "conflict") setText("proposal-conflict-status", "Conflict status: conflict — the window does not work for everyone (" + freeCount + " of " + total + " sharers free). Busy names are never shown here." + outstandingText);
    else setText("proposal-conflict-status", "Conflict status: checking — " + freeCount + " of " + total + " sharers free so far, and the window is not fully covered yet." + outstandingText);
  } else {
    setText("proposal-conflict-status", "");
  }
}

// G3 fix round 2: the signed-in user, cached for the page session.
// getUser() is a network call to Auth, and the old code called it on
// every boot (three times), on every load, and on every board write —
// most of why a refresh took seconds. The session already carries the
// user: getSession() reads it locally (refreshing the token if it
// expired), and the token is still validated server-side on every
// query, so RLS is unchanged. Cleared on sign-out.
let cachedSessionUser = null;
function clearCachedUser() { cachedSessionUser = null; }
async function currentUser() {
  if (!configured || !client) return null;
  if (cachedSessionUser) return cachedSessionUser;
  try {
    const { data: { session } } = await client.auth.getSession();
    if (session && session.user) { cachedSessionUser = session.user; return session.user; }
  } catch (e) { /* fall through to getUser */ }
  const { data: { user } } = await client.auth.getUser();
  if (user) cachedSessionUser = user;
  return user || null;
}

// Edge Function call with the signed-in user's session token.
// The gateway (verify_jwt) and the function itself both validate it.
async function callFunction(slug, body) {
  const { data: { session } } = await client.auth.getSession();
  if (!session) return { data: null, error: { message: "Not signed in." } };
  const res = await fetch(SUPABASE_URL + "/functions/v1/" + slug, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "apikey": SUPABASE_ANON_KEY,
      "Authorization": "Bearer " + session.access_token,
    },
    body: JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  if (!res.ok) return { data, error: { message: (data && data.error) || ("Function " + slug + " failed (" + res.status + ").") } };
  return { data, error: null };
}

// --- G1: PWA board writes go through board-proxy (2026-11-06) ---
// Before G1 the PWA wrote posts/votes/availability direct to
// PostgREST, bypassing every server guard: a proposal needed no
// slot, confirm ran no conflict-check, and a rejected proposal
// could be confirmed. Board-proxy enforces all of that — but it
// authenticates with a board token, NOT a Supabase session JWT, so
// the PWA cannot call it with the signed-in session.
// The PWA therefore creates ONE dedicated board token for itself,
// named "PWA — this browser", the first time a board write is
// attempted, and keeps that token's plaintext only in this
// browser's localStorage (in-memory fallback if storage is
// unavailable). The token is all-groups (group_id null) because
// the PWA switches groups, and it is listed in Settings like any
// other token: revoking it there only breaks PWA board writes
// until a new token is created on the next write — it never
// touches the user's Muse token(s). The plaintext is never shown
// in the UI and is never sent anywhere except board-proxy.
// Residual risk, stated plainly: a token in localStorage has the
// same exposure as the Supabase session token supabase-js already
// keeps there. If it were stolen it would give the same board-write
// access the signed-in user already has in the PWA, and nothing
// else — board-proxy has no endpoints for invites, scopes, or
// token management, and it re-checks membership, role, and sharing
// scopes on every call. The one exception is member management
// (G5): role-change, member-remove, and member-readd exist, but
// they are Owner-only, all-groups-token only, and every call
// writes an audit row — a stolen token still cannot do anything
// the signed-in Owner could not already do in Settings.
const PWA_BOARD_TOKEN_KEY = "muse-friends.pwa-board-token";
const PWA_BOARD_TOKEN_NAME = "PWA — this browser";
let pwaBoardTokenMemory = null;

function pwaBoardTokenGet(userId) {
  // The stored token is bound to the signed-in user: if a different
  // user signs in on this browser, the old token must not be reused
  // — board-proxy would authenticate as the previous user.
  if (pwaBoardTokenMemory && pwaBoardTokenMemory.userId === userId) return pwaBoardTokenMemory.token;
  try {
    if (!window.localStorage) return null;
    const raw = window.localStorage.getItem(PWA_BOARD_TOKEN_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.user_id === userId && typeof parsed.token === "string") {
      pwaBoardTokenMemory = { userId, token: parsed.token };
      return parsed.token;
    }
    return null; // belongs to another user, or a legacy bare token: do not reuse
  } catch (e) { return null; }
}
function pwaBoardTokenSet(userId, token) {
  pwaBoardTokenMemory = { userId, token };
  try { if (window.localStorage) window.localStorage.setItem(PWA_BOARD_TOKEN_KEY, JSON.stringify({ user_id: userId, token })); } catch (e) { /* in-memory only */ }
}
function pwaBoardTokenClear() {
  pwaBoardTokenMemory = null;
  try { if (window.localStorage) window.localStorage.removeItem(PWA_BOARD_TOKEN_KEY); } catch (e) { /* already gone */ }
}

// Create (once) and return this browser's PWA board token, or null
// if the token row cannot be created. The plaintext is generated
// here and stored locally first — the server only ever sees its
// SHA-256 hash, exactly like the Muse tokens created in Settings.
async function getPwaBoardToken(user) {
  const existing = pwaBoardTokenGet(user.id);
  if (existing) return existing;
  const token = randomBoardTokenHex();
  const tokenHash = await sha256Hex(token);
  const { error } = await client.from("board_tokens").insert({
    user_id: user.id, token_hash: tokenHash, name: PWA_BOARD_TOKEN_NAME,
    group_id: null,
  });
  if (error) return null;
  pwaBoardTokenSet(user.id, token);
  return token;
}

// One board-proxy call with this browser's PWA board token.
// Returns { data, error, status } where error is { message, code }
// or null. On a 401 the stored token may have been revoked, so it
// is cleared and the call is retried exactly once with a fresh token.
async function callBoardProxy(body) {
  const user = await currentUser();
  if (!user) return { data: null, error: { message: "Not signed in.", code: "unauthenticated" }, status: 401 };
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getPwaBoardToken(user);
    if (!token) return { data: null, error: { message: "Could not set up the board connection for this browser. Try signing out and back in.", code: "token_failed" }, status: 500 };
    let res = null, data = null;
    try {
      res = await fetch(SUPABASE_URL + "/functions/v1/board-proxy", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "apikey": SUPABASE_ANON_KEY,
          "Authorization": "Bearer " + token,
        },
        body: JSON.stringify(body),
      });
      try { data = await res.json(); } catch (e) { data = null; }
    } catch (e) {
      return { data: null, error: { message: "Board connection failed — check your network and try again.", code: "network" }, status: 0 };
    }
    if (res.status === 401 && attempt === 0) { pwaBoardTokenClear(); continue; }
    if (!res.ok) return { data, error: { message: proxyErrorText(data, res.status), code: (data && data.error) || "proxy_failed" }, status: res.status };
    return { data, error: null, status: res.status };
  }
  return { data: null, error: { message: "Board connection failed — sign in again and try once more.", code: "unauthenticated" }, status: 401 };
}

// Plain-language text for a board-proxy error, for inline status
// (never alert()). The proxy's error code is the source of truth;
// the detail, if any, is appended in parentheses.
function proxyErrorText(data, status) {
  const code = data && data.error ? String(data.error) : "";
  const detail = data && data.detail ? " (" + data.detail + ")" : "";
  if (code === "invalid_window") return "A start and end time are required, with the end after the start." + detail;
  if (code === "rejected") return "This proposal was rejected — it cannot be voted on or confirmed.";
  if (code === "conflict") return "This proposal conflicts — someone is busy for that window, so it cannot be confirmed.";
  if (code === "checking") return "Not everyone has answered yet — the proposal is still checking, so it cannot be confirmed.";
  if (code === "forbidden") return "Not allowed here — you may not be an active member of this group, or free/busy sharing is off.";
  if (code === "unauthenticated") return "Board connection failed — sign in again and try once more.";
  if (code === "not_found") return "That proposal or group was not found.";
  if (code === "already_confirmed") return "This proposal is already confirmed.";
  if (code === "not_a_proposal") return "Only a proposal can be rejected.";
  if (code === "invalid_role") return "That role cannot be assigned here — ownership cannot be transferred from this screen.";
  if (code === "invalid_target") return "That member cannot be changed or removed this way." + detail;
  if (code === "not_applicable") return "That member is not active in this group." + detail;
  if (code === "invalid_user_id") return "That member was not found.";
  if (code === "handle_taken") return "That handle is already taken — pick another one.";
  if (code === "invalid_name") return "Group name must be 1 to 80 characters.";
  if (code) return "Board error (" + code + ")" + detail + ".";
  return "Board request failed (" + status + ").";
}

// Plain-language line for one audit_log row (G5): who did what to
// whom, instead of the raw action code. Falls back to the code
// itself for actions this version does not know.
function auditLine(a, displayNames) {
  const actor = (displayNames && displayNames[a.actor_id]) || a.actor_id || "someone";
  const target = a.target_id ? ((displayNames && displayNames[a.target_id]) || a.target_id) : null;
  const d = a.details || {};
  if (a.action === "group_created") return actor + " created the group";
  if (a.action === "member_added") return actor + " added " + target + " to the group" + (d.readded ? " (added back)" : "");
  if (a.action === "member_removed") return actor + " removed " + target + " from the group" + (d.role ? " (was " + d.role + ")" : "");
  if (a.action === "role_changed") return actor + " changed " + target + "’s role from " + (d.from_role || "?") + " to " + (d.to_role || "?");
  if (a.action === "group_renamed") return actor + " renamed the group" + (d.name ? " to “" + d.name + "”" : "");
  if (a.action === "group_deleted") return actor + " deleted the group";
  return actor + ": " + a.action + (target ? " (" + target + ")" : "");
}

async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function randomTokenHex() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function selectedMembership() {
  return membershipsCache.find((m) => m.group_id === selectedGroupId) || null;
}

function selectedGroupName() {
  const m = selectedMembership();
  return m && m.groups ? m.groups.name : null;
}

// --- data loading (RLS does the permission work; this code only queries
//     groups/posts the signed-in user is an active member of) ---
// G3: loadAllInner is the real loader; loadAll() below is a wrapper
// that coalesces concurrent refreshes. Every load takes a sequence
// number (mySeq); any render step whose seq is no longer current
// aborts, so an older load finishing late cannot overwrite a newer
// load's screens.
async function loadAllInner() {
  const mySeq = ++loadSeq;
  const seqStale = () => mySeq !== loadSeq;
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
    renderList("list-replies", [], "Configure Supabase to see replies.");
    renderList("list-votes", [], "Configure Supabase to see votes.");
    return;
  }
  const user = await currentUser();
  if (!user) {
    // G3: genuinely signed out — stop the live listener and polling
    // too, so a signed-out tab never keeps refreshing.
    teardownRealtime();
    clearCachedUser();
    groupChosenExplicitly = false;
    // G3 fix round 3: a selection queued before the user id was known
    // belongs to the signed-out session — never flush it into the next
    // user's session.
    pendingGroupSelection = null;
    pendingScreenSelection = null;
    membershipsCache = [];
    postsCache = [];
    allGroupsPostsCache = [];
    currentUserId = null;
    selectedGroupId = null;
    selectedProposalId = null;
    renderList("list-groups", [], "Sign in to see your groups (passkey first, where available).");
    renderList("list-posts", [], "Sign in to see the board.");
    renderList("list-members", [], "Sign in to see members.");
    renderList("list-audit", [], "Sign in to see the audit log.");
    renderList("list-replies", [], "Sign in to see replies.");
    renderList("list-votes", [], "Sign in to see votes.");
    setText("selected-group-text", "No group selected yet.");
    setText("proposal-detail", "Select a proposal from the Board screen.");
    return;
  }

  // Groups: RLS returns only groups where this user is an active member.
  // Deleted groups are filtered out here too: a soft-deleted group
  // must disappear from everyone's list, even though the membership
  // row itself is still there.
  const { data: memberships } = await client
    .from("group_members")
    .select("group_id, role, status, groups(name, handle, deleted_at)")
    .eq("user_id", user.id)
    .eq("status", "active");
  membershipsCache = (memberships || []).filter((m) => !m.groups || !m.groups.deleted_at);
  currentUserId = user.id;
  // G3 fix round 2: the user is known now, so the stored screen can
  // be applied if boot could not (no last user stored yet), and the
  // last user is recorded for the next boot's synchronous restore.
  rememberLastUser(user.id);
  // G3 fix round 3: flush any selection picked before the user id was
  // known (a click landing before the first load finished used to be
  // silently dropped). The normal restore below then reads it.
  if (pendingScreenSelection) { rememberScreen(user.id, pendingScreenSelection); pendingScreenSelection = null; }
  if (pendingGroupSelection) { rememberSelectedGroup(user.id, pendingGroupSelection); pendingGroupSelection = null; }
  applyStoredScreen(user.id);
  // G3 fix round 2: the stored group wins, unless the user picked a
  // different group in this page session (group switches remember
  // immediately, so storage already agrees with them). A first-group
  // fallback is in-memory only and is NEVER written back to storage —
  // writing it used to destroy the stored selection after one bad
  // load, so every later restore came back as the first group (gf &
  // me for a multi-group user, while a single-group user never
  // noticed because their first group was the only group).
  // G3 fix round 3: a stored group that is not in this load's
  // memberships is IGNORED, not deleted. Deleting it on one miss
  // meant a single transient memberships glitch permanently destroyed
  // the stored selection; a genuinely left or deleted group is simply
  // skipped on every load and overwritten by the next explicit pick.
  const storedGroup = restoreSelectedGroup(user.id);
  // G3 fix round 3: remember which group this load started with, so
  // the re-persist below never writes a fallback. If the memberships
  // in this load transiently miss the picked group, the group is
  // nulled and the fallback picks the first group — persisting that
  // would turn one glitch into a permanent flip.
  const preResolveGroupId = selectedGroupId;
  if (!groupChosenExplicitly && storedGroup && membershipsCache.find((m) => m.group_id === storedGroup)) {
    if (selectedGroupId !== storedGroup) {
      selectedGroupId = storedGroup;
      selectedProposalId = null;
    }
  } else {
    if (selectedGroupId && !membershipsCache.find((m) => m.group_id === selectedGroupId)) {
      selectedGroupId = null;
      selectedProposalId = null;
    }
    if (!selectedGroupId && membershipsCache.length > 0) {
      selectedGroupId = membershipsCache[0].group_id; // in-memory fallback only — not remembered
    }
  }
  // G3 fix round 3: storage must track what the board is actually
  // showing. An explicit pick that happened before the user id was
  // known (or in another tab sharing this profile) used to leave
  // storage behind, so the next reload silently reverted to the first
  // group. Re-persist the resolved group whenever it is the same
  // group this load started with from an explicit pick — never a
  // first-group fallback, which is only a default for a load with no
  // stored selection (see preResolveGroupId above).
  if (groupChosenExplicitly && selectedGroupId && selectedGroupId === preResolveGroupId && membershipsCache.find((m) => m.group_id === selectedGroupId)) {
    rememberSelectedGroup(user.id, selectedGroupId);
  }
  renderClickableList("list-groups", membershipsCache.map((m) => ({
    label: (m.groups ? m.groups.name : "(unnamed group)") + " (" + m.role + ")" + (m.groups && m.groups.handle ? " — " + m.groups.handle : ""),
    onClick: async () => {
      selectedGroupId = m.group_id;
      selectedProposalId = null;
      // G3 fix round 2: an explicit pick is remembered immediately,
      // so a refresh later cannot snap back to a different group.
      // G3 fix round 3: persistGroupSelection also covers a pick made
      // before the user id was known (queued, flushed on next load).
      groupChosenExplicitly = true;
      persistGroupSelection(m.group_id);
      // G3 fix round: clear the old group's board at once — the
      // previous group's posts used to stay on screen for 60-90s
      // while the new load crawled.
      clearBoardForGroupSwitch();
      await loadAll();
    },
  })), "No active groups yet.");
  setText("selected-group-text", selectedGroupName() ? ("Selected group: " + selectedGroupName()) : "No group selected yet.");

  // Board group select, populated from the same memberships.
  const select = document.getElementById("board-group");
  if (select) {
    select.replaceChildren();
    for (const m of membershipsCache) {
      const opt = document.createElement("option");
      opt.value = m.group_id;
      opt.textContent = m.groups ? m.groups.name : "(unnamed group)";
      select.appendChild(opt);
    }
    if (selectedGroupId) select.value = selectedGroupId;
  }

  // Catchup scope filter: All groups (default) or one group.
  // Kept as a filter, not a replacement for the selected group.
  {
    const filterSelect = document.getElementById("catchup-group-filter");
    if (filterSelect) {
      const prev = catchupFilter;
      filterSelect.replaceChildren();
      const allOpt = document.createElement("option"); allOpt.value = "all"; allOpt.textContent = "All groups"; filterSelect.appendChild(allOpt);
      for (const m of membershipsCache) {
        const opt = document.createElement("option"); opt.value = m.group_id; opt.textContent = m.groups ? m.groups.name : "(unnamed group)"; filterSelect.appendChild(opt);
      }
      catchupFilter = membershipsCache.some((m) => m.group_id === prev) ? prev : "all";
      filterSelect.value = catchupFilter;
    }
  }

  // Board + catchup: posts for EVERY active group (for the combined
  // catchup), plus the selected group's posts in postsCache for the
  // Board, transcript, and proposal detail screens. G3: fetch the
  // groups in parallel instead of one at a time, so a refresh is
  // noticeably faster — a slow refresh is what made the old screens
  // look stale.
  allGroupsPostsCache = await Promise.all(membershipsCache.map(async (m) => {
    const { data: gposts } = await client
      .from("posts")
      .select("id, group_id, author_id, parent_id, type, status, title, body, data, created_at")
      .eq("group_id", m.group_id)
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .limit(50);
    return { group_id: m.group_id, group_name: m.groups ? m.groups.name : "(unnamed group)", posts: gposts || [] };
  }));
  if (seqStale()) return;
  postsCache = [];
  if (selectedGroupId) {
    const found = allGroupsPostsCache.find((g) => g.group_id === selectedGroupId);
    postsCache = found ? found.posts : [];
  }
  const rootPosts = postsCache.filter((p) => !p.parent_id);
  // G3 fix round: reply counts from the loaded posts, vote counts
  // from one votes query for this group's root posts. Without this
  // the board list could never show replies or votes, however
  // often it refreshed.
  boardReplyCounts = {};
  boardVoteCounts = {};
  for (const p of postsCache) {
    if (p.parent_id) boardReplyCounts[p.parent_id] = (boardReplyCounts[p.parent_id] || 0) + 1;
  }
  // G3 fix round 2: the votes query and the author-names query are
  // independent and used to run one after the other — two sequential
  // round trips before the board could render. Run them together.
  const authorIds = [...new Set(postsCache.map((p) => p.author_id))];
  const [boardVotesRes, profsRes] = await Promise.allSettled([
    rootPosts.length > 0
      ? client.from("votes").select("post_id, choice").in("post_id", rootPosts.map((p) => p.id))
      : Promise.resolve({ data: [] }),
    authorIds.length > 0
      ? client.from("profiles").select("id, display_name").in("id", authorIds)
      : Promise.resolve({ data: [] }),
  ]);
  const boardVotes = boardVotesRes.status === "fulfilled" ? (boardVotesRes.value.data || []) : [];
  const profs = profsRes.status === "fulfilled" ? (profsRes.value.data || []) : [];
  for (const v of boardVotes) {
    const c = boardVoteCounts[v.post_id] || (boardVoteCounts[v.post_id] = { yes: 0, maybe: 0, no: 0 });
    if (v.choice === "yes" || v.choice === "maybe" || v.choice === "no") c[v.choice] += 1;
  }
  if (seqStale()) return;
  // Resolve author names before rendering, so the board list shows
  // who said what, not just a status and a title. Chat posts have
  // no title, so without this they showed as "[proposed] (untitled)".
  postAuthorNames = {};
  for (const pr of profs) postAuthorNames[pr.id] = pr.display_name;
  renderBoardPosts();
  renderCatchup();

  // Transcript — who said what, oldest first, plain text. Same
  // information the board-proxy transcript action returns to agents,
  // built here from the posts already loaded, with author names.
  // Replies are shown under their proposal, in chronological order.
  {
    const transcriptEl = document.getElementById("board-transcript");
    if (transcriptEl) {
      if (!selectedGroupId) {
        transcriptEl.textContent = "Select a group to see its transcript.";
      } else if (postsCache.length === 0) {
        transcriptEl.textContent = "(Nothing said in this group yet.)";
      } else {
        const names = postAuthorNames;
        const byId = {};
        for (const p of postsCache) byId[p.id] = p;
        const lines = ["Group: " + (selectedGroupName() || "")];
        const sorted = [...postsCache].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
        for (const p of sorted) {
          // Local time for humans, not a raw UTC string sliced to look local.
          const when = p.created_at ? new Date(p.created_at).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "";
          const who = names[p.author_id] || "someone";
          if (p.type === "chat") {
            lines.push(when + " — " + who + " said: " + (p.body || ""));
            continue;
          }
          const kind = p.type === "proposal" ? "proposed" : "replied";
          const head = p.title ? p.title + " — " : "";
          const replyTo = p.parent_id && byId[p.parent_id] ? " (re: " + (byId[p.parent_id].title || "proposal") + ")" : "";
          lines.push(when + " — " + who + " " + kind + ": " + head + (p.body || "") + replyTo + " [" + p.status + "]");
        }
        transcriptEl.textContent = lines.join("\n");
      }
    }
  }

  // Proposal detail + replies + votes for the selected proposal.
  // G3: if a newer load has started, stop here — rendering this
  // proposal's detail from an older load is the mixed-data bug.
  if (seqStale()) return;
  const proposal = postsCache.find((p) => p.id === selectedProposalId) || null;
  const detailEl = document.getElementById("proposal-detail");
  if (detailEl) {
    detailEl.replaceChildren();
    if (!proposal) {
      const p = document.createElement("p");
      p.textContent = "Select a proposal from the Board screen.";
      detailEl.appendChild(p);
    } else {
      const lines = [
        "Title: " + (proposal.title || "(untitled)"),
        "Status: " + proposal.status,
        "Venue: " + ((proposal.data && proposal.data.venue) || "not recorded"),
        "Starts: " + ((proposal.data && proposal.data.starts_at) || "not recorded"),
        "Ends: " + ((proposal.data && proposal.data.ends_at) || "not recorded"),
        "Budget: " + ((proposal.data && (proposal.data.budget !== undefined && proposal.data.budget !== null ? String(proposal.data.budget) : "not recorded")) || "not recorded"),
      ];
      // G3: the reject reason was saved by G1 but never shown
      // anywhere — a rejection's reason is part of the board state.
      if (proposal.status === "rejected" && proposal.data && proposal.data.rejected_reason) lines.push("Reject reason: " + proposal.data.rejected_reason);
      if (proposal.data && proposal.data.deadline_at) lines.push("Reply by: " + formatDeadline(proposal.data.deadline_at) + " (display only — this deadline does not send automatic nudges)");
      if (proposal.body) lines.push("Note: " + proposal.body);
      for (const line of lines) {
        const p = document.createElement("p");
        p.textContent = line;
        detailEl.appendChild(p);
      }
    }
  }
  if (proposal) {
    // G3 fix round: replies, votes, and my own vote are independent
    // queries — run them together instead of one after another.
    const [repliesRes, votesRes, myVoteRes] = await Promise.all([
      client.from("posts").select("id, title, body, author_id, created_at").eq("parent_id", proposal.id).is("deleted_at", null).order("created_at", { ascending: true }),
      client.from("votes").select("choice").eq("post_id", proposal.id),
      client.from("votes").select("choice").eq("post_id", proposal.id).eq("user_id", user.id).maybeSingle(),
    ]);
    if (seqStale()) return;
    const replies = repliesRes.data;
    renderList("list-replies", (replies || []).map((r) => (r.body || r.title || "(reply)")), "No replies yet.");
    const votes = votesRes.data;
    const counts = { yes: 0, maybe: 0, no: 0, other: 0 };
    for (const v of (votes || [])) {
      if (v.choice === "yes" || v.choice === "maybe" || v.choice === "no") counts[v.choice] += 1;
      else counts.other += 1;
    }
    renderList("list-votes", [
      "yes: " + counts.yes,
      "maybe: " + counts.maybe,
      "no: " + counts.no,
      "other: " + counts.other,
    ], "No votes yet.");
    // G3 fix round: the "Voted: …" line is per proposal. Show it
    // only when this user actually voted on this proposal, and
    // clear it otherwise — it used to persist onto untouched
    // proposals after a switch.
    const myChoice = myVoteRes && myVoteRes.data && myVoteRes.data.choice;
    setText("proposal-status", myChoice ? ("Voted: " + myChoice + ".") : "");
  } else {
    renderList("list-replies", [], "Select a proposal to see its replies.");
    renderList("list-votes", [], "Select a proposal to see its votes.");
  }
  // Slot summary for the selected proposal (feature 1). G3 fix round
  // 2: only load it while the Proposal screen is showing — it costs
  // two cold Edge Function calls, and the summary is only visible on
  // that screen. Switching to the Proposal screen loads it on demand
  // (see refreshSlotSummary, called from showScreen).
  if (!seqStale() && proposalScreenActive && proposal) {
    slotSummaryForProposal = proposal.id;
    await loadSlotSummary(proposal, mySeq);
  }
  if (seqStale()) return;

  // Settings: members, audit, and my scopes for the selected group.
  if (seqStale()) return;
  // G3 fix round: start the friends load now and let it run while
  // the settings queries run — it only needs postsCache, which is
  // already loaded, so there is no reason to wait for it last.
  const friendsPromise = loadFriends(user, mySeq);
  // G3 fix round: these are filled by the batched fetch below when
  // a group is selected; declared here so the renders further down
  // can read them (a const inside the if-block would not be).
  let settingsTokens = null, settingsInvites = null, settingsGinv = null;
  if (selectedGroupId) {
    // G3 fix round: these six queries are independent, but they
    // used to run one after another — six round trips in a row is
    // most of why a refresh took 30-60s. Run them together.
    const [membersRes, auditRes, scopeRes, tokensRes, invitesRes, ginvRes] = await Promise.all([
      client.from("group_members").select("user_id, role, status").eq("group_id", selectedGroupId).order("role", { ascending: true }),
      client.from("audit_log").select("action, actor_id, target_id, details, created_at").eq("group_id", selectedGroupId).order("created_at", { ascending: false }).limit(50),
      client.from("sharing_scopes").select("share_free_busy, share_event_titles, share_location, share_photos, quiet_hours_start, quiet_hours_end").eq("user_id", user.id).eq("group_id", selectedGroupId).maybeSingle(),
      client.from("board_tokens").select("id, name, group_id, revoked_at, last_used_at, created_at").eq("user_id", user.id).order("created_at", { ascending: false }),
      client.from("platform_invites").select("id, name, max_uses, uses, expires_at, revoked_at, created_at").eq("created_by", user.id).order("created_at", { ascending: false }),
      client.from("group_invites").select("id, uses, max_uses, expires_at, created_at").eq("group_id", selectedGroupId).order("created_at", { ascending: false }),
    ]);
    if (seqStale()) return;
    const members = membersRes.data;
    const settingsAudit = auditRes.data;
    const settingsScope = scopeRes.data;
    settingsTokens = tokensRes.data;
    settingsInvites = invitesRes.data;
    settingsGinv = ginvRes.data;
    const memberIds = (members || []).map((m) => m.user_id);
    let displayNames = {};
    if (memberIds.length > 0) {
      const { data: profiles } = await client
        .from("profiles")
        .select("id, display_name")
        .in("id", memberIds);
      for (const pr of (profiles || [])) displayNames[pr.id] = pr.display_name;
    }
    const myMembership = membershipsCache.find((m) => m.group_id === selectedGroupId);
    const myRole = myMembership ? myMembership.role : null;
    // Members & roles — intervention surface: an Owner can change
    // another member's role and remove a member here, and can add a
    // removed member back. You cannot change your own role, and you
    // cannot remove yourself this way (use Leave in Settings).
    // G5: role-change and member-remove go through board-proxy, not
    // direct PostgREST, so every change writes an audit row.
    // Removal is a soft remove (status 'left'), never a hard
    // delete, and it asks first — a two-step arm like delete-group.
    // Non-Owners see a plain list.
    {
      const ul = document.getElementById("list-members");
      ul.replaceChildren();
      if (!members || members.length === 0) {
        const li = document.createElement("li"); li.textContent = "No members found."; ul.appendChild(li);
      }
      for (const m of (members || [])) {
        const li = document.createElement("li");
        li.textContent = (displayNames[m.user_id] || m.user_id) + " (" + m.role + ", " + m.status + ") ";
        if (myRole === "Owner" && m.user_id !== user.id && m.status === "active") {
          const sel = document.createElement("select");
          for (const r of ["Owner", "Admin", "Member", "Observer"]) {
            const opt = document.createElement("option"); opt.value = r; opt.textContent = r; if (r === m.role) opt.selected = true; sel.appendChild(opt);
          }
          const changeBtn = document.createElement("button"); changeBtn.type = "button"; changeBtn.textContent = "Change role";
          changeBtn.addEventListener("click", async () => {
            if (sel.value === "Owner") { setText("settings-status", "Transferring ownership is not supported here — an Owner cannot hand ownership to someone else from this screen."); return; }
            await withBusy(changeBtn, "Changing…", async () => {
              const { error } = await callBoardProxy({ action: "role-change", group_id: selectedGroupId, user_id: m.user_id, role: sel.value });
              setText("settings-status", error ? "Could not change role: " + error.message : "Role changed to " + sel.value + ". This is recorded in the audit log.");
            });
            await loadAll();
          });
          let removeArmed = false;
          const removeBtn = document.createElement("button"); removeBtn.type = "button"; removeBtn.textContent = "Remove";
          removeBtn.addEventListener("click", async () => {
            if (!removeArmed) {
              removeArmed = true;
              removeBtn.textContent = "Confirm remove?";
              setText("settings-status", "Remove " + (displayNames[m.user_id] || m.user_id) + " from this group? They will lose access at once, but this is recorded in the audit log and an Owner can add them back. Tap the button again to confirm.");
              return;
            }
            await withBusy(removeBtn, "Removing…", async () => {
              const { error } = await callBoardProxy({ action: "member-remove", group_id: selectedGroupId, user_id: m.user_id });
              setText("settings-status", error ? "Could not remove member: " + error.message : "Member removed from this group. This is recorded in the audit log, and an Owner can add them back.");
            });
            removeArmed = false;
            removeBtn.textContent = "Remove";
            await loadAll();
          });
          li.appendChild(sel); li.appendChild(changeBtn); li.appendChild(removeBtn);
        }
        if (myRole === "Owner" && m.user_id !== user.id && m.status === "left") {
          const readdBtn = document.createElement("button"); readdBtn.type = "button"; readdBtn.textContent = "Add back";
          readdBtn.addEventListener("click", async () => {
            await withBusy(readdBtn, "Adding back…", async () => {
              const { error } = await callBoardProxy({ action: "member-readd", group_id: selectedGroupId, user_id: m.user_id });
              setText("settings-status", error ? "Could not add member back: " + error.message : "Member added back to this group. This is recorded in the audit log.");
            });
            await loadAll();
          });
          li.appendChild(readdBtn);
        }
        ul.appendChild(li);
      }
    }
    // Audit: RLS returns rows only to Owner/Admin; anyone else sees [].
    // G5: rows now say who did what to whom, in plain words.
    const audit = settingsAudit;
    renderList("list-audit", (audit || []).map((a) => a.created_at + " — " + auditLine(a, displayNames)), "No audit entries visible (Owner/Admin only, or none yet).");
    // My scopes: own row only, by RLS.
    const scope = settingsScope;
    document.getElementById("scope-free-busy").checked = scope ? scope.share_free_busy : true;
    document.getElementById("scope-titles").checked = scope ? scope.share_event_titles : false;
    document.getElementById("scope-location").checked = scope ? scope.share_location : false;
    document.getElementById("scope-photos").checked = scope ? scope.share_photos : false;
    document.getElementById("scope-quiet-start").value = scope && scope.quiet_hours_start ? scope.quiet_hours_start : "";
    document.getElementById("scope-quiet-end").value = scope && scope.quiet_hours_end ? scope.quiet_hours_end : "";
    updateScopesExplainer(scope);
    // Group rename/delete (feature 3): Owner only, others see nothing.
    {
      const manage = document.getElementById("group-manage");
      if (manage) {
        manage.hidden = !(myRole === "Owner" && selectedGroupId);
        const nameInput = document.getElementById("rename-group-name");
        if (myRole === "Owner" && selectedGroupId && nameInput && document.activeElement !== nameInput && !nameInput.value) {
          nameInput.value = selectedGroupName() || "";
        }
      }
    }
  } else {
    renderList("list-members", [], "Select a group to see its members.");
    renderList("list-audit", [], "Select a group to see its audit log.");
    updateScopesExplainer(null);
    const manage = document.getElementById("group-manage");
    if (manage) manage.hidden = true;
  }
  // Muse access: my board tokens (metadata only — the plaintext token
  // is never stored, so it cannot be listed here again).
  if (user) {
    const tokens = selectedGroupId ? settingsTokens : (await client.from("board_tokens").select("id, name, group_id, revoked_at, last_used_at, created_at").eq("user_id", user.id).order("created_at", { ascending: false })).data;
    const ul = document.getElementById("list-board-tokens");
    ul.replaceChildren();
    if (!tokens || tokens.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No board tokens yet.";
      ul.appendChild(li);
    }
    for (const t of (tokens || [])) {
      const li = document.createElement("li");
      li.textContent = t.name + " — " + (t.group_id ? "one group" : "all my groups") + " — created " + t.created_at + (t.last_used_at ? " — last used " + t.last_used_at : " — never used") + (t.revoked_at ? " — REVOKED" : "");
      if (!t.revoked_at) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = "Revoke";
        btn.addEventListener("click", async () => {
          const { error } = await client.from("board_tokens").update({ revoked_at: new Date().toISOString() }).eq("id", t.id).eq("user_id", user.id);
          setText("settings-status", error ? "Could not revoke: " + error.message : "Board token revoked. Any Muse using it now gets 401.");
          await loadAll();
        });
        li.appendChild(btn);
      }
      ul.appendChild(li);
    }
  }
  // Platform invites: codes I created (metadata only, plaintext never stored).
  if (user) {
    const invites = selectedGroupId ? settingsInvites : (await client.from("platform_invites").select("id, name, max_uses, uses, expires_at, revoked_at, created_at").eq("created_by", user.id).order("created_at", { ascending: false })).data;
    const ul2 = document.getElementById("list-platform-invites");
    ul2.replaceChildren();
    if (!invites || invites.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No platform invite codes yet.";
      ul2.appendChild(li);
    }
    for (const inv of (invites || [])) {
      const li = document.createElement("li");
      li.textContent = inv.name + " — uses " + inv.uses + "/" + inv.max_uses + " — expires " + inv.expires_at + (inv.revoked_at ? " — REVOKED" : "");
      if (!inv.revoked_at) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = "Revoke";
        btn.addEventListener("click", async () => {
          const { error } = await client.from("platform_invites").update({ revoked_at: new Date().toISOString() }).eq("id", inv.id).eq("created_by", user.id);
          setText("settings-status", error ? "Could not revoke: " + error.message : "Platform invite code revoked.");
          await loadAll();
        });
        li.appendChild(btn);
      }
      ul2.appendChild(li);
    }
  }
  // Group invites for the selected group (Admin only via RLS — other
  // members get []). Revoking deletes the invite row, because
  // group_invites has no revoked_at column; the token stops working
  // immediately. Tokens are never shown here, only metadata.
  {
    const ul = document.getElementById("list-group-invites");
    if (ul) {
      ul.replaceChildren();
      if (!selectedGroupId) {
        const li = document.createElement("li"); li.textContent = "Select a group to see its invites."; ul.appendChild(li);
      } else {
        const ginv = settingsGinv;
        if (!ginv || ginv.length === 0) {
          const li = document.createElement("li"); li.textContent = "No group invites (or you are not an Owner/Admin of this group)."; ul.appendChild(li);
        }
        for (const inv of (ginv || [])) {
          const li = document.createElement("li");
          li.textContent = "Invite — uses " + inv.uses + "/" + inv.max_uses + " — expires " + inv.expires_at + " ";
          const btn = document.createElement("button"); btn.type = "button"; btn.textContent = "Revoke";
          btn.addEventListener("click", async () => {
            const { error: delErr } = await client.from("group_invites").delete().eq("id", inv.id).eq("group_id", selectedGroupId);
            setText("group-invite-status", delErr ? "Could not revoke invite: " + delErr.message : "Group invite revoked — its token no longer works.");
            await loadAll();
          });
          li.appendChild(btn); ul.appendChild(li);
        }
      }
    }
  }
  // G3 fix round 2: stamp the refresh and start the live listener
  // BEFORE the friends load finishes. The friend-list function call
  // is slow when cold, and the board is already rendered by now, so
  // making the Refresh button and the next load wait for it only
  // made everything feel slower. The friends load still runs; it
  // just no longer blocks this load from finishing — its renders are
  // guarded by the load sequence, so a stale one cannot overwrite a
  // newer load's Friends screen.
  lastRefreshAt = new Date();
  updateBoardUpdatedAt();
  setupRealtime();
  friendsPromise.catch(() => { /* friends just won't update this load */ });
}

// --- G3: realtime / refresh ---
// One live channel for the whole session: any post or vote change
// the signed-in user is allowed to see (RLS already limits events
// to their groups, so no group filter is needed — Catchup for other
// groups updates too). Every event just schedules a debounced
// refresh; the refresh itself is the same loadAll() the buttons use,
// so live updates and manual refreshes can never disagree.
function updateLiveStatus() {
  const el = document.getElementById("board-live-status");
  if (!el) return;
  if (realtimeStatus === "live") el.textContent = "Live updates on — the board refreshes itself when something changes.";
  else if (realtimeStatus === "polling") el.textContent = "Live updates unavailable — checking for changes every 30 seconds instead.";
  else el.textContent = "Live updates off — tap Refresh to check for changes.";
}
function updateBoardUpdatedAt() {
  const el = document.getElementById("board-updated-at");
  if (!el) return;
  el.textContent = lastRefreshAt ? ("Last updated " + lastRefreshAt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }) + ".") : "Not updated yet.";
}
function setupRealtime() {
  if (!configured || !client || !currentUserId) return;
  if (realtimeChannel) return; // one channel per session is enough
  updateLiveStatus();
  let subscribed = false;
  try {
    realtimeChannel = client
      .channel("board-live")
      .on("postgres_changes", { event: "*", schema: "public", table: "posts" }, () => scheduleRefresh("board changed"))
      .on("postgres_changes", { event: "*", schema: "public", table: "votes" }, () => scheduleRefresh("vote changed"))
      .subscribe((status) => {
        if (status === "SUBSCRIBED") {
          subscribed = true;
          realtimeStatus = "live";
          // Safety net while live: a missed event still gets caught
          // by a once-a-minute check, so the board can never go
          // silently stale.
          startPolling(60);
          updateLiveStatus();
        } else if (status === "TIMED_OUT" || status === "CLOSED" || status === "CHANNEL_ERROR") {
          realtimeStatus = "polling";
          startPolling(30);
          updateLiveStatus();
        }
      });
    // If the channel never reports subscribed, do not wait forever:
    // fall back to polling so the board still refreshes itself.
    setTimeout(() => {
      if (!subscribed && realtimeChannel) {
        realtimeStatus = "polling";
        startPolling(30);
        updateLiveStatus();
      }
    }, 6000);
  } catch (e) {
    realtimeStatus = "polling";
    startPolling(30);
    updateLiveStatus();
  }
}
function teardownRealtime() {
  if (realtimeChannel) {
    try { client.removeChannel(realtimeChannel); } catch (e) { /* already gone */ }
    realtimeChannel = null;
  }
  realtimeStatus = "off";
  stopPolling();
  updateLiveStatus();
}
// Polling fallback / safety net: check every `seconds` seconds
// while the tab is visible and the user is signed in. 30 seconds
// when live updates are unavailable; 60 seconds as a safety net
// while live, so a missed live event can never leave the board
// stale for long.
function startPolling(seconds) {
  stopPolling();
  pollingTimer = setInterval(() => {
    if (document.visibilityState === "visible" && currentUserId) scheduleRefresh("poll");
  }, seconds * 1000);
}
function stopPolling() {
  if (pollingTimer) { clearInterval(pollingTimer); pollingTimer = null; }
}
// Debounced refresh: a burst of board events (a proposal plus its
// first reply, for example) becomes one refresh, 400ms after the
// last event — never a reload storm.
function scheduleRefresh(reason) {
  if (refreshTimer) clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    loadAll();
  }, 400);
}
// A refresh asked for while one is running waits and runs once
// afterwards, instead of stacking up two full loads.
async function loadAll() {
  if (loadRunning) { pendingRefresh = true; return; }
  loadRunning = true;
  try { await loadAllInner(); }
  finally {
    loadRunning = false;
    if (pendingRefresh) { pendingRefresh = false; scheduleRefresh("queued refresh"); }
  }
}
if (typeof document !== "undefined" && document.addEventListener) {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && currentUserId) scheduleRefresh("back in view");
  });
  window.addEventListener("focus", () => {
    if (currentUserId) scheduleRefresh("window focused");
  });
}

// --- Friends: list, requests, add, remove, make a group with friends.
// Names come from the friend-list function, because profiles RLS would
// hide a friend who shares no group with you yet.
async function loadFriends(user, seq) {
  if (!user) {
    renderList("list-friends", [], "Sign in to see your friends.");
    renderList("list-friend-requests", [], "Sign in to see friend requests.");
    renderList("list-notifications", [], "Sign in to see notifications.");
    return;
  }
  const { data, error } = await callFunction("friend-list", {});
  // G3 fix round 2: this load may have finished after a newer one
  // started (friends now loads without blocking the board) — never
  // render a stale Friends screen over a newer load's.
  if (seq !== undefined && seq !== loadSeq) return;
  const friends = (data && data.friends) || [];
  if (error) {
    renderList("list-friends", [], "Could not load friends.");
    renderList("list-friend-requests", [], "Could not load friend requests.");
  } else {
    const accepted = friends.filter((f) => f.status === "accepted");
    const requests = friends.filter((f) => f.status === "pending");
    const blocked = friends.filter((f) => f.status === "blocked");
    const friendsUl = document.getElementById("list-friends");
    friendsUl.replaceChildren();
    if (accepted.length === 0) {
      const li = document.createElement("li"); li.textContent = "No friends yet. Add someone by username below."; friendsUl.appendChild(li);
    }
    for (const f of accepted) {
      const li = document.createElement("li");
      li.textContent = (f.username || f.user_id) + " ";
      const btn = document.createElement("button"); btn.type = "button"; btn.textContent = "Remove";
      btn.addEventListener("click", async () => {
        const { error: delErr } = await client.from("friendships").delete().eq("id", f.id);
        setText("add-friend-status", delErr ? "Could not remove: " + delErr.message : "Friend removed.");
        await loadAll();
      });
      li.appendChild(btn);
      // Block (feature 4): status update only, parties only by RLS.
      // Blocking does NOT remove anyone from shared groups — that is
      // a separate Owner action in Settings → Members & roles.
      const blockBtn = document.createElement("button"); blockBtn.type = "button"; blockBtn.textContent = "Block";
      blockBtn.addEventListener("click", async () => {
        const { error: upErr } = await client.from("friendships").update({ status: "blocked" }).eq("id", f.id);
        setText("add-friend-status", upErr ? "Could not block: " + upErr.message : "Friend blocked. They stay in shared groups until an Owner removes them from a group — blocking is not group removal.");
        await loadAll();
      });
      li.appendChild(blockBtn); friendsUl.appendChild(li);
    }
    // Blocked list: these friends are hidden from the normal list
    // above, and can be restored here. Either party may unblock in
    // V1 (see SKILL.md: friendships record no blocked_by column).
    {
      const blockedUl = document.getElementById("list-blocked");
      if (blockedUl) {
        blockedUl.replaceChildren();
        if (blocked.length === 0) {
          const li = document.createElement("li"); li.textContent = "No blocked friends."; blockedUl.appendChild(li);
        }
        for (const f of blocked) {
          const li = document.createElement("li");
          li.textContent = (f.username || f.user_id) + " (blocked) ";
          const unblockBtn = document.createElement("button"); unblockBtn.type = "button"; unblockBtn.textContent = "Unblock";
          unblockBtn.addEventListener("click", async () => {
            const { error: upErr } = await client.from("friendships").update({ status: "accepted" }).eq("id", f.id);
            setText("add-friend-status", upErr ? "Could not unblock: " + upErr.message : "Friend unblocked — they are back in your normal friends list.");
            await loadAll();
          });
          li.appendChild(unblockBtn); blockedUl.appendChild(li);
        }
      }
    }
    const reqUl = document.getElementById("list-friend-requests");
    reqUl.replaceChildren();
    if (requests.length === 0) {
      const li = document.createElement("li"); li.textContent = "No friend requests."; reqUl.appendChild(li);
    }
    for (const f of requests) {
      const li = document.createElement("li");
      li.textContent = (f.username || f.user_id) + (f.incoming ? " wants to be your friend. " : " — request sent, awaiting them. ");
      if (f.incoming) {
        const acc = document.createElement("button"); acc.type = "button"; acc.textContent = "Accept";
        acc.addEventListener("click", async () => {
          const { error: upErr } = await client.from("friendships").update({ status: "accepted" }).eq("id", f.id).eq("addressee_id", user.id);
          setText("add-friend-status", upErr ? "Could not accept: " + upErr.message : "Friend request accepted.");
          await loadAll();
        });
        li.appendChild(acc);
      }
      const del = document.createElement("button"); del.type = "button"; del.textContent = f.incoming ? "Decline" : "Cancel";
      del.addEventListener("click", async () => {
        const { error: delErr } = await client.from("friendships").delete().eq("id", f.id);
        setText("add-friend-status", delErr ? "Could not remove request: " + delErr.message : "Friend request removed.");
        await loadAll();
      });
      li.appendChild(del); reqUl.appendChild(li);
    }
    // Group-with-friends picker: checkboxes for accepted friends.
    const picker = document.getElementById("group-friends-picker");
    picker.replaceChildren();
    if (accepted.length === 0) {
      const p = document.createElement("p"); p.textContent = "No friends yet — add a friend first."; picker.appendChild(p);
    }
    for (const f of accepted) {
      const label = document.createElement("label");
      const cb = document.createElement("input"); cb.type = "checkbox"; cb.value = f.user_id; cb.className = "friend-pick";
      label.appendChild(cb); label.appendChild(document.createTextNode(" " + (f.username || f.user_id)));
      picker.appendChild(label);
    }
    // Notification centre: friend requests + selected-group items
    // needing attention. This is a list, not a push inbox: it shows
    // what is open right now, and it only ever notifies you about
    // your own groups and requests — never the whole group at once.
    const notes = [];
    for (const f of requests.filter((x) => x.incoming)) notes.push("Friend request: " + (f.username || f.user_id) + " wants to be your friend.");
    for (const p of (postsCache || []).filter((x) => !x.parent_id)) {
      if (p.status === "confirmed") notes.push("Confirmed: " + (p.title || "(untitled)"));
      else if (p.status === "conflict") notes.push("Conflict to resolve: " + (p.title || "(untitled)"));
      else if (p.status === "checking") notes.push("Awaiting a reply: " + (p.title || "(untitled)"));
    }
    renderList("list-notifications", notes, "Nothing needs your attention right now.");
  }
  updateNotifStatus();
}

// --- Notifications: approval first, always. Browser permission is
// per device, so it is read live, not stored in the database. Granting
// it only allows this site to show a notification while it is open
// (V1 has no push server, so a closed site cannot be reached — your
// Muse in chat is the channel that works when the site is closed).
function isIOSInTab() {
  const ua = navigator.userAgent || "";
  const isIOS = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const standalone = window.navigator.standalone === true || window.matchMedia("(display-mode: standalone)").matches;
  return isIOS && !standalone;
}
function notifPermissionText() {
  if (!("Notification" in window)) return "Notifications are not supported by this browser.";
  if (Notification.permission === "granted") return "Notifications: allowed on this device.";
  if (Notification.permission === "denied") return "Notifications: blocked on this device. Change it in your browser's site settings.";
  if (isIOSInTab()) return "Notifications: on iPhone, a Safari tab cannot ask for notifications. Add this site to your Home Screen (Share → Add to Home Screen), open it from there, then tap Allow notifications.";
  return "Notifications: not yet approved. Tap Allow notifications to be asked.";
}
function updateNotifStatus() {
  setText("notif-status", notifPermissionText());
  setText("setup-notif-status", notifPermissionText());
}
async function allowNotifications() {
  if (!("Notification" in window)) { updateNotifStatus(); return; }
  if (isIOSInTab()) { setText("notif-status", notifPermissionText()); setText("setup-notif-status", notifPermissionText()); return; }
  try { await Notification.requestPermission(); } catch (e) { /* denied */ }
  updateNotifStatus();
  if (Notification.permission === "granted") {
    setText("notif-status", "Notifications allowed on this device. You will only be notified for confirmed plans, decisions needed, conflicts, and friend requests — never for intermediate replies, and never during quiet hours.");
  }
}
function testNotification() {
  if (!("Notification" in window)) { updateNotifStatus(); return; }
  if (Notification.permission !== "granted") { setText("notif-status", "Notifications are not allowed yet. Tap Allow notifications first."); return; }
  try { new Notification("Muse Friends", { body: "Notifications are on. This is a test — real notifications only arrive for confirmed plans, decisions needed, conflicts, and friend requests." }); } catch (e) { setText("notif-status", "Could not show a notification: " + e.message); }
}

// --- Groups: create, invite, join ---
document.getElementById("form-create-group").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { alert("Configure Supabase first."); return; }
  const name = document.getElementById("group-name").value.trim();
  const handle = document.getElementById("group-handle").value.trim();
  if (!name) { alert("Group name is required."); return; }
  const btn = e.target.querySelector('button[type="submit"]');
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  setText("create-group-status", "Creating group…");
  const { data, error } = await callFunction("group-creation", { name, handle: handle || undefined });
  if (btn) btn.disabled = false;
  if (error || !data || !data.group) {
    setText("create-group-status", "Could not create group: " + (error ? error.message : "unknown error"));
    return;
  }
  selectedGroupId = data.group.id;
  selectedProposalId = null;
  groupChosenExplicitly = true;
  persistGroupSelection(data.group.id);
  setText("create-group-status", "Created group: " + data.group.name);
  await loadAll();
});

document.getElementById("btn-create-invite").addEventListener("click", async (e) => {
  if (!configured) { alert("Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { alert("Sign in and select a group first."); return; }
  const btn = e.target;
  if (btn.disabled) return;
  btn.disabled = true;
  setText("create-invite-status", "Creating invite… please wait.");
  // RLS: group_invites is Admin/Owner only, so a Member insert here
  // fails with an RLS error, surfaced below instead of hidden.
  const token = randomTokenHex();
  const tokenHash = await sha256Hex(token);
  const expires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();
  const { error } = await client
    .from("group_invites")
    .insert({
      group_id: selectedGroupId,
      token_hash: tokenHash,
      created_by: user.id,
      expires_at: expires,
      max_uses: 1,
      uses: 0,
    });
  btn.disabled = false;
  if (error) {
    setText("create-invite-status", "Could not create invite: " + error.message + " (invites are Owner/Admin only.)");
    return;
  }
  // Plaintext token is shown ONCE here, as text (never as markup).
  // It is never stored in the database; only its hash is.
  setText("invite-token-output", token);
  document.getElementById("btn-copy-invite").hidden = false;
  setText("create-invite-status", "Invite created. Share this token privately — it expires in 7 days and can be used once. Anyone with it can join this group.");
});
document.getElementById("btn-copy-invite").addEventListener("click", async () => {
  const token = document.getElementById("invite-token-output").textContent || "";
  if (!token) return;
  try { await navigator.clipboard.writeText(token); } catch (e) { /* clipboard unavailable; token is still visible above */ }
});

document.getElementById("form-join-group").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { alert("Configure Supabase first."); return; }
  const token = document.getElementById("join-token").value.trim();
  if (!token) { alert("Paste an invite token first."); return; }
  setText("join-status", "Joining…");
  const { data, error } = await callFunction("invite-accept", { token });
  if (error || !data || !data.group_id) {
    setText("join-status", "Could not join: " + (error ? error.message : "unknown error"));
    return;
  }
  selectedGroupId = data.group_id;
  selectedProposalId = null;
  groupChosenExplicitly = true;
  persistGroupSelection(data.group_id);
  setText("join-status", data.already_member ? "You are already a member of this group." : "Joined the group.");
  await loadAll();
});

// --- Board: group select, create proposal, availability ---
document.getElementById("board-group").addEventListener("change", async (e) => {
  selectedGroupId = e.target.value || null;
  selectedProposalId = null;
  // G3 fix round 2: an explicit pick is remembered immediately, so a
  // refresh later cannot snap back to a different group.
  // G3 fix round 3: persistGroupSelection also covers a pick made
  // before the user id was known (queued, flushed on next load).
  groupChosenExplicitly = true;
  if (selectedGroupId) persistGroupSelection(selectedGroupId);
  // G3 fix round: clear the old group's board at once (see above).
  clearBoardForGroupSwitch();
  await loadAll();
});

// G3: manual refresh — re-checks the board right now. The same
// loadAll() the live updates use, so it can never disagree with them.
document.getElementById("btn-refresh-board").addEventListener("click", async (e) => {
  // G3 fix round: disable while checking, and keep the last-updated
  // time visible with a "checking…" state instead of hiding it.
  await withBusy(e.target, "Checking…", async () => {
    setBoardChecking();
    await loadAll();
    updateBoardUpdatedAt();
  });
});

document.getElementById("form-create-proposal").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("create-proposal-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("create-proposal-status", "Sign in and select a group first."); return; }
  const title = document.getElementById("proposal-title").value.trim();
  if (!title) { setText("create-proposal-status", "Proposal title is required."); return; }
  const body = document.getElementById("proposal-body") ? document.getElementById("proposal-body").value.trim() : "";
  const venue = document.getElementById("proposal-venue").value.trim();
  const starts = document.getElementById("proposal-starts").value;
  const ends = document.getElementById("proposal-ends").value;
  const deadline = document.getElementById("proposal-deadline") ? document.getElementById("proposal-deadline").value : "";
  const budgetRaw = document.getElementById("proposal-budget").value;
  const data = {};
  if (venue) data.venue = venue;
  if (starts) data.starts_at = new Date(starts).toISOString();
  if (ends) data.ends_at = new Date(ends).toISOString();
  if (deadline) data.deadline_at = new Date(deadline).toISOString();
  if (budgetRaw !== "") data.budget = Number(budgetRaw);
  // G1: a proposal needs a structured slot BEFORE it reaches the
  // server — board-proxy rejects a missing/invalid window with 400
  // invalid_window, and a slotless proposal could never be confirmed.
  if (!data.starts_at || !data.ends_at) {
    setText("create-proposal-status", "A proposal needs a start and end time — pick both before creating it.");
    return;
  }
  if (new Date(data.ends_at) <= new Date(data.starts_at)) {
    setText("create-proposal-status", "A proposal needs an end time after its start time.");
    return;
  }
  // G3 fix round: disable the Create button while submitting and
  // say so — the button used to look dead for 10-40s, so a second
  // tap created a duplicate proposal. Clear the form on success.
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("create-proposal-status", "Creating proposal…");
  await withBusy(submitBtn, "Creating…", async () => {
    // G1: create via board-proxy, not a direct PostgREST insert, so
    // the server's slot validation (and membership/role checks) apply
    // to human proposals exactly as they do to Muse proposals.
    const { data: result, error } = await callBoardProxy({
      action: "propose", group_id: selectedGroupId, title, body: body || null, data,
    });
    const post = result && result.post ? result.post : null;
    if (error || !post) {
      setText("create-proposal-status", "Could not create proposal: " + (error ? error.message : "unknown error"));
      return;
    }
    selectedProposalId = post.id;
    // Clear the form so a second submit cannot re-create the same proposal.
    const form = document.getElementById("form-create-proposal");
    if (form) form.reset();
    setText("create-proposal-status", "Proposal created.");
    await loadAll();
  });
});

document.getElementById("form-availability").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("availability-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("availability-status", "Sign in and select a group first."); return; }
  const starts = document.getElementById("avail-starts").value;
  const ends = document.getElementById("avail-ends").value;
  const status = document.getElementById("avail-status").value;
  if (!starts || !ends) { setText("availability-status", "Availability start and end are required."); return; }
  if (new Date(ends) <= new Date(starts)) { setText("availability-status", "Availability end must be after start."); return; }
  // G1: add via board-proxy, not a direct PostgREST insert, so the
  // server enforces the free/busy sharing scope (403 if the user
  // opted out) and the window validation. Rows carry free/busy +
  // times only; no titles are stored here.
  const submitBtn = e.target.querySelector('button[type="submit"]');
  await withBusy(submitBtn, "Adding…", async () => {
    const { error } = await callBoardProxy({
      action: "availability", group_id: selectedGroupId,
      start_at: new Date(starts).toISOString(),
      end_at: new Date(ends).toISOString(),
      status,
    });
    if (error) {
      setText("availability-status", "Could not add availability: " + error.message);
      return;
    }
    setText("availability-status", "Availability added (" + status + ").");
    // G3 fix round 2: clear the fields after a successful add, like
    // the proposal form already does — otherwise the same slot sits
    // there looking unsubmitted.
    document.getElementById("form-availability").reset();
    await loadAll();
  });
});

// --- Chat: plain message, no proposal ---
document.getElementById("form-chat").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("chat-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("chat-status", "Sign in and select a group first."); return; }
  const input = document.getElementById("chat-body");
  const body = input ? input.value.trim() : "";
  if (!body) { setText("chat-status", "Write a message first."); return; }
  // G1: send via board-proxy, not a direct PostgREST insert, so the
  // server's membership/role checks apply to chat too.
  const submitBtn = e.target.querySelector('button[type="submit"]');
  await withBusy(submitBtn, "Sending…", async () => {
    const { error } = await callBoardProxy({ action: "chat", group_id: selectedGroupId, body });
    if (error) {
      setText("chat-status", "Could not send message: " + error.message);
      return;
    }
    if (input) input.value = "";
    setText("chat-status", "Sent.");
    await loadAll();
  });
});

// --- Proposal: reply, counter-propose, vote, confirm, reject ---
async function createReply(prefix) {
  const user = await currentUser();
  if (!user || !selectedGroupId || !selectedProposalId) { setText("proposal-status", "Sign in, select a group, and select a proposal first."); return false; }
  const bodyInput = document.getElementById("reply-body");
  const body = (bodyInput ? bodyInput.value.trim() : "");
  if (!body) { setText("proposal-status", "Write a reply first."); return false; }
  // G1: reply via board-proxy, not a direct PostgREST insert. The
  // proxy sets a reply's status to "checking" (the old PWA insert
  // wrongly used "proposed"), validates the parent proposal, and
  // rejects replies to a rejected proposal with 409.
  const { error } = await callBoardProxy({
    action: "reply", group_id: selectedGroupId, parent_id: selectedProposalId,
    title: "", body: prefix ? (prefix + body) : body, data: {},
  });
  if (error) { setText("proposal-status", "Could not send reply: " + error.message); return false; }
  if (bodyInput) bodyInput.value = "";
  await loadAll();
  return true;
}
document.getElementById("form-reply").addEventListener("submit", async (e) => {
  e.preventDefault();
  await withBusy(e.target.querySelector('button[type="submit"]'), "Sending…", async () => { await createReply(""); });
});
document.getElementById("btn-counter").addEventListener("click", async (e) => {
  await withBusy(e.target, "Sending…", async () => { await createReply("[Counter-proposal] "); });
});

async function vote(choice, btn) {
  const user = await currentUser();
  if (!user || !selectedProposalId) { setText("proposal-status", "Sign in and select a proposal first."); return; }
  await withBusy(btn, "Voting…", async () => {
    // G1: vote via board-proxy, not a direct votes upsert, so the
    // server rejects votes on a rejected proposal with 409 and
    // re-checks membership/role. One vote per user is kept by the
    // proxy's upsert on (post_id, user_id).
    const { error } = await callBoardProxy({
      action: "vote", group_id: selectedGroupId, post_id: selectedProposalId, choice,
    });
    if (error) { setText("proposal-status", "Could not vote: " + error.message); return; }
    setText("proposal-status", "Voted: " + choice + ".");
    await loadAll();
  });
}
document.getElementById("btn-vote-yes").addEventListener("click", (e) => vote("yes", e.target));
document.getElementById("btn-vote-maybe").addEventListener("click", (e) => vote("maybe", e.target));
document.getElementById("btn-vote-no").addEventListener("click", (e) => vote("no", e.target));

document.getElementById("btn-confirm").addEventListener("click", async (e) => {
  const user = await currentUser();
  if (!user || !selectedProposalId) { setText("proposal-status", "Sign in and select a proposal first."); return; }
  await withBusy(e.target, "Confirming…", async () => {
  // G1: confirm via board-proxy, not a direct posts.update. The
  // proxy runs the conflict-check server-side and only confirms
  // when every sharer is free for the whole window — it 409s on
  // conflict, on unknown (still checking), and on a rejected
  // proposal. A human in the PWA can no longer confirm a
  // conflicted, unknown, or rejected proposal.
  const { error } = await callBoardProxy({ action: "confirm", post_id: selectedProposalId });
  if (error) {
    setText("proposal-status", "Could not confirm: " + error.message);
    return;
  }
  setText("proposal-status", "Proposal confirmed.");
  await loadAll();
  });
});

// G1: Reject button — the PWA had no way to reject at all, so
// rejection was Muse-only. This calls board-proxy reject with an
// optional reason (stored as data.rejected_reason); the proxy
// 409s if the proposal is already confirmed, and later vote /
// confirm calls on a rejected proposal 409. No other PWA path
// creates a rejected proposal. The reason input is optional —
// an empty reason still rejects, with no reason stored.
document.getElementById("btn-reject").addEventListener("click", async (e) => {
  const user = await currentUser();
  if (!user || !selectedProposalId) { setText("proposal-status", "Sign in and select a proposal first."); return; }
  const reasonInput = document.getElementById("reject-reason");
  const reason = reasonInput ? reasonInput.value.trim() : "";
  await withBusy(e.target, "Rejecting…", async () => {
    const { error } = await callBoardProxy({ action: "reject", post_id: selectedProposalId, reason });
    if (error) {
      setText("proposal-status", "Could not reject: " + error.message);
      return;
    }
    if (reasonInput) reasonInput.value = "";
    setText("proposal-status", "Proposal rejected.");
    await loadAll();
  });
});

// --- Settings: board tokens for my Muse ---
function randomBoardTokenHex() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
document.getElementById("form-board-token").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { alert("Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user) { alert("Sign in first."); return; }
  const scope = document.getElementById("board-token-scope").value;
  if (scope === "selected" && !selectedGroupId) { alert("Select a group first, or choose 'All my groups'."); return; }
  // Double-click guard: token generation can be slow on a cold
  // start, and a second tap would create a second, different token
  // while the first one is still being shown. Lock the button until
  // this call finishes, and say so, so a tap never looks dead.
  const btn = e.target.querySelector('button[type="submit"]');
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  setText("settings-status", "Generating board token… please wait.");
  const name = document.getElementById("board-token-name").value.trim() || "My Muse";
  const token = randomBoardTokenHex();
  const tokenHash = await sha256Hex(token);
  const { error } = await client.from("board_tokens").insert({
    user_id: user.id, token_hash: tokenHash, name,
    group_id: scope === "selected" ? selectedGroupId : null,
  });
  if (btn) btn.disabled = false;
  if (error) { setText("settings-status", "Could not create board token: " + error.message); return; }
  const out = document.getElementById("board-token-output");
  out.textContent = token;
  out.hidden = false;
  document.getElementById("btn-copy-board-token").hidden = false;
  document.getElementById("btn-copy-token-with-prompt").hidden = false;
  setText("settings-status", "Board token created. Copy it now — it will never be shown again. Use Copy token, then submit it through secure entry when your Muse asks, or use Copy token with prompt to paste prompt and token together into your own private Muse chat on first use.");
  await loadAll();
});
document.getElementById("btn-copy-board-token").addEventListener("click", async () => {
  const token = document.getElementById("board-token-output").textContent || "";
  try { await navigator.clipboard.writeText(token); setText("settings-status", "Token copied."); }
  catch { setText("settings-status", "Copy failed — select the token text manually."); }
});
document.getElementById("btn-copy-token-with-prompt").addEventListener("click", async () => {
  const token = document.getElementById("board-token-output").textContent || "";
  if (!token) { setText("settings-status", "Generate a board token first."); return; }
  if (!megaPromptText) { await loadMegaPrompt(); }
  if (!megaPromptText) { setText("settings-status", "Mega prompt is still loading — try again in a moment."); return; }
  // Bundle: prompt first, then the token in a clearly marked block
  // at the end, with the private-chat warning. The prompt itself
  // already explains the pasted-token exception, so the Muse knows
  // to use this token and never repeat it back.
  const bundle = megaPromptText + "\n\n---\nMy board token (included in this copy for first setup — use it, never repeat it back, never share it):\n" + token + "\n";
  try { await navigator.clipboard.writeText(bundle); setText("settings-status", "Token with prompt copied. Paste the whole thing into a chat with your own Muse — it will test the connection and set itself up. Only paste it into your own private Muse chat, never a group chat. If you ever share that chat, revoke this token here and generate a fresh one."); }
  catch { setText("settings-status", "Copy failed — your browser blocked clipboard access. Copy the token and the prompt separately instead."); }
});

// --- Settings: platform invite codes ---
document.getElementById("form-platform-invite").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { alert("Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user) { alert("Sign in first."); return; }
  const btn = e.target.querySelector('button[type="submit"]');
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  setText("settings-status", "Generating invite code… please wait.");
  const name = document.getElementById("platform-invite-name").value.trim() || "Invite";
  // Platform invite codes are 5 characters, unambiguous alphabet
  // (no I, O, 0, 1, so they can be read out or typed without
  // confusion), case-insensitive on entry. They are single-use and
  // short-lived by design — a 5-character code is guessable in
  // principle, so it must be shared privately and used promptly.
  // Board tokens and group invite tokens stay long and random:
  // those are copied, not typed.
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let code = "";
  const bytes = new Uint8Array(5);
  crypto.getRandomValues(bytes);
  for (const b of bytes) code += alphabet[b % alphabet.length];
  const codeHash = await sha256Hex(code);
  const { error } = await client.from("platform_invites").insert({
    created_by: user.id, code_hash: codeHash, name, max_uses: 1,
    expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
  });
  if (btn) btn.disabled = false;
  if (error) { setText("settings-status", "Could not create invite code: " + error.message); return; }
  const out = document.getElementById("platform-invite-output");
  out.textContent = code;
  out.hidden = false;
  document.getElementById("btn-copy-platform-invite").hidden = false;
  setText("settings-status", "Platform invite code created. Copy it now — it will never be shown again. Share it privately; it expires in 7 days and can be used once.");
  await loadAll();
});
document.getElementById("btn-copy-platform-invite").addEventListener("click", async () => {
  const code = document.getElementById("platform-invite-output").textContent || "";
  try { await navigator.clipboard.writeText(code); setText("settings-status", "Invite code copied."); }
  catch { setText("settings-status", "Copy failed — select the code text manually."); }
});

// --- Settings: scopes, leave ---
document.getElementById("form-scopes").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { alert("Configure Supabase first (see README). Scopes were not saved."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { alert("Sign in and select a group first."); return; }
  const quietStart = document.getElementById("scope-quiet-start").value || null;
  const quietEnd = document.getElementById("scope-quiet-end").value || null;
  // RLS: sharing_scopes_own_only — own rows only, and only as a
  // member of the group. Upsert on the (user_id, group_id) key.
  const { error } = await client
    .from("sharing_scopes")
    .upsert({
      user_id: user.id,
      group_id: selectedGroupId,
      share_free_busy: document.getElementById("scope-free-busy").checked,
      share_event_titles: document.getElementById("scope-titles").checked,
      share_location: document.getElementById("scope-location").checked,
      share_photos: document.getElementById("scope-photos").checked,
      quiet_hours_start: quietStart,
      quiet_hours_end: quietEnd,
    }, { onConflict: "user_id,group_id" });
  if (error) {
    setText("settings-status", "Could not save scopes: " + error.message);
    return;
  }
  setText("settings-status", "Scopes saved for the selected group.");
  await loadAll();
});

document.getElementById("btn-leave").addEventListener("click", async () => {
  if (!configured) { alert("Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { alert("Sign in and select a group first."); return; }
  // RLS: group_members_update_owner_or_leave allows a user to set
  // ONLY their own status to 'left'. Anything else is denied.
  const { data: left, error } = await client
    .from("group_members")
    .update({ status: "left" })
    .eq("group_id", selectedGroupId)
    .eq("user_id", user.id)
    .select("user_id");
  if (error || !left || left.length === 0) {
    setText("settings-status", "Could not leave: " + (error ? error.message : "no membership row was updated."));
    return;
  }
  const leftGroupId = selectedGroupId;
  selectedGroupId = null;
  selectedProposalId = null;
  // G3 fix round 2: the group just left is no longer an explicit
  // choice — let the next load restore from storage (or fall back).
  groupChosenExplicitly = false;
  // G3 fix round 3: forget the stored selection for the group just
  // left, so a later load never restores a group with no membership.
  if (leftGroupId) forgetSelectedGroup(user.id, leftGroupId);
  setText("settings-status", "Left the group. You no longer have access to it.");
  await loadAll();
});

// --- Setup / onboarding: mega prompt text + copy ---
// The prompt text lives in mega-prompt.txt (same content as the
// project's MEGA_PROMPT.md, prompt section only), so the website
// onboarding and the repo prompt stay in sync by copying that file
// here when the prompt changes. It is loaded as text, never as HTML.
let megaPromptText = "";
async function loadMegaPrompt() {
  try {
    const res = await fetch("mega-prompt.txt");
    if (!res.ok) throw new Error("fetch failed");
    megaPromptText = await res.text();
    const pre = document.getElementById("mega-prompt-text");
    if (pre) pre.textContent = megaPromptText;
  } catch (e) {
    const pre = document.getElementById("mega-prompt-text");
    if (pre) pre.textContent = "Could not load the mega prompt. Please reload the page.";
  }
}
document.getElementById("btn-copy-mega-prompt").addEventListener("click", async () => {
  if (!megaPromptText) { setText("setup-status", "Mega prompt is still loading — try again in a moment."); return; }
  try { await navigator.clipboard.writeText(megaPromptText); setText("setup-status", "Mega prompt copied. Paste it into a chat with your own Muse, then submit your board token through secure entry when it asks. It will test the connection and set up auto-check itself — no second prompt needed."); }
  catch { setText("setup-status", "Copy failed — select the prompt text below manually."); }
});
loadMegaPrompt();

// Auto-check is built into the mega prompt (Step 5) — there is no
// separate auto-check prompt to load or copy any more. The old
// autocheck-prompt.txt is kept in the repo only as a legacy reference
// and is not loaded by this page.

function showSetupScreen() {
  const btn = document.querySelector('button[data-screen="setup"]');
  if (btn) btn.click();
}

// --- Setup progress: the 5 steps above, in order. Tapping a step
// highlights it and scrolls to that step's detail. This is guidance
// only — it does not track completion server-side, so it never claims
// a step is done when it is not.
function setSetupStep(n) {
  document.querySelectorAll("[data-setup-step]").forEach((b) => {
    const on = b.dataset.setupStep === String(n);
    b.classList.toggle("current", on);
    if (on) b.setAttribute("aria-current", "step"); else b.removeAttribute("aria-current");
  });
}
document.querySelectorAll("[data-setup-step]").forEach((b) => {
  b.addEventListener("click", () => {
    setSetupStep(b.dataset.setupStep);
    const target = document.getElementById("setup-step-" + b.dataset.setupStep);
    if (target) target.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  });
});

// --- username sign-in (G2: real-email login) ---
// Supabase Auth signs in with an email address, not a bare username.
// A user's Auth email is their real email once they have set one
// (at sign-up, or in Settings), or the synthetic
// <username>@muse-friends.test otherwise. The PWA cannot construct
// the email from the username for real-email accounts, and a public
// username -> email lookup would expose every user's real email —
// so sign-in goes through the auth-signin Edge Function, which
// resolves the username server-side and returns a session. The
// email is never exposed to an unauthenticated caller: a failed
// login returns only `invalid_login`, whether the username does not
// exist or the password is wrong.
// Fallback: if the function itself errors (network, 5xx), the PWA
// tries a direct synthetic-email sign-in, so existing synthetic
// accounts keep working even if the function is down. A 400
// `invalid_login` is a credential failure, not an outage, and does
// not fall back.
function usernameToEmail(username) {
  const clean = (username || "").trim().toLowerCase();
  if (!/^[a-z0-9_-]{3,30}$/.test(clean)) return null;
  return clean + "@muse-friends.test";
}
async function signInWithUsername(username, password) {
  const clean = (username || "").trim().toLowerCase();
  if (!/^[a-z0-9_-]{3,30}$/.test(clean)) return { error: { message: "Username must be 3 to 30 characters: letters, numbers, underscore, hyphen." } };
  if (!password) return { error: { message: "Enter your password." } };
  let res = null;
  try {
    res = await fetch(SUPABASE_URL + "/functions/v1/auth-signin", {
      method: "POST",
      headers: { "Content-Type": "application/json", "apikey": SUPABASE_ANON_KEY },
      body: JSON.stringify({ username: clean, password }),
    });
  } catch (e) {
    res = null; // network failure: fall through to the fallback
  }
  if (res && res.ok) {
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    const session = data && data.session;
    if (session && session.access_token && session.refresh_token) {
      const { error } = await client.auth.setSession({ access_token: session.access_token, refresh_token: session.refresh_token });
      if (!error) return { error: null };
    }
    return { error: { message: "Sign-in failed. Try again." } };
  }
  if (res && res.status === 400) {
    return { error: { message: "Invalid username or password." } };
  }
  // The function errored (5xx) or the request failed: fall back to
  // a direct synthetic-email sign-in for accounts that still use
  // one. Real-email accounts cannot sign in this way — they need
  // the function — so a failure here means sign-in is unavailable.
  const email = usernameToEmail(clean);
  if (!email) return { error: { message: "Username must be 3 to 30 characters: letters, numbers, underscore, hyphen." } };
  const { error } = await client.auth.signInWithPassword({ email, password });
  if (error) return { error: { message: "Invalid username or password." } };
  return { error: null };
}
function setAuthStatus(text) {
  const el = document.getElementById("auth-status");
  if (el) el.textContent = text;
}
// G3 fix round 2: the display name is cached for the page session
// too — refreshAuthStatus runs on boot and on every auth event, and
// it used to re-query profiles each time.
let cachedDisplayName = null;
async function refreshAuthStatus() {
  if (!configured || !client) return;
  const user = await currentUser();
  if (user) {
    if (cachedDisplayName === null) {
      const { data: profile } = await client.from("profiles").select("display_name").eq("id", user.id).maybeSingle();
      cachedDisplayName = (profile && profile.display_name) ? profile.display_name : user.email;
    }
    setAuthStatus("Signed in as " + cachedDisplayName);
  } else {
    cachedDisplayName = null;
    setAuthStatus("Not signed in. Test phase: sign in with a username, not an email.");
  }
  await refreshRecoveryEmail();
}
async function doSignUp() {
  if (!configured) { alert("Configure Supabase first."); return; }
  const username = document.getElementById("auth-username").value;
  const password = document.getElementById("auth-password").value;
  const inviteCode = (document.getElementById("auth-invite-code") ? document.getElementById("auth-invite-code").value.trim() : "");
  const recoveryEmail = (document.getElementById("auth-recovery-email") ? document.getElementById("auth-recovery-email").value.trim() : "");
  const email = usernameToEmail(username);
  if (!email) { alert("Username must be 3 to 30 characters: letters, numbers, underscore, hyphen."); return; }
  if (!password || password.length < 8) { alert("Password must be at least 8 characters."); return; }
  if (!inviteCode) { alert("Muse Friends is invite-only: enter a platform invite code, or a group invite token."); return; }
  // Show progress while the sign-up call runs: the function can be
  // slow on a cold start, and a silent button looks broken. Lock the
  // button too, so a second tap cannot create a second account
  // attempt while the first is still in flight.
  const signupBtn = document.getElementById("btn-signup");
  if (signupBtn && signupBtn.disabled) return;
  if (signupBtn) signupBtn.disabled = true;
  setAuthStatus("Creating account… please wait.");
  // Invite-only admission: platform-signup is unauthenticated
  // (verify_jwt false) and creates the account server-side after
  // validating the code. Direct Auth signUp is disabled, so this
  // call cannot be bypassed with the anon key. An optional recovery
  // email (G2) makes the Auth user use that real inbox instead of
  // the synthetic one — without it, a forgotten password cannot be
  // recovered until one is added in Settings.
  const signupBody = { username: username.trim().toLowerCase(), password, invite_code: inviteCode };
  if (recoveryEmail) signupBody.email = recoveryEmail;
  const res = await fetch(SUPABASE_URL + "/functions/v1/platform-signup", {
    method: "POST",
    headers: { "Content-Type": "application/json", "apikey": SUPABASE_ANON_KEY },
    body: JSON.stringify(signupBody),
  });
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  if (!res.ok) {
    alert(data && data.error === "username_taken" ? "That username is already taken." : data && data.error === "invalid_invite" ? "That invite code is invalid, expired, revoked, or already used." : data && data.error === "invalid_email" ? "That recovery email does not look like a real email address." : "Sign-up failed: " + (data && data.error ? data.error : res.status));
    await refreshAuthStatus();
    if (signupBtn) signupBtn.disabled = false;
    return;
  }
  const { error } = await signInWithUsername(username, password);
  if (signupBtn) signupBtn.disabled = false;
  if (error) { alert("Account created, but sign-in failed: " + error.message); return; }
  setAuthStatus("Signed up. Loading your groups.");
  await refreshAuthStatus();
  await loadAll();
  showSetupScreen();
  setSetupStep(2);
  setText("setup-next", "You're signed up — next step: create or join a group (step 2), then generate a board token in Settings (step 3).");
}
async function doSignIn() {
  if (!configured) { alert("Configure Supabase first."); return; }
  const username = document.getElementById("auth-username").value;
  const password = document.getElementById("auth-password").value;
  const { error } = await signInWithUsername(username, password);
  if (error) { alert(error.message); return; }
  await refreshAuthStatus();
  await loadAll();
}
async function doSignOut() {
  if (!configured || !client) return;
  await client.auth.signOut();
  await refreshAuthStatus();
  await loadAll();
}
document.getElementById("btn-signup").addEventListener("click", doSignUp);
document.getElementById("btn-signin").addEventListener("click", doSignIn);
document.getElementById("btn-signout").addEventListener("click", doSignOut);
document.getElementById("form-auth").addEventListener("submit", (e) => { e.preventDefault(); doSignIn(); });

// --- G2: forgot password + reset landing + recovery email ---
// Forgot password: the caller only knows the username. The
// password-reset-request function resolves it server-side and
// always answers with the same generic message, whether the
// username exists or has a recovery email — so the status line
// below never reveals which.
document.getElementById("btn-forgot").addEventListener("click", () => {
  const form = document.getElementById("form-forgot");
  if (form) form.hidden = !form.hidden;
});
document.getElementById("form-forgot").addEventListener("submit", async (e) => {
  e.preventDefault();
  const username = document.getElementById("forgot-username").value;
  setText("forgot-status", "Sending…");
  let res = null;
  try {
    res = await fetch(SUPABASE_URL + "/functions/v1/password-reset-request", {
      method: "POST",
      headers: { "Content-Type": "application/json", "apikey": SUPABASE_ANON_KEY },
      body: JSON.stringify({ username: (username || "").trim().toLowerCase() }),
    });
  } catch (err) { res = null; }
  if (!res) { setText("forgot-status", "Could not reach the server. Try again."); return; }
  let data = null;
  try { data = await res.json(); } catch (err) { data = null; }
  setText("forgot-status", (data && data.message) || "If that username has a recovery email, a reset link has been sent.");
});
// Recovery landing: a reset link lands here with type=recovery in
// the URL hash, and supabase-js establishes the recovery session
// from it. Show the set-a-new-password form; the user is signed in
// on that session, so updateUser works. After a successful change,
// clear the hash so a reload does not re-show the form.
function showResetForm() {
  const box = document.getElementById("reset-password");
  if (box) box.hidden = false;
}
function maybeShowResetForm() {
  if ((window.location.hash || "").includes("type=recovery")) showResetForm();
}
document.getElementById("form-reset-password").addEventListener("submit", async (e) => {
  e.preventDefault();
  const password = document.getElementById("reset-new-password").value;
  if (!password || password.length < 8) { setText("reset-status", "Password must be at least 8 characters."); return; }
  setText("reset-status", "Setting your new password…");
  const { error } = await client.auth.updateUser({ password });
  if (error) { setText("reset-status", "Could not set the new password: " + error.message + " The link may have expired — request a fresh one."); return; }
  setText("reset-status", "Password changed. You are signed in with your new password.");
  if (window.history && window.history.replaceState) {
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
  }
  document.getElementById("reset-new-password").value = "";
  await refreshAuthStatus();
  await loadAll();
});
// Settings — recovery email: shows the current state (none,
// pending confirmation, or set) and lets the owner set or change
// it. The change itself goes through the set-recovery-email
// function, which confirms real-email changes by link and applies
// synthetic-to-real changes immediately (see its header comment).
async function refreshRecoveryEmail() {
  const line = document.getElementById("recovery-email-status");
  if (!line || !configured || !client) return;
  const { data } = await client.auth.getUser();
  const user = data && data.user;
  if (!user) { line.textContent = "Sign in to see your recovery email."; return; }
  if (user.new_email) {
    line.textContent = "Recovery email pending confirmation: " + user.new_email + " — check that inbox and click the link.";
  } else if (user.email && user.email.toLowerCase().endsWith("@muse-friends.test")) {
    line.textContent = "No recovery email set — if you forget your password, there is no way back. Add a real email below.";
  } else if (user.email) {
    line.textContent = "Recovery email set: " + user.email + ". Password resets for this account go there.";
  } else {
    line.textContent = "No recovery email set.";
  }
}
document.getElementById("form-recovery-email").addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = document.getElementById("recovery-email-input").value.trim();
  if (!email) { setText("recovery-email-form-status", "Enter a real email address."); return; }
  setText("recovery-email-form-status", "Saving…");
  const { data, error } = await callFunction("set-recovery-email", { email });
  if (error) {
    setText("recovery-email-form-status", error.message === "invalid_email" ? "That does not look like a real email address." : error.message === "email_rate_limited" ? "Too many emails right now — try again in a bit." : "Could not change your recovery email. Try again, or try a different email.");
    return;
  }
  setText("recovery-email-form-status", (data && data.message) || "Recovery email saved.");
  document.getElementById("recovery-email-input").value = "";
  await refreshRecoveryEmail();
});
document.getElementById("btn-allow-notifications").addEventListener("click", allowNotifications);
document.getElementById("btn-allow-notifications-setup").addEventListener("click", allowNotifications);
document.getElementById("btn-test-notification").addEventListener("click", testNotification);
document.getElementById("form-add-friend").addEventListener("submit", async (e) => {
  e.preventDefault();
  const username = document.getElementById("friend-username").value.trim().toLowerCase();
  if (!username) { setText("add-friend-status", "Enter a username."); return; }
  const btn = e.target.querySelector('button[type="submit"]');
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  setText("add-friend-status", "Sending friend request…");
  const { data, error } = await callFunction("friend-request", { username });
  if (btn) btn.disabled = false;
  if (error) {
    setText("add-friend-status", error.message === "not_found" ? "No user with that username." : error.message === "already_friends" ? "You are already friends." : error.message === "already_pending" ? "A friend request is already pending." : "Could not send: " + error.message);
    return;
  }
  setText("add-friend-status", "Friend request sent to " + (data.username || username) + ".");
  await loadAll();
});
document.getElementById("form-group-with-friends").addEventListener("submit", async (e) => {
  e.preventDefault();
  const name = document.getElementById("group-friends-name").value.trim();
  const handle = document.getElementById("group-friends-handle").value.trim();
  const picked = [...document.querySelectorAll(".friend-pick:checked")].map((cb) => cb.value);
  if (!name) { setText("group-friends-status", "Enter a group name."); return; }
  if (picked.length === 0) { setText("group-friends-status", "Tick at least one friend."); return; }
  const btn = e.target.querySelector('button[type="submit"]');
  if (btn && btn.disabled) return;
  if (btn) btn.disabled = true;
  setText("group-friends-status", "Creating group…");
  const { data, error } = await callFunction("group-with-friends", { name, handle: handle || null, friend_ids: picked });
  if (btn) btn.disabled = false;
  if (error) {
    setText("group-friends-status", error.message === "not_a_friend" ? "One of the people picked is not an accepted friend." : "Could not create group: " + error.message);
    return;
  }
  setText("group-friends-status", "Created group: " + (data.group ? data.group.name : name) + ". Your friends are Members now.");
  await loadAll();
});

// --- Board filters (feature 5) + catchup filter (feature 2) ---
// These only re-render already-loaded posts; they never fetch.
document.getElementById("board-search").addEventListener("input", renderBoardPosts);
document.getElementById("board-status-filter").addEventListener("change", renderBoardPosts);
document.getElementById("board-tag-filter").addEventListener("input", renderBoardPosts);
document.getElementById("catchup-group-filter").addEventListener("change", (e) => {
  catchupFilter = e.target.value || "all";
  renderCatchup();
});

// --- Proposal templates (feature 6a): prefill only, never submit ---
function applyTemplate(kind) {
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const y = tomorrow.getFullYear(), m = String(tomorrow.getMonth() + 1).padStart(2, "0"), d = String(tomorrow.getDate()).padStart(2, "0");
  const day = y + "-" + m + "-" + d;
  const presets = {
    cafe: { title: "Cafe", starts: day + "T14:00", ends: day + "T16:00" },
    dinner: { title: "Dinner", starts: day + "T19:00", ends: day + "T21:00" },
    movie: { title: "Movie", starts: day + "T19:30", ends: day + "T22:00" },
  };
  const p = presets[kind];
  if (!p) return;
  document.getElementById("proposal-title").value = p.title;
  document.getElementById("proposal-starts").value = p.starts;
  document.getElementById("proposal-ends").value = p.ends;
  setText("template-status", "Template applied for " + p.title.toLowerCase() + " tomorrow (" + p.starts.slice(11) + "–" + p.ends.slice(11) + "). Edit the details, then submit — templates never submit by themselves.");
}
document.getElementById("btn-template-cafe").addEventListener("click", () => applyTemplate("cafe"));
document.getElementById("btn-template-dinner").addEventListener("click", () => applyTemplate("dinner"));
document.getElementById("btn-template-movie").addEventListener("click", () => applyTemplate("movie"));

// --- Group rename / delete (feature 3, PWA path) ---
// G5: PWA rename/delete go through board-proxy (rename-group /
// delete-group), exactly like a Muse would — so they write the
// audit_log rows a direct PostgREST write never could (direct
// audit insert is not granted to authenticated users). Owner-only,
// same as before; delete is still a soft delete (deleted_at).
document.getElementById("form-rename-group").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { alert("Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { alert("Sign in and select a group first."); return; }
  const name = document.getElementById("rename-group-name").value.trim();
  if (!name || name.length > 80) { setText("rename-group-status", "Group name must be 1 to 80 characters."); return; }
  const handleRaw = document.getElementById("rename-group-handle").value.trim();
  const body = { action: "rename-group", group_id: selectedGroupId, name };
  if (handleRaw) body.handle = handleRaw.toLowerCase();
  const { error } = await callBoardProxy(body);
  if (error) { setText("rename-group-status", "Could not rename: " + error.message); return; }
  setText("rename-group-status", "Group renamed to " + name + ". This is recorded in the audit log.");
  await loadAll();
});
document.getElementById("btn-delete-group").addEventListener("click", async (e) => {
  if (!configured) { alert("Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { alert("Sign in and select a group first."); return; }
  if (!deleteGroupArmed) {
    deleteGroupArmed = true;
    e.target.textContent = "Confirm delete group?";
    setText("delete-group-status", "Delete this group? This cannot be undone from here — members will lose access, and the group will disappear from everyone's list. Tap the button again to confirm.");
    return;
  }
  deleteGroupArmed = false;
  e.target.textContent = "Delete group";
  const { error } = await callBoardProxy({ action: "delete-group", group_id: selectedGroupId });
  if (error) { setText("delete-group-status", "Could not delete: " + error.message + " (deleting is Owner only.)"); return; }
  const deletedGroupId = selectedGroupId;
  selectedGroupId = null;
  selectedProposalId = null;
  groupChosenExplicitly = false;
  // G3 fix round 3: forget the stored selection for the deleted
  // group, so a later load never restores it.
  if (deletedGroupId) forgetSelectedGroup(user.id, deletedGroupId);
  setText("delete-group-status", "Group deleted. Members no longer have access to it. This is recorded in the audit log.");
  await loadAll();
});

// G3: boot — wait for the session before deciding signed-in vs
// signed-out. The old code called loadAll() immediately, and on a
// fresh page load the session had not restored yet, so the app
// briefly rendered the signed-out empty screens ("Not signed in")
// before the session arrived. Now the status line says "Loading…"
// until the session is known, and sign-in/sign-out changes re-load.
async function boot() {
  if (!configured || !client) {
    await refreshAuthStatus();
    await loadAll();
    return;
  }
  setAuthStatus("Loading…");
  // G3 fix round 2: restore the screen synchronously from storage,
  // before any auth call. The session may not have restored yet, and
  // the old code only tried to restore the screen after getUser()
  // succeeded — on a slow restore it never ran, so the first paint
  // was always Catchup. The screen is only a tab, and the last
  // signed-in user id is stored alongside it, so this never shows
  // another user's screen as data — only which tab was open.
  {
    const lastUser = restoreLastUser();
    if (lastUser) applyStoredScreen(lastUser);
  }
  // G2: a password-reset link lands here with type=recovery in
  // the hash — show the set-a-new-password form even before the
  // auth state settles.
  maybeShowResetForm();
  client.auth.onAuthStateChange((event, session) => {
    if (event === "PASSWORD_RECOVERY") {
      // A password-reset link was followed: show the set-a-new
      // -password form and keep the recovery session.
      showResetForm();
      refreshAuthStatus();
      return;
    }
    if (event === "INITIAL_SESSION" || event === "SIGNED_IN") {
      // The session is known now. INITIAL_SESSION used to be ignored,
      // so a load that ran before the session restored never re-ran
      // and the app sat on the signed-out screen. Cache the user from
      // the session (no network call) and apply the stored screen if
      // boot could not yet.
      if (session && session.user) {
        cachedSessionUser = session.user;
        rememberLastUser(session.user.id);
        applyStoredScreen(session.user.id);
      }
      refreshAuthStatus();
      scheduleRefresh("signed in");
    } else if (event === "SIGNED_OUT") {
      clearCachedUser();
      refreshAuthStatus();
      loadAll();
    }
  });
  await refreshAuthStatus();
  await loadAll();
}
boot();
