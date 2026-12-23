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
// Motion with meaning: the id of the plan the user just confirmed
// by hand — its card animates row → green once, on the next render,
// then the flag clears. Auto-confirmed plans do not animate.
let justConfirmedId = null;
// Threads (V2): which post a reply answers — the selected proposal by
// default, or one of its replies when the user taps that reply's Reply
// button. Reset whenever the proposal changes (see
// clearProposalPanels), so a reply never lands on the previous
// proposal's thread. The label is the "Replying to …" line under the
// reply form; empty means the proposal itself.
let replyTargetId = null;
let replyTargetLabel = "";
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
// Structured pings (V2): true once a load has established the current
// ping_enabled value for the selected group (or that no scope row
// exists yet, so the default on applies). False while unknown, so a
// save never clobbers a saved off with the checkbox default (on).
let pingEnabledKnown = false;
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
// Polls (V2): per-option tallies (post_id -> {optionKey: count}) and
// this user's own vote per poll (post_id -> option key), both built
// from the same board votes query in loadAllInner. Tallies are
// counts only — voter names are not shown on the board (the
// transcript carries names for Muses).
let pollTallies = {};
let myPollVotes = {};
// RSVP/headcount (V2): per-proposal RSVP counts (post_id ->
// {going, maybe, cant, headcount, goingUserIds}) and this user's own
// RSVP per proposal (post_id -> {status, guests}), both built from
// the same board rsvps query in loadAllInner. Counts only — voter
// names are not shown on the board (the detail pane reads them from
// the proxy rsvp-summary action, which resolves names server-side).
// goingUserIds is the list of user ids currently going, so the card
// can say how many required people are attending.
let boardRsvpCounts = {};
// Yes-voters per proposal (post_id -> [user_id]), from the same
// board votes query: the attendee-stack fallback when a confirmed
// plan has no RSVP "going" rows (the common case — confirmed on
// free/busy answers, not RSVPs).
let boardYesVoters = {};
let myRsvps = {};
// Commitment record (V1 finish): my confirmed commitments, read from
// the board-proxy my-commitments action once per load and rendered on
// the Catchup screen. A failed load shows an inline error, never an
// empty list (G12 pattern).
let myCommitmentsCache = [];
let myCommitmentsError = null;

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
// Fix pass: a manual theme control (Light / Dark / System),
// persisted per user like the stored screen and group. "system"
// means no override — the OS setting decides, via the
// prefers-color-scheme media query in style.css. Stored as
// {"theme": mode} under a per-user key; the shared key is the
// signed-out fallback, so a choice made on the landing page (where
// nobody is signed in) still carries into the app, and a choice
// made signed in is written to both keys so the landing matches.
const THEME_KEY = "muse-friends.theme";
const THEME_MODES = ["system", "light", "dark"];
function themeKey(userId) { return userId ? THEME_KEY + ":" + userId : THEME_KEY; }
function readTheme(userId) {
  try {
    if (!window.localStorage) return "system";
    const raw = window.localStorage.getItem(themeKey(userId));
    if (raw) {
      const p = JSON.parse(raw);
      if (p && THEME_MODES.indexOf(p.theme) >= 0) return p.theme;
    }
    if (userId) {
      const g = window.localStorage.getItem(THEME_KEY);
      if (g) {
        const p = JSON.parse(g);
        if (p && THEME_MODES.indexOf(p.theme) >= 0) return p.theme;
      }
    }
    return "system";
  } catch (e) { return "system"; }
}
function writeTheme(userId, mode) {
  try {
    if (!window.localStorage) return;
    window.localStorage.setItem(themeKey(userId), JSON.stringify({ theme: mode }));
    window.localStorage.setItem(THEME_KEY, JSON.stringify({ theme: mode }));
  } catch (e) { /* theme just won't persist */ }
}
function applyTheme(mode) {
  if (THEME_MODES.indexOf(mode) < 0) mode = "system";
  if (typeof document !== "undefined" && document.documentElement) {
    if (mode === "dark" || mode === "light") document.documentElement.setAttribute("data-theme", mode);
    else document.documentElement.removeAttribute("data-theme");
  }
  // Keep the browser chrome colour in step with the resolved theme.
  const dark = mode === "dark" || (mode === "system" && typeof window !== "undefined" && window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
  if (typeof document !== "undefined" && document.querySelectorAll) {
    document.querySelectorAll('meta[name="theme-color"]').forEach(function (m) {
      m.setAttribute("content", dark ? "#1d1a16" : "#f7f5f1");
      m.removeAttribute("media");
    });
    // Every theme control on the page shows the same value.
    document.querySelectorAll(".theme-select").forEach(function (s) { s.value = mode; });
  }
}
function setTheme(mode) {
  if (THEME_MODES.indexOf(mode) < 0) mode = "system";
  writeTheme(currentUserId, mode);
  applyTheme(mode);
}
function wireThemeControls() {
  if (typeof document === "undefined" || !document.querySelectorAll) return;
  document.querySelectorAll(".theme-select").forEach(function (s) {
    s.addEventListener("change", function () { setTheme(s.value); });
  });
  // In system mode the OS setting still decides, so re-apply when
  // it changes while the page is open (the CSS follows on its own;
  // this keeps the theme-color meta in step).
  if (typeof window !== "undefined" && window.matchMedia) {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    if (mq && mq.addEventListener) mq.addEventListener("change", function () { applyTheme(readTheme(currentUserId)); });
  }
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
  // Overhaul: on a wide screen the board and the proposal sit side
  // by side, so the slot summary is visible from the Board screen
  // too. On a phone the proposal panel is hidden, so loading the
  // summary there would still cost two cold calls for nothing.
  proposalScreenActive = (name === "proposal") || (name === "board" && window.matchMedia && window.matchMedia("(min-width: 1024px)").matches);
  if (proposalScreenActive) refreshSlotSummary();
  if (proposalScreenActive) refreshRsvpSection();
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
  pollTallies = {};
  myPollVotes = {};
  boardRsvpCounts = {};
  boardYesVoters = {};
  myRsvps = {};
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
  // RSVP/headcount (V2): the panels are cleared, so the RSVP
  // section must load again for the new proposal when its screen
  // opens — same rule as the slot summary.
  renderList("list-rsvp", [], "Loading RSVPs…");
  setText("rsvp-status", "");
  // Agree a backup plan in advance / Plans that change get
  // re-checked (§11 V2 fix pass): the edit and backup status
  // lines belong to the old proposal — clear them with the panels,
  // so a stale switch/edit error from one proposal cannot still
  // show when another is opened.
  setText("edit-proposal-status", "");
  setText("backup-status", "");
  rsvpSummaryForProposal = null;
  rsvpSummaryCache = null;
  // "I can come if…" (§11 V2): the unsaved condition belongs to the
  // old proposal — clear it with the panels, like the per-proposal
  // guards above.
  dirtyRsvpCondition = null;
  // Agree a backup plan in advance (§11 V2): the unsaved backup
  // plan belongs to the old proposal — clear it with the panels,
  // so the next proposal's form fills fresh instead of keeping
  // stale values (and the backup section hides until the detail
  // renderer shows it again for a proposal this user may edit).
  backupProposalForId = null;
  dirtyBackupProposal = false;
  // Plans that change get re-checked (§11 V2): the unsaved edit
  // belongs to the old proposal — clear it with the panels, so the
  // next proposal's form fills fresh instead of keeping stale
  // values (and the edit section hides until the detail renderer
  // shows it again for a proposal this user may edit).
  editProposalForId = null;
  dirtyEditProposal = false;
  // Permission per request (§11 V2): the panels are cleared, so the
  // permissions section must load again for the new proposal — same
  // rule as the RSVP summary above. Without this reset, switching
  // proposals would keep showing the previous proposal's
  // permissions (and check line) as if they belonged to the new one.
  planPermissionsForProposal = null;
  setText("proposal-slot-status", "");
  setConflictStatus("");
  // Focus pass (G7): the household verdict belongs to the old
  // proposal — clear it with the panels.
  householdVerdictForProposal = null;
  setText("proposal-household-verdict", "");
  setText("proposal-status", "");
  // G3 fix round 2: the panels are cleared, so the slot summary must
  // load again for the new proposal when its screen opens.
  slotSummaryForProposal = null;
  // Threads (V2): a reply target belongs to one proposal's thread —
  // reset it on switch, or a reply could land on the previous
  // proposal's thread.
  replyTargetId = null;
  replyTargetLabel = "";
  updateReplyTargetLine();
}
// G3 fix round: keep the last-updated line visible while a refresh
// runs, with a "checking…" state, instead of hiding it. The old
// Refresh handler replaced the line with a bare "Checking…" and
// a slow load left it looking blank.
function setBoardChecking() {
  const el = document.getElementById("board-updated-at");
  if (!el) return;
  el.textContent = lastRefreshAt
    ? ("Checking for changes… (last updated " + formatWhen(lastRefreshAt.toISOString()) + ")")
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

// Focus pass (G3): the slot-summary conflict line is mirrored above
// the Confirm button, so the free-count/conflict state is visible
// before the tap — the Confirm handler and the server 409 backstop
// are unchanged. Every writer of #proposal-conflict-status goes
// through here, including the clear in clearProposalPanels.
function setConflictStatus(text) {
  setText("proposal-conflict-status", text);
  setText("proposal-pre-confirm-hint", text);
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

// Threads (V2): render one proposal's discussion as a nested thread
// — indent by depth, author + time on every reply, a Reply button
// on each reply (receipts are not answerable). One render from one
// cached tree: the tree is passed in whole, so a refresh never shows
// a half-loaded thread (the RSVP fresh-load lesson). Indent is
// capped at 5 levels (80px); deeper replies sit at the same indent
// with their "in reply to" context in the line above them — nothing
// is hidden. All text is inserted as text nodes, never as markup.
function renderThreadList(thread) {
  const el = document.getElementById("list-replies");
  if (!el) return;
  el.replaceChildren();
  if (!thread || thread.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No replies yet.";
    el.appendChild(li);
    return;
  }
  const build = (nodes, parentUl) => {
    for (const n of nodes) {
      const li = document.createElement("li");
      li.style.marginLeft = (Math.min(n.depth || 1, 5) - 1) * 16 + "px";
      const who = n.author_name || "someone";
      const when = n.created_at ? formatWhen(n.created_at) : "";
      const kind = n.type === "receipt" ? " recorded a receipt for" : "";
      li.textContent = who + (when ? " · " + when : "") + kind + ": " + (n.body || n.title || "(reply)");
      if (n.type !== "receipt") {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.textContent = "Reply";
        btn.addEventListener("click", () => {
          replyTargetId = n.id;
          replyTargetLabel = who + ": " + (n.body || n.title || "reply").slice(0, 80);
          updateReplyTargetLine();
          const input = document.getElementById("reply-body");
          if (input) input.focus();
        });
        li.appendChild(document.createTextNode(" "));
        li.appendChild(btn);
      }
      parentUl.appendChild(li);
      if (n.children && n.children.length > 0) build(n.children, parentUl);
    }
  };
  build(thread, el);
}

// Threads (V2): the "Replying to …" line under the reply form. Empty
// target means the proposal itself — the line then reads plainly so
// the user always knows where a reply will land.
function updateReplyTargetLine() {
  const line = document.getElementById("reply-target-line");
  const cancel = document.getElementById("btn-reply-target-cancel");
  if (line) {
    const small = line.querySelector("small");
    if (small) small.textContent = replyTargetId ? ("Replying to " + replyTargetLabel) : "Replying to the proposal.";
  }
  if (cancel) cancel.style.display = replyTargetId ? "" : "none";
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
  try { return new Date(iso).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); } catch (e) { return iso; }
}
function formatSlotTime(iso) {
  try { return new Date(iso).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" }); } catch (e) { return iso; }
}
// Overhaul: one time format everywhere — "Nov 6, 2:30 PM", no
// seconds, no leading zero. Every date/time on the board, in
// commitments, and in the transcript goes through this.
function formatWhen(iso) {
  try { return new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); } catch (e) { return iso; }
}
// A confirmed plan's when-line: "Sat, Nov 7 · 2:00 PM – 3:00 PM".
// Date and time are joined with a middle dot, never a comma, so
// the card line reads the same in the list and in the detail.
function formatDateTime(iso) {
  try {
    const d = new Date(iso);
    return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" }) + " · " + d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  } catch (e) { return iso; }
}
function formatPlanWhen(p) {
  const s = p.data && p.data.starts_at, e = p.data && p.data.ends_at;
  if (!s) return "date not recorded";
  const start = formatDateTime(s);
  if (!e) return start;
  const sameDay = new Date(e).toDateString() === new Date(s).toDateString();
  let endTime = "";
  try { endTime = new Date(e).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); } catch (err) { endTime = ""; }
  return sameDay && endTime ? (start + " – " + endTime) : (start + " – " + formatDateTime(e));
}

// Overhaul: one builder for the confirmed-plan card, used by the
// board list and by the proposal detail — the same card in both
// places. statusSuffix is the plain-text line after "Confirmed"
// (who/when/counts on the board, replies/votes in the detail).
// onSelect adds the "View proposal" button; the detail omits it.
// Meta lines wrap as whole segments, never mid-phrase: split a
// separator-joined status string into nowrap spans, so "votes yes 0 /
// maybe 0 / no 0" stays on one line and wraps as a unit. The default
// separator is " · "; callers that must not carry a dot-joined meta
// string (gate 63) pass their own, e.g. ", ".
function appendMetaSegments(parent, text, sep) {
  const joiner = sep === undefined ? " · " : sep;
  const segs = String(text || "").split(joiner).map((s) => s.trim()).filter(Boolean);
  segs.forEach((seg, i) => {
    if (i > 0) parent.appendChild(document.createTextNode(joiner));
    const span = document.createElement("span");
    span.className = "plan-status-seg";
    span.textContent = seg;
    parent.appendChild(span);
  });
}
// Auto-confirm rules, security audit item 5 (8 Nov 2026): the plain
// words for a confirmation's attribution — the server's confirmed_by
// on a post ({actor_name, rule_id}) or on a digest entry. A rule
// confirmation names the rule; a manual one names only the person.
// Posts confirmed before this shipped carry no confirmed_by and
// render nothing.
function confirmedByPhrase(cb) {
  if (!cb || !cb.actor_name) return "";
  return "Confirmed by " + cb.actor_name + (cb.rule_id ? "’s auto-confirm rule “" + cb.rule_id + "”" : "");
}
function confirmedByText(p) {
  return confirmedByPhrase(p && p.confirmed_by);
}
function buildPlanCard(p, statusSuffix, onSelect) {
  const card = document.createElement("div");
  card.className = "plan-card" + (p.id === justConfirmedId ? " just-confirmed" : "");
  const h = document.createElement("h3");
  h.textContent = p.title || "(untitled)";
  card.appendChild(h);
  const whenEl = document.createElement("p");
  whenEl.className = "plan-when";
  whenEl.textContent = formatPlanWhen(p);
  card.appendChild(whenEl);
  if (p.data && p.data.venue) {
    const venueEl = document.createElement("p");
    venueEl.className = "plan-venue";
    venueEl.textContent = p.data.venue;
    card.appendChild(venueEl);
  }
  // Poster card: the attendees are names, not just a count — the
  // first three going, then +N. RSVP "going" is the firm signal;
  // a plan with no RSVPs (confirmed on free/busy answers, the
  // common case — testgroup's confirmed plans have zero RSVP
  // rows) falls back to the yes-voters and then the proposer, who
  // recorded free for the window as a sharer. Names that never
  // resolve are skipped — the counts stay in the status line.
  const rc = boardRsvpCounts[p.id];
  const goingIds = (rc && rc.goingUserIds) || [];
  const yesIds = boardYesVoters[p.id] || [];
  const seenGoing = new Set();
  const goingNames = [];
  for (const id of [...goingIds, ...yesIds, p.author_id]) {
    if (!id || seenGoing.has(id)) continue;
    seenGoing.add(id);
    const n = postAuthorNames[id];
    if (n) goingNames.push(n);
  }
  if (goingNames.length > 0) {
    const att = document.createElement("p");
    att.className = "plan-attendees";
    const shown = goingNames.slice(0, 3);
    att.textContent = "Going: " + shown.join(", ") + (goingNames.length > 3 ? " +" + (goingNames.length - 3) : "");
    card.appendChild(att);
  }
  const st = document.createElement("p");
  st.className = "plan-status";
  const pill = document.createElement("span");
  pill.className = "plan-pill";
  const strong = document.createElement("strong");
  strong.textContent = "Confirmed";
  pill.appendChild(strong);
  st.appendChild(pill);
  // Status text: the replies and vote counts on the card, kept in
  // the same order as the board row so the two agree — as whole
  // segments, so the line wraps between segments, never mid-phrase.
  appendMetaSegments(st, statusSuffix);
  card.appendChild(st);
  // Security audit item 5 (8 Nov 2026): a confirmed proposal says
  // who confirmed it and whether a rule did it — the server's
  // confirmed_by on the post. A rule confirmation reads
  // "Confirmed by <name>'s auto-confirm rule "<id>""; a manual
  // one reads "Confirmed by <name>".
  const byText = confirmedByText(p);
  if (byText) {
    const byEl = document.createElement("p");
    byEl.className = "plan-confirmed-by";
    byEl.textContent = byText;
    card.appendChild(byEl);
  }
  if (onSelect) {
    const view = document.createElement("button");
    view.type = "button";
    view.textContent = "View proposal";
    view.addEventListener("click", onSelect);
    card.appendChild(view);
  }
  return card;
}

// Board filters (feature 5): client-side only, over posts already
// loaded for the selected group. No new API call, no new endpoint.
// --- Polls (V2) ---
// A poll is a board post of type 'poll': a question with 2-10
// options, an optional deadline, and an optional agreed decision
// rule. It never confirms a plan. Tallies come from pollTallies /
// myPollVotes, built from the board votes query in loadAllInner.
function pollOptions(p) { return (p.data && Array.isArray(p.data.options)) ? p.data.options : []; }
function pollOutcome(p) { return (p.data && p.data.outcome) || null; }
function pollRule(p) { return (p.data && p.data.decision_rule) || null; }
function pollPastDeadline(p) { return !!(p.data && p.data.deadline && new Date(p.data.deadline) <= new Date()); }
function pollIsOpen(p) { return p.type === "poll" && p.status === "proposed" && !pollPastDeadline(p); }
function pollRuleText(p) {
  const r = pollRule(p);
  if (!r) return "No decision rule — closed manually.";
  if (r.type === "first_to") return "First option to " + r.threshold + " vote" + (r.threshold === 1 ? "" : "s") + " wins.";
  if (r.type === "most_votes_by") return "Most votes by the deadline wins.";
  if (r.type === "majority") return "An option with more than half of the group's votes wins.";
  if (r.type === "unanimous") return "Everyone voting for the same option wins.";
  if (r.type === "host_decides") return "The group Owner or Admin decides the winner.";
  return "Decision rule: " + r.type + ".";
}
// Only the poll's creator, the group Owner, or an Admin may close
// it — the same rule the server enforces, so the Close controls
// are only shown to someone who may use them.
function pollCanClose(p) {
  if (!currentUserId) return false;
  if (p.author_id === currentUserId) return true;
  const m = selectedMembership();
  return !!m && (m.role === "Owner" || m.role === "Admin");
}
function buildPollCard(p, onSelect) {
  const card = document.createElement("div");
  card.className = "poll-card";
  const who = postAuthorNames[p.author_id] || "someone";
  const when = p.created_at ? formatWhen(p.created_at) : "";
  const open = pollIsOpen(p);
  const title = document.createElement("p");
  title.textContent = "Poll — " + (p.title || "(untitled)") + " [" + (p.status === "archived" ? "closed" : open ? "open" : "voting ended") + "]";
  card.appendChild(title);
  const meta = document.createElement("p");
  meta.textContent = who + (when ? " · " + when : "") + (p.data && p.data.deadline ? " · closes " + formatWhen(p.data.deadline) : "") + " · " + pollRuleText(p);
  card.appendChild(meta);
  if (p.body) { const note = document.createElement("p"); note.textContent = p.body; card.appendChild(note); }
  const tally = pollTallies[p.id] || {};
  const myKey = myPollVotes[p.id];
  for (const o of pollOptions(p)) {
    const row = document.createElement("div");
    const label = document.createElement("span");
    label.textContent = o.label + ": " + (tally[o.key] || 0) + (myKey === o.key ? " (your vote)" : "");
    row.appendChild(label);
    const vb = document.createElement("button");
    vb.type = "button";
    vb.textContent = "Vote";
    vb.disabled = !open;
    vb.addEventListener("click", (e) => votePoll(p.id, o.key, e.target));
    row.appendChild(vb);
    card.appendChild(row);
  }
  const out = pollOutcome(p);
  // Honest state label: an open poll you have not voted on says so.
  if (open && myKey === undefined) {
    const label = document.createElement("p");
    label.className = "state-label";
    label.textContent = "awaiting your vote";
    card.appendChild(label);
  }
  if (p.status === "archived" && out) {
    const ol = document.createElement("p");
    if (out.winner) ol.textContent = "Outcome: " + (out.winner_label || out.winner) + " won" + (out.rule ? " (" + out.rule + ")" : "") + ".";
    else if (out.tie && out.tie.length > 1) ol.textContent = "Outcome: tie between " + out.tie.map((k) => { const f = pollOptions(p).find((o) => o.key === k); return f ? f.label : k; }).join(" and ") + " — no winner.";
    else ol.textContent = "Outcome: closed without a winner.";
    card.appendChild(ol);
  }
  // Focus pass (G12): a closed poll with a winner becomes a plan —
  // prefill the propose form with the winner as the title (the
  // applyTemplate prefill pattern). No action on open polls: only a
  // closed poll has an outcome with a winner.
  if (p.status === "archived" && out && out.winner) {
    const winnerLabel = out.winner_label || (pollOptions(p).find((o) => o.key === out.winner) || {}).label || out.winner;
    const pb = document.createElement("button");
    pb.type = "button";
    pb.textContent = "Propose the winning option";
    pb.addEventListener("click", () => {
      showScreen("board");
      setComposerTool("create-proposal");
      const titleEl = document.getElementById("proposal-title");
      if (titleEl) titleEl.value = winnerLabel;
      setText("template-status", "Prefilled from the poll winner — edit the details, then submit.");
    });
    card.appendChild(pb);
  }
  if (p.status === "proposed" && pollCanClose(p)) {
    const closeRow = document.createElement("div");
    const sel = document.createElement("select");
    const ph = document.createElement("option");
    ph.value = "";
    ph.textContent = "Close — choose how…";
    sel.appendChild(ph);
    for (const o of pollOptions(p)) {
      const opt = document.createElement("option");
      opt.value = o.key;
      opt.textContent = "Winner: " + o.label;
      sel.appendChild(opt);
    }
    const nw = document.createElement("option");
    nw.value = "no-winner";
    nw.textContent = "Close with no winner";
    sel.appendChild(nw);
    const ab = document.createElement("option");
    ab.value = "abandon";
    ab.textContent = "Abandon the poll";
    sel.appendChild(ab);
    closeRow.appendChild(sel);
    const cb = document.createElement("button");
    cb.type = "button";
    cb.textContent = "Close poll";
    cb.addEventListener("click", (e) => closePoll(p.id, sel, e.target));
    closeRow.appendChild(cb);
    card.appendChild(closeRow);
    // Focus pass (G13): say what closing does — "Abandon" vs
    // "Close with no winner" — and show the decision rule at close
    // time. With a rule set, "Close with no winner" abandons the
    // poll (the rule must settle it); without a rule it closes
    // plainly. Close semantics are unchanged.
    const closeHint = document.createElement("p");
    closeHint.textContent = "Closing with a winner records the decision. \u201cClose with no winner\u201d ends the poll undecided" + (pollRule(p) ? " — with a decision rule set, it abandons the poll instead" : "") + "; \u201cAbandon the poll\u201d discards it as abandoned. Rule: " + pollRuleText(p);
    card.appendChild(closeHint);
  }
  // Replies live on the Proposal screen; a poll card on the board
  // offers the same jump a proposal row does.
  if (onSelect) {
    const rb = document.createElement("button");
    rb.type = "button";
    rb.textContent = "View replies";
    rb.addEventListener("click", onSelect);
    card.appendChild(rb);
  }
  return card;
}
// Polls (V2): the Proposal screen's vote/confirm/reject buttons
// belong to proposals. A selected poll shows its own card with
// Vote buttons instead — the proposal buttons must not be offered
// for a poll (the server would refuse them anyway, but the UI must
// not offer an action it cannot take).
function setProposalActionButtons(isProposal) {
  for (const id of ["btn-vote-yes", "btn-vote-maybe", "btn-vote-no", "btn-confirm", "btn-counter", "btn-reject"]) {
    const el = document.getElementById(id);
    if (el) el.style.display = isProposal ? "" : "none";
  }
  const rr = document.getElementById("reject-reason");
  if (rr && rr.parentElement) rr.parentElement.style.display = isProposal ? "" : "none";
}
// One vote in flight per poll, so a double-tap cannot send two
// votes while the first is still going out. No spinner, no busy
// text — the tally below moves at once instead.
let votePollInflight = {};
// A vote in flight, kept so a background refresh (realtime event,
// 30s poll, focus, sign-in) that runs loadAll while the vote is
// still going out cannot wipe the optimistic tally: loadAll
// rebuilds tallies from the server rows, which do not have the
// vote yet, so the pending vote is re-applied on top (see the
// rebuild in loadAllInner). Deleted when the vote settles.
let votePollPending = {};
async function votePoll(pollId, key, btn) {
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("board-filter-status", "Sign in and select a group first."); return; }
  if (votePollInflight[pollId]) return;
  votePollInflight[pollId] = true;
  // Optimistic: the tally moves at once, no spinner. The server
  // confirms it on the next load; a failure puts the true tally
  // back and says so.
  const prevTally = pollTallies[pollId] ? { ...pollTallies[pollId] } : {};
  const prevMine = myPollVotes[pollId];
  const t = pollTallies[pollId] || (pollTallies[pollId] = {});
  if (prevMine !== undefined && t[prevMine] !== undefined) t[prevMine] = Math.max(0, t[prevMine] - 1);
  t[key] = (t[key] || 0) + 1;
  myPollVotes[pollId] = key;
  votePollPending[pollId] = { key, prevMine };
  const refreshPollCards = () => {
    renderBoardPosts();
    // The detail shows the same poll card — re-render it too when
    // this poll is the selected one, so the vote lands there as
    // well as on the board.
    const detailEl = document.getElementById("proposal-detail");
    if (detailEl && selectedProposalId === pollId) {
      const post = postsCache.find((x) => x.id === pollId);
      if (post && post.type === "poll") {
        detailEl.replaceChildren();
        detailEl.appendChild(buildPollCard(post));
      }
    }
  };
  refreshPollCards();
  try {
    const { error, data } = await callBoardProxy({ action: "vote", group_id: selectedGroupId, post_id: pollId, choice: key });
    if (error) {
      if (prevMine === undefined) delete myPollVotes[pollId];
      else myPollVotes[pollId] = prevMine;
      pollTallies[pollId] = prevTally;
      refreshPollCards();
      setText("board-filter-status", "Could not vote: " + error.message);
      return;
    }
    if (data && data.poll_closed && data.outcome) {
      setText("board-filter-status", data.outcome.winner_label ? "Your vote closed the poll — " + data.outcome.winner_label + " won." : "Your vote closed the poll — no winner.");
    }
    await loadAll();
  } finally {
    delete votePollInflight[pollId];
    delete votePollPending[pollId];
  }
}
async function closePoll(pollId, selectEl, btn) {
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("board-filter-status", "Sign in and select a group first."); return; }
  const choice = selectEl ? selectEl.value : "";
  if (!choice) { setText("board-filter-status", "Choose how to close the poll first."); return; }
  await withBusy(btn, "Closing…", async () => {
    const body = { action: "close-poll", post_id: pollId };
    if (choice === "abandon") body.abandon = true;
    else if (choice === "no-winner") {
      // A poll with an agreed rule can only end without a winner
      // by abandoning it; a rule-free poll closes plainly.
      const p = postsCache.find((x) => x.id === pollId);
      if (p && pollRule(p)) body.abandon = true;
    } else body.winning_option = choice;
    const { error } = await callBoardProxy(body);
    if (error) { setText("board-filter-status", "Could not close the poll: " + error.message); return; }
    setText("board-filter-status", "Poll closed.");
    await loadAll();
  });
}

// --- RSVP/headcount (V2) ---
// An RSVP is one member's answer to a proposal: going / maybe /
// can't go, with an optional headcount (+N guests). The minimum-
// attendance requirement lives on the proposal as data.attendance
// {required_user_ids, min_headcount}. The rollup here is display
// only — the server computes the authoritative one for the confirm
// gate and for rsvp-summary. The wording of the minimum line is one
// function (rsvpMinimumLine) shared by the card and the detail pane,
// so the board, the detail, and the transcript cannot disagree.
// "Maybe" never counts toward headcount; a "can't go" has 0 guests.
function rsvpMinimumLine(reqGoing, reqTotal, minHead, headcount, met) {
  return "Minimum: " + reqGoing + " of " + reqTotal + " required attending" + (minHead !== null && minHead !== undefined ? ", headcount " + headcount + " of " + minHead : "") + " — " + (met ? "minimum met" : "not yet");
}
function rsvpCountsText(p) {
  const c = boardRsvpCounts[p.id];
  if (!c || (c.going === 0 && c.maybe === 0 && c.cant === 0 && (c.conditional || 0) === 0)) return "";
  return "RSVP: " + c.going + " going · " + c.maybe + " maybe · " + c.cant + " can't go" + ((c.conditional || 0) > 0 ? " · " + c.conditional + " conditional" : "") + " · headcount " + c.headcount;
}
function rsvpMinimumText(p) {
  const att = p.data && p.data.attendance;
  if (!att) return "";
  const reqIds = Array.isArray(att.required_user_ids) ? att.required_user_ids : [];
  const minHead = typeof att.min_headcount === "number" && att.min_headcount > 0 ? att.min_headcount : null;
  if (reqIds.length === 0 && minHead === null) return "";
  const c = boardRsvpCounts[p.id] || { going: 0, headcount: 0, goingUserIds: [] };
  const goingIds = new Set(c.goingUserIds || []);
  const reqGoing = reqIds.filter((id) => goingIds.has(id)).length;
  const met = reqIds.every((id) => goingIds.has(id)) && (minHead === null || c.headcount >= minHead);
  return rsvpMinimumLine(reqGoing, reqIds.length, minHead, c.headcount, met);
}
function rsvpCardText(p) {
  const ct = rsvpCountsText(p);
  const mt = rsvpMinimumText(p);
  if (!ct && !mt) return "";
  return (ct ? " · " + ct : "") + (mt ? " · " + mt : "");
}
// Only the proposal's creator, the group Owner, or an Admin may set
// the attendance requirement — the same rule the server enforces, so
// the requirement form is only shown to someone who may use it.
function rsvpCanSetRequirement(p) {
  if (!currentUserId) return false;
  if (p.author_id === currentUserId) return true;
  const m = selectedMembership();
  return !!m && (m.role === "Owner" || m.role === "Admin");
}
// Pure: one per-person RSVP line — "lcw — going (+2 guests)".
// Shared by rsvpSummaryLines and the detail builder below, so the
// two renders cannot drift apart.
function rsvpPersonLine(r) {
  // "I can come if…" (§11 V2): the condition is shown so the group
  // can see what is needed — same order as the transcript
  // ("going (if …) (+2 guests)"), so the two renders cannot drift.
  const cond = (r.condition ?? null) === "" ? null : (r.condition ?? null);
  const condPart = r.status === "going" && cond !== null ? (r.condition_resolved === true ? " (if " + cond + " — sorted)" : " (if " + cond + ")") : "";
  return (r.name || "someone") + " — " + (r.status === "going" ? "going" : r.status === "maybe" ? "maybe" : "can't go") + condPart + (r.status === "going" && r.guests > 0 ? " (+" + r.guests + (r.guests === 1 ? " guest)" : " guests)") : "");
}
// Pure: format one rsvp-summary response into plain lines for the
// detail pane — totals, the minimum line, then one line per person.
// Kept as a named function so the harness can call it directly.
function rsvpSummaryLines(summary) {
  if (!summary) return [];
  const lines = ["Going: " + summary.going + " · Maybe: " + summary.maybe + " · Can't go: " + summary.cant + ((summary.conditional || 0) > 0 ? " · Conditional: " + summary.conditional : "") + " · Headcount: " + summary.headcount];
  if (summary.attendance) lines.push(rsvpMinimumLine(summary.attendance.required_going, summary.attendance.required_total, summary.attendance.min_headcount, summary.headcount, summary.attendance.minimum_met));
  for (const r of summary.rsvps || []) lines.push(rsvpPersonLine(r));
  return lines;
}
function rsvpStatusText(status, guests, cond) {
  // "I can come if…" (§11 V2): the caller's own condition, when
  // there is one — cond is {condition, condition_resolved}.
  const condPart = status === "going" && cond && cond.condition ? (cond.condition_resolved ? " (if " + cond.condition + " — sorted)" : " (if " + cond.condition + ")") : "";
  return status === "going" ? "going" + condPart + (guests > 0 ? " (+" + guests + (guests === 1 ? " guest)" : " guests)") : "") : status === "maybe" ? "maybe" : "can't go";
}
// The detail pane's RSVP section. Totals, the minimum line, and this
// user's own RSVP render at once from the board counts loaded in
// loadAllInner; the per-person rows come from the proxy rsvp-summary
// action (names resolved server-side), loaded on demand like the slot
// summary — only while the Proposal screen is showing, and only once
// per selected proposal (rsvpSummaryForProposal guards the refetch).
// RSVP fix (6 Nov 2026): the guard must not wipe the rows. The old
// code re-rendered the totals-only lines on EVERY call and returned
// early on the guard, so any second refresh (queued refresh from a
// realtime event, the poll timer, a focus event) erased the
// per-person rows until the next save — the live browser proved it
// twice. The last fetched summary is now cached (rsvpSummaryCache)
// and every render builds one line set through rsvpSectionLines —
// totals + minimum + Your RSVP + cached per-person rows — so the rows
// survive refreshes. The post-fetch render used to drop the "Your
// RSVP" line (rsvpSummaryLines has no such line); it now goes
// through the same builder, so both renders agree.
let rsvpSummaryForProposal = null;
let rsvpSummaryCache = null; // { proposalId, summary } — last fetched rollup
let proposalAnswersCache = null; // { proposalId, line } — last fetched three-answers line
function rsvpSectionLines(proposal) {
  const lines = [];
  const c = boardRsvpCounts[proposal.id];
  if (c && (c.going > 0 || c.maybe > 0 || c.cant > 0 || (c.conditional || 0) > 0)) {
    lines.push("Going: " + c.going + " · Maybe: " + c.maybe + " · Can't go: " + c.cant + ((c.conditional || 0) > 0 ? " · Conditional: " + c.conditional : "") + " · Headcount: " + c.headcount);
    const mt = rsvpMinimumText(proposal);
    if (mt) lines.push(mt);
  } else {
    lines.push("No RSVPs yet.");
  }
  const mine = myRsvps[proposal.id];
  if (mine) lines.push("Your RSVP: " + rsvpStatusText(mine.status, mine.guests, mine) + ".");
  // Free is not the same as willing (§11 V2): the three answers as
  // counts, from proposal-answers. The line is omitted when the
  // fetch errored (e.g. the flag is off) — never a default.
  if (proposalAnswersCache && proposalAnswersCache.proposalId === proposal.id && proposalAnswersCache.line) lines.push(proposalAnswersCache.line);
  if (rsvpSummaryCache && rsvpSummaryCache.proposalId === proposal.id) {
    for (const r of rsvpSummaryCache.summary.rsvps || []) lines.push(rsvpPersonLine(r));
  }
  return lines;
}
// Prefill the RSVP form inputs from the saved state, so a fresh load
// shows what is already set instead of blank fields. Never clobber
// an input the user is typing in right now — a refresh must not eat
// in-progress input.
// "I can come if…" (§11 V2): unsaved condition input, snapshotted
// on input and re-applied after a rebuild, so a realtime refresh
// never clobbers it (the dirtyLimits lesson). Cleared on a
// successful save and on proposal switch (clearProposalPanels).
let dirtyRsvpCondition = null; // { proposalId, condition }
function snapshotRsvpConditionForm() {
  if (!selectedProposalId) return;
  const el = document.getElementById("rsvp-condition");
  if (!el) return;
  dirtyRsvpCondition = { proposalId: selectedProposalId, condition: el.value };
}
function applyDirtyRsvpCondition() {
  if (!dirtyRsvpCondition || dirtyRsvpCondition.proposalId !== selectedProposalId) return;
  const el = document.getElementById("rsvp-condition");
  if (el) el.value = dirtyRsvpCondition.condition;
}
function prefillRsvpForm(proposal) {
  const guestsInput = document.getElementById("rsvp-guests");
  const mine = myRsvps[proposal.id];
  if (guestsInput && document.activeElement !== guestsInput) guestsInput.value = mine ? String(mine.guests || 0) : "0";
  const condInput = document.getElementById("rsvp-condition");
  if (condInput && document.activeElement !== condInput) condInput.value = mine && mine.condition ? mine.condition : "";
  // Re-apply unsaved input after the rebuild (dirtyRsvpCondition lesson).
  applyDirtyRsvpCondition();
  const att = proposal.data && proposal.data.attendance;
  const reqIds = att && Array.isArray(att.required_user_ids) ? att.required_user_ids : [];
  const namesInput = document.getElementById("rsvp-required-names");
  if (namesInput && document.activeElement !== namesInput) {
    if (reqIds.length > 0) {
      const names = reqIds.map((id) => postAuthorNames[id]).filter(Boolean);
      // Only write names when every required id resolved — a raw
      // user id in the field would fail the username lookup on save.
      if (names.length === reqIds.length) namesInput.value = names.join(", ");
    } else {
      namesInput.value = "";
    }
  }
  const minInput = document.getElementById("rsvp-min-headcount");
  if (minInput && document.activeElement !== minInput) {
    minInput.value = att && typeof att.min_headcount === "number" && att.min_headcount > 0 ? String(att.min_headcount) : "";
  }
}
async function refreshRsvpSection() {
  const section = document.getElementById("proposal-rsvp-section");
  const proposal = postsCache.find((p) => p.id === selectedProposalId) || null;
  if (!section) return;
  // Permission per request (§11 V2): the per-plan permissions
  // section has its own per-proposal guard (refreshPlanPermissions
  // Section), so it refreshes even when the RSVP fetch is guarded
  // off above — and hides itself when no proposal is selected.
  refreshPlanPermissionsSection();
  if (!proposal || proposal.type !== "proposal") {
    section.style.display = "none";
    rsvpSummaryForProposal = null;
    rsvpSummaryCache = null;
    proposalAnswersCache = null;
    return;
  }
  section.style.display = "";
  renderList("list-rsvp", rsvpSectionLines(proposal), "No RSVPs yet.");
  prefillRsvpForm(proposal);
  renderResolveConditionButton(proposal);
  const form = document.getElementById("rsvp-requirement-form");
  if (form) form.style.display = rsvpCanSetRequirement(proposal) ? "" : "none";
  if (!proposalScreenActive) return;
  if (rsvpSummaryForProposal === proposal.id) return;
  rsvpSummaryForProposal = proposal.id;
  // The RSVP rollup and the three-answers read are independent —
  // fetch them together, like the Settings reads in loadAllInner.
  // proposal-answers is a read, unmetered; when it errors (e.g. the
  // `free_vs_willing` flag is off) the line is omitted, never defaulted.
  const [{ data, error }, { data: ansData, error: ansError }] = await Promise.all([
    callBoardProxy({ action: "rsvp-summary", post_id: proposal.id }),
    callBoardProxy({ action: "proposal-answers", post_id: proposal.id }),
  ]);
  if (selectedProposalId !== proposal.id) return;
  if (!ansError && ansData) {
    const line = proposalAnswersLine(ansData);
    proposalAnswersCache = { proposalId: proposal.id, line };
  } else {
    proposalAnswersCache = null;
  }
  if (error || !data || !data.summary) {
    setText("rsvp-status", error ? ("Could not load RSVPs: " + error.message) : "Could not load RSVPs.");
    renderList("list-rsvp", rsvpSectionLines(proposal), "No RSVPs yet.");
    return;
  }
  rsvpSummaryCache = { proposalId: proposal.id, summary: data.summary };
  renderList("list-rsvp", rsvpSectionLines(proposal), "No RSVPs yet.");
}
async function rsvp(status, btn) {
  const user = await currentUser();
  if (!user || !selectedProposalId) { setText("rsvp-status", "Sign in and select a proposal first."); return; }
  const guestsInput = document.getElementById("rsvp-guests");
  let guests = guestsInput ? parseInt(guestsInput.value, 10) : 0;
  if (isNaN(guests)) guests = 0;
  // A can't-go RSVP always has 0 guests — the server refuses anything
  // else, so the UI never sends it.
  if (status === "cant") guests = 0;
  // "I can come if…" (§11 V2): the condition is sent only when it
  // changed from the stored one — omitting it keeps the stored
  // condition AND its resolved state, so re-saving a sorted
  // condition never un-resolves it. A changed condition (including
  // clearing it to empty) is sent; a maybe/cant sends no condition
  // (the server clears any stored one).
  const mine = myRsvps[selectedProposalId];
  const condInput = document.getElementById("rsvp-condition");
  const condRaw = condInput ? condInput.value.trim() : "";
  const storedCond = mine && mine.condition ? mine.condition : null;
  const condChanged = status === "going" && condRaw !== (storedCond || "");
  await withBusy(btn, "Saving RSVP…", async () => {
    const body = { action: "rsvp", group_id: selectedGroupId, post_id: selectedProposalId, status, guests };
    if (condChanged) body.condition = condRaw;
    const { error } = await callBoardProxy(body);
    if (error) { setText("rsvp-status", "Could not save your RSVP: " + error.message); return; }
    dirtyRsvpCondition = null;
    const effCond = status === "going" ? (condChanged ? (condRaw || null) : storedCond) : null;
    const effResolved = status === "going" ? (condChanged ? false : !!(mine && mine.condition_resolved)) : false;
    setText("rsvp-status", "RSVP saved: " + rsvpStatusText(status, guests, { condition: effCond, condition_resolved: effResolved }) + ".");
    // "I can come if…" (§11 V2, T30b): the section re-fetch below
    // renders from myRsvps, which loadAll has not refreshed yet —
    // update it optimistically from the values just saved, so the
    // Your-RSVP line and the resolve button are right immediately.
    myRsvps[selectedProposalId] = { status, guests, condition: effCond, condition_resolved: effResolved };
    // Section first, then the whole board (the PWA lesson): the
    // section re-fetch shows the fresh per-person lines immediately.
    rsvpSummaryForProposal = null;
    await refreshRsvpSection();
    await loadAll();
  });
}
// "I can come if…" (§11 V2): show the "Condition sorted" button
// only when my RSVP is an unresolved conditional going — nobody
// else's condition is mine to resolve, and a firm going has nothing
// to sort. The button lives inside the RSVP section, so hiding the
// section hides it too.
function renderResolveConditionButton(proposal) {
  const btn = document.getElementById("btn-resolve-condition");
  if (!btn) return;
  const mine = proposal ? myRsvps[proposal.id] : null;
  const pending = !!(mine && mine.status === "going" && mine.condition && mine.condition_resolved !== true);
  btn.style.display = pending ? "" : "none";
}
async function resolveCondition(btn) {
  const user = await currentUser();
  if (!user || !selectedProposalId) { setText("rsvp-status", "Sign in and select a proposal first."); return; }
  await withBusy(btn, "Marking sorted…", async () => {
    const { error } = await callBoardProxy({ action: "resolve-condition", post_id: selectedProposalId });
    if (error) { setText("rsvp-status", "Could not mark your condition as sorted: " + error.message); return; }
    setText("rsvp-status", "Condition sorted — you're coming.");
    // "I can come if…" (§11 V2, T30b): the section re-fetch below
    // renders the resolve button from myRsvps, which loadAll has
    // not refreshed yet — mark it sorted optimistically so the
    // button hides immediately.
    if (myRsvps[selectedProposalId]) myRsvps[selectedProposalId].condition_resolved = true;
    // Section first, then the whole board (the PWA lesson).
    rsvpSummaryForProposal = null;
    await refreshRsvpSection();
    await loadAll();
  });
}
async function setRsvpRequirement(clear, btn) {
  const user = await currentUser();
  if (!user || !selectedProposalId) { setText("rsvp-status", "Sign in and select a proposal first."); return; }
  await withBusy(btn, clear ? "Clearing…" : "Saving…", async () => {
    if (clear) {
      const { error } = await callBoardProxy({ action: "set-attendance-requirement", post_id: selectedProposalId, required_user_ids: [], min_headcount: null });
      if (error) { setText("rsvp-status", "Could not clear the requirement: " + error.message); return; }
      setText("rsvp-status", "Attendance requirement cleared.");
      rsvpSummaryForProposal = null;
      await loadAll();
      return;
    }
    const namesInput = document.getElementById("rsvp-required-names");
    const names = namesInput ? namesInput.value.split(",").map((s) => s.trim()).filter(Boolean) : [];
    const minInput = document.getElementById("rsvp-min-headcount");
    const minVal = minInput && minInput.value !== "" ? parseInt(minInput.value, 10) : null;
    let requiredIds = [];
    if (names.length > 0) {
      // Usernames are display names (platform-signup sets display_name
      // to the username, and usernames are unique), so resolve them
      // here; the server still checks they are group members.
      const { data, error } = await client.from("profiles").select("id, display_name").in("display_name", names);
      if (error) { setText("rsvp-status", "Could not look up members: " + error.message); return; }
      const found = new Map((data || []).map((p) => [p.display_name, p.id]));
      const missing = names.filter((n) => !found.has(n));
      if (missing.length > 0) { setText("rsvp-status", "Could not find member: " + missing.join(", ") + "."); return; }
      requiredIds = names.map((n) => found.get(n));
    }
    const { error } = await callBoardProxy({ action: "set-attendance-requirement", post_id: selectedProposalId, required_user_ids: requiredIds, min_headcount: minVal });
    if (error) { setText("rsvp-status", "Could not set the requirement: " + error.message); return; }
    setText("rsvp-status", "Attendance requirement saved.");
    rsvpSummaryForProposal = null;
    await loadAll();
  });
}

// --- Plans that change get re-checked (§11 V2): the Edit this plan
// form on the Proposal screen. Only the proposal creator, the group
// Owner, or an Admin may edit — the same rule the server enforces,
// so the form is only shown to someone who may use it. The form is
// pre-filled once per proposal selection (editProposalForId guard,
// plus a dirty flag): a realtime refresh re-renders the detail from
// the server, and without this the re-render would reset the fields
// to the saved values while the user is still typing — the
// dirtyFlags/dirtyStops pattern from the other forms.
// "Changed: …" suffix for a board row, and the Changed line in the
// detail, both read data.recheck — the marker the server stamps on
// a material edit (and clears on re-confirm).
let editProposalForId = null;
let dirtyEditProposal = false;
function proposalCanEdit(p) {
  if (!currentUserId) return false;
  if (p.author_id === currentUserId) return true;
  const m = selectedMembership();
  return !!m && (m.role === "Owner" || m.role === "Admin");
}
function recheckCardText(p) {
  if (!p.data || !p.data.recheck || !Array.isArray(p.data.recheck.changed) || p.data.recheck.changed.length === 0) return "";
  return " · changed — needs re-check";
}
function fillEditProposalForm(proposal) {
  editProposalForId = proposal.id;
  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  const toInput = (iso) => iso ? toLocalISO(new Date(iso)).slice(0, 16) : "";
  setVal("edit-proposal-title", proposal.title || "");
  setVal("edit-proposal-body", proposal.body || "");
  setVal("edit-proposal-venue", (proposal.data && proposal.data.venue) || "");
  setVal("edit-proposal-starts", toInput(proposal.data && proposal.data.starts_at));
  setVal("edit-proposal-ends", toInput(proposal.data && proposal.data.ends_at));
  setVal("edit-proposal-deadline", toInput(proposal.data && proposal.data.deadline_at));
  setVal("edit-proposal-budget", proposal.data && proposal.data.budget !== undefined && proposal.data.budget !== null ? String(proposal.data.budget) : "");
  const overnightEl = document.getElementById("edit-proposal-overnight");
  if (overnightEl) overnightEl.checked = !!(proposal.data && proposal.data.overnight === true);
  const resourceEl = document.getElementById("edit-proposal-resource");
  if (resourceEl) resourceEl.value = (proposal.data && proposal.data.household_resource_id) || "";
}
function updateEditProposalSection(proposal) {
  const section = document.getElementById("proposal-edit-section");
  if (!section) return;
  if (!proposal || proposal.type !== "proposal" || !proposalCanEdit(proposal)) {
    section.hidden = true;
    editProposalForId = null;
    return;
  }
  section.hidden = false;
  if (editProposalForId !== proposal.id && !dirtyEditProposal) fillEditProposalForm(proposal);
}

// Timeline spine: plans read in time order, grouped under a date
// rail. A post's date is its start time when it has one, otherwise
// its created time — chat and undated polls sit under the day they
// appeared.
function planSortDate(p) {
  return (p.data && p.data.starts_at) || p.created_at || "";
}
function formatRailDate(iso) {
  try {
    return new Date(iso).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
  } catch (e) { return iso; }
}
// --- Agree a backup plan in advance (§11 V2): the Backup plan
// form on the Proposal screen. Only the proposal creator, the group
// Owner, or an Admin may set it — the same rule the server
// enforces, so the form is only shown to someone who may use it.
// The form is pre-filled once per proposal selection
// (backupProposalForId guard, plus a dirty flag): a realtime
// refresh re-renders the detail from the server, and without this
// the re-render would reset the fields to the saved values while
// the user is still typing — the dirtyFlags/dirtyStops pattern
// from the other forms. The trigger text is the server's wording,
// in one plain sentence; the board suffix and the detail lines
// both read data.fallback.
let backupProposalForId = null;
let dirtyBackupProposal = false;
function fallbackTriggerText(fb) {
  if (!fb) return "";
  if (fb.trigger === "low_attendance") return "too few people confirmed by the reply-by time (at least " + (fb.min_headcount || 0) + " needed)";
  return "the group decided the plan cannot go ahead as planned";
}
function fallbackCardText(p) {
  const fb = p.data && p.data.fallback;
  if (!fb || typeof fb.title !== "string") return "";
  if (fb.status === "active") return " · backup active: " + fb.title;
  if (fb.status === "agreed") return " · backup: " + fb.title;
  return "";
}
// When talks stall, suggest a way forward (§11 V2): the client
// mirror of the server's stalledInfo (board-proxy) — a proposal is
// stalled when its window is still in the future and either its
// reply-by has passed while it is still open, or nothing has
// happened for 72 hours. Last activity is the proposal's own
// updated_at or the newest reply in its thread. Fail-closed: when
// the flags have not loaded, or the talks_stalled flag is off,
// nothing is stalled. If the 72h threshold changes server-side,
// change it here too — the T37 harness tests the same cases on
// both sides.
const STALL_QUIET_MS = 72 * 60 * 60 * 1000;
function stalledInfo(p) {
  if (!loadedFlags || !loadedFlags.talks_stalled) return null;
  if (!p || p.type !== "proposal" || !p.data || !p.data.starts_at) return null;
  if (p.status !== "proposed" && p.status !== "checking" && p.status !== "conflict") return null;
  if (Date.parse(p.data.starts_at) <= Date.now()) return null;
  let last = Date.parse(p.updated_at || p.created_at);
  const byId = {};
  for (const q of (postsCache || [])) byId[q.id] = q;
  const isDescendant = (r) => {
    let cur = r, guard = 0;
    while (cur && cur.parent_id && guard < 50) {
      if (cur.parent_id === p.id) return true;
      cur = byId[cur.parent_id];
      guard++;
    }
    return false;
  };
  for (const r of (postsCache || [])) {
    if (r.id !== p.id && isDescendant(r)) last = Math.max(last, Date.parse(r.created_at));
  }
  if (isNaN(last)) return null;
  const replyBy = p.data.deadline_at ? Date.parse(p.data.deadline_at) : NaN;
  if (!isNaN(replyBy) && replyBy <= Date.now()) return { reason: "reply_by_passed", since: new Date(last).toISOString() };
  if (Date.now() - last >= STALL_QUIET_MS) return { reason: "no_activity", since: new Date(last).toISOString() };
  return null;
}
function stalledCardText(p) {
  return stalledInfo(p) ? " · stalled" : "";
}
function stalledLineText(p) {
  const s = stalledInfo(p);
  if (!s) return "";
  const since = new Date(s.since);
  const when = since.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }) + " " + since.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  return "Stalled: no movement since " + when + " — " + (s.reason === "reply_by_passed" ? "reply-by passed" : "quiet for 3 days");
}
function fillBackupForm(proposal) {
  backupProposalForId = proposal.id;
  const fb = (proposal.data && proposal.data.fallback) || null;
  const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
  const toInput = (iso) => iso ? toLocalISO(new Date(iso)).slice(0, 16) : "";
  setVal("backup-title", fb ? fb.title || "" : "");
  setVal("backup-body", fb && fb.body ? fb.body : "");
  const trig = document.getElementById("backup-trigger");
  if (trig) trig.value = fb && fb.trigger ? fb.trigger : "low_attendance";
  setVal("backup-min-headcount", fb && fb.min_headcount ? String(fb.min_headcount) : "");
  setVal("backup-venue", fb && fb.terms ? fb.terms.venue || "" : "");
  setVal("backup-starts", toInput(fb && fb.terms ? fb.terms.starts_at : null));
  setVal("backup-ends", toInput(fb && fb.terms ? fb.terms.ends_at : null));
  setVal("backup-budget", fb && fb.terms && fb.terms.budget !== undefined && fb.terms.budget !== null ? String(fb.terms.budget) : "");
  const ov = document.getElementById("backup-overnight");
  if (ov) ov.checked = !!(fb && fb.terms && fb.terms.overnight === true);
  updateBackupTriggerField();
  updateBackupStateLine(proposal);
}
function updateBackupTriggerField() {
  const trig = document.getElementById("backup-trigger");
  const min = document.getElementById("backup-min-headcount");
  if (trig && min) min.disabled = trig.value === "manual";
}
function updateBackupStateLine(proposal) {
  const el = document.getElementById("backup-plan-state");
  if (!el) return;
  const fb = proposal && proposal.data && proposal.data.fallback;
  const sw = document.getElementById("backup-switch");
  if (!fb || typeof fb.title !== "string") {
    el.textContent = "No backup plan agreed yet.";
    if (sw) sw.hidden = true;
    return;
  }
  if (fb.status === "active") {
    el.textContent = "Backup plan active: " + fb.title + " — " + fallbackTriggerText(fb) + ". This is now the plan; it needs re-checking before it can be confirmed again.";
    if (sw) sw.hidden = true;
    return;
  }
  el.textContent = "Backup plan agreed: " + fb.title + " — if " + fallbackTriggerText(fb) + ".";
  if (sw) sw.hidden = false;
}
function updateBackupProposalSection(proposal) {
  const section = document.getElementById("proposal-backup-section");
  if (!section) return;
  // Agree a backup plan in advance (§11 V2 fix pass): the section
  // is gated on the backup_plan flag — with the flag OFF (or the
  // flags not loaded yet) the form is not offered at all, on a
  // proposal with a fallback agreed or without one. The server
  // still refuses set/switch when OFF; this only hides the UI
  // that cannot act. Fail closed on unknown flags, like the flags
  // list itself (never default on).
  if (!loadedFlags || loadedFlags.backup_plan !== true) {
    section.hidden = true;
    backupProposalForId = null;
    return;
  }
  if (!proposal || proposal.type !== "proposal" || !proposalCanEdit(proposal)) {
    section.hidden = true;
    backupProposalForId = null;
    return;
  }
  section.hidden = false;
  if (backupProposalForId !== proposal.id && !dirtyBackupProposal) fillBackupForm(proposal);
  else updateBackupStateLine(proposal);
}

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
  // Overhaul: a confirmed plan is one real card, not a list line —
  // title, when and where, who said yes. Everything else stays a
  // plain button row. Text only, as before: board data is inserted
  // as text nodes, never as markup.
  const ul = document.getElementById("list-posts");
  if (ul) {
    ul.replaceChildren();
    if (filtered.length === 0) {
      const li = document.createElement("li");
      if (rootPosts.length === 0 && !search && statusFilter === "all" && !tag) {
        // Character-as-state: an empty board is M and F at the
        // table with blank notes, not a bare sentence. The caption
        // keeps the old wording so nothing that reads it breaks.
        li.className = "board-state";
        const img = document.createElement("img");
        img.src = "images/state-empty-board.png";
        img.alt = "M and F at the kitchen table, waiting for a plan";
        li.appendChild(img);
        const cap = document.createElement("p");
        cap.textContent = "No posts in this group yet.";
        li.appendChild(cap);
      } else {
        li.textContent = "No posts match these filters.";
      }
      ul.appendChild(li);
    }
    // Timeline: time order, not cache order — the board reads as a
    // spine of days. Date rails mark each new day.
    const ordered = [...filtered].sort((a, b) => {
      const da = planSortDate(a), db = planSortDate(b);
      if (da && db && da !== db) return da < db ? -1 : 1;
      if (da && !db) return -1;
      if (!da && db) return 1;
      return 0;
    });
    let railDate = null;
    for (const p of ordered) {
      const sortDate = planSortDate(p);
      const rail = sortDate ? formatRailDate(sortDate) : "No date yet";
      if (rail !== railDate) {
        railDate = rail;
        const railLi = document.createElement("li");
        railLi.className = "date-rail";
        railLi.textContent = rail;
        ul.appendChild(railLi);
      }
      const who = postAuthorNames[p.author_id] || "someone";
      const when = p.created_at ? formatWhen(p.created_at) : "";
      const replyCount = boardReplyCounts[p.id] || 0;
      const vc = boardVoteCounts[p.id] || { yes: 0, maybe: 0, no: 0 };
      const countsText = p.type === "proposal"
        ? " · " + replyCount + (replyCount === 1 ? " reply" : " replies") + " · votes yes " + vc.yes + " / maybe " + vc.maybe + " / no " + vc.no + rsvpCardText(p) + recheckCardText(p) + fallbackCardText(p) + stalledCardText(p)
        : "";
      const selectProposal = async () => {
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
      };
      if (p.type === "proposal" && p.status === "confirmed") {
        const li = document.createElement("li");
        li.appendChild(buildPlanCard(p, " · " + who + (when ? " · " + when : "") + countsText, selectProposal));
        ul.appendChild(li);
      } else if (p.type === "poll") {
        // Polls (V2): an inline card with live tallies and Vote
        // buttons, not a plain row — the tally is the point of a
        // poll. The countsText (proposal yes/maybe/no) never
        // applies to a poll.
        const li = document.createElement("li");
        li.appendChild(buildPollCard(p, selectProposal));
        ul.appendChild(li);
      } else {
        const li = document.createElement("li");
        const btn = document.createElement("button");
        btn.type = "button";
        // One scannable line: title in sans, when and status in
        // muted mono. The text reads the same as before, split
        // across two spans so the meta can be mono.
        const titleSpan = document.createElement("span");
        titleSpan.className = "row-title";
        titleSpan.textContent = p.type === "chat"
          ? "chat — " + who + ": " + (p.body || "")
          : "[" + p.status + "] " + (p.title || "(untitled)") + " — " + who;
        btn.appendChild(titleSpan);
        const metaSpan = document.createElement("span");
        metaSpan.className = "row-meta";
        appendMetaSegments(metaSpan, (when ? " · " + when : "") + countsText);
        btn.appendChild(metaSpan);
        // Honest state labels, muted mono, each separated by a
        // " · " so they never concatenate with the counts: a
        // proposed plan says so on the board (not only on the
        // Proposal screen), and one by someone else that this user
        // has not RSVP'd to says it is awaiting their reply. RSVP
        // is the board's answer; a thread reply alone does not
        // count as an answer here.
        if (p.type === "proposal" && (p.status === "proposed" || p.status === "checking")) {
          btn.appendChild(document.createTextNode(" · "));
          const proposedSpan = document.createElement("span");
          proposedSpan.className = "state-label";
          proposedSpan.textContent = "proposed, not confirmed";
          btn.appendChild(proposedSpan);
        }
        if (p.type === "proposal" && (p.status === "proposed" || p.status === "checking") && p.author_id !== currentUserId && !myRsvps[p.id]) {
          btn.appendChild(document.createTextNode(" · "));
          const labelSpan = document.createElement("span");
          labelSpan.className = "state-label";
          labelSpan.textContent = "awaiting your reply";
          btn.appendChild(labelSpan);
        }
        btn.addEventListener("click", selectProposal);
        li.appendChild(btn);
        ul.appendChild(li);
      }
    }
  }
  setText("board-filter-status", "Showing " + filtered.length + " of " + rootPosts.length + " posts in this group." + (search || statusFilter !== "all" || tag ? " Filters run over already-loaded posts only." : " Search, status, and tag filters run only over posts already loaded for the selected group — no new request is made."));
}

// --- Server search (V2): search the whole board on the server, not
// just the posts already loaded. Reuses the text in the board-search
// box, so a user types once and either filters the loaded list live
// or searches the whole board with one tap. Results render in their
// own list (never mixed into the board list), with a Clear button
// that hides them again. A result row opens that post exactly like
// a board row does. The server refuses a query under 2 characters,
// so the PWA checks that first and never sends it.
async function runServerSearch() {
  const q = (document.getElementById("board-search") ? document.getElementById("board-search").value.trim() : "");
  if (q.length < 2) {
    setText("server-search-status", "Type at least 2 characters to search the whole board.");
    return;
  }
  if (!selectedGroupId) {
    setText("server-search-status", "Select a group first.");
    return;
  }
  setText("server-search-status", "Searching…");
  const { data, error } = await callBoardProxy({ action: "search", group_id: selectedGroupId, q });
  if (error) {
    setText("server-search-status", "Search failed: " + error.message);
    return;
  }
  const results = (data && data.results) || [];
  const total = (data && typeof data.total === "number") ? data.total : results.length;
  const ul = document.getElementById("list-server-search");
  if (ul) {
    ul.replaceChildren();
    for (const r of results) {
      // The server returns author_name on every result; the loaded
      // postAuthorNames map is only a fallback for old rows.
      const who = r.author_name || postAuthorNames[r.author_id] || "someone";
      const when = r.created_at ? formatWhen(r.created_at) : "";
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "[" + r.status + "] " + (r.title || r.body || "(untitled)") + " — " + who + (when ? " (" + when + ")" : "");
      btn.addEventListener("click", async () => {
        selectedProposalId = r.id;
        const detailEl = document.getElementById("proposal-detail");
        if (detailEl) detailEl.textContent = "Loading proposal…";
        clearProposalPanels();
        await loadAll();
      });
      li.appendChild(btn);
      ul.appendChild(li);
    }
  }
  setText("server-search-status", results.length === 0
    ? "No matches for \"" + q + "\" in this group."
    : "Showing " + results.length + " of " + total + " matches for \"" + q + "\"." + (data && data.truncated ? " Narrow the search to see more." : ""));
  const clearBtn = document.getElementById("btn-clear-server-search");
  if (clearBtn) clearBtn.hidden = false;
}

function clearServerSearch() {
  const ul = document.getElementById("list-server-search");
  if (ul) ul.replaceChildren();
  setText("server-search-status", "");
  const clearBtn = document.getElementById("btn-clear-server-search");
  if (clearBtn) clearBtn.hidden = true;
}

// Smart slot finder (V2): given a date range and a duration, ask
// the server for the top slots ranked by how many people are free.
// The server returns counts only — never who is free or busy — and
// a suggestion is never a plan: each suggestion carries a "Propose
// this slot" button that creates an ordinary proposal for that slot,
// which then goes through the normal propose / check / confirm flow.
// The form's dates are local calendar dates; from/to are built in
// the browser's own zone with an explicit offset, because the server
// refuses a naive window. A latest hour of 24 means midnight at the
// end of the to-date. Nothing is fetched on bad input, and a gated
// call (smart_slots off) shows the feature-off message inline.
function toLocalISO(d) {
  const p = (n) => String(n).padStart(2, "0");
  const offMin = -d.getTimezoneOffset();
  const sign = offMin >= 0 ? "+" : "-";
  const a = Math.abs(offMin);
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + "T" + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds()) + sign + p(Math.floor(a / 60)) + ":" + p(a % 60);
}
async function runFindSlots() {
  const ul = document.getElementById("list-suggestions");
  if (ul) ul.replaceChildren();
  if (!configured) { setText("find-slots-status", "Configure Supabase first."); return; }
  if (!selectedGroupId) { setText("find-slots-status", "Select a group first."); return; }
  const fromDate = document.getElementById("find-from") ? document.getElementById("find-from").value : "";
  const toDate = document.getElementById("find-to") ? document.getElementById("find-to").value : "";
  if (!fromDate || !toDate) { setText("find-slots-status", "Pick a from and a to date first."); return; }
  const duration = Number(document.getElementById("find-duration") ? document.getElementById("find-duration").value : "60");
  const dayStart = Number(document.getElementById("find-day-start") ? document.getElementById("find-day-start").value : "9");
  const dayEnd = Number(document.getElementById("find-day-end") ? document.getElementById("find-day-end").value : "21");
  if (!Number.isInteger(duration) || duration < 15 || duration > 480) { setText("find-slots-status", "Duration must be 15 to 480 minutes."); return; }
  if (!Number.isInteger(dayStart) || dayStart < 0 || dayStart > 23) { setText("find-slots-status", "Earliest hour must be 0 to 23."); return; }
  if (!Number.isInteger(dayEnd) || dayEnd < 0 || dayEnd > 24 || dayEnd <= dayStart) { setText("find-slots-status", "Latest hour must be after the earliest hour, up to 24."); return; }
  const fy = Number(fromDate.slice(0, 4)), fm = Number(fromDate.slice(5, 7)), fd = Number(fromDate.slice(8, 10));
  const ty = Number(toDate.slice(0, 4)), tm = Number(toDate.slice(5, 7)), td = Number(toDate.slice(8, 10));
  const from = new Date(fy, fm - 1, fd, dayStart, 0, 0);
  const to = new Date(ty, tm - 1, td, dayEnd, 0, 0);
  if (to <= from) { setText("find-slots-status", "The to date must be after the from date."); return; }
  setText("find-slots-status", "Finding slots…");
  const { data, error } = await callBoardProxy({ action: "suggest-slots", group_id: selectedGroupId, from: toLocalISO(from), to: toLocalISO(to), duration_minutes: duration, limit: 5, day_start_hour: dayStart, day_end_hour: dayEnd, step_minutes: 30 });
  if (error) {
    setText("find-slots-status", "Could not find slots: " + error.message);
    return;
  }
  const suggestions = (data && data.suggestions) || [];
  const total = (data && typeof data.total_count === "number") ? data.total_count : 0;
  if (ul) {
    for (const s of suggestions) {
      const li = document.createElement("li");
      const free = s.free_count || 0;
      const unknown = s.unknown_count || 0;
      li.textContent = formatPlanWhen({ data: { starts_at: s.start_at, ends_at: s.end_at } }) + " — " + free + " of " + total + " free" + (unknown ? " (" + unknown + " unknown)" : "") + " ";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "Propose this slot";
      btn.addEventListener("click", async () => {
        await withBusy(btn, "Proposing…", async () => {
          const { data: result, error: pErr } = await callBoardProxy({ action: "propose", group_id: selectedGroupId, title: "Suggested slot — " + formatDateTime(s.start_at), body: "Suggested by Find a time: " + free + " of " + total + " free.", data: { starts_at: s.start_at, ends_at: s.end_at } });
          const post = result && result.post ? result.post : null;
          if (pErr || !post) {
            setText("find-slots-status", "Could not propose that slot: " + (pErr ? pErr.message : "unknown error"));
            return;
          }
          selectedProposalId = post.id;
          setText("find-slots-status", "Proposal created from the suggestion.");
          await loadAll();
        });
      });
      li.appendChild(btn);
      ul.appendChild(li);
    }
  }
  setText("find-slots-status", suggestions.length === 0
    ? "No slots found in that range — nobody has free time there, or the range is in the past."
    : "Showing " + suggestions.length + " suggestion" + (suggestions.length === 1 ? "" : "s") + " — counts only, never who is free or busy.");
}

// Digest (V2, on-demand first): ask the server for a structured
// summary of what happened in this group since a point, and render
// the sections. The digest is per-group and on-demand only — nothing
// is fetched until the button is pressed. A gated call (digest off)
// shows the feature-off message inline. A quiet digest renders one
// line, not empty sections.
function digestItemText(it) {
  const when = it.starts_at ? formatPlanWhen({ data: { starts_at: it.starts_at, ends_at: it.ends_at } }) : "";
  const bits = [it.title || "(untitled)"];
  if (when) bits.push(when);
  if (it.venue) bits.push(it.venue);
  if (it.author_name) bits.push("by " + it.author_name);
  // Security audit item 5 (8 Nov 2026): a confirmed-since entry
  // says who confirmed it and whether a rule did it.
  if (it.confirmed_by && it.confirmed_by.actor_name) bits.push(confirmedByPhrase(it.confirmed_by));
  if (it.reason) bits.push("(" + it.reason + ")");
  return bits.join(" — ");
}
async function runDigest() {
  const box = document.getElementById("digest-results");
  if (box) box.replaceChildren();
  if (!configured) { setText("digest-status", "Configure Supabase first."); return; }
  if (!selectedGroupId) { setText("digest-status", "Select a group first."); return; }
  const choice = document.getElementById("digest-since") ? document.getElementById("digest-since").value : "24h";
  const since = new Date(Date.now() - (choice === "7d" ? 7 * 24 * 60 * 60 * 1000 : 24 * 60 * 60 * 1000)).toISOString();
  setText("digest-status", "Catching up…");
  const { data, error } = await callBoardProxy({ action: "digest", group_id: selectedGroupId, since });
  if (error) {
    setText("digest-status", "Could not catch up: " + error.message);
    return;
  }
  const sections = [
    ["Confirmed since", (data.confirmed_since || [])],
    ["New since", (data.new_since || [])],
    ["Awaiting your reply", (data.awaiting_you || [])],
    ["Conflicts / deadlines", (data.conflicts_deadlines || [])],
    ["Awaiting others", (data.awaiting_others || []).map((o) => ({ ...o, title: (o.title || "(untitled)") + " — " + (o.outstanding_count || 0) + " outstanding" }))],
    ["Decided since", (data.decided_since || [])],
    ["Short-notice openings", (data.openings || []).map((m) => ({ title: openingMatchText(m) }))],
    ["Shared interests", (data.interests || []).map((m) => ({ title: interestMatchText(m) }))],
    ["Your turn", (data.effort || []).map((e) => ({ title: effortDigestText(e) }))],
  ];
  if (box) {
    for (const [heading, items] of sections) {
      const h = document.createElement("h4");
      h.textContent = heading + " (" + items.length + ")";
      box.appendChild(h);
      const ul = document.createElement("ul");
      for (const it of items) {
        const li = document.createElement("li");
        li.textContent = digestItemText(it);
        ul.appendChild(li);
      }
      if (items.length === 0) {
        const li = document.createElement("li");
        li.textContent = "Nothing here.";
        ul.appendChild(li);
      }
      box.appendChild(ul);
    }
  }
  setText("digest-status", data.quiet
    ? "Nothing new since " + (choice === "7d" ? "7 days ago" : "yesterday") + "."
    : "Caught up — " + ((data.counts && data.counts.new_since) || 0) + " new, " + ((data.counts && data.counts.confirmed_since) || 0) + " confirmed, " + ((data.counts && data.counts.decided_since) || 0) + " decided.");
}


// All-groups catchup (feature 2): one combined list across every
// active group the user is in. Left/blocked groups are never in
// membershipsCache (status filter) and deleted groups are filtered
// out there too, so they never appear here. The per-group view is
// kept as the catchup scope filter — it is not removed.
// Home is the Catchup screen rebuilt in place (focus pass, 18 Nov
// 2026). renderCatchup() now just refreshes the home sections and the
// nav counts; the sections themselves render from already-loaded
// caches only — no new network calls. renderHome() runs twice per
// load: early, from renderCatchup() in loadAllInner (so a scope
// filter change re-renders at once), and again at the end of
// loadAllInner, once expenses, errands, availability, household and
// flags have loaded.
function renderCatchup() {
  setText("catchup-filter-status", catchupFilter === "all" ? "Showing all groups. Pick one group above to filter to that group only." : "Showing one group only. Pick All groups above to see everything again.");
  renderHome();
  updateNavCounts();
}

// Open a proposal or poll from home: switch to its group when it is
// not the selected one (same steps as the Board group select), then
// select it and land on the Proposal screen, where the detail —
// including a poll's Vote buttons — renders. The synchronous state
// changes happen before the load, so the screen is already right
// while the load runs.
async function openPostFromHome(post) {
  if (!post) return;
  if (post.group_id && post.group_id !== selectedGroupId) {
    selectedGroupId = post.group_id;
    groupChosenExplicitly = true;
    if (selectedGroupId) persistGroupSelection(selectedGroupId);
    clearBoardForGroupSwitch();
  }
  selectedProposalId = post.id;
  const detailEl = document.getElementById("proposal-detail");
  if (detailEl) detailEl.textContent = "Loading proposal…";
  clearProposalPanels();
  showScreen("proposal");
  await loadAll();
}

// Open a Board tool from home: show the Board, then open the tool
// there. The home composer is a launcher, never a second copy of a
// form, so dirty-form protection never forks.
function openBoardTool(name) {
  showScreen("board");
  setComposerTool(name);
}

function renderHome() {
  renderNeedsYou();
  renderHomeConfirmed();
  renderHomeMore();
  renderHouseholdRow();
  renderComposerFlagGating();
}

// "What needs you": one merged, tappable list. Rows, in order:
// proposals awaiting my reply, unvoted open polls, receipts my Muse
// still has to record (plain text, never a button — receipts are
// Muse-only by design), money I owe or am owed (SGD settle-up
// plans), errand runs covering my errands (accept/decline while
// proposed), stale availability answers (re-confirm). Within a
// category, soonest deadline / soonest plan date first.
// Data limits, stated plainly: polls, money, errands and stale
// answers are loaded for the SELECTED group only, so those rows are
// shown only when the scope is "all" or that group; proposals and
// receipts come from the all-groups caches. Poll vote state is known
// for the selected group only, so a poll in another group is never
// listed as unvoted. RSVP is the canonical "replied" (Q4): a proposal
// I RSVP'd to is not awaiting me, even if I never voted.
function renderNeedsYou() {
  const ul = document.getElementById("list-needs-you");
  if (!ul) return;
  ul.replaceChildren();
  const rows = [];
  const groupsToShow = catchupFilter === "all"
    ? allGroupsPostsCache
    : allGroupsPostsCache.filter((g) => g.group_id === catchupFilter);
  const scopeIsSelectedGroup = catchupFilter === "all" || catchupFilter === selectedGroupId;
  const prefixFor = (g) => (catchupFilter === "all" ? ("[" + g.group_name + "] ") : "");
  const dateOf = (p) => {
    const d = (p.data && (p.data.deadline_at || p.data.starts_at)) || null;
    const ms = d ? new Date(d).getTime() : NaN;
    return Number.isNaN(ms) ? Infinity : ms;
  };
  for (const g of groupsToShow) {
    const prefix = prefixFor(g);
    for (const p of (g.posts || [])) {
      if (p.parent_id) continue;
      if ((p.status === "proposed" || p.status === "checking") && p.author_id !== currentUserId) {
        if (p.type === "poll") {
          // Unvoted open poll — vote state is known for the selected
          // group only, so only polls there can be listed as unvoted.
          if (g.group_id !== selectedGroupId) continue;
          if (!pollIsOpen(p) || myPollVotes[p.id] !== undefined) continue;
          const btn = document.createElement("button");
          btn.type = "button";
          btn.textContent = "Vote on " + (p.title || "(untitled)");
          const label = document.createElement("span");
          label.className = "state-label";
          label.textContent = "awaiting your vote";
          btn.appendChild(document.createTextNode(" "));
          btn.appendChild(label);
          if (p.data && p.data.deadline) btn.appendChild(document.createTextNode(", closes " + formatWhen(p.data.deadline)));
          btn.addEventListener("click", () => { openPostFromHome(p); });
          rows.push({ cat: 1, date: dateOf(p), el: btn });
        } else if (p.type === "proposal") {
          if (myRsvps[p.id]) continue;
          const btn = document.createElement("button");
          btn.type = "button";
          btn.textContent = prefix + "Reply to " + (p.title || "(untitled)");
          const label = document.createElement("span");
          label.className = "state-label";
          label.textContent = "awaiting your reply";
          btn.appendChild(document.createTextNode(" "));
          btn.appendChild(label);
          if (p.data && p.data.deadline_at) btn.appendChild(document.createTextNode(", needs reply by " + formatDeadline(p.data.deadline_at)));
          btn.addEventListener("click", () => { openPostFromHome(p); });
          rows.push({ cat: 0, date: dateOf(p), el: btn });
        }
      }
    }
  }
  // Receipts: my confirmed commitments with no receipt yet. Plain
  // text, never a button — a receipt reports the Muse's own side,
  // and only a Muse records one.
  const commGroups = catchupFilter === "all" ? myCommitmentsCache : myCommitmentsCache.filter((c) => c.group_id === catchupFilter);
  for (const c of (commGroups || [])) {
    if (c.my_receipt) continue;
    const prefix = catchupFilter === "all" ? ("[" + (c.group_name || "(unnamed group)") + "] ") : "";
    const li = document.createElement("li");
    li.textContent = prefix + "Receipt for " + (c.title || "(untitled)") + ", my receipt: not yet written. Your Muse records the receipt after confirming.";
    const ms = c.starts_at ? new Date(c.starts_at).getTime() : NaN;
    rows.push({ cat: 2, date: Number.isNaN(ms) ? Infinity : ms, el: li });
  }
  // Money: SGD settle-up plans for the selected group only. The
  // settle-up plan is the who-pays-whom source; balances alone have
  // no counterparty, so they cannot make a "you owe <name>" line.
  if (scopeIsSelectedGroup && lastExpensesData && !lastExpensesError) {
    const su = lastExpensesData.settle_up || null;
    const groupPrefix = catchupFilter === "all" ? ("[" + (selectedGroupName() || "this group") + "] ") : "";
    for (const plan of (su && su.plans) || []) {
      if (plan.currency !== "SGD") continue;
      for (const pay of (plan.payments || [])) {
        if (pay.from_user_id === currentUserId) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.textContent = groupPrefix + "You owe " + (pay.to_name || pay.to_user_id) + " $" + expenseMoney(pay.amount_cents / 100) + " (SGD)";
          btn.addEventListener("click", () => { openBoardTool("expenses"); });
          rows.push({ cat: 3, date: Infinity, el: btn });
        } else if (pay.to_user_id === currentUserId) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.textContent = groupPrefix + (pay.from_name || pay.from_user_id) + " owes you $" + expenseMoney(pay.amount_cents / 100) + " (SGD)";
          btn.addEventListener("click", () => { openBoardTool("expenses"); });
          rows.push({ cat: 3, date: Infinity, el: btn });
        }
      }
    }
  }
  // Errand runs covering my errands, still proposed: accept or
  // decline in place, same proxy actions as the errands tool.
  // Errands are selected-group only, and the feature must be on.
  if (scopeIsSelectedGroup && !(loadedFlags && loadedFlags.shared_errands === false) && lastSharedErrandsData) {
    const covering = ((lastSharedErrandsData.runs || {}).runs_covering_me) || [];
    const groupPrefix = catchupFilter === "all" ? ("[" + (selectedGroupName() || "this group") + "] ") : "";
    for (const r of covering) {
      if (r.status !== "proposed") continue;
      for (const it of (r.items || [])) {
        if (it.status !== "pending") continue;
        const li = document.createElement("li");
        const span = document.createElement("span");
        span.textContent = groupPrefix + "Accept / decline " + (r.runner_name || "someone") + "’s run, " + r.store + ", “" + it.item + "”";
        li.appendChild(span);
        const acceptBtn = document.createElement("button");
        acceptBtn.type = "button"; acceptBtn.textContent = "Accept";
        acceptBtn.addEventListener("click", async () => {
          setText("errand-list-status", "Accepting…");
          await withBusy(acceptBtn, "Accepting…", async () => {
            const { error } = await callBoardProxy({ action: "accept-run", run_id: r.id, errand_id: it.errand_id });
            setText("errand-list-status", error ? "Could not accept: " + error.message : "Accepted — the runner can now see your name. Sort out contact between yourselves.");
            if (!error) { await loadSharedErrands(); await loadAll(); }
          });
        });
        li.appendChild(document.createTextNode(" "));
        li.appendChild(acceptBtn);
        const declineBtn = document.createElement("button");
        declineBtn.type = "button"; declineBtn.textContent = "Decline";
        declineBtn.addEventListener("click", async () => {
          setText("errand-list-status", "Declining…");
          await withBusy(declineBtn, "Declining…", async () => {
            const { error } = await callBoardProxy({ action: "decline-run", run_id: r.id, errand_id: it.errand_id });
            setText("errand-list-status", error ? "Could not decline: " + error.message : "Declined — your errand stays open for another runner.");
            if (!error) { await loadSharedErrands(); await loadAll(); }
          });
        });
        li.appendChild(document.createTextNode(" "));
        li.appendChild(declineBtn);
        rows.push({ cat: 4, date: Infinity, el: li });
      }
    }
  }
  // Stale availability: a stale answer silently blocks confirmation
  // server-side, so the row routes to the My availability tool,
  // where Re-confirm lives. Selected group only.
  if (scopeIsSelectedGroup && lastMyAvailabilityData && !lastMyAvailabilityError) {
    const staleEnforced = lastMyAvailabilityData.stale_enforced === true;
    const groupPrefix = catchupFilter === "all" ? ("[" + (selectedGroupName() || "this group") + "] ") : "";
    for (const r of (lastMyAvailabilityData.availability || [])) {
      if (!staleEnforced || r.fresh !== false) continue;
      const daysAgo = r.updated_at ? Math.floor((Date.now() - new Date(r.updated_at).getTime()) / 86400000) : null;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = groupPrefix + "Re-confirm your availability, " + formatWhen(r.start_at) + " – " + formatWhen(r.end_at);
      const label = document.createElement("span");
      label.className = "state-label";
      label.textContent = "stale — " + (daysAgo === null ? "answer too old" : daysAgo + (daysAgo === 1 ? " day" : " days") + " old");
      btn.appendChild(document.createTextNode(" "));
      btn.appendChild(label);
      btn.addEventListener("click", () => { openBoardTool("my-availability"); });
      const ms = r.start_at ? new Date(r.start_at).getTime() : NaN;
      rows.push({ cat: 5, date: Number.isNaN(ms) ? Infinity : ms, el: btn });
    }
  }
  rows.sort((a, b) => (a.cat - b.cat) || (a.date - b.date));
  if (rows.length === 0) {
    const li = document.createElement("li");
    li.textContent = "Nothing needs you.";
    ul.appendChild(li);
  } else {
    for (const row of rows) {
      if (row.el.tagName === "LI") ul.appendChild(row.el);
      else {
        const li = document.createElement("li");
        li.appendChild(row.el);
        ul.appendChild(li);
      }
    }
  }
  // Character-as-state: M and F hold out the blank bubble only while
  // something needs you — the image carries its own green frame, so
  // it sits bare.
  const awaitingVisual = document.getElementById("catchup-awaiting-visual");
  if (awaitingVisual) {
    awaitingVisual.replaceChildren();
    if (rows.length > 0) {
      const img = document.createElement("img");
      img.src = "images/state-awaiting-you.png";
      img.alt = "M and F holding out a blank plan — something is waiting on you";
      awaitingVisual.appendChild(img);
    }
  }
}

// "Confirmed plans": green buildPlanCard cards, plans-only, from the
// all-groups cache under the scope filter. Upcoming confirmed plans
// in the next 14 days first, then a "Later" group (beyond 14 days,
// or no date recorded). Past confirmed plans are not listed here —
// they are still on the Board timeline. Each card carries its
// receipt line, merged from myCommitmentsCache by post_id (the
// board-proxy my-commitments entries carry post_id).
function renderHomeConfirmed() {
  const wrap = document.getElementById("list-home-confirmed");
  if (!wrap) return;
  wrap.replaceChildren();
  const groupsToShow = catchupFilter === "all"
    ? allGroupsPostsCache
    : allGroupsPostsCache.filter((g) => g.group_id === catchupFilter);
  const plans = [];
  for (const g of groupsToShow) {
    for (const p of (g.posts || [])) {
      if (!p.parent_id && p.type === "proposal" && p.status === "confirmed") plans.push(p);
    }
  }
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const laterCutoff = todayStart + 14 * 86400000;
  const startMs = (p) => {
    const d = p.data && p.data.starts_at ? new Date(p.data.starts_at).getTime() : NaN;
    return Number.isNaN(d) ? Infinity : d;
  };
  const upcoming = plans.filter((p) => startMs(p) >= todayStart && startMs(p) < laterCutoff).sort((a, b) => startMs(a) - startMs(b));
  // Later is future plans beyond 14 days, plus plans with no date.
  // Past confirmed plans are in neither group — they stay on the
  // Board timeline, not on Home.
  const later = plans.filter((p) => startMs(p) >= laterCutoff).sort((a, b) => startMs(a) - startMs(b));
  const renderGroup = (list) => {
    for (const p of list) {
      const who = postAuthorNames[p.author_id] || "someone";
      const when = p.created_at ? formatWhen(p.created_at) : "";
      const card = buildPlanCard(p, " · " + who + (when ? " · " + when : ""), () => { openPostFromHome(p); });
      const comm = (myCommitmentsCache || []).find((c) => c.post_id === p.id);
      if (comm) {
        const receipt = comm.my_receipt ? ("my receipt: calendar " + (comm.my_receipt.calendar || "?")) : "my receipt: not yet written, your Muse records the receipt after confirming";
        const rule = comm.rule_used ? ("via " + (comm.rule_used === "manual" ? "manual confirm" : "rule “" + comm.rule_used + "”")) : "";
        const waiting = (comm.waiting || []).filter((w) => w.indexOf("receipt not yet written") !== 0 && w !== "calendar entry failed" && w !== "calendar entry skipped");
        const line = document.createElement("p");
        line.className = "plan-receipt";
        // Whole-unit segments, like the plan-card meta line: the
        // receipt, the rule and the waiting list each wrap as a unit,
        // never mid-phrase, and the line carries no dot-joined meta
        // string (gate 63). The text reads exactly as before.
        appendMetaSegments(line, receipt + (rule ? " · " + rule : "") + (waiting.length > 0 ? " · still waiting: " + waiting.join("; ") : ""));
        card.appendChild(line);
      }
      wrap.appendChild(card);
    }
  };
  if (upcoming.length === 0 && later.length === 0) {
    const p = document.createElement("p");
    p.textContent = "No confirmed plans yet.";
    wrap.appendChild(p);
    return;
  }
  renderGroup(upcoming);
  if (later.length > 0) {
    const h = document.createElement("h4");
    h.textContent = "Later";
    wrap.appendChild(h);
    renderGroup(later);
  }
}

// "More": parked tools, behind flags. One row per parked tool with
// its FEATURE_FLAG_DESCRIPTIONS text. Flag ON (or unknown — not
// loaded yet) opens it on the Board; flag OFF is inert text
// ("Off — enable in Settings") and never opens a dead end.
// Supporting tools stay on the Board composer only.
const PARKED_HOME_MORE = [
  { label: "Shared lists", tool: "shared-lists", flag: "shared_lists" },
  { label: "Tasks", tool: "tasks", flag: "tasks" },
  { label: "Trip itineraries", tool: "itineraries", flag: "trip_itineraries" },
  { label: "Reminders", tool: "reminders", flag: "reminders" },
  { label: "Time holds", tool: "holds", flag: "short_holds" },
  { label: "Short-notice openings", tool: "short-notice", flag: "short_notice" },
  { label: "Shared interests", tool: "shared-interests", flag: "shared_interests" },
  { label: "Share the effort", tool: "fair-effort", flag: "fair_effort" },
  { label: "Linked swaps", tool: "linked-swaps", flag: "linked_swaps" },
  { label: "Handovers", tool: "handovers", flag: "handovers" },
  { label: "Help matching", tool: "help-matching", flag: "help_matching" },
  { label: "Carpooling", tool: "carpooling", flag: "carpooling" },
  { label: "Borrowing and lending", tool: "borrowing", flag: "borrowing" },
  { label: "Shared things", tool: "shared-things", flag: "shared_things" },
  { label: "Group orders", tool: "group-orders", flag: "group_orders" },
  { label: "Gifts and surprises", tool: "gifts", flag: "gifts" },
  { label: "Mutual introductions", tool: "introductions", flag: "introductions" },
  { label: "Memories", tool: "memories", flag: "memories" },
  { label: "Webhooks & API", tool: "webhooks", flag: "webhooks" },
];
function renderHomeMore() {
  const ul = document.getElementById("list-home-more");
  if (!ul) return;
  ul.replaceChildren();
  for (const row of PARKED_HOME_MORE) {
    const li = document.createElement("li");
    const desc = FEATURE_FLAG_DESCRIPTIONS[row.flag] || row.label;
    const off = !!(loadedFlags && loadedFlags[row.flag] === false);
    if (off) {
      li.textContent = desc + " — Off — enable in Settings";
    } else {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = desc;
      btn.addEventListener("click", () => { openBoardTool(row.tool); });
      li.appendChild(btn);
    }
    ul.appendChild(li);
  }
}

// "Household" summary row (Q1 definition, focus pass): the household
// queue is a PWA view over existing data — NO new server model, NO
// new board-proxy actions. It is the household limits (from
// list-household-limits) + open shared errands (from list-errands) +
// open proposals in scope (proposed/checking). There is no stored
// binding between a limit and a proposal: a limit "binds" a proposal
// when the per-proposal household check — or the server 409 at
// confirm — says so, so the row counts open proposals in scope as
// the candidate set the limits apply to. The row links to the Board
// household tool; it never reproduces the tool.
function renderHouseholdRow() {
  const el = document.getElementById("home-household-summary");
  const btn = document.getElementById("btn-home-household");
  if (!el) return;
  el.replaceChildren();
  if (loadedFlags && loadedFlags.household_limits === false) {
    el.textContent = "Household is off for this group, enable it in Settings.";
    if (btn) btn.disabled = true;
    return;
  }
  if (btn) btn.disabled = false;
  const limits = (lastHouseholdData && lastHouseholdData.limits) || [];
  const errands = ((lastSharedErrandsData && lastSharedErrandsData.errands && lastSharedErrandsData.errands.errands) || []);
  let openProposals = 0;
  for (const g of (allGroupsPostsCache || [])) {
    if (catchupFilter !== "all" && g.group_id !== catchupFilter) continue;
    for (const p of (g.posts || [])) {
      if (!p.parent_id && p.type === "proposal" && (p.status === "proposed" || p.status === "checking")) openProposals++;
    }
  }
  // Whole-unit segments, like the plan-card meta line: each fact
  // wraps as a unit, never mid-phrase, and the line carries no
  // dot-joined meta string (gate 63) — the facts join with commas.
  // The text reads the same facts as before, comma-joined.
  appendMetaSegments(el, limits.length + (limits.length === 1 ? " limit" : " limits") + ", " + errands.length + (errands.length === 1 ? " open errand" : " open errands") + ", " + openProposals + (openProposals === 1 ? " open proposal" : " open proposals"), ", ");
}

// Overhaul: nav badges — quiet mono counts, no pills. Catchup shows
// proposals awaiting you across all groups, Board shows open
// proposals in the selected group, Groups shows how many groups you
// are in. A count of zero shows nothing, never a "0".
function updateNavCounts() {
  const set = (screen, n) => {
    const el = document.querySelector('nav button[data-screen="' + screen + '"] .nav-count');
    if (el) el.textContent = n > 0 ? String(n) : "";
  };
  let awaitingYou = 0;
  for (const g of (allGroupsPostsCache || [])) {
    for (const p of (g.posts || [])) {
      if (!p.parent_id && (p.status === "proposed" || p.status === "checking") && p.author_id !== currentUserId) awaitingYou++;
    }
  }
  let boardOpen = 0;
  for (const p of (postsCache || [])) {
    if (!p.parent_id && (p.status === "proposed" || p.status === "checking")) boardOpen++;
  }
  set("catchup", awaitingYou);
  set("board", boardOpen);
  set("groups", membershipsCache.length);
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
    setConflictStatus("");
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
    setConflictStatus("");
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
    if (st === "confirmed") setConflictStatus("Conflict status: confirmed — all sharers are free for the whole window (" + freeCount + " of " + total + ").");
    else if (st === "conflict") setConflictStatus("Conflict status: conflict — the window does not work for everyone (" + freeCount + " of " + total + " sharers free). Busy names are never shown here." + outstandingText);
    else setConflictStatus("Conflict status: checking — " + freeCount + " of " + total + " sharers free so far, and the window is not fully covered yet." + outstandingText);
  } else {
    setConflictStatus("");
  }
}

// Focus pass (G7): household verdict line on the Proposal screen —
// read-only display of the existing check-household-limits result
// for the selected proposal. Once per proposal, like the slot
// summary (slotSummaryForProposal); cleared in clearProposalPanels.
let householdVerdictForProposal = null;
async function refreshHouseholdVerdict() {
  const el = document.getElementById("proposal-household-verdict");
  if (!el) return;
  const proposal = (postsCache || []).find((p) => p.id === selectedProposalId) || null;
  if (!proposal || proposal.type !== "proposal") {
    el.textContent = "";
    householdVerdictForProposal = null;
    return;
  }
  if (householdVerdictForProposal === proposal.id) return;
  householdVerdictForProposal = proposal.id;
  if (loadedFlags && loadedFlags.household_limits === false) {
    el.textContent = "Household: that feature is off for this group — enable it in Settings.";
    return;
  }
  el.textContent = "Household: checking…";
  const { data: result, error } = await callBoardProxy({ action: "check-household-limits", proposal_id: proposal.id }).catch(() => ({ data: null, error: { message: "Board connection failed." } }));
  if (householdVerdictForProposal !== proposal.id) return;
  if (error || !result || !Array.isArray(result.limits)) {
    if (error && error.code === "feature_disabled") el.textContent = "Household: that feature is off for this group — enable it in Settings.";
    else el.textContent = "Household: could not check this plan" + (error && error.message ? ": " + error.message : "") + ".";
    return;
  }
  if (result.limits.length === 0) {
    el.textContent = "Household: no household limits agreed yet — nothing to check against.";
    return;
  }
  const violated = result.limits.filter((c) => c.status === "violated");
  el.textContent = "Household: " + (violated.length === 0 ? "fits every household limit" : "breaks " + violated.length + (violated.length === 1 ? " household limit" : " household limits")) + " — " + result.limits.map((c) => householdCheckText(c)).join("; ") + ".";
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
// else — board-proxy has no endpoints for scopes or token
// management, and it re-checks membership, role, and sharing
// scopes on every call. The exceptions are member management (G5)
// and group invites (G13): role-change, member-remove, member-readd,
// member-block, member-unblock, and create-group-invite exist, but
// the management ones are Owner-only, all-groups-token only, and
// every call writes an audit row — a stolen token still cannot do
// anything the signed-in user could not already do in Settings.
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

// GET twin of callBoardProxy, for the proxy's read-only GET actions
// (list, transcript, groups, search, friends, thread). Same auth
// (the PWA board token), same one retry on 401 after clearing the
// token. Security audit item 5 (8 Nov 2026): the board needs the
// list action's confirmed_by, which the Supabase posts rows do not
// carry — the merge in loadAllInner uses this.
async function callBoardProxyGet(action, params) {
  const user = await currentUser();
  if (!user) return { data: null, error: { message: "Not signed in.", code: "unauthenticated" }, status: 401 };
  const query = new URLSearchParams({ action, ...(params || {}) }).toString();
  for (let attempt = 0; attempt < 2; attempt++) {
    const token = await getPwaBoardToken(user);
    if (!token) return { data: null, error: { message: "Could not set up the board connection for this browser. Try signing out and back in.", code: "token_failed" }, status: 500 };
    let res = null, data = null;
    try {
      res = await fetch(SUPABASE_URL + "/functions/v1/board-proxy?" + query, {
        method: "GET",
        headers: {
          "apikey": SUPABASE_ANON_KEY,
          "Authorization": "Bearer " + token,
        },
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
// (never a popup). The proxy's error code is the source of truth;
// the detail, if any, is appended in parentheses.
function proxyErrorText(data, status) {
  const code = data && data.error ? String(data.error) : "";
  const detail = data && data.detail ? " (" + data.detail + ")" : "";
  if (code === "invalid_window") return "A start and end time are required, with the end after the start." + detail;
  if (code === "rejected") return "This proposal was rejected — it cannot be voted on or confirmed.";
  if (code === "thread_closed") return "This thread is closed — its proposal was rejected or its poll was closed, so no more replies can be added." + detail;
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
  if (code === "invalid_feature") return "That feature is not available for custom roles — only board and availability exist in V1." + detail;
  if (code === "invalid_action") return "That action is not available for custom roles — only read and write exist." + detail;
  if (code === "role_exists") return "A custom role with that name already exists in this group.";
  if (code === "invalid_rule") return "That auto-confirm rule is not valid." + detail;
  // Polls (V2): plain-language errors for poll creation, voting,
  // and closing. A rule refusal names the rule state, not a code.
  if (code === "poll_closed") return "This poll is closed — voting has ended." + detail;
  if (code === "rule_not_met") return "The poll's decision rule is not met yet — it cannot be closed with a winner." + detail;
  if (code === "too_early") return "This poll closes by most votes at its deadline — it is too early to close it yet." + detail;
  if (code === "invalid_winner") return "That winner cannot be chosen — it must be one of the poll's options, and a poll with an agreed rule cannot have its winner picked." + detail;
  if (code === "invalid_option") return "The poll's options are not valid — give 2 to 10 options with short unique keys and labels." + detail;
  if (code === "invalid_decision_rule") return "That decision rule is not valid." + detail;
  if (code === "invalid_title") return "A poll needs a question of 1 to 200 characters.";
  if (code === "invalid_deadline") return "The poll's deadline must be a time in the future." + detail;
  if (code === "not_a_poll") return "Only a poll can be closed this way.";
  if (code === "invalid_abandon") return "Abandon must be a plain yes or no.";
  // RSVP/headcount (V2): plain-language errors for RSVPs, the
  // rollup, and the attendance requirement. A minimum refusal names
  // the shortfall from the detail, not a code.
  if (code === "attendance_minimum_unmet") return "This plan cannot be confirmed yet — the minimum attendance is not met." + detail;
  if (code === "invalid_rsvp") return "That RSVP is not valid — going, maybe, or can't go." + detail;
  if (code === "invalid_guests") return "Extra guests must be 0 to 10, and a can't-go RSVP has 0 guests." + detail;
  if (code === "invalid_attendance") return "That attendance requirement is not valid — the required people must be group members and the minimum headcount 0 to 100." + detail;
  if (code === "rsvp_closed") return "This proposal is closed — RSVPs and attendance requirements can no longer change." + detail;
  if (code === "rsvp_failed") return "Your RSVP could not be saved — try again.";
  if (code === "attendance_failed") return "The attendance requirement could not be saved — try again.";
  // Feature flags (V2): a gated feature refuses 403
  // feature_disabled. The server's detail already says the same
  // thing in plain language, so it is not appended again.
  if (code === "feature_disabled") return "That feature is off for this group — enable it in Settings.";
  // Shared lists (V2): plain-language errors for list actions.
  if (code === "list_archived") return "This list is archived — its items can no longer change.";
  if (code === "list_not_found" || code === "item_not_found") return "That list or item was not found.";
  if (code === "list_limit_reached") return "This group already has 20 lists — archive one before creating another.";
  if (code === "item_limit_reached") return "This list already has 200 items.";
  if (code === "invalid_list_id" || code === "invalid_item_id") return "That list or item was not found.";
  if (code === "invalid_note") return "A note is at most 500 characters.";
  if (code === "invalid_vote") return "A vote must be a plain yes or no.";
  if (code === "invalid_tried") return "Tried must be a plain yes or no.";
  // Tasks & checklists (V2): plain-language errors for task actions.
  if (code === "task_list_archived") return "This task list is archived — its tasks can no longer change.";
  if (code === "task_list_not_found" || code === "task_not_found") return "That task list or task was not found.";
  if (code === "task_list_limit_reached") return "This group already has 20 task lists — archive one before creating another.";
  if (code === "task_item_limit_reached") return "This task list already has 200 tasks.";
  if (code === "invalid_task_list_id" || code === "invalid_task_id") return "That task list or task was not found.";
  if (code === "invalid_done") return "Done must be a plain yes or no.";
  if (code === "invalid_assignee") return "The assignee must be a member of this group.";
  if (code === "invalid_due_at") return "The due date must be a date, like 2026-11-20.";
  // Shared expenses (V2): plain-language errors for expense actions.
  if (code === "expense_not_found") return "That expense was not found.";
  if (code === "expense_settled") return "This expense is settled — un-settle it before editing.";
  if (code === "expense_limit_reached") return "This group already has 200 expenses — remove one before adding another.";
  if (code === "invalid_expense_id") return "That expense was not found.";
  if (code === "invalid_amount") return "The amount must be a positive number with at most 2 decimals, like 12.50.";
  if (code === "invalid_currency") return "The currency must be a 3-letter code, like SGD.";
  if (code === "invalid_payer") return "The payer must be a member of this group.";
  if (code === "invalid_split") return "That split is not valid — pick equal, custom, or by item, over members of this group.";
  if (code === "invalid_split_sum") return "The split must add up to the expense amount.";
  if (code === "invalid_settled") return "Settled must be a plain yes or no.";
  // Expenses GST + service charge (v39): plain-language errors.
  if (code === "invalid_tax") return "The pre-tax subtotal must be a positive number with at most 2 decimals, like 40.00.";
  if (code === "invalid_tax_rate") return "The service charge and GST rates must be numbers from 0 to 100 with at most 2 decimals, like 10 and 9.";
  if (code === "invalid_tax_currency") return "Service charge and GST only apply to SGD expenses.";
  // Expenses settle-up (v37): plain-language errors for rate
  // logging and the converted view.
  if (code === "rate_logging_disabled") return "Exchange-rate logging is off for this group — an Owner or Admin can turn it on in the Expenses section.";
  if (code === "invalid_rate") return "The rate must be a positive number with at most 8 decimals, like 0.79.";
  if (code === "invalid_rate_date") return "The rate date must be a date, like 2027-06-06.";
  if (code === "invalid_currency_pair") return "The two currencies must be different.";
  if (code === "exchange_rate_limit_reached") return "This group already has 200 logged rates.";
  if (code === "invalid_convert_to") return "That currency has no unsettled expenses to convert to." + detail;
  if (code === "invalid_enabled") return "That setting must be a plain yes or no.";
  // Trip itineraries (V2): plain-language errors for itinerary and
  // stop actions.
  if (code === "itinerary_archived") return "This itinerary is archived — its stops can no longer change.";
  if (code === "itinerary_not_found" || code === "stop_not_found") return "That itinerary or stop was not found.";
  if (code === "itinerary_limit_reached") return "This group already has 20 itineraries — archive one before creating another.";
  if (code === "stop_limit_reached") return "This itinerary already has 200 stops.";
  if (code === "invalid_itinerary_id" || code === "invalid_stop_id") return "That itinerary or stop was not found.";
  if (code === "invalid_trip_dates") return "The trip dates must be dates, like 2027-06-05, with the end on or after the start." + detail;
  if (code === "invalid_stop_date") return "The stop date must be a date, like 2027-06-06.";
  if (code === "invalid_destination") return "A destination is at most 200 characters.";
  if (code === "invalid_place") return "A place is at most 200 characters.";
  if (code === "invalid_edit") return "Change at least one field before saving.";
  // Reminders (V2): plain-language errors for reminder actions.
  if (code === "reminder_not_found") return "That reminder was not found.";
  if (code === "reminder_limit_reached") return "This group already has 200 reminders — remove one before adding another.";
  if (code === "invalid_reminder_id") return "That reminder was not found.";
  if (code === "invalid_due_date") return "The due date must be a date, like 2027-05-20.";
  if (code === "invalid_assignee") return "The reminder must be for a member of this group.";
  if (code === "invalid_done") return "Done must be a plain yes or no.";
  // Memories/albums (V2): plain-language errors for album and photo actions.
  if (code === "album_archived") return "This album is archived — its photos can no longer change.";
  if (code === "album_not_found" || code === "photo_not_found") return "That album or photo was not found.";
  if (code === "album_limit_reached") return "This group already has 20 albums — archive one before creating another.";
  if (code === "photo_limit_reached") return "This album already has 200 photos.";
  if (code === "invalid_album_id" || code === "invalid_photo_id") return "That album or photo was not found.";
  if (code === "invalid_photo_url") return "The photo needs an http(s) link, like https://example.com/photo.jpg.";
  if (code === "invalid_taken_on") return "The photo date must be a date, like 2026-11-01.";
  if (code === "invalid_event_date") return "The event date must be a date, like 2026-11-01.";
  if (code === "invalid_visibility") return "Visibility must be group or private.";
  if (code === "invalid_allow_download") return "Allow download must be a plain yes or no.";
  if (code === "invalid_caption") return "A caption is at most 500 characters.";
  if (code === "invalid_post_id") return "That poll was not found.";
  if (code === "invalid_permissions") return "That role needs at least one permission, each with a feature, an action, and allow or deny." + detail;
  // Webhooks & API (V2): plain-language errors for endpoint and
  // token actions. invalid_name is shared with group creation
  // ("Group name must be 1 to 80 characters.") — the token form
  // pre-checks the 1-100 name inline, so the server path is nearly
  // unreachable from the PWA.
  if (code === "invalid_url") return "That URL is not valid — it must be a public https:// URL." + detail;
  if (code === "invalid_events") return "Those events are not valid — pick from proposal.created, proposal.confirmed, proposal.rejected, poll.created, poll.closed." + detail;
  if (code === "invalid_webhook_id" || code === "webhook_not_found") return "That webhook was not found.";
  if (code === "invalid_token_id" || code === "token_not_found") return "That API token was not found.";
  if (code === "invalid_scopes") return "That scope is not valid — pick read or write." + detail;
  if (code === "limit_reached") return "That limit is reached — remove one first." + detail;
  if (code === "webhook_failed" || code === "token_failed") return "That could not be saved — try again.";
  // Private limits (§11 V2): plain-language errors for limit
  // actions. invalid_currency is shared with expenses ("The
  // currency must be a 3-letter code, like SGD."); invalid_edit
  // is shared with itineraries ("Change at least one field
  // before saving.").
  if (code === "invalid_budget_max") return "The budget must be 0 or more with at most 2 decimals, like 50.00 (0 means free only).";
  if (code === "invalid_budget_currency") return "The budget currency must be a 3-letter code, like SGD.";
  if (code === "invalid_travel_minutes") return "Max travel must be a whole number of minutes from 0 to 1440.";
  if (code === "invalid_food_needs") return "Food needs are at most 500 characters.";
  if (code === "invalid_access_needs") return "Access needs are at most 500 characters.";
  if (code === "invalid_energy_level") return "Energy level must be low, medium, or high.";
  if (code === "invalid_cost") return "The plan cost must be 0 or more with at most 2 decimals, like 40.00.";
  if (code === "invalid_energy_required") return "Energy required must be low, medium, or high."
  // Permission per request (§11 V2): plain-language errors for
  // plan-permission actions. invalid_budget is the propose-time
  // budget validation (a malformed budget is refused, never stored
  // unparseable); invalid_spend_cap is the cap the owner typed.
  if (code === "invalid_budget") return "The budget must be 0 or more with at most 2 decimals, like 40.00.";
  if (code === "invalid_spend_cap") return "The spend cap must be 0 or more with at most 2 decimals, like 50.00 — or leave it blank for no cap.";
  // "I can come if…" (§11 V2): plain-language errors for the
  // condition actions. A condition is text the group can see, so
  // the messages say what is wrong, never the stored value.
  if (code === "invalid_condition") return "A condition is 1 to 200 characters, and only a Going RSVP can carry one.";
  if (code === "condition_not_pending") return "There is no conditional yes of yours to sort out on this plan.";
  if (code === "condition_resolve_failed") return "Your condition could not be marked as sorted — try again.";
  // Short holds while deciding (§11 V2): plain-language errors for
  // the hold actions. The messages never name the other group or
  // holder — the server does not tell the app either.
  if (code === "invalid_user") return "That person is not an active member of this group.";
  if (code === "invalid_hold_window") return "A hold needs a start and end time in the future, with the end after the start and the window at most 24 hours.";
  if (code === "invalid_expiry") return "A hold expires in 1 to 1440 minutes, or at a time in the future and at most 24 hours out — pick one, not both.";
  if (code === "already_held") return "That person is already held for an overlapping time — pick a different time, or wait for the hold to expire.";
  if (code === "hold_not_found") return "That hold is already gone — it may have expired or been released.";
  if (code === "invalid_hold_id") return "That hold could not be found.";
  if (code === "plan_permissions_failed") return "Your permissions for this plan could not be saved — try again.";
  if (code === "limits_failed") return "Your limits could not be saved — try again.";
  // Telegram bot bridge (§8, V2): plain-language errors for the
  // link actions. invalid_token is NOT mapped here — it already
  // means an invite token elsewhere, and the proxy's detail
  // ("a bot token looks like 123456789:AAE...") is the message.
  if (code === "telegram_privacy_on") return "Privacy mode is on for this bot — turn it off in BotFather (or make the bot an admin of the group) and try again." + detail;
  if (code === "telegram_error") return "Telegram did not answer — try again in a moment." + detail;
  if (code === "telegram_not_linked") return "This group has no Telegram bot linked yet." + detail;
  if (code === "telegram_failed") return "The Telegram link could not be saved — try again.";
  // G14: the server's detail already says how long to wait, in plain
  // language ("Too many posts in the last hour — try again in about
  // 12 minutes."), so it is the message, not an appendix.
  if (code === "rate_limited") return (data && data.detail) ? data.detail : "Too many requests right now — please wait a bit and try again.";
  if (code) return "Board error (" + code + ")" + detail + ".";
  return "Board request failed (" + status + ").";
}

// Plain-language line for one audit_log row (G5): who did what to
// whom, instead of the raw action code. Falls back to the code
// itself for actions this version does not know. roleNames is an
// optional map of custom-role id -> name, for role_assigned rows:
// the server stores only the role id in details, never the name,
// so the name has to be resolved from the roles list at render time.
// Fix pass: audit timestamps go through the same human date format
// as the board (formatWhen) — the audit log used to print raw ISO
// ("2026-11-06T10:27:18.340Z"). Kept as a named function so the
// harness can call it directly; the Settings render maps through it.
function formatAuditEntries(audit, displayNames, roleNames) {
  return (audit || []).map((a) => (a.created_at ? formatWhen(a.created_at) : "date not recorded") + " — " + auditLine(a, displayNames, roleNames));
}
function auditLine(a, displayNames, roleNames) {
  const actor = (displayNames && displayNames[a.actor_id]) || a.actor_id || "someone";
  const target = a.target_id ? ((displayNames && displayNames[a.target_id]) || a.target_id) : null;
  const d = a.details || {};
  if (a.action === "group_created") return actor + " created the group";
  if (a.action === "member_added") return actor + " added " + target + " to the group" + (d.readded ? " (added back)" : "");
  if (a.action === "member_removed") return actor + " removed " + target + " from the group" + (d.role ? " (was " + d.role + ")" : "");
  if (a.action === "role_changed") return actor + " changed " + target + "’s role from " + (d.from_role || "?") + " to " + (d.to_role || "?");
  if (a.action === "group_renamed") return actor + " renamed the group" + (d.name ? " to “" + d.name + "”" : "");
  if (a.action === "group_deleted") return actor + " deleted the group";
  // G8: custom roles, overrides, auto-confirm rules. Details keys
  // are read liberally (name / role_name, rule id under either
  // key) because the server's exact details shape is the contract
  // above; an unknown name still reads as a plain sentence.
  if (a.action === "role_created") { const n = d.name || d.role_name; return actor + " created custom role " + (n ? "“" + n + "”" : "a custom role"); }
  if (a.action === "role_assigned") {
    if (d.cleared === true || d.custom_role_id === null) return actor + " removed " + target + "’s custom role";
    const n = d.role_name || d.name || (roleNames && d.custom_role_id ? roleNames[d.custom_role_id] : null);
    return actor + " gave " + target + " the custom role " + (n ? "“" + n + "”" : "(unnamed)");
  }
  if (a.action === "override_set") return actor + " set " + target + "’s " + (d.feature || "?") + " " + (d.action || "?") + " to " + (d.allowed === true ? "allow" : d.allowed === false ? "deny" : "?");
  if (a.action === "override_removed") return actor + " removed " + target + "’s " + (d.feature || "?") + " " + (d.action || "?") + " override";
  if (a.action === "auto_confirmed") { const rid = d.auto_confirm_rule_id || d.rule_id; return actor + "’s auto-confirm rule " + (rid ? "“" + rid + "”" : "(unknown rule)") + " covered this proposal"; }
  // Security audit item 5 (8 Nov 2026): the rule-set audit row
  // carries what changed — created / updated / cleared, with the
  // rule ids. Rows written before this shipped have no change or
  // rules and read as a plain update.
  if (a.action === "auto_confirm_rules_set") {
    const ids = (d.rules || []).map((r) => r.id).filter(Boolean);
    const what = ids.length > 0 ? " (“" + ids.join("”, “") + "”)" : "";
    if (d.change === "created") return actor + " set auto-confirm rules" + what;
    if (d.change === "cleared") return actor + " cleared their auto-confirm rules";
    return actor + " updated their auto-confirm rules" + what;
  }
  // Commitment record: a manual confirm, and a receipt recording
  // whether the calendar entry actually got added.
  if (a.action === "confirmed") return actor + " confirmed the proposal";
  if (a.action === "receipt_recorded") return actor + " recorded a receipt: calendar " + (d.calendar || "?");
  return actor + ": " + a.action + (target ? " (" + target + ")" : "");
}

// --- G8: custom roles, per-member overrides, auto-confirm rules ---
// Server contract (board-proxy, parallel implementation — this PWA
// builds to the spec, it does not wait for it): create-role,
// list-roles, assign-role, set-override, set-auto-confirm-rules,
// all via callBoardProxy. Reads ride on the existing Settings load:
// list-roles in the same batch as members/audit/scopes, and
// auto_confirm_rules on the scopes row. V1 has only two features
// (board, availability) and two actions (read, write) — no polls,
// photos, members, or settings controls are offered anywhere here.
const G8_FEATURES = ["board", "availability"];
const G8_ACTIONS = ["read", "write"];
const G8_DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const G8_RULE_ID_RE = /^[a-z0-9_-]{1,40}$/;
const G8_TIME_RE = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const G8_RULE_KEYS = ["id", "days", "start_time", "end_time", "requires_free", "max_duration_minutes", "enabled"];
const G8_MAX_RULES = 10;

// rolesCache null means list-roles failed (not "no roles") — the
// renders show "not available right now" instead of an empty list,
// so a failed load never reads as "there are no roles".
let rolesCache = [];
let overridesCache = []; // Owner only; [] for everyone else
let autoConfirmRulesCache = { version: 1, rules: [] }; // last saved set from the server
let autoConfirmDraft = null; // working set being edited; null until first load for the group
let autoConfirmDraftGroupId = null;
let editingAutoRuleId = null; // id of the rule loaded into the edit form, or null for a new rule

// Plain words for a role's permissions, e.g. "board: read, write;
// availability: read". Only granted permissions are shown.
function formatRolePermissions(permissions) {
  const granted = (permissions || []).filter((p) => p && G8_FEATURES.includes(p.feature) && G8_ACTIONS.includes(p.action) && p.allowed !== false);
  if (granted.length === 0) return "no permissions";
  const parts = [];
  for (const f of G8_FEATURES) {
    const acts = granted.filter((p) => p.feature === f).map((p) => p.action);
    if (acts.length) parts.push(f + ": " + acts.join(", "));
  }
  return parts.join("; ");
}

function validateRoleName(name) {
  // Server (board-proxy create-role): 1–40 chars, no newlines.
  if (typeof name !== "string" || name.trim().length < 1 || name.trim().length > 40 || /[\r\n]/.test(name)) return "Role name must be 1 to 40 characters, no newlines.";
  return null;
}

// Client-side validation for one auto-confirm rule. Returns an
// error string naming the problem, or null when the rule is valid.
// Mirrors the server's invalid_rule checks exactly, so a rule the
// server would reject is caught here first — and a malformed rule
// is never silently dropped, it is reported.
function validateAutoConfirmRule(rule) {
  if (!rule || typeof rule !== "object" || Array.isArray(rule)) return "Each rule must be an object.";
  const label = typeof rule.id === "string" && rule.id ? "Rule “" + rule.id + "”" : "A rule";
  for (const k of Object.keys(rule)) {
    if (!G8_RULE_KEYS.includes(k)) return label + " has an unknown field: " + k + ". Only id, days, start_time, end_time, requires_free, max_duration_minutes, and enabled are allowed.";
  }
  if (typeof rule.id !== "string" || !G8_RULE_ID_RE.test(rule.id)) return "Rule id must be 1 to 40 lowercase letters, digits, _ or -.";
  if (rule.days !== undefined) {
    if (!Array.isArray(rule.days) || rule.days.length < 1 || rule.days.length > 7) return "Rule “" + rule.id + "”: days must be 1 to 7 days.";
    const seen = {};
    for (const d of rule.days) {
      if (!G8_DAYS.includes(d)) return "Rule “" + rule.id + "”: “" + d + "” is not a day — use mon, tue, wed, thu, fri, sat, sun.";
      if (seen[d]) return "Rule “" + rule.id + "”: day “" + d + "” is listed twice.";
      seen[d] = true;
    }
  }
  if (rule.start_time !== undefined && (typeof rule.start_time !== "string" || !G8_TIME_RE.test(rule.start_time))) return "Rule “" + rule.id + "”: start_time must be a time like 09:00.";
  if (rule.end_time !== undefined && (typeof rule.end_time !== "string" || !G8_TIME_RE.test(rule.end_time))) return "Rule “" + rule.id + "”: end_time must be a time like 18:00.";
  if (rule.start_time !== undefined && rule.end_time !== undefined && rule.start_time >= rule.end_time) return "Rule “" + rule.id + "”: start_time must be before end_time.";
  if (rule.requires_free !== undefined && typeof rule.requires_free !== "boolean") return "Rule “" + rule.id + "”: requires_free must be true or false.";
  if (rule.max_duration_minutes !== undefined && (!Number.isInteger(rule.max_duration_minutes) || rule.max_duration_minutes < 5 || rule.max_duration_minutes > 1440)) return "Rule “" + rule.id + "”: max_duration_minutes must be a whole number from 5 to 1440.";
  if (rule.enabled !== undefined && typeof rule.enabled !== "boolean") return "Rule “" + rule.id + "”: enabled must be true or false.";
  return null;
}

// Whole-set validation: version 1, no extra keys anywhere, at most
// 10 rules, unique ids. Empty rules is valid (no auto-confirm).
function validateAutoConfirmRuleSet(set) {
  if (!set || typeof set !== "object" || Array.isArray(set)) return "Auto-confirm rules must be an object with version 1 and a rules list.";
  for (const k of Object.keys(set)) {
    if (k !== "version" && k !== "rules") return "Auto-confirm rules have an unknown field: " + k + ". Only version and rules are allowed.";
  }
  if (set.version !== 1) return "Auto-confirm rules must have version 1.";
  if (!Array.isArray(set.rules)) return "Auto-confirm rules must have a rules list.";
  if (set.rules.length > G8_MAX_RULES) return "At most 10 auto-confirm rules are allowed — this set has " + set.rules.length + ".";
  const ids = {};
  for (const rule of set.rules) {
    const err = validateAutoConfirmRule(rule);
    if (err) return err;
    if (ids[rule.id]) return "Two rules share the id “" + rule.id + "” — each rule id must be unique.";
    ids[rule.id] = true;
  }
  return null;
}

// One rule in plain words, e.g. "weekend-mornings · sat, sun ·
// 09:00–18:00 · only when everyone is free · up to 120 minutes".
function autoConfirmRuleSummary(rule) {
  const parts = [rule.id || "(no id)"];
  if (rule.days && rule.days.length) parts.push(rule.days.join(", "));
  if (rule.start_time || rule.end_time) parts.push((rule.start_time || "…") + "–" + (rule.end_time || "…"));
  parts.push(rule.requires_free === false ? "even if someone is busy" : "only when everyone is free");
  if (rule.max_duration_minutes !== undefined && rule.max_duration_minutes !== null) parts.push("up to " + rule.max_duration_minutes + " minutes");
  if (rule.enabled === false) parts.push("disabled");
  return parts.join(" · ");
}

// --- G8: payload builders (pure, so the harness can check the exact
// shape each proxy call sends) ---
function buildCreateRoleBody(groupId, name, permissions) {
  return { action: "create-role", group_id: groupId, name: name.trim(), permissions };
}
function buildAssignRoleBody(groupId, userId, customRoleId) {
  return { action: "assign-role", group_id: groupId, user_id: userId, custom_role_id: customRoleId || null };
}
function buildOverrideBody(groupId, userId, feature, action, allowed) {
  // NOTE: the permission action goes as perm_action, NOT action —
  // the body's action field already names this endpoint
  // ("set-override"), so it cannot also carry the permission
  // action. The brief's {feature, action, allowed} triple maps to
  // {feature, perm_action, allowed} on the wire (board-proxy).
  return { action: "set-override", group_id: groupId, user_id: userId, feature, perm_action: action, allowed: allowed === null ? null : !!allowed };
}
function buildSetAutoConfirmRulesBody(groupId, ruleSet) {
  return { action: "set-auto-confirm-rules", group_id: groupId, rules: ruleSet };
}
// Tri-state override select values: "allow" / "deny" / "" (none).
// "" means no override row — sending allowed: null deletes it.
function overrideSelectValueToAllowed(v) { if (v === "allow") return true; if (v === "deny") return false; return null; }
function allowedToOverrideSelectValue(allowed) { if (allowed === true) return "allow"; if (allowed === false) return "deny"; return ""; }
function findOverride(overrides, userId, feature, action) {
  const row = (overrides || []).find((o) => o.user_id === userId && o.feature === feature && o.action === action);
  return row ? row.allowed : null; // null = no override row
}
// Permissions ticked in the create-role form: only checked boxes
// are sent, each as allowed: true. Unchecked means not granted.
function permissionsFromRoleForm() {
  const perms = [];
  const boxes = [["board", "read", "custom-role-board-read"], ["board", "write", "custom-role-board-write"], ["availability", "read", "custom-role-avail-read"], ["availability", "write", "custom-role-avail-write"]];
  for (const [feature, action, id] of boxes) {
    const el = document.getElementById(id);
    if (el && el.checked) perms.push({ feature, action, allowed: true });
  }
  return perms;
}

// --- G8: auto-confirm rule edit form ---
// Reads the form into a rule object in the exact server format:
// only keys that apply, requires_free and enabled always explicit
// (matching the spec example). Returns { rule, error } — a
// malformed form reports its error instead of dropping the rule.
function ruleFromAutoConfirmForm() {
  const idRaw = (document.getElementById("auto-rule-id").value || "").trim().toLowerCase();
  const days = [...document.querySelectorAll(".auto-rule-day")].filter((cb) => cb.checked).map((cb) => cb.value);
  const start = document.getElementById("auto-rule-start").value || "";
  const end = document.getElementById("auto-rule-end").value || "";
  const maxRaw = (document.getElementById("auto-rule-max-duration").value || "").trim();
  const rule = { id: idRaw };
  if (days.length) rule.days = days;
  if (start) rule.start_time = start;
  if (end) rule.end_time = end;
  rule.requires_free = !!document.getElementById("auto-rule-requires-free").checked;
  if (maxRaw !== "") {
    const n = Number(maxRaw);
    if (!Number.isInteger(n)) return { rule: null, error: "Longest plan must be a whole number of minutes." };
    rule.max_duration_minutes = n;
  }
  rule.enabled = !!document.getElementById("auto-rule-enabled").checked;
  const err = validateAutoConfirmRule(rule);
  if (err) return { rule: null, error: err };
  return { rule, error: null };
}
function fillAutoConfirmForm(rule) {
  editingAutoRuleId = rule.id || null;
  document.getElementById("auto-rule-id").value = rule.id || "";
  for (const cb of document.querySelectorAll(".auto-rule-day")) cb.checked = (rule.days || []).includes(cb.value);
  document.getElementById("auto-rule-start").value = rule.start_time || "";
  document.getElementById("auto-rule-end").value = rule.end_time || "";
  document.getElementById("auto-rule-max-duration").value = rule.max_duration_minutes !== undefined && rule.max_duration_minutes !== null ? String(rule.max_duration_minutes) : "";
  document.getElementById("auto-rule-requires-free").checked = rule.requires_free !== false;
  document.getElementById("auto-rule-enabled").checked = rule.enabled !== false;
  const submitBtn = document.querySelector('#form-auto-confirm-rule button[type="submit"]');
  if (submitBtn) submitBtn.textContent = "Save edit";
  const cancelBtn = document.getElementById("btn-cancel-auto-rule-edit");
  if (cancelBtn) cancelBtn.hidden = false;
}
function clearAutoConfirmForm() {
  editingAutoRuleId = null;
  const form = document.getElementById("form-auto-confirm-rule");
  if (form) form.reset();
  const submitBtn = document.querySelector('#form-auto-confirm-rule button[type="submit"]');
  if (submitBtn) submitBtn.textContent = "Add rule";
  const cancelBtn = document.getElementById("btn-cancel-auto-rule-edit");
  if (cancelBtn) cancelBtn.hidden = true;
}

// --- G8: renders (called from loadAllInner after members load) ---
// Custom roles list. Non-Owners see names + permissions read-only;
// the create form stays hidden for them.
function renderCustomRoles(myRole, displayNames) {
  const ul = document.getElementById("list-custom-roles");
  const form = document.getElementById("form-create-role");
  if (form) form.hidden = myRole !== "Owner";
  if (!ul) return;
  ul.replaceChildren();
  if (!selectedGroupId) {
    const li = document.createElement("li"); li.textContent = "Select a group to see its custom roles."; ul.appendChild(li); return;
  }
  if (rolesCache === null) {
    const li = document.createElement("li"); li.textContent = "Custom roles are not available right now."; ul.appendChild(li); return;
  }
  if (rolesCache.length === 0) {
    const li = document.createElement("li"); li.textContent = myRole === "Owner" ? "No custom roles in this group yet. Create one below." : "No custom roles in this group yet."; ul.appendChild(li); return;
  }
  for (const role of rolesCache) {
    const li = document.createElement("li");
    const names = (role.members || []).map((id) => (displayNames && displayNames[id]) || id);
    li.textContent = role.name + " — " + formatRolePermissions(role.permissions) + (names.length ? " — held by " + names.join(", ") : " — no members yet");
    ul.appendChild(li);
  }
}
// Per-member overrides. Owner only; targets are active members who
// are neither the Owner nor the caller (set-override forbids both).
// Each control is a tri-state select: allow / deny / none.
function renderOverrides(members, displayNames, myRole, userId) {
  const ul = document.getElementById("list-overrides");
  const box = document.getElementById("member-overrides");
  if (box) box.hidden = myRole !== "Owner";
  if (!ul) return;
  ul.replaceChildren();
  if (!selectedGroupId) {
    const li = document.createElement("li"); li.textContent = "Select a group to see overrides."; ul.appendChild(li); return;
  }
  if (myRole !== "Owner") {
    const li = document.createElement("li"); li.textContent = "Overrides are set by the Owner."; ul.appendChild(li); return;
  }
  if (rolesCache === null) {
    const li = document.createElement("li"); li.textContent = "Overrides are not available right now."; ul.appendChild(li); return;
  }
  const targets = (members || []).filter((m) => m.status === "active" && m.user_id !== userId && m.role !== "Owner");
  if (targets.length === 0) {
    const li = document.createElement("li"); li.textContent = "No members can have overrides in this group."; ul.appendChild(li); return;
  }
  for (const m of targets) {
    const li = document.createElement("li");
    li.textContent = (displayNames[m.user_id] || m.user_id) + " ";
    for (const feature of G8_FEATURES) {
      for (const action of G8_ACTIONS) {
        const label = document.createElement("label");
        label.textContent = feature + " " + action + ": ";
        const sel = document.createElement("select");
        for (const [value, text] of [["", "none"], ["allow", "allow"], ["deny", "deny"]]) {
          const opt = document.createElement("option"); opt.value = value; opt.textContent = text; sel.appendChild(opt);
        }
        sel.value = allowedToOverrideSelectValue(findOverride(overridesCache, m.user_id, feature, action));
        sel.addEventListener("change", async () => {
          const allowed = overrideSelectValueToAllowed(sel.value);
          const prev = allowedToOverrideSelectValue(findOverride(overridesCache, m.user_id, feature, action));
          sel.disabled = true;
          // G12: say what is happening while the select is locked.
          setText("override-status", "Saving override…");
          const { error } = await callBoardProxy(buildOverrideBody(selectedGroupId, m.user_id, feature, action, allowed));
          sel.disabled = false;
          const who = displayNames[m.user_id] || m.user_id;
          if (error) {
            sel.value = prev;
            setText("override-status", "Could not change override: " + error.message);
            return;
          }
          // G12: update the local overrides at once, so the next
          // render shows the saved value without waiting for a load.
          if (!overridesCache) overridesCache = [];
          {
            const idx = overridesCache.findIndex((o) => o.user_id === m.user_id && o.feature === feature && o.action === action);
            if (allowed === null) { if (idx >= 0) overridesCache.splice(idx, 1); }
            else if (idx >= 0) overridesCache[idx].allowed = allowed;
            else overridesCache.push({ user_id: m.user_id, feature, action, allowed });
          }
          setText("override-status", allowed === null ? "Override removed for " + who + " (" + feature + " " + action + ")." : "Override set for " + who + ": " + feature + " " + action + " is now " + (allowed ? "allowed" : "denied") + ".");
          await loadAll();
        });
        label.appendChild(sel);
        li.appendChild(label);
      }
    }
    ul.appendChild(li);
  }
}
// The caller's auto-confirm rules for the selected group, from the
// working draft (not the server copy): edits, deletes, and toggles
// change the draft and re-render; only Save sends the whole set.
function renderAutoConfirmRules() {
  const ul = document.getElementById("list-auto-confirm-rules");
  if (!ul) return;
  ul.replaceChildren();
  if (!selectedGroupId) {
    const li = document.createElement("li"); li.textContent = "Select a group to see your auto-confirm rules."; ul.appendChild(li); return;
  }
  const draft = autoConfirmDraft || { version: 1, rules: [] };
  if (draft.rules.length === 0) {
    const li = document.createElement("li"); li.textContent = "No auto-confirm rules yet — your Muse always asks you first."; ul.appendChild(li); return;
  }
  for (const rule of draft.rules) {
    const li = document.createElement("li");
    li.textContent = autoConfirmRuleSummary(rule) + " ";
    const toggleBtn = document.createElement("button"); toggleBtn.type = "button";
    toggleBtn.textContent = rule.enabled === false ? "Enable" : "Disable";
    toggleBtn.addEventListener("click", () => {
      rule.enabled = rule.enabled === false ? true : false;
      renderAutoConfirmRules();
      setText("auto-confirm-status", "Rule “" + rule.id + "” " + (rule.enabled ? "enabled" : "disabled") + " — tap Save auto-confirm rules to apply it.");
    });
    const editBtn = document.createElement("button"); editBtn.type = "button"; editBtn.textContent = "Edit";
    editBtn.addEventListener("click", () => { fillAutoConfirmForm(rule); });
    const delBtn = document.createElement("button"); delBtn.type = "button"; delBtn.textContent = "Delete";
    delBtn.addEventListener("click", () => {
      const d = autoConfirmDraft || { version: 1, rules: [] };
      d.rules = d.rules.filter((r) => r.id !== rule.id);
      autoConfirmDraft = d;
      renderAutoConfirmRules();
      setText("auto-confirm-status", "Rule “" + rule.id + "” deleted — tap Save auto-confirm rules to apply it.");
    });
    li.appendChild(toggleBtn); li.appendChild(editBtn); li.appendChild(delBtn);
    ul.appendChild(li);
  }
}

// Auto-confirm rules, security audit item 5 (8 Nov 2026): every
// member's active rules, visible to every member of the group —
// who set them, what they auto-confirm, when they were last
// changed. Read-only: this list is for seeing, not editing (your
// own rules are edited in the list above). Non-members never see
// it — the server refuses them.
async function renderGroupAutoConfirmRules() {
  const ul = document.getElementById("list-group-auto-confirm-rules");
  if (!ul) return;
  ul.replaceChildren();
  if (!selectedGroupId) {
    const li = document.createElement("li"); li.textContent = "Select a group to see its auto-confirm rules."; ul.appendChild(li); return;
  }
  const { data, error } = await callBoardProxy({ action: "list-auto-confirm-rules", group_id: selectedGroupId });
  if (error || !data) {
    const li = document.createElement("li"); li.textContent = "Could not load the group's auto-confirm rules."; ul.appendChild(li); return;
  }
  const members = data.members || [];
  if (members.length === 0) {
    const li = document.createElement("li"); li.textContent = "No one in this group has an auto-confirm rule — every Muse asks its owner first."; ul.appendChild(li); return;
  }
  for (const m of members) {
    const li = document.createElement("li");
    const when = m.updated_at ? " — updated " + new Date(m.updated_at).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "";
    li.textContent = (m.display_name || "Someone") + ": " + (m.rules || []).map(autoConfirmRuleSummary).join("; ") + when;
    ul.appendChild(li);
  }
}

// Feature flags (V2): one checkbox per known feature, with a
// one-line description. Owner/Admin only can change them — other
// members see the list read-only with a note. When the flags could
// not be loaded, the list says so and the Save button stays hidden:
// the flags must never silently show the default on, or a later
// save would clobber a saved off (same lesson as the ping toggle).
// loadedFlags holds the last loaded state (null when unknown); the
// Save handler only sends set-flag for features whose checkbox
// differs from it.
const FEATURE_FLAG_DESCRIPTIONS = {
  polls: "Polls — ask the group a question and decide by vote.",
  rsvp: "RSVPs — members say going, maybe, or can't, with a headcount.",
  threads: "Threads — replies stay under their proposal.",
  structured_pings: "Structured pings — your Muse sends one bundled message when a decision needs you.",
  search: "Server search — find posts across the whole group.",
  recurring: "Recurring proposals — a standing plan that repeats on a schedule.",
  smart_slots: "Smart slot finder — the top 3–5 slots most people are free for.",
  digest: "Digest — catch me up on what happened in this group.",
  shared_lists: "Shared lists — cafes to try, movies, trip ideas, with votes and a tried-it state.",
  tasks: "Tasks — who's bringing what, with an assignee and a due date.",
  expenses: "Expenses — who paid, who owes what, with a settled state.",
  trip_itineraries: "Trip itineraries — a shared trip plan: days, stops, places, notes.",
  reminders: "Reminders — birthdays, bookings, deadlines the group keeps together.",
  memories: "Memories — a shared photo album per group/event, with per-photo visibility and download controls.",
  webhooks: "Webhooks & API — send proposal and poll events to an outside URL, and let outside tools and AI agents act on this group with API tokens.",
  private_limits: "Private limits — your own budget, travel, food, access and energy limits, never shown to the group.",
  free_vs_willing: "Free is not the same as willing — a free calendar is never a yes: free, willing and may-accept are three separate answers.",
  permission_per_request: "Permission per request — your Muse negotiates freely, but asks you before spending money or accepting an overnight trip, unless you allow it for that plan.",
  conditional_yes: "“I can come if…” plans — a conditional yes (“I can come if someone gives me a lift”) only counts as coming once the condition is sorted.",
  short_holds: "Short holds while deciding — briefly hold a candidate time for one person while the Muses talk, so two groups cannot easily claim the same person at once. A hold is shown only as “held”, never who or why, and releases itself when it expires.",
  free_busy_stale: "Free/busy answers go stale — a free/busy answer is valid for 7 days, then it no longer counts and a plan cannot be confirmed on it until the person re-confirms it.",
  plans_rechecked: "Plans that change get re-checked — when the time, place, cost, or who is coming changes, a confirmed plan goes back to proposed until everyone checks the new terms.",
  telegram_bridge: "Telegram bot bridge — link a Telegram bot so your Muses can read the group's Telegram chat as context when planning.",
  backup_plan: "Agree a backup plan in advance — set a fallback for a plan (a different place, time, or activity) with the trigger agreed up front; the Muse switches to it only when that trigger is met.",
  talks_stalled: "When talks stall, suggest a way forward — spot a useful change (a shorter time, a different area, a later week) and ask the smallest question that unblocks it.",
  short_notice: "Short-notice openings — say you're free for the next few hours, and match only with friends who said the same.",
  shared_interests: "Shared interests — say what you're interested in, and match only with friends who said the same thing. Unmatched interests stay private.",
  fair_effort: "Share the effort — agree which jobs rotate (hosting, driving, travelling furthest, the awkward time) and record who did each one, so the same person stops always carrying the cost.",
  household_limits: "Someone has to stay home — agree household limits (one of us must stay home, or we cannot both use the car) and check plans against them, so a plan that breaks a rule cannot be confirmed.",
  linked_swaps: "Linked swaps — swap two duties between their holders, only when both sides accept, so a half-agreed swap never changes who does what.",
  handovers: "Handovers — name a backup for each duty, so a duty moves only after its backup accepts, and see clearly when a duty has no cover.",
  help_matching: "Help matching — find a friend who already offered the help you need (a lift, a meal delivery, a pet visit), and only ever introduce people once the offerer says yes.",
  shared_errands: "Shared errands — match errands at the same store and arrange pickups or deliveries, with spending limits and acceptable substitutes.",
  carpooling: "Carpooling — match drivers and passengers, then agree seats, pickup points, detours, and arrival times.",
  borrowing: "Borrowing and lending — match requests with items people have offered, agree collection and return, and sort out competing requests fairly.",
  shared_things: "Shared things, booked fairly — coordinate access to a shared car, room, piece of equipment, or other limited thing alongside people's availability.",
  group_orders: "Group orders — let one person collect an order for the group, for a takeaway or a bulk purchase, and settle the costs through expenses.",
  gifts: "Gifts and surprises — organise a gift or surprise for someone in the group without them finding out, and settle the costs through expenses.",
  introductions: "Mutual introductions — propose introducing two members to each other; the introduction happens only after both of them agree.",
  telegram_autoreply: "Telegram auto-reply — when someone @mentions the bot, replies to it, or says “muse” in the linked Telegram group, the group Owner’s Muse answers in the group. Replies arrive on the Muse’s next wake, not instantly.",
};
let loadedFlags = null;
// Dirty flags (V2 fix, 7 Nov 2026 — flaky flags save): the user's
// unsaved toggle for a feature, recorded on change. A realtime
// refresh re-renders the list from the server (loadAllInner), and
// without this the re-render would reset the checkbox to the old
// server value before Save runs — Save would then find no diff,
// send nothing, and still report success (seen three times in live
// click-throughs: Recurring enable, Shared lists enable, Shared
// lists disable twice). renderFeatureFlags re-applies dirty values
// after rebuilding, so an unsaved toggle survives any refresh.
// Cleared for a feature once its save succeeds, and wholesale when
// the list is gone (no group / load failed), so intent for one group
// can never leak into another.
let dirtyFlags = {};
function renderFeatureFlags(flagsData, flagsError, myRole) {
  const ul = document.getElementById("list-feature-flags");
  const saveBtn = document.getElementById("btn-save-feature-flags");
  if (!ul) return;
  ul.replaceChildren();
  if (!selectedGroupId) {
    loadedFlags = null;
    dirtyFlags = {};
    const li = document.createElement("li");
    li.textContent = "Select a group to see its feature flags.";
    ul.appendChild(li);
    if (saveBtn) saveBtn.hidden = true;
    return;
  }
  if (flagsError || !flagsData || !Array.isArray(flagsData.flags)) {
    loadedFlags = null;
    dirtyFlags = {};
    const li = document.createElement("li");
    li.textContent = "Could not load the feature flags for this group — reload the page to try again.";
    ul.appendChild(li);
    if (saveBtn) saveBtn.hidden = true;
    return;
  }
  const canChange = myRole === "Owner" || myRole === "Admin";
  loadedFlags = {};
  for (const f of flagsData.flags) {
    loadedFlags[f.feature] = f.enabled === true;
    const li = document.createElement("li");
    const label = document.createElement("label");
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.id = "flag-" + f.feature;
    cb.checked = f.enabled === true;
    // Re-apply an unsaved toggle: a refresh between the toggle and
    // Save must not silently drop what the user asked for.
    if (Object.prototype.hasOwnProperty.call(dirtyFlags, f.feature)) cb.checked = dirtyFlags[f.feature];
    cb.addEventListener("change", () => { dirtyFlags[f.feature] = cb.checked; });
    cb.disabled = !canChange;
    label.appendChild(cb);
    label.appendChild(document.createTextNode(" " + (FEATURE_FLAG_DESCRIPTIONS[f.feature] || f.feature)));
    li.appendChild(label);
    ul.appendChild(li);
  }
  if (!canChange) {
    const li = document.createElement("li");
    li.textContent = "Only the group Owner or an Admin can change feature flags.";
    ul.appendChild(li);
  }
  if (saveBtn) saveBtn.hidden = !canChange;
}

// --- Private limits, kept private (§11 V2, 7 Nov 2026) ---
// Your own limits for a group — budget, travel, food, access,
// energy — never shown to anyone else. The form always shows your
// saved row (or blanks when you have none); saving sends every
// field, with a blank field meaning clear it (null). The budget
// goes on the wire as the raw typed string, never a float (the
// expenses amount-fidelity rule), and travel as a whole number.
// Dirty limits (the dirtyFlags / dirtyStops lesson): the user's
// unsaved typing, snapshotted on input and re-applied after a
// loadAllInner re-render, so a realtime refresh between typing and
// Save never wipes the form. Keyed by group id, so a draft can
// never leak into another group; cleared once the save succeeds,
// and when the group changes or the limits fail to load.
let dirtyLimits = null; // { groupId, budgetMax, budgetCurrency, maxTravelMinutes, foodNeeds, accessNeeds, energyLevel }
function limitsFormValues() {
  return {
    budgetMax: document.getElementById("limits-budget-max").value,
    budgetCurrency: document.getElementById("limits-budget-currency").value,
    maxTravelMinutes: document.getElementById("limits-travel").value,
    foodNeeds: document.getElementById("limits-food").value,
    accessNeeds: document.getElementById("limits-access").value,
    energyLevel: document.getElementById("limits-energy").value,
  };
}
function snapshotLimitsForm() {
  if (!selectedGroupId) return;
  dirtyLimits = { groupId: selectedGroupId, ...limitsFormValues() };
}
function applyDirtyLimits() {
  if (!dirtyLimits || dirtyLimits.groupId !== selectedGroupId) return;
  document.getElementById("limits-budget-max").value = dirtyLimits.budgetMax || "";
  document.getElementById("limits-budget-currency").value = dirtyLimits.budgetCurrency || "";
  document.getElementById("limits-travel").value = dirtyLimits.maxTravelMinutes || "";
  document.getElementById("limits-food").value = dirtyLimits.foodNeeds || "";
  document.getElementById("limits-access").value = dirtyLimits.accessNeeds || "";
  document.getElementById("limits-energy").value = dirtyLimits.energyLevel || "";
}
function renderLimits(limitsData, limitsError) {
  const form = document.getElementById("form-limits");
  if (!form) return;
  if (!selectedGroupId) {
    form.reset();
    dirtyLimits = null;
    setText("limits-status", "Select a group to see your limits for it.");
    setText("check-limits-result", "");
    return;
  }
  if (limitsError) {
    dirtyLimits = null;
    setText("limits-status", "Could not load your limits: " + (limitsError.message || "unknown error") + " Reload the page to try again.");
    return;
  }
  const l = (limitsData && limitsData.limits) || null;
  document.getElementById("limits-budget-max").value = l && l.budget_max != null ? String(l.budget_max) : "";
  document.getElementById("limits-budget-currency").value = l && l.budget_currency ? l.budget_currency : "";
  document.getElementById("limits-travel").value = l && l.max_travel_minutes != null ? String(l.max_travel_minutes) : "";
  document.getElementById("limits-food").value = l && l.food_needs ? l.food_needs : "";
  document.getElementById("limits-access").value = l && l.access_needs ? l.access_needs : "";
  document.getElementById("limits-energy").value = l && l.energy_level ? l.energy_level : "";
  // Re-apply unsaved typing after the rebuild (dirtyLimits lesson).
  applyDirtyLimits();
  if (!l) setText("limits-status", "No limits set yet for this group — fill in what matters and save.");
  else setText("limits-status", "");
}
async function loadLimits(seq) {
  if (!selectedGroupId) { renderLimits(null, null); return; }
  const { data, error } = await callBoardProxy({ action: "get-limits", group_id: selectedGroupId });
  if (seq != null && seq !== loadSeq) return;
  renderLimits(data, error);
}

// --- Free is not the same as willing (§11 V2, 7 Nov 2026) ---
// May-accept: the third answer — "my Muse may accept for me", a
// standing per-(group, user) permission in `willingness`. A
// rule-based confirm fires only when this is on (and only when the
// group's `free_vs_willing` flag is on). A manual confirm is never
// gated: the manual confirm IS the owner's willing act.
// get-may-accept is NOT gated, so it loads even when the flag is
// off — a person must always be able to read their own permission.
// Dirty-form protection follows the dirtyLimits pattern: a realtime
// refresh must not clobber an unsaved checkbox toggle (snapshotted
// on change and at submit, re-applied after the rebuild).
let dirtyMayAccept = null; // { groupId, mayAccept }
function snapshotMayAcceptForm() {
  if (!selectedGroupId) return;
  const cb = document.getElementById("may-accept-checkbox");
  dirtyMayAccept = { groupId: selectedGroupId, mayAccept: cb ? cb.checked : false };
}
function applyDirtyMayAccept() {
  if (!dirtyMayAccept || dirtyMayAccept.groupId !== selectedGroupId) return;
  const cb = document.getElementById("may-accept-checkbox");
  if (cb) cb.checked = dirtyMayAccept.mayAccept;
}
function renderMayAccept(mayAcceptData, mayAcceptError) {
  const form = document.getElementById("form-may-accept");
  if (!form) return;
  if (!selectedGroupId) {
    dirtyMayAccept = null;
    setText("may-accept-status", "Select a group to see your may-accept for it.");
    return;
  }
  if (mayAcceptError) {
    dirtyMayAccept = null;
    setText("may-accept-status", "Could not load your may-accept: " + (mayAcceptError.message || "unknown error") + " Reload the page to try again.");
    return;
  }
  const cb = document.getElementById("may-accept-checkbox");
  if (cb) cb.checked = !!(mayAcceptData && mayAcceptData.may_accept);
  // Re-apply an unsaved toggle after the rebuild (dirtyMayAccept lesson).
  applyDirtyMayAccept();
  setText("may-accept-status", "");
}
async function loadMayAccept(seq) {
  if (!selectedGroupId) { renderMayAccept(null, null); return; }
  const { data, error } = await callBoardProxy({ action: "get-may-accept", group_id: selectedGroupId });
  if (seq != null && seq !== loadSeq) return;
  renderMayAccept(data, error);
}

// --- Permission per request (§11 V2, 7 Nov 2026) ---
// Per-plan permissions for ONE proposal: "negotiate freely, but ask
// me before spending money or accepting an overnight trip". The
// section lives on the Proposal screen, under RSVP. get-plan-
// permissions is NOT gated, so the saved permissions load even when
// the flag is off — a person must always be able to read their own
// permission. check-plan-permissions IS gated, so the check line is
// omitted when the flag is off, never defaulted. The two reads are
// independent — fetched together, like the RSVP rollup +
// proposal-answers pair in refreshRsvpSection. Dirty-form
// protection follows the dirtyLimits pattern: unsaved input is
// snapshotted on input and at submit, and re-applied after the
// rebuild, so a realtime refresh never clobbers it. The spend cap
// is money: it goes on the wire as the raw validated string (never
// a float), and the input is text + decimal keypad (the expenses
// amount-fidelity rule); blank means no cap (null clears it).
let dirtyPlanPermissions = null; // { proposalId, allowSpend, spendCap, allowOvernight }
let planPermissionsForProposal = null; // proposal id the section last loaded for
function planPermissionsFormValues() {
  return {
    allowSpend: document.getElementById("plan-permissions-allow-spend") ? document.getElementById("plan-permissions-allow-spend").checked : false,
    spendCap: document.getElementById("plan-permissions-spend-cap") ? document.getElementById("plan-permissions-spend-cap").value : "",
    allowOvernight: document.getElementById("plan-permissions-allow-overnight") ? document.getElementById("plan-permissions-allow-overnight").checked : false,
  };
}
function snapshotPlanPermissionsForm() {
  if (!selectedProposalId) return;
  dirtyPlanPermissions = { proposalId: selectedProposalId, ...planPermissionsFormValues() };
}
function applyDirtyPlanPermissions() {
  if (!dirtyPlanPermissions || dirtyPlanPermissions.proposalId !== selectedProposalId) return;
  const spendCb = document.getElementById("plan-permissions-allow-spend");
  if (spendCb) spendCb.checked = dirtyPlanPermissions.allowSpend;
  const capInput = document.getElementById("plan-permissions-spend-cap");
  if (capInput) capInput.value = dirtyPlanPermissions.spendCap || "";
  const nightCb = document.getElementById("plan-permissions-allow-overnight");
  if (nightCb) nightCb.checked = dirtyPlanPermissions.allowOvernight;
}
// One line for the check-plan-permissions answer: fits/exceeded/
// skipped per key, in the caller's own words — never the limit
// values, never names. The plan facts (cost, overnight) come from
// the same response.
function planPermissionsCheckLine(data) {
  const checks = (data && data.checks) || {};
  const plan = (data && data.plan) || {};
  const spend = checks.spend || {};
  const night = checks.overnight || {};
  const spendPart = spend.status === "fits" ? "Spend: fits" : spend.status === "exceeded" ? "Spend: needs your say-so" : "Spend: not checked (" + (spend.reason || "no cost recorded") + ")";
  const nightPart = night.status === "fits" ? "Overnight: fits" : night.status === "exceeded" ? "Overnight: needs your say-so" : "Overnight: not checked (" + (night.reason || "not an overnight trip") + ")";
  let costPart = "";
  if (plan.cost != null) costPart = " — this plan costs " + plan.cost + (plan.overnight ? " and is an overnight trip" : "");
  else if (plan.overnight) costPart = " — this plan is an overnight trip";
  return spendPart + " · " + nightPart + costPart + ".";
}
function renderPlanPermissions(permData, permError, checkData, checkError) {
  const form = document.getElementById("form-plan-permissions");
  if (!form) return;
  if (permError) {
    dirtyPlanPermissions = null;
    setText("plan-permissions-status", "Could not load your permissions for this plan: " + (permError.message || "unknown error") + " Reload the page to try again.");
    setText("plan-permissions-check", "");
    return;
  }
  const p = (permData && permData.plan_permissions) || null;
  const spendCb = document.getElementById("plan-permissions-allow-spend");
  if (spendCb) spendCb.checked = !!(p && p.allow_spend);
  const capInput = document.getElementById("plan-permissions-spend-cap");
  if (capInput) capInput.value = p && p.spend_cap != null ? String(p.spend_cap) : "";
  const nightCb = document.getElementById("plan-permissions-allow-overnight");
  if (nightCb) nightCb.checked = !!(p && p.allow_overnight);
  // Re-apply unsaved input after the rebuild (dirtyPlanPermissions lesson).
  applyDirtyPlanPermissions();
  if (!p) setText("plan-permissions-status", "No permissions set for this plan yet — by default your Muse asks you before spending money or accepting an overnight trip.");
  else setText("plan-permissions-status", "");
  if (!checkError && checkData) setText("plan-permissions-check", planPermissionsCheckLine(checkData));
  else setText("plan-permissions-check", "");
}
async function refreshPlanPermissionsSection() {
  const section = document.getElementById("proposal-permissions-section");
  const proposal = postsCache.find((p) => p.id === selectedProposalId) || null;
  if (!section) return;
  if (!proposal || proposal.type !== "proposal") {
    section.style.display = "none";
    planPermissionsForProposal = null;
    return;
  }
  section.style.display = "";
  if (!proposalScreenActive) return;
  if (planPermissionsForProposal === proposal.id) return;
  planPermissionsForProposal = proposal.id;
  const [{ data, error }, { data: checkData, error: checkError }] = await Promise.all([
    callBoardProxy({ action: "get-plan-permissions", post_id: proposal.id }),
    callBoardProxy({ action: "check-plan-permissions", post_id: proposal.id }),
  ]);
  if (selectedProposalId !== proposal.id) return;
  renderPlanPermissions(data, error, checkData, checkError);
}
["plan-permissions-allow-spend", "plan-permissions-spend-cap", "plan-permissions-allow-overnight"].forEach((id) => {
  const el = document.getElementById(id);
  if (el) el.addEventListener("input", snapshotPlanPermissionsForm);
});
document.getElementById("form-plan-permissions").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("plan-permissions-status", "Configure Supabase first (see README). Permissions were not saved."); return; }
  const user = await currentUser();
  if (!user || !selectedProposalId) { setText("plan-permissions-status", "Sign in and select a proposal first."); return; }
  snapshotPlanPermissionsForm();
  setText("plan-permissions-status", "Saving permissions for this plan…");
  const v = planPermissionsFormValues();
  const capRaw = v.spendCap.trim();
  // The cap goes on the wire as the raw validated string (never a
  // float); blank means no cap (null clears it). All three fields
  // are sent on every save — a form save is a full replace of the
  // row, not a partial patch.
  const body = { action: "set-plan-permissions", post_id: selectedProposalId, allow_spend: v.allowSpend, spend_cap: capRaw ? capRaw : null, allow_overnight: v.allowOvernight };
  const { error } = await callBoardProxy(body);
  if (error) {
    setText("plan-permissions-status", "Could not save permissions for this plan: " + error.message);
    return;
  }
  dirtyPlanPermissions = null;
  // Section first, then the whole board (the PWA lesson): the
  // section re-fetch shows the saved values and the fresh check
  // line immediately.
  planPermissionsForProposal = null;
  await refreshPlanPermissionsSection();
  await loadAll();
  setText("plan-permissions-status", "Permissions saved for this plan. Only you can see them.");
});
// The three answers for one proposal, as one line: free (calendar),
// willing (RSVP going), may-accept (standing permission). Counts
// only — proposal-answers never returns names or ids. Willing shows
// "—" when RSVPs are off for the group (untracked, not zero-willing).
// Returns null when the shape is wrong; the whole line is omitted
// when proposal-answers errors (e.g. the flag is off).
function proposalAnswersLine(data) {
  const f = data && data.free;
  const w = data && data.willing;
  const m = data && data.may_accept;
  if (!f || !w || !m) return null;
  const freePart = "Free: " + f.free_count + " of " + f.total;
  const willingPart = w.rsvp_enabled ? "Willing: " + w.going_count + " of " + w.total : "Willing: —";
  const mayPart = "May-accept: " + m.count + " of " + m.total;
  return freePart + " · " + willingPart + " · " + mayPart;
}
function checkResultLine(data) {
  const checks = (data && data.checks) || {};
  const names = { budget: "Budget", travel: "Travel", energy: "Energy" };
  const parts = ["budget", "travel", "energy"].map((k) => {
    const c = checks[k] || {};
    if (c.status === "fits") return names[k] + ": fits";
    if (c.status === "exceeded") return names[k] + ": exceeds your limit";
    return names[k] + ": not checked (" + (c.reason || "no limit set") + ")";
  });
  parts.push("Food and access are free text, so they are never auto-checked — compare them with your saved limits above.");
  const prefix = data && data.limits_set === false ? "You have no limits set for this group yet. " : "";
  return prefix + parts.join(" · ") + ".";
}

// --- Recurring proposals (V2, 7 Nov 2026) ---
// A standing plan that repeats. The list comes from list-recurrences
// (a read, unmetered); the create form calls create-recurrence, and
// each row carries Materialise now / Skip next / Pause / Resume /
// End buttons. Materialise now calls materialise-recurrence (the
// same action a Muse calls on wake) so a user in the app can create
// the next due occurrence themselves instead of waiting for a wake.
// A failed load says so and shows no rows — never a default. Every
// button action reloads the whole board afterwards, so a tap never
// acts on stale data twice.
const RECURRENCE_WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const RECURRENCE_NTH = ["", "First", "Second", "Third", "Fourth", "Fifth"];
function recurrenceCadenceText(r) {
  if (r.cadence === "weekly") return "Every " + (RECURRENCE_WEEKDAYS[r.weekday] || "week");
  if (r.cadence === "monthly_nth") return (RECURRENCE_NTH[r.nth] || "") + " " + (RECURRENCE_WEEKDAYS[r.weekday] || "") + " of the month";
  if (r.cadence === "monthly_day") return "On the " + r.day_of_month + "th of every month";
  return r.cadence || "";
}
// The local date (YYYY-MM-DD) of an occurrence instant in the
// recurrence's own zone, parsed from the anchor's UTC offset.
function recurrenceLocalDate(r, iso) {
  try {
    const m = String(r.anchor_start || "").match(/([+-])(\d{2}):(\d{2})$/);
    let offsetMs = 0;
    if (m) offsetMs = (m[1] === "+" ? 1 : -1) * (Number(m[2]) * 60 + Number(m[3])) * 60 * 1000;
    else if (String(r.anchor_start || "").endsWith("Z")) offsetMs = 0;
    else return null;
    return new Date(Date.parse(iso) + offsetMs).toISOString().slice(0, 10);
  } catch (e) { return null; }
}
function renderRecurrences(recsData, recsError, myRole) {
  const ul = document.getElementById("list-recurrences");
  if (!ul) return;
  ul.replaceChildren();
  if (recsError) {
    const li = document.createElement("li");
    li.textContent = "Could not load recurring plans: " + (recsError.message || "unknown error");
    ul.appendChild(li);
    return;
  }
  const recs = (recsData && recsData.recurrences) || [];
  if (recs.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No recurring plans in this group yet.";
    ul.appendChild(li);
    return;
  }
  const canManage = myRole === "Owner" || myRole === "Admin";
  const canWrite = canManage || myRole === "Member";
  for (const r of recs) {
    const li = document.createElement("li");
    const next = r.next_occurrence_at ? formatDateTime(r.next_occurrence_at) : "no further occurrence";
    const count = r.occurrence_count || 0;
    li.textContent = r.title + " — " + recurrenceCadenceText(r) + " — next " + next + " — " + r.status + " (" + count + " occurrence" + (count === 1 ? "" : "s") + " so far)" + (r.ends_at ? " — ends " + r.ends_at : "");
    // Skip targets the next occurrence with no proposal yet: once the
    // Muse has materialised the next occurrence, skipping that date is
    // refused (a proposal already exists — reject it instead). Fall
    // back to next_occurrence_at for servers that predate the field.
    // Materialise now uses the same target: with no uncreated
    // occurrence left there is nothing to create, so the button is
    // hidden rather than offering a no-op tap.
    const skipTarget = r.next_uncreated_occurrence_at ? r.next_uncreated_occurrence_at : r.next_occurrence_at;
    if (canWrite && r.status === "active" && skipTarget) {
      const matBtn = document.createElement("button");
      matBtn.type = "button"; matBtn.textContent = "Materialise now";
      matBtn.addEventListener("click", async () => {
        setText("recurrences-status", "Creating the next occurrence…");
        await withBusy(matBtn, "Creating…", async () => {
          const { data, error } = await callBoardProxy({ action: "materialise-recurrence", recurrence_id: r.id });
          if (error) {
            setText("recurrences-status", "Could not create the next occurrence: " + error.message);
            return;
          }
          const created = (data && data.created) || [];
          if (created.length > 0) {
            const first = created[0];
            const when = first && first.data && first.data.starts_at ? formatDateTime(first.data.starts_at) : "";
            setText("recurrences-status", "Created " + created.length + " occurrence" + (created.length === 1 ? "" : "s") + (when ? " — next " + when : "") + ".");
          } else {
            setText("recurrences-status", "No occurrence is due in the next 7 days — nothing was created.");
          }
          await loadAll();
        });
      });
      li.appendChild(matBtn);
    }
    if (canWrite && r.status === "active" && skipTarget) {
      const nextDate = recurrenceLocalDate(r, skipTarget);
      if (nextDate) {
        const skipBtn = document.createElement("button");
        skipBtn.type = "button"; skipBtn.textContent = "Skip next";
        skipBtn.addEventListener("click", async () => {
          setText("recurrences-status", "Skipping next occurrence…");
          await withBusy(skipBtn, "Skipping…", async () => {
            const { error } = await callBoardProxy({ action: "skip-occurrence", recurrence_id: r.id, occurrence_date: nextDate });
            setText("recurrences-status", error ? "Could not skip: " + error.message : "Skipped " + nextDate + " — no proposal will be created for it.");
            if (!error) await loadAll();
          });
        });
        li.appendChild(skipBtn);
      }
    }
    if (canManage && r.status === "active") {
      const pauseBtn = document.createElement("button");
      pauseBtn.type = "button"; pauseBtn.textContent = "Pause";
      pauseBtn.addEventListener("click", async () => {
        setText("recurrences-status", "Pausing…");
        await withBusy(pauseBtn, "Pausing…", async () => {
          const { error } = await callBoardProxy({ action: "pause-recurrence", recurrence_id: r.id });
          setText("recurrences-status", error ? "Could not pause: " + error.message : "Paused — no occurrences will be created until it resumes.");
          if (!error) await loadAll();
        });
      });
      li.appendChild(pauseBtn);
    }
    if (canManage && r.status === "paused") {
      const resumeBtn = document.createElement("button");
      resumeBtn.type = "button"; resumeBtn.textContent = "Resume";
      resumeBtn.addEventListener("click", async () => {
        setText("recurrences-status", "Resuming…");
        await withBusy(resumeBtn, "Resuming…", async () => {
          const { error } = await callBoardProxy({ action: "resume-recurrence", recurrence_id: r.id });
          setText("recurrences-status", error ? "Could not resume: " + error.message : "Resumed — occurrences will be created again.");
          if (!error) await loadAll();
        });
      });
      li.appendChild(resumeBtn);
    }
    if (canManage && r.status !== "ended") {
      const endBtn = document.createElement("button");
      endBtn.type = "button"; endBtn.textContent = "End";
      endBtn.addEventListener("click", async () => {
        setText("recurrences-status", "Ending…");
        await withBusy(endBtn, "Ending…", async () => {
          const { error } = await callBoardProxy({ action: "end-recurrence", recurrence_id: r.id });
          setText("recurrences-status", error ? "Could not end: " + error.message : "Ended — no further occurrences will be created.");
          if (!error) await loadAll();
        });
      });
      li.appendChild(endBtn);
    }
    ul.appendChild(li);
  }
}
async function loadRecurrences(seq) {
  const ul = document.getElementById("list-recurrences");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    ul.replaceChildren();
    const li = document.createElement("li");
    li.textContent = "Sign in and select a group to see recurring plans.";
    ul.appendChild(li);
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  const { data, error } = await callBoardProxy({ action: "list-recurrences", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  renderRecurrences(data, error, myRole);
}
// Shared lists (V2): render the group's live lists with items.
// Each item shows its vote count and voter names, its tried state,
// and — for writers — Vote, Tried, and Remove buttons. Each list
// has an add-item row and, for its creator / Owner / Admin, an
// Archive button. Items arrive ordered by vote count desc, then
// created_at asc, so the list leads with what the group wants most.
function renderSharedLists(listsData, listsError, myRole, myUserId) {
  const ul = document.getElementById("list-shared-lists");
  if (!ul) return;
  ul.replaceChildren();
  if (listsError) {
    const li = document.createElement("li");
    li.textContent = "Could not load shared lists: " + (listsError.message || "unknown error");
    ul.appendChild(li);
    return;
  }
  const lists = (listsData && listsData.lists) || [];
  if (lists.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No shared lists in this group yet.";
    ul.appendChild(li);
    return;
  }
  const canWrite = myRole === "Owner" || myRole === "Admin" || myRole === "Member";
  for (const l of lists) {
    const li = document.createElement("li");
    li.textContent = l.title + " — by " + (l.created_by_name || l.created_by);
    const items = l.items || [];
    const itemsUl = document.createElement("ul");
    if (items.length === 0) {
      const emptyLi = document.createElement("li");
      emptyLi.textContent = "No items yet.";
      itemsUl.appendChild(emptyLi);
    }
    for (const item of items) {
      const itemLi = document.createElement("li");
      let text = item.title;
      if (item.note) text += " — " + item.note;
      text += " — " + item.vote_count + " vote" + (item.vote_count === 1 ? "" : "s");
      if (item.voters && item.voters.length > 0) text += " (" + item.voters.join(", ") + ")";
      if (item.tried) text += " — tried" + (item.tried_by_name ? " by " + item.tried_by_name : "");
      text += " — by " + (item.created_by_name || item.created_by);
      itemLi.textContent = text;
      if (canWrite) {
        const voteBtn = document.createElement("button");
        voteBtn.type = "button";
        voteBtn.textContent = item.voted_by_me ? "Voted (" + item.vote_count + ")" : "Vote (" + item.vote_count + ")";
        voteBtn.addEventListener("click", async () => {
          setText("shared-lists-status", item.voted_by_me ? "Removing your vote…" : "Voting…");
          await withBusy(voteBtn, "Saving…", async () => {
            const { error } = await callBoardProxy({ action: "vote-item", item_id: item.id, vote: !item.voted_by_me });
            setText("shared-lists-status", error ? "Could not save your vote: " + error.message : (item.voted_by_me ? "Vote removed." : "Voted for " + item.title + "."));
            // Re-render this section first, in one round trip: the
            // full loadAll() below is a long sequential chain, so
            // waiting for it left the list showing the old state
            // seconds after the status message changed (Tasks
            // click-through, 7 Nov 2026). Every mutation handler
            // in this section does the same.
            if (!error) { await loadSharedLists(); await loadAll(); }
          });
        });
        itemLi.appendChild(voteBtn);
        const triedBtn = document.createElement("button");
        triedBtn.type = "button";
        triedBtn.textContent = item.tried ? "Tried" : "Mark tried";
        triedBtn.addEventListener("click", async () => {
          setText("shared-lists-status", item.tried ? "Clearing tried…" : "Marking tried…");
          await withBusy(triedBtn, "Saving…", async () => {
            const { error } = await callBoardProxy({ action: "set-item-tried", item_id: item.id, tried: !item.tried });
            setText("shared-lists-status", error ? "Could not save: " + error.message : (item.tried ? "No longer marked tried." : "Marked " + item.title + " as tried."));
            if (!error) { await loadSharedLists(); await loadAll(); }
          });
        });
        itemLi.appendChild(triedBtn);
        const removeBtn = document.createElement("button");
        removeBtn.type = "button"; removeBtn.textContent = "Remove";
        removeBtn.addEventListener("click", async () => {
          setText("shared-lists-status", "Removing item…");
          await withBusy(removeBtn, "Removing…", async () => {
            const { error } = await callBoardProxy({ action: "remove-item", item_id: item.id });
            setText("shared-lists-status", error ? "Could not remove item: " + error.message : "Removed " + item.title + ".");
            if (!error) { await loadSharedLists(); await loadAll(); }
          });
        });
        itemLi.appendChild(removeBtn);
      }
      itemsUl.appendChild(itemLi);
    }
    if (canWrite) {
      const addLi = document.createElement("li");
      const titleInput = document.createElement("input");
      titleInput.type = "text"; titleInput.placeholder = "Add an item…";
      const noteInput = document.createElement("input");
      noteInput.type = "text"; noteInput.placeholder = "Note (optional)";
      const addBtn = document.createElement("button");
      addBtn.type = "button"; addBtn.textContent = "Add item";
      addBtn.addEventListener("click", async () => {
        const title = titleInput.value.trim();
        if (!title) { setText("shared-lists-status", "An item needs a title."); return; }
        if (title.length > 200) { setText("shared-lists-status", "An item title is 1 to 200 characters."); return; }
        if (noteInput.value.trim().length > 500) { setText("shared-lists-status", "A note is at most 500 characters."); return; }
        setText("shared-lists-status", "Adding item…");
        await withBusy(addBtn, "Adding…", async () => {
          const { error } = await callBoardProxy({ action: "add-item", list_id: l.id, title, note: noteInput.value.trim() || undefined });
          setText("shared-lists-status", error ? "Could not add item: " + error.message : "Item added to " + l.title + ".");
          if (!error) { await loadSharedLists(); await loadAll(); }
        });
      });
      addLi.appendChild(titleInput);
      addLi.appendChild(noteInput);
      addLi.appendChild(addBtn);
      itemsUl.appendChild(addLi);
    }
    li.appendChild(itemsUl);
    const canArchive = myRole === "Owner" || myRole === "Admin" || l.created_by === myUserId;
    if (canArchive) {
      const archiveBtn = document.createElement("button");
      archiveBtn.type = "button"; archiveBtn.textContent = "Archive list";
      archiveBtn.addEventListener("click", async () => {
        setText("shared-lists-status", "Archiving list…");
        await withBusy(archiveBtn, "Archiving…", async () => {
          const { error } = await callBoardProxy({ action: "archive-list", list_id: l.id });
          setText("shared-lists-status", error ? "Could not archive list: " + error.message : "Archived " + l.title + ".");
          if (!error) { await loadSharedLists(); await loadAll(); }
        });
      });
      li.appendChild(archiveBtn);
    }
    ul.appendChild(li);
  }
}
async function loadSharedLists(seq) {
  const ul = document.getElementById("list-shared-lists");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    ul.replaceChildren();
    const li = document.createElement("li");
    li.textContent = "Sign in and select a group to see shared lists.";
    ul.appendChild(li);
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  const { data, error } = await callBoardProxy({ action: "list-lists", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  renderSharedLists(data, error, myRole, user.id);
}

// Tasks & checklists (V2): the group's active members, cached from
// the last list-task-lists load so the assignee selects can be built
// without another call. Refreshed on every load.
let taskMembersCache = [];
// Tasks & checklists (V2): render the group's live task lists with
// tasks. Each task shows its title, note, assignee, due date, and
// completion state, and — for writers — a Done toggle, an assignee
// select, a due date input, and a Remove button. Each list has an
// add-task row and, for its creator / Owner / Admin, an Archive
// button. Tasks arrive open first (due date asc, no-due last), then
// completed (most recently completed first), so the list leads with
// what is still to do.
function renderTaskLists(tasksData, tasksError, myRole, myUserId) {
  const ul = document.getElementById("list-task-lists");
  if (!ul) return;
  ul.replaceChildren();
  if (tasksError) {
    const li = document.createElement("li");
    li.textContent = "Could not load tasks: " + (tasksError.message || "unknown error");
    ul.appendChild(li);
    return;
  }
  const lists = (tasksData && tasksData.task_lists) || [];
  taskMembersCache = (tasksData && tasksData.members) || [];
  if (lists.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No task lists in this group yet.";
    ul.appendChild(li);
    return;
  }
  const canWrite = myRole === "Owner" || myRole === "Admin" || myRole === "Member";
  for (const l of lists) {
    const li = document.createElement("li");
    li.textContent = l.title + " — by " + (l.created_by_name || l.created_by);
    const items = l.items || [];
    const itemsUl = document.createElement("ul");
    if (items.length === 0) {
      const emptyLi = document.createElement("li");
      emptyLi.textContent = "No tasks yet.";
      itemsUl.appendChild(emptyLi);
    }
    for (const task of items) {
      const taskLi = document.createElement("li");
      let text = task.title;
      if (task.note) text += " — " + task.note;
      text += " — " + (task.assignee_name ? "assigned to " + task.assignee_name : "unassigned");
      if (task.backup_name) text += " — backup " + task.backup_name;
      if (task.due_at) text += " — due " + task.due_at.slice(0, 10);
      text += task.completed ? " — done" + (task.completed_by_name ? " by " + task.completed_by_name : "") : " — open";
      text += " — by " + (task.created_by_name || task.created_by);
      taskLi.textContent = text;
      if (canWrite) {
        const doneBtn = document.createElement("button");
        doneBtn.type = "button";
        doneBtn.textContent = task.completed ? "Done" : "Mark done";
        doneBtn.addEventListener("click", async () => {
          setText("tasks-status", task.completed ? "Reopening task…" : "Marking task done…");
          await withBusy(doneBtn, "Saving…", async () => {
            const { error } = await callBoardProxy({ action: "set-task-done", item_id: task.id, done: !task.completed });
            setText("tasks-status", error ? "Could not save: " + error.message : (task.completed ? "Task reopened." : "Marked " + task.title + " as done."));
            // Re-render this section first, in one round trip: the
            // full loadAll() below is a long sequential chain, so
            // waiting for it left the list showing the old state
            // seconds after the status message changed (Tasks
            // click-through, 7 Nov 2026). Every mutation handler
            // in this section does the same.
            if (!error) { await loadTaskLists(); await loadAll(); }
          });
        });
        taskLi.appendChild(doneBtn);
        const assignSel = document.createElement("select");
        const unassignedOpt = document.createElement("option");
        unassignedOpt.value = "";
        unassignedOpt.textContent = "Unassigned";
        assignSel.appendChild(unassignedOpt);
        for (const m of taskMembersCache) {
          const opt = document.createElement("option");
          opt.value = m.id;
          opt.textContent = m.display_name || m.id;
          if (task.assignee_id === m.id) opt.selected = true;
          assignSel.appendChild(opt);
        }
        assignSel.addEventListener("change", async () => {
          const assigneeId = assignSel.value || null;
          setText("tasks-status", "Assigning task…");
          await withBusy(assignSel, "Saving…", async () => {
            const { error } = await callBoardProxy({ action: "assign-task", item_id: task.id, assignee_id: assigneeId });
            setText("tasks-status", error ? "Could not assign task: " + error.message : (assigneeId ? "Task assigned." : "Task unassigned."));
            if (!error) { await loadTaskLists(); await loadAll(); }
          });
        });
        taskLi.appendChild(assignSel);
        const dueInput = document.createElement("input");
        dueInput.type = "date";
        if (task.due_at) dueInput.value = task.due_at.slice(0, 10);
        taskLi.appendChild(dueInput);
        const dueBtn = document.createElement("button");
        dueBtn.type = "button"; dueBtn.textContent = "Set due";
        dueBtn.addEventListener("click", async () => {
          const dueAt = dueInput.value || null;
          setText("tasks-status", "Setting due date…");
          await withBusy(dueBtn, "Saving…", async () => {
            const { error } = await callBoardProxy({ action: "set-task-due", item_id: task.id, due_at: dueAt });
            setText("tasks-status", error ? "Could not set due date: " + error.message : (dueAt ? "Due date set to " + dueAt + "." : "Due date cleared."));
            if (!error) { await loadTaskLists(); await loadAll(); }
          });
        });
        taskLi.appendChild(dueBtn);
        const removeBtn = document.createElement("button");
        removeBtn.type = "button"; removeBtn.textContent = "Remove";
        removeBtn.addEventListener("click", async () => {
          setText("tasks-status", "Removing task…");
          await withBusy(removeBtn, "Removing…", async () => {
            const { error } = await callBoardProxy({ action: "remove-task", item_id: task.id });
            setText("tasks-status", error ? "Could not remove task: " + error.message : "Removed " + task.title + ".");
            if (!error) { await loadTaskLists(); await loadAll(); }
          });
        });
        taskLi.appendChild(removeBtn);
      }
      itemsUl.appendChild(taskLi);
    }
    if (canWrite) {
      const addLi = document.createElement("li");
      const titleInput = document.createElement("input");
      titleInput.type = "text"; titleInput.placeholder = "Add a task…";
      const noteInput = document.createElement("input");
      noteInput.type = "text"; noteInput.placeholder = "Note (optional)";
      const assignSel = document.createElement("select");
      const unassignedOpt = document.createElement("option");
      unassignedOpt.value = "";
      unassignedOpt.textContent = "Unassigned";
      assignSel.appendChild(unassignedOpt);
      for (const m of taskMembersCache) {
        const opt = document.createElement("option");
        opt.value = m.id;
        opt.textContent = m.display_name || m.id;
        assignSel.appendChild(opt);
      }
      const dueInput = document.createElement("input");
      dueInput.type = "date";
      const addBtn = document.createElement("button");
      addBtn.type = "button"; addBtn.textContent = "Add task";
      addBtn.addEventListener("click", async () => {
        const title = titleInput.value.trim();
        if (!title) { setText("tasks-status", "A task needs a title."); return; }
        if (title.length > 200) { setText("tasks-status", "A task title is 1 to 200 characters."); return; }
        if (noteInput.value.trim().length > 500) { setText("tasks-status", "A note is at most 500 characters."); return; }
        setText("tasks-status", "Adding task…");
        await withBusy(addBtn, "Adding…", async () => {
          const { error } = await callBoardProxy({ action: "add-task", list_id: l.id, title, note: noteInput.value.trim() || undefined, assignee_id: assignSel.value || undefined, due_at: dueInput.value || undefined });
          setText("tasks-status", error ? "Could not add task: " + error.message : "Task added to " + l.title + ".");
          if (!error) { await loadTaskLists(); await loadAll(); }
        });
      });
      addLi.appendChild(titleInput);
      addLi.appendChild(noteInput);
      addLi.appendChild(assignSel);
      addLi.appendChild(dueInput);
      addLi.appendChild(addBtn);
      itemsUl.appendChild(addLi);
    }
    li.appendChild(itemsUl);
    const canArchive = myRole === "Owner" || myRole === "Admin" || l.created_by === myUserId;
    if (canArchive) {
      const archiveBtn = document.createElement("button");
      archiveBtn.type = "button"; archiveBtn.textContent = "Archive task list";
      archiveBtn.addEventListener("click", async () => {
        setText("tasks-status", "Archiving task list…");
        await withBusy(archiveBtn, "Archiving…", async () => {
          const { error } = await callBoardProxy({ action: "archive-task-list", list_id: l.id });
          setText("tasks-status", error ? "Could not archive task list: " + error.message : "Archived " + l.title + ".");
          if (!error) { await loadTaskLists(); await loadAll(); }
        });
      });
      li.appendChild(archiveBtn);
    }
    ul.appendChild(li);
  }
}
async function loadTaskLists(seq) {
  const ul = document.getElementById("list-task-lists");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    ul.replaceChildren();
    const li = document.createElement("li");
    li.textContent = "Sign in and select a group to see tasks.";
    ul.appendChild(li);
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  const { data, error } = await callBoardProxy({ action: "list-task-lists", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  renderTaskLists(data, error, myRole, user.id);
}

// Shared expenses (V2): the group's expenses with who paid, the
// server-computed shares, and the settled state, plus per-currency
// balances over unsettled expenses. Each expense shows its title,
// note, amount + currency, payer, shares ("lcw owes 12.50"), and
// settled state, and — for writers — a Settle toggle, an Edit
// button, and a Remove button. Editing loads the expense into the
// create form below; the form's split editor is populated from the
// members list only when the members change and the form is not
// being edited, so a realtime refresh never wipes what the user is
// typing (the dirtyFlags lesson, applied to form state).
let expenseMembersCache = [];
let expenseCustomInputs = [];
let expenseByItemRows = [];
let expenseFormMembersKey = "";
let expenseFormDirty = false;
let editingExpenseId = null;

function expenseMoney(n) { return Number(n).toFixed(2); }
// Focus pass: a settle-up payment in "you" framing — "You owe <name>
// $X" / "<name> owes you $X" — instead of bare names. The balances
// line uses the same framing (see renderExpenses), where there is
// no counterparty to name.
function settleUpPaymentText(pay, currency, myUserId) {
  const from = pay.from_name || pay.from_user_id;
  const to = pay.to_name || pay.to_user_id;
  const amount = expenseMoney(pay.amount_cents / 100) + " " + currency;
  if (myUserId && pay.from_user_id === myUserId) return "You owe " + to + " " + amount;
  if (myUserId && pay.to_user_id === myUserId) return from + " owes you " + amount;
  return from + " pays " + to + " " + amount;
}
function expenseSharesText(exp) {
  const shares = exp.shares || [];
  if (shares.length === 0) return "no shares";
  return shares.map((s) => (s.display_name || s.user_id) + " owes " + expenseMoney(s.amount)).join(", ");
}
// Expenses GST + service charge (v39): the client-side preview of
// the computed total — the same math the server does (service charge
// on the subtotal, GST on subtotal + service charge, each rounded
// once half-up in integer cents). BigInt exact, from the raw typed
// strings — money is never a float on the wire or in the preview
// (the amount-fidelity lesson). Returns cents as Numbers, or null
// when the inputs are not valid tax inputs.
function moneyStringToCents(s) {
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(s).trim());
  if (!m) return null;
  return BigInt(m[1]) * 100n + BigInt((m[2] || "").padEnd(2, "0"));
}
function rateStringToX100(s) {
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(String(s).trim());
  if (!m) return null;
  const n = BigInt(m[1]) * 100n + BigInt((m[2] || "").padEnd(2, "0"));
  return n > 10000n ? null : n;
}
function expenseTaxTotalCents(subtotalRaw, scRaw, gstRaw) {
  const sub = moneyStringToCents(subtotalRaw);
  const sc = rateStringToX100(scRaw);
  const gst = rateStringToX100(gstRaw);
  if (sub === null || sc === null || gst === null || sub <= 0n) return null;
  const scCents = (sub * sc + 5000n) / 10000n;
  const gstCents = ((sub + scCents) * gst + 5000n) / 10000n;
  const total = sub + scCents + gstCents;
  return { totalCents: Number(total), subCents: Number(sub), scCents: Number(scCents), gstCents: Number(gstCents) };
}
function expenseRateText(r) { return String(Number(r)); }
function expenseTaxLine(tax, total) {
  return "Subtotal " + expenseMoney(tax.subtotal) + " + " + expenseRateText(tax.service_charge_rate) + "% service " + expenseMoney(tax.service_charge_amount) + " + " + expenseRateText(tax.gst_rate) + "% GST " + expenseMoney(tax.gst_amount) + " = " + expenseMoney(total);
}
// Whether the expense being edited had a tax breakdown (set by
// startExpenseEdit, cleared by resetExpenseForm): unchecking the
// box on such an edit must send tax: null, so the breakdown is
// cleared rather than silently kept.
let editingExpenseHadTax = false;
function expenseTaxOn() {
  const box = document.getElementById("expense-tax-on");
  return !!(box && box.checked);
}
// Keep the tax section and the amount field in sync: while the box
// is checked the amount is derived — it shows the client-computed
// total and is disabled, so there is nothing to type there. The
// section is static HTML inside the form, so the existing
// expenseFormDirty flag already protects it from realtime-refresh
// clobbering; this only drives `hidden` / `disabled` / the preview
// line, never rebuilds the inputs.
function updateExpenseTaxUI() {
  const box = document.getElementById("expense-tax-on");
  const fields = document.getElementById("expense-tax-fields");
  const amountInput = document.getElementById("expense-amount");
  const totalEl = document.getElementById("expense-tax-total");
  if (!box || !fields || !amountInput || !totalEl) return;
  const on = box.checked;
  fields.hidden = !on;
  if (!on) {
    amountInput.disabled = false;
    totalEl.textContent = "";
    return;
  }
  // Focus pass (Q6): expenses are SGD-only — the form carries fixed
  // SGD, never a typed code, so the tax section always applies.
  const subtotalRaw = (document.getElementById("expense-tax-subtotal") || {}).value || "";
  const scRaw = (document.getElementById("expense-tax-sc-rate") || {}).value || "";
  const gstRaw = (document.getElementById("expense-tax-gst-rate") || {}).value || "";
  const computed = expenseTaxTotalCents(subtotalRaw, scRaw, gstRaw);
  if (!computed) {
    amountInput.disabled = false;
    amountInput.value = "";
    totalEl.textContent = "Enter the pre-tax subtotal to see the total.";
    return;
  }
  amountInput.disabled = true;
  amountInput.value = expenseMoney(computed.totalCents / 100);
  totalEl.textContent = "Subtotal " + expenseMoney(computed.subCents / 100) + " + " + scRaw.trim() + "% service " + expenseMoney(computed.scCents / 100) + " + " + gstRaw.trim() + "% GST " + expenseMoney(computed.gstCents / 100) + " = " + expenseMoney(computed.totalCents / 100);
}
function expenseMembersKey(members) { return (members || []).map((m) => m.id).join(","); }
function showExpenseSplitEditor(type) {
  const eq = document.getElementById("expense-equal-participants");
  const cu = document.getElementById("expense-custom-shares");
  const bi = document.getElementById("expense-by-item-rows");
  const addBtn = document.getElementById("expense-add-item-row");
  if (eq) eq.hidden = type !== "equal";
  if (cu) cu.hidden = type !== "custom";
  if (bi) bi.hidden = type !== "by_item";
  if (addBtn) addBtn.hidden = type !== "by_item";
}
function expenseMemberCheckbox(member, checked) {
  const label = document.createElement("label");
  const box = document.createElement("input");
  box.type = "checkbox";
  box.value = member.id;
  box.checked = checked;
  label.appendChild(box);
  label.appendChild(document.createTextNode(" " + (member.display_name || member.id)));
  return label;
}
function expenseEqualBoxes() {
  const eq = document.getElementById("expense-equal-participants");
  if (!eq) return [];
  const out = [];
  for (const label of (eq.children || [])) {
    const box = (label.children || [])[0];
    if (box) out.push(box);
  }
  return out;
}
function populateExpenseForm(members, myUserId) {
  const key = expenseMembersKey(members);
  if (key === expenseFormMembersKey) return;
  if (expenseFormDirty) return;
  expenseFormMembersKey = key;
  expenseMembersCache = members || [];
  const payerSel = document.getElementById("expense-payer");
  if (payerSel) {
    payerSel.replaceChildren();
    for (const m of expenseMembersCache) {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = m.display_name || m.id;
      if (m.id === myUserId) opt.selected = true;
      payerSel.appendChild(opt);
    }
  }
  const eq = document.getElementById("expense-equal-participants");
  if (eq) {
    eq.replaceChildren();
    for (const m of expenseMembersCache) eq.appendChild(expenseMemberCheckbox(m, true));
  }
  const cu = document.getElementById("expense-custom-shares");
  expenseCustomInputs = [];
  if (cu) {
    cu.replaceChildren();
    for (const m of expenseMembersCache) {
      const row = document.createElement("div");
      const label = document.createElement("label");
      label.textContent = (m.display_name || m.id) + " pays ";
      const input = document.createElement("input");
      // Text + decimal keypad, not type=number: money is text the
      // user typed, and a number input invites float/step handling
      // between the field and the fetch (see the 7 Nov 2026
      // amount-fidelity fix). The ≤2dp shape is enforced by the
      // submit handler's regex, not by the input type.
      input.type = "text"; input.inputMode = "decimal";
      input.placeholder = "0.00";
      label.appendChild(input);
      row.appendChild(label);
      cu.appendChild(row);
      expenseCustomInputs.push({ memberId: m.id, input });
    }
  }
  // By-item rows are only ever added by the user's Add item button,
  // never by a re-render, so nothing is rebuilt here.
}
function addExpenseItemRow(prefill) {
  const container = document.getElementById("expense-by-item-rows");
  if (!container) return null;
  const row = document.createElement("div");
  const labelInput = document.createElement("input");
  labelInput.type = "text"; labelInput.placeholder = "Item label";
  const amountInput = document.createElement("input");
  amountInput.type = "text"; amountInput.inputMode = "decimal"; amountInput.placeholder = "0.00";
  row.appendChild(labelInput);
  row.appendChild(amountInput);
  const boxes = [];
  for (const m of expenseMembersCache) {
    const label = expenseMemberCheckbox(m, true);
    const input = (label.children || [])[0];
    boxes.push({ memberId: m.id, input });
    row.appendChild(label);
  }
  container.appendChild(row);
  const rec = { row, labelInput, amountInput, boxes };
  expenseByItemRows.push(rec);
  if (prefill) {
    labelInput.value = prefill.label || "";
    amountInput.value = prefill.amount !== undefined && prefill.amount !== null ? String(prefill.amount) : "";
    const wanted = prefill.participants || [];
    for (const b of boxes) b.input.checked = wanted.includes(b.memberId);
  }
  return rec;
}
function readExpenseSplit() {
  const splitSel = document.getElementById("expense-split-type");
  const type = splitSel ? splitSel.value : "equal";
  if (type === "equal") {
    return { type: "equal", participants: expenseEqualBoxes().filter((b) => b.checked).map((b) => b.value) };
  }
  if (type === "custom") {
    const shares = [];
    for (const rec of expenseCustomInputs) {
      const raw = (rec.input.value || "").trim();
      // Money is never float: the raw validated string goes on the
      // wire (the server's parseMoney accepts strings), so the typed
      // amount reaches the server byte-exact — no parseFloat round
      // trip between the field and the fetch.
      if (raw !== "") shares.push({ user_id: rec.memberId, amount: raw });
    }
    return { type: "custom", shares };
  }
  const items = [];
  for (const rec of expenseByItemRows) {
    const label = (rec.labelInput.value || "").trim();
    const amountRaw = (rec.amountInput.value || "").trim();
    const participants = rec.boxes.filter((b) => b.input && b.input.checked).map((b) => b.memberId);
    if (label === "" && amountRaw === "") continue;
    items.push({ label, amount: amountRaw === "" ? NaN : amountRaw, participants });
  }
  return { type: "by_item", items };
}
function resetExpenseForm() {
  const form = document.getElementById("form-create-expense");
  if (form) form.reset();
  // form.reset() restores defaults, but the dynamic editors are not
  // part of the form's default state, so clear those by hand.
  for (const box of expenseEqualBoxes()) box.checked = true;
  for (const rec of expenseCustomInputs) rec.input.value = "";
  const bi = document.getElementById("expense-by-item-rows");
  if (bi) bi.replaceChildren();
  expenseByItemRows = [];
  showExpenseSplitEditor("equal");
  // form.reset() also does not restore `hidden` / `disabled` on the
  // tax section, so reset those through the same UI sync the inputs
  // use (the box itself is unchecked by the reset).
  editingExpenseHadTax = false;
  updateExpenseTaxUI();
  const submitBtn = document.getElementById("expense-submit");
  if (submitBtn) submitBtn.textContent = "Add expense";
  const cancelBtn = document.getElementById("expense-cancel-edit");
  if (cancelBtn) cancelBtn.hidden = true;
  editingExpenseId = null;
  expenseFormDirty = false;
  expenseFormMembersKey = "";
}
function startExpenseEdit(exp) {
  // Fill the create form from the expense and switch it into edit
  // mode. The form is marked dirty so a realtime refresh never
  // clobbers the edit in progress.
  const titleInput = document.getElementById("expense-title");
  const payerSel = document.getElementById("expense-payer");
  const amountInput = document.getElementById("expense-amount");
  const noteInput = document.getElementById("expense-note");
  const splitSel = document.getElementById("expense-split-type");
  if (!titleInput || !payerSel || !amountInput || !noteInput || !splitSel) return;
  titleInput.value = exp.title || "";
  payerSel.value = exp.payer_id || "";
  amountInput.value = exp.amount !== undefined && exp.amount !== null ? String(exp.amount) : "";
  // Focus pass (Q6): the form is SGD-locked — an edited legacy
  // non-SGD expense keeps its stored currency on display, but a
  // save re-saves it as SGD, because the form no longer carries
  // the old code. (See the build log.)
  noteInput.value = exp.note || "";
  const split = exp.split || { type: "equal", participants: [] };
  splitSel.value = split.type || "equal";
  showExpenseSplitEditor(splitSel.value);
  if (split.type === "equal") {
    const wanted = split.participants || [];
    for (const box of expenseEqualBoxes()) box.checked = wanted.includes(box.value);
  } else if (split.type === "custom") {
    for (const rec of expenseCustomInputs) {
      const share = (split.shares || []).find((s) => s.user_id === rec.memberId);
      rec.input.value = share ? String(share.amount) : "";
    }
  } else if (split.type === "by_item") {
    const container = document.getElementById("expense-by-item-rows");
    if (container) container.replaceChildren();
    expenseByItemRows = [];
    for (const it of (split.items || [])) addExpenseItemRow(it);
  }
  // GST + service charge (v39): load the stored breakdown into the
  // tax section — box checked, subtotal and rates filled, amount
  // derived — or leave the box unchecked for an untaxed expense.
  // updateExpenseTaxUI derives the amount from the loaded subtotal,
  // which must equal the stored total (same math, server-side).
  editingExpenseHadTax = !!(exp.tax && exp.tax.subtotal !== undefined && exp.tax.subtotal !== null);
  const taxBox = document.getElementById("expense-tax-on");
  const subtotalInput = document.getElementById("expense-tax-subtotal");
  const scInput = document.getElementById("expense-tax-sc-rate");
  const gstInput = document.getElementById("expense-tax-gst-rate");
  if (taxBox) taxBox.checked = editingExpenseHadTax;
  if (subtotalInput) subtotalInput.value = editingExpenseHadTax ? expenseMoney(exp.tax.subtotal) : "";
  if (scInput) scInput.value = editingExpenseHadTax ? expenseRateText(exp.tax.service_charge_rate) : "10";
  if (gstInput) gstInput.value = editingExpenseHadTax ? expenseRateText(exp.tax.gst_rate) : "9";
  updateExpenseTaxUI();
  editingExpenseId = exp.id;
  expenseFormDirty = true;
  const submitBtn = document.getElementById("expense-submit");
  if (submitBtn) submitBtn.textContent = "Save changes";
  const cancelBtn = document.getElementById("expense-cancel-edit");
  if (cancelBtn) cancelBtn.hidden = false;
  setText("create-expense-status", "Editing " + exp.title + " — save or cancel below.");
}
function renderExpenses(expensesData, expensesError, myRole, myUserId) {
  const ul = document.getElementById("list-expenses");
  if (!ul) return;
  ul.replaceChildren();
  const balancesEl = document.getElementById("expenses-balances");
  if (expensesError) {
    const li = document.createElement("li");
    li.textContent = "Could not load expenses: " + (expensesError.message || "unknown error");
    ul.appendChild(li);
    if (balancesEl) balancesEl.textContent = "";
    const suEl = document.getElementById("expenses-settle-up");
    if (suEl) suEl.replaceChildren();
    const loggingRow = document.getElementById("exchange-rate-logging-row");
    if (loggingRow) loggingRow.hidden = true;
    const rateForm = document.getElementById("form-log-exchange-rate");
    if (rateForm) rateForm.hidden = true;
    const ratesListEl = document.getElementById("list-exchange-rates");
    if (ratesListEl) { ratesListEl.replaceChildren(); ratesListEl.hidden = true; }
    return;
  }
  const expenses = (expensesData && expensesData.expenses) || [];
  expenseMembersCache = (expensesData && expensesData.members) || [];
  populateExpenseForm(expenseMembersCache, myUserId);
  if (balancesEl) {
    const bals = (expensesData && expensesData.balances) || [];
    if (bals.length === 0) {
      balancesEl.textContent = "No outstanding balances.";
    } else {
      balancesEl.textContent = bals.map((b) => {
        const parts = (b.balances || []).map((e) => {
          const net = Number(e.net);
          const isMe = !!(myUserId && e.user_id === myUserId);
          if (net > 0) return isMe ? "You are owed " + expenseMoney(net) : (e.display_name || e.user_id) + " is owed " + expenseMoney(net);
          if (net < 0) return isMe ? "You owe " + expenseMoney(-net) : (e.display_name || e.user_id) + " owes " + expenseMoney(-net);
          return isMe ? "You are even" : (e.display_name || e.user_id) + " is even";
        });
        return "Balances (" + b.currency + "): " + parts.join(", ") + ".";
      }).join(" ");
    }
  }
  // Focus pass (Q6): the FX UI is hidden — the rate-logging toggle,
  // the rate-log form, and the logged-rates list are never rendered,
  // even when the server returns rates for legacy multi-currency
  // expenses. The elements stay in the DOM (their listeners attach
  // at load), but they stay hidden and empty. The converted view
  // and the convert-to choice are dropped with them (see below).
  const settleUpEl = document.getElementById("expenses-settle-up");
  const isOwnerOrAdmin = myRole === "Owner" || myRole === "Admin";
  const canWriteExpenses = isOwnerOrAdmin || myRole === "Member";
  const loggingRow = document.getElementById("exchange-rate-logging-row");
  if (loggingRow) loggingRow.hidden = true;
  const rateForm = document.getElementById("form-log-exchange-rate");
  if (rateForm) rateForm.hidden = true;
  const ratesListEl = document.getElementById("list-exchange-rates");
  if (ratesListEl) { ratesListEl.replaceChildren(); ratesListEl.hidden = true; }
  if (settleUpEl) {
    settleUpEl.replaceChildren();
    const su = (expensesData && expensesData.settle_up) || null;
    const currencies = (su && su.currencies) || [];
    // Focus pass (Q6): the converted-settle-up view is hidden —
    // the PWA never renders converted lines or the convert-to
    // choice, even when the server returns them for legacy
    // multi-currency expenses. Per-currency plans still render.
    if (su && su.multi_currency) {
      const note = document.createElement("p");
      note.textContent = "Expenses span " + currencies.join(" and ") + " — settle each currency separately.";
      settleUpEl.appendChild(note);
    }
    let allPlansEmpty = true;
    for (const plan of (su && su.plans) || []) {
      if (!plan.payments || plan.payments.length === 0) continue;
      allPlansEmpty = false;
      for (const pay of plan.payments) {
        const p = document.createElement("p");
        p.textContent = "Settle up (" + plan.currency + "): " + settleUpPaymentText(pay, plan.currency, myUserId) + ".";
        // Focus pass (Q3): one "Mark as paid" per payment — it
        // flips the underlying UNSETTLED expenses in this plan's
        // currency to settled via the existing set-expense-settled
        // action (the server returns no expense ids on a plan, so
        // the plan's currency is the binding). Same writers as
        // the settle toggle.
        if (canWriteExpenses) {
          const paidBtn = document.createElement("button");
          paidBtn.type = "button";
          paidBtn.textContent = "Mark as paid";
          paidBtn.addEventListener("click", async () => {
            const unpaid = expenses.filter((x) => !x.settled && (x.currency || "SGD") === plan.currency);
            if (unpaid.length === 0) { setText("expenses-status", "Nothing unsettled in " + plan.currency + " — already settled."); return; }
            setText("expenses-status", "Marking " + unpaid.length + (unpaid.length === 1 ? " expense" : " expenses") + " as settled…");
            await withBusy(paidBtn, "Saving…", async () => {
              let done = 0, firstError = null;
              for (const exp of unpaid) {
                const { error } = await callBoardProxy({ action: "set-expense-settled", expense_id: exp.id, settled: true });
                if (error) { if (!firstError) firstError = error; break; }
                done += 1;
              }
              setText("expenses-status", firstError ? "Could not mark as paid: " + firstError.message + " (" + done + " of " + unpaid.length + " settled)." : "Marked " + done + (done === 1 ? " expense" : " expenses") + " as settled — " + settleUpPaymentText(pay, plan.currency, myUserId) + ".");
              if (!firstError) { await loadExpenses(); await loadAll(); }
            });
          });
          p.appendChild(paidBtn);
        }
        settleUpEl.appendChild(p);
      }
    }
    if (currencies.length > 0 && allPlansEmpty) {
      const p = document.createElement("p");
      p.textContent = "Nothing to settle — all balances are even.";
      settleUpEl.appendChild(p);
    }
  }
  if (expenses.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No expenses in this group yet.";
    ul.appendChild(li);
    return;
  }
  const canWrite = myRole === "Owner" || myRole === "Admin" || myRole === "Member";
  for (const exp of expenses) {
    const li = document.createElement("li");
    let text = exp.title;
    if (exp.note) text += " — " + exp.note;
    text += " — " + expenseMoney(exp.amount) + " " + exp.currency;
    // GST + service charge (v39): a taxed expense shows its stored
    // breakdown, e.g. "Subtotal 40.00 + 10% service 4.00 + 9% GST
    // 3.96 = 47.96" — the numbers come from the server, never
    // recomputed here.
    if (exp.tax) text += " — " + expenseTaxLine(exp.tax, exp.amount);
    text += " — paid by " + (exp.payer_name || exp.payer_id);
    text += " — " + expenseSharesText(exp);
    text += exp.settled ? " — settled" + (exp.settled_by_name ? " by " + exp.settled_by_name : "") : " — unsettled";
    text += " — by " + (exp.created_by_name || exp.created_by);
    li.textContent = text;
    if (canWrite) {
      const settleBtn = document.createElement("button");
      settleBtn.type = "button";
      // Focus pass (G11): the settled-state button never looks like
      // a status badge — "Reopen" reopens, "Mark settled" settles.
      settleBtn.textContent = exp.settled ? "Reopen" : "Mark settled";
      settleBtn.addEventListener("click", async () => {
        setText("expenses-status", exp.settled ? "Reopening expense…" : "Marking expense settled…");
        await withBusy(settleBtn, "Saving…", async () => {
          const { error } = await callBoardProxy({ action: "set-expense-settled", expense_id: exp.id, settled: !exp.settled });
          setText("expenses-status", error ? "Could not save: " + error.message : (exp.settled ? "Expense reopened." : "Marked " + exp.title + " as settled."));
          // Re-render this section first, in one round trip: the
          // full loadAll() below is a long sequential chain, so
          // waiting for it left the list showing the old state
          // seconds after the status message changed (Tasks
          // click-through, 7 Nov 2026). Every mutation handler
          // in this section does the same.
          if (!error) { await loadExpenses(); await loadAll(); }
        });
      });
      li.appendChild(settleBtn);
      const editBtn = document.createElement("button");
      editBtn.type = "button"; editBtn.textContent = "Edit";
      editBtn.addEventListener("click", () => { startExpenseEdit(exp); });
      li.appendChild(editBtn);
      const removeBtn = document.createElement("button");
      removeBtn.type = "button"; removeBtn.textContent = "Remove";
      removeBtn.addEventListener("click", async () => {
        setText("expenses-status", "Removing expense…");
        await withBusy(removeBtn, "Removing…", async () => {
          const { error } = await callBoardProxy({ action: "remove-expense", expense_id: exp.id });
          setText("expenses-status", error ? "Could not remove expense: " + error.message : "Removed " + exp.title + ".");
          if (!error) { await loadExpenses(); await loadAll(); }
        });
      });
      li.appendChild(removeBtn);
    }
    ul.appendChild(li);
  }
}
// Focus pass: keep the last expenses payload so the home
// "needs you" list can read it without a new network call.
let lastExpensesData = null, lastExpensesError = null;
async function loadExpenses(seq) {
  const ul = document.getElementById("list-expenses");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    ul.replaceChildren();
    const li = document.createElement("li");
    li.textContent = "Sign in and select a group to see expenses.";
    ul.appendChild(li);
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  // Focus pass (Q6): no convert_to is ever sent — the converted view
  // is hidden, so there is no choice to go stale.
  const { data, error } = await callBoardProxy({ action: "list-expenses", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  lastExpensesData = data; lastExpensesError = error;
  renderExpenses(data, error, myRole, user.id);
}

// Trip itineraries (V2): a named collection of stops the group keeps
// together — days, places, notes. Each itinerary shows its title,
// destination, dates, and note, then its stops in server order
// (date asc, no date last), each with an Edit and a Remove button
// for writers, plus an add-stop row. Editing an itinerary loads it
// into the create form above (startItineraryEdit); editing a stop
// loads it into that itinerary's add-stop row (startStopEdit).
// Archiving is offered only to the itinerary creator, the group
// Owner, or an Admin — the server enforces the same rule.
let editingItineraryId = null;
let editingStopId = null;
let editingStopForm = null;
// Dirty stop rows (V2 fix, 7 Nov 2026 — form-clobber): the user's
// unsaved add-stop / edit-stop input for one itinerary, recorded on
// input. renderTripItineraries rebuilds the whole list — and every
// add-stop form in it — on each loadAll, so without this a realtime
// refresh between typing and Save destroyed the form and its
// contents: seen twice in the parent click-through (an add-stop form
// cleared, an edit-stop form reverted). The dirty entry is re-applied
// after the rebuild, and cleared once the stop is saved or the edit
// is cancelled. Keyed by itinerary id (unique per group), so a draft
// can never leak into another itinerary; entries for itineraries no
// longer in the list are pruned on each successful render.
let dirtyStops = {};
function snapshotStopRow(form) {
  const id = form && form.dataset ? form.dataset.itineraryId : null;
  if (!id) return;
  const titleInput = form.querySelector(".stop-title");
  const dateInput = form.querySelector(".stop-date");
  const placeInput = form.querySelector(".stop-place");
  const noteInput = form.querySelector(".stop-note");
  if (!titleInput || !dateInput || !placeInput || !noteInput) return;
  dirtyStops[id] = {
    title: titleInput.value, date: dateInput.value,
    place: placeInput.value, note: noteInput.value,
    editingStopId: editingStopForm === form ? editingStopId : null,
  };
}
function applyDirtyStopRow(form, itineraryId) {
  const d = dirtyStops[itineraryId];
  if (!d) return;
  const titleInput = form.querySelector(".stop-title");
  const dateInput = form.querySelector(".stop-date");
  const placeInput = form.querySelector(".stop-place");
  const noteInput = form.querySelector(".stop-note");
  if (!titleInput || !dateInput || !placeInput || !noteInput) return;
  titleInput.value = d.title || "";
  dateInput.value = d.date || "";
  placeInput.value = d.place || "";
  noteInput.value = d.note || "";
  if (d.editingStopId) {
    editingStopId = d.editingStopId;
    editingStopForm = form;
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.textContent = "Save stop";
    const cancelBtn = form.querySelector(".stop-cancel-edit");
    if (cancelBtn) cancelBtn.hidden = false;
  }
}
function itineraryDatesLine(it) {
  if (it.starts_on && it.ends_on) return it.starts_on + " to " + it.ends_on;
  if (it.starts_on) return "from " + it.starts_on;
  if (it.ends_on) return "until " + it.ends_on;
  return "";
}
function resetStopRow(form) {
  if (!form) return;
  form.reset();
  if (form.dataset) delete dirtyStops[form.dataset.itineraryId];
  const submitBtn = form.querySelector('button[type="submit"]');
  if (submitBtn) submitBtn.textContent = "Add stop";
  const cancelBtn = form.querySelector(".stop-cancel-edit");
  if (cancelBtn) cancelBtn.hidden = true;
  if (editingStopForm === form) { editingStopId = null; editingStopForm = null; }
}
function startStopEdit(form, stop) {
  if (!form) return;
  if (editingStopForm && editingStopForm !== form) resetStopRow(editingStopForm);
  const titleInput = form.querySelector(".stop-title");
  const dateInput = form.querySelector(".stop-date");
  const placeInput = form.querySelector(".stop-place");
  const noteInput = form.querySelector(".stop-note");
  if (!titleInput || !dateInput || !placeInput || !noteInput) return;
  titleInput.value = stop.title || "";
  dateInput.value = stop.date || "";
  placeInput.value = stop.place || "";
  noteInput.value = stop.note || "";
  editingStopId = stop.id;
  editingStopForm = form;
  const submitBtn = form.querySelector('button[type="submit"]');
  if (submitBtn) submitBtn.textContent = "Save stop";
  const cancelBtn = form.querySelector(".stop-cancel-edit");
  if (cancelBtn) cancelBtn.hidden = false;
  setText("itineraries-status", "Editing " + stop.title + " — save or cancel below.");
  // Record the loaded edit at once: the values came from the server,
  // not from typing, so no input event will snapshot them — without
  // this a refresh before the first keystroke would still lose the
  // edit (the click-through's second observation).
  snapshotStopRow(form);
}
function renderTripItineraries(itinerariesData, itinerariesError, myRole, myUserId) {
  const ul = document.getElementById("list-itineraries");
  if (!ul) return;
  ul.replaceChildren();
  if (itinerariesError) {
    const li = document.createElement("li");
    li.textContent = "Could not load trip itineraries: " + (itinerariesError.message || "unknown error");
    ul.appendChild(li);
    return;
  }
  const itineraries = (itinerariesData && itinerariesData.itineraries) || [];
  // Prune drafts for itineraries no longer in the list (archived or
  // removed elsewhere); a draft for a gone itinerary is dead, and the
  // active edit dies with it so a later submit can never edit a stop
  // that no longer exists. Not pruned on a load error above — a
  // transient failure must not wipe a draft.
  for (const id of Object.keys(dirtyStops)) {
    if (!itineraries.some((x) => x.id === id)) {
      if (dirtyStops[id].editingStopId !== null && dirtyStops[id].editingStopId === editingStopId) { editingStopId = null; editingStopForm = null; }
      delete dirtyStops[id];
    }
  }
  if (itineraries.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No trip itineraries in this group yet.";
    ul.appendChild(li);
    return;
  }
  const canWrite = myRole === "Owner" || myRole === "Admin" || myRole === "Member";
  for (const it of itineraries) {
    const li = document.createElement("li");
    let text = it.title;
    if (it.destination) text += " — " + it.destination;
    const dates = itineraryDatesLine(it);
    if (dates) text += " — " + dates;
    if (it.note) text += " — " + it.note;
    text += " — by " + (it.created_by_name || it.created_by);
    li.textContent = text;
    if (canWrite) {
      const editBtn = document.createElement("button");
      editBtn.type = "button"; editBtn.textContent = "Edit";
      editBtn.addEventListener("click", () => { startItineraryEdit(it); });
      li.appendChild(editBtn);
      const canArchive = it.created_by === myUserId || myRole === "Owner" || myRole === "Admin";
      if (canArchive) {
        const archiveBtn = document.createElement("button");
        archiveBtn.type = "button"; archiveBtn.textContent = "Archive itinerary";
        archiveBtn.addEventListener("click", async () => {
          setText("itineraries-status", "Archiving itinerary…");
          await withBusy(archiveBtn, "Archiving…", async () => {
            const { error } = await callBoardProxy({ action: "archive-itinerary", itinerary_id: it.id });
            setText("itineraries-status", error ? "Could not archive itinerary: " + error.message : "Archived " + it.title + ".");
            if (!error) { await loadTripItineraries(); await loadAll(); }
          });
        });
        li.appendChild(archiveBtn);
      }
    }
    const stopsUl = document.createElement("ul");
    const stops = it.stops || [];
    if (stops.length === 0) {
      const emptyLi = document.createElement("li");
      emptyLi.textContent = "No stops yet.";
      stopsUl.appendChild(emptyLi);
    }
    for (const stop of stops) {
      const stopLi = document.createElement("li");
      let stopText = stop.title;
      if (stop.date) stopText += " — " + stop.date;
      if (stop.place) stopText += " — " + stop.place;
      if (stop.note) stopText += " — " + stop.note;
      stopText += " — by " + (stop.created_by_name || stop.created_by);
      stopLi.textContent = stopText;
      if (canWrite) {
        const stopEditBtn = document.createElement("button");
        stopEditBtn.type = "button"; stopEditBtn.textContent = "Edit";
        stopEditBtn.addEventListener("click", () => {
          const form = li.querySelector(".form-add-stop");
          startStopEdit(form, stop);
        });
        stopLi.appendChild(stopEditBtn);
        const stopRemoveBtn = document.createElement("button");
        stopRemoveBtn.type = "button"; stopRemoveBtn.textContent = "Remove";
        stopRemoveBtn.addEventListener("click", async () => {
          setText("itineraries-status", "Removing stop…");
          await withBusy(stopRemoveBtn, "Removing…", async () => {
            const { error } = await callBoardProxy({ action: "remove-stop", stop_id: stop.id });
            setText("itineraries-status", error ? "Could not remove stop: " + error.message : "Removed " + stop.title + ".");
            // Re-render this section first, in one round trip: the
            // full loadAll() below is a long sequential chain, so
            // waiting for it left the list showing the old state
            // seconds after the status message changed (Tasks
            // click-through, 7 Nov 2026). Every mutation handler
            // in this section does the same.
            if (!error) { await loadTripItineraries(); await loadAll(); }
          });
        });
        stopLi.appendChild(stopRemoveBtn);
      }
      stopsUl.appendChild(stopLi);
    }
    li.appendChild(stopsUl);
    if (canWrite) {
      const form = document.createElement("form");
      form.className = "form-add-stop";
      form.dataset.itineraryId = it.id;
      // Record unsaved input as it is typed, so a realtime refresh
      // rebuilding this row cannot wipe it (see dirtyStops above).
      // Input events bubble from the child inputs to the form in a
      // real browser; change covers date inputs too.
      form.addEventListener("input", () => snapshotStopRow(form));
      form.addEventListener("change", () => snapshotStopRow(form));
      const titleInput = document.createElement("input");
      titleInput.type = "text"; titleInput.className = "stop-title"; titleInput.placeholder = "Stop, e.g. Ben Thanh Market";
      const dateInput = document.createElement("input");
      dateInput.type = "date"; dateInput.className = "stop-date";
      const placeInput = document.createElement("input");
      placeInput.type = "text"; placeInput.className = "stop-place"; placeInput.placeholder = "Place";
      const noteInput = document.createElement("input");
      noteInput.type = "text"; noteInput.className = "stop-note"; noteInput.placeholder = "Note";
      const submitBtn = document.createElement("button");
      submitBtn.type = "submit"; submitBtn.textContent = "Add stop";
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button"; cancelBtn.className = "stop-cancel-edit"; cancelBtn.textContent = "Cancel"; cancelBtn.hidden = true;
      cancelBtn.addEventListener("click", () => {
        resetStopRow(form);
        setText("itineraries-status", "Stop edit cancelled.");
      });
      form.appendChild(titleInput);
      form.appendChild(dateInput);
      form.appendChild(placeInput);
      form.appendChild(noteInput);
      form.appendChild(submitBtn);
      form.appendChild(cancelBtn);
      // Re-apply an unsaved draft: a refresh between typing and Save
      // must not silently drop what the user typed.
      applyDirtyStopRow(form, it.id);
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const title = titleInput.value.trim();
        if (!title) { setText("itineraries-status", "A stop needs a title."); return; }
        if (title.length > 200) { setText("itineraries-status", "A stop title is 1 to 200 characters."); return; }
        const isEdit = editingStopForm === form && editingStopId !== null;
        setText("itineraries-status", isEdit ? "Saving stop…" : "Adding stop…");
        await withBusy(submitBtn, "Saving…", async () => {
          const body = isEdit
            ? { action: "edit-stop", stop_id: editingStopId, title, date: dateInput.value || null, place: placeInput.value.trim() || null, note: noteInput.value.trim() || null }
            : { action: "add-stop", itinerary_id: it.id, title, date: dateInput.value || undefined, place: placeInput.value.trim() || undefined, note: noteInput.value.trim() || undefined };
          const { error } = await callBoardProxy(body);
          setText("itineraries-status", error ? "Could not save stop: " + error.message : (isEdit ? "Stop saved." : "Added " + title + "."));
          if (!error) {
            resetStopRow(form);
            await loadTripItineraries();
            await loadAll();
          }
        });
      });
      li.appendChild(form);
    }
    ul.appendChild(li);
  }
}
async function loadTripItineraries(seq) {
  const ul = document.getElementById("list-itineraries");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    ul.replaceChildren();
    const li = document.createElement("li");
    li.textContent = "Sign in and select a group to see trip itineraries.";
    ul.appendChild(li);
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  const { data, error } = await callBoardProxy({ action: "list-itineraries", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  renderTripItineraries(data, error, myRole, user.id);
}
function resetItineraryForm() {
  const form = document.getElementById("form-create-itinerary");
  if (form) form.reset();
  const submitBtn = document.getElementById("itinerary-submit");
  if (submitBtn) submitBtn.textContent = "Create itinerary";
  const cancelBtn = document.getElementById("itinerary-cancel-edit");
  if (cancelBtn) cancelBtn.hidden = true;
  editingItineraryId = null;
}
function startItineraryEdit(it) {
  // Fill the create form from the itinerary and switch it into edit
  // mode, the same pattern as startExpenseEdit.
  const titleInput = document.getElementById("itinerary-title");
  const destinationInput = document.getElementById("itinerary-destination");
  const startsInput = document.getElementById("itinerary-starts-on");
  const endsInput = document.getElementById("itinerary-ends-on");
  const noteInput = document.getElementById("itinerary-note");
  if (!titleInput || !destinationInput || !startsInput || !endsInput || !noteInput) return;
  titleInput.value = it.title || "";
  destinationInput.value = it.destination || "";
  startsInput.value = it.starts_on || "";
  endsInput.value = it.ends_on || "";
  noteInput.value = it.note || "";
  editingItineraryId = it.id;
  const submitBtn = document.getElementById("itinerary-submit");
  if (submitBtn) submitBtn.textContent = "Save changes";
  const cancelBtn = document.getElementById("itinerary-cancel-edit");
  if (cancelBtn) cancelBtn.hidden = false;
  setText("create-itinerary-status", "Editing " + it.title + " — save or cancel below.");
}

// Reminders (display) (V2): a dated (or undated) nudge the group
// keeps together — birthdays, bookings, deadlines. Each reminder
// shows its title, due date, assignee, note, creator, and done
// state, and — for writers — a Done toggle, an Edit button, and a
// Remove button. Reminders arrive open first (due date asc, no-date
// last), then done (most recently done first), so the list leads
// with what is still to do. An open reminder whose due date has
// passed is marked "overdue" in the row text — display only, the
// server sends no nudge. The create form is static HTML outside the
// rendered list (like the itinerary/expense create forms), so a
// realtime refresh cannot wipe a half-filled form — the Trip
// itineraries clobber class cannot occur here by construction; the
// assignee select is still only repopulated when the members change
// and the form is not being edited (the dirtyFlags lesson, applied
// to form state, as in populateExpenseForm).
let editingReminderId = null;
let reminderMembersCache = [];
let reminderFormMembersKey = "";
let reminderFormDirty = false;
function reminderMembersKey(members) { return (members || []).map((m) => m.id).join(","); }
function localToday() {
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return d.getFullYear() + "-" + mm + "-" + dd;
}
function populateReminderForm(members) {
  const key = reminderMembersKey(members);
  if (key === reminderFormMembersKey) return;
  if (reminderFormDirty) return;
  reminderFormMembersKey = key;
  reminderMembersCache = members || [];
  const assigneeSel = document.getElementById("reminder-assignee");
  if (assigneeSel) {
    assigneeSel.replaceChildren();
    const noneOpt = document.createElement("option");
    noneOpt.value = "";
    noneOpt.textContent = "No one";
    assigneeSel.appendChild(noneOpt);
    for (const m of reminderMembersCache) {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = m.display_name || m.id;
      assigneeSel.appendChild(opt);
    }
  }
}
function renderReminders(remindersData, remindersError, myRole, myUserId) {
  const ul = document.getElementById("list-reminders");
  if (!ul) return;
  ul.replaceChildren();
  if (remindersError) {
    const li = document.createElement("li");
    li.textContent = "Could not load reminders: " + (remindersError.message || "unknown error");
    ul.appendChild(li);
    return;
  }
  const reminders = (remindersData && remindersData.reminders) || [];
  reminderMembersCache = (remindersData && remindersData.members) || [];
  populateReminderForm(reminderMembersCache);
  if (reminders.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No reminders in this group yet.";
    ul.appendChild(li);
    return;
  }
  const canWrite = myRole === "Owner" || myRole === "Admin" || myRole === "Member";
  const today = localToday();
  for (const rem of reminders) {
    const li = document.createElement("li");
    let text = rem.title;
    if (rem.due_date) text += " — due " + rem.due_date;
    if (!rem.done && rem.due_date && rem.due_date < today) text += " — overdue";
    if (rem.assignee_name) text += " — for " + rem.assignee_name;
    if (rem.note) text += " — " + rem.note;
    text += rem.done ? " — done by " + (rem.done_by_name || rem.done_by) : " — by " + (rem.created_by_name || rem.created_by);
    li.textContent = text;
    if (canWrite) {
      const doneBtn = document.createElement("button");
      doneBtn.type = "button"; doneBtn.textContent = rem.done ? "Undo" : "Done";
      doneBtn.addEventListener("click", async () => {
        setText("reminders-status", rem.done ? "Reopening reminder…" : "Marking reminder done…");
        await withBusy(doneBtn, "Saving…", async () => {
          const { error } = await callBoardProxy({ action: "set-reminder-done", reminder_id: rem.id, done: !rem.done });
          setText("reminders-status", error ? "Could not save reminder: " + error.message : (rem.done ? "Reopened " + rem.title + "." : "Marked done — " + rem.title + "."));
          // Re-render this section first, in one round trip: the
          // full loadAll() below is a long sequential chain, so
          // waiting for it left the list showing the old state
          // seconds after the status message changed (Tasks
          // click-through, 7 Nov 2026). Every mutation handler
          // in this section does the same.
          if (!error) { await loadReminders(); await loadAll(); }
        });
      });
      li.appendChild(doneBtn);
      const editBtn = document.createElement("button");
      editBtn.type = "button"; editBtn.textContent = "Edit";
      editBtn.addEventListener("click", () => { startReminderEdit(rem); });
      li.appendChild(editBtn);
      const removeBtn = document.createElement("button");
      removeBtn.type = "button"; removeBtn.textContent = "Remove";
      removeBtn.addEventListener("click", async () => {
        setText("reminders-status", "Removing reminder…");
        await withBusy(removeBtn, "Removing…", async () => {
          const { error } = await callBoardProxy({ action: "remove-reminder", reminder_id: rem.id });
          setText("reminders-status", error ? "Could not remove reminder: " + error.message : "Removed " + rem.title + ".");
          if (!error) { await loadReminders(); await loadAll(); }
        });
      });
      li.appendChild(removeBtn);
    }
    ul.appendChild(li);
  }
}
async function loadReminders(seq) {
  const ul = document.getElementById("list-reminders");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    ul.replaceChildren();
    const li = document.createElement("li");
    li.textContent = "Sign in and select a group to see reminders.";
    ul.appendChild(li);
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  const { data, error } = await callBoardProxy({ action: "list-reminders", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  renderReminders(data, error, myRole, user.id);
}
function resetReminderForm() {
  const form = document.getElementById("form-create-reminder");
  if (form) form.reset();
  reminderFormDirty = false;
  reminderFormMembersKey = "";
  const submitBtn = document.getElementById("reminder-submit");
  if (submitBtn) submitBtn.textContent = "Add reminder";
  const cancelBtn = document.getElementById("reminder-cancel-edit");
  if (cancelBtn) cancelBtn.hidden = true;
  editingReminderId = null;
}
function startReminderEdit(rem) {
  // Fill the create form from the reminder and switch it into edit
  // mode. The form is marked dirty so a realtime refresh never
  // clobbers the edit in progress (the expense-form pattern).
  const titleInput = document.getElementById("reminder-title");
  const dueInput = document.getElementById("reminder-due-date");
  const assigneeSel = document.getElementById("reminder-assignee");
  const noteInput = document.getElementById("reminder-note");
  if (!titleInput || !dueInput || !assigneeSel || !noteInput) return;
  titleInput.value = rem.title || "";
  dueInput.value = rem.due_date || "";
  assigneeSel.value = rem.assignee_id || "";
  noteInput.value = rem.note || "";
  editingReminderId = rem.id;
  reminderFormDirty = true;
  const submitBtn = document.getElementById("reminder-submit");
  if (submitBtn) submitBtn.textContent = "Save changes";
  const cancelBtn = document.getElementById("reminder-cancel-edit");
  if (cancelBtn) cancelBtn.hidden = false;
  setText("create-reminder-status", "Editing " + rem.title + " — save or cancel below.");
}

// Short holds while deciding (§11 V2): briefly hold a candidate
// time for one person while the Muses talk, so two groups cannot
// easily claim the same person at once. The list shows each live
// hold only as an opaque window — "Held: <start> – <end> · until
// <expires>" — never who placed it or why. A Release button
// appears only on my own holds (the server sends the id only for
// the caller's own holds); a held person or the Owner releases
// through their Muse. The form is static HTML outside the rendered
// list (like the reminder form), so a realtime refresh cannot wipe
// a half-filled hold — but the dirty flag still guards the member
// select repopulation (the reminder-form pattern).
let holdMembersCache = [];
let holdFormMembersKey = "";
let holdFormDirty = false;
function holdMembersKey(members) { return (members || []).map((m) => m.id).join(","); }
function populateHoldForm(members, myUserId) {
  const key = holdMembersKey(members);
  if (key === holdFormMembersKey) return;
  if (holdFormDirty) return;
  holdFormMembersKey = key;
  holdMembersCache = members || [];
  const userSel = document.getElementById("hold-user");
  if (userSel) {
    userSel.replaceChildren();
    for (const m of holdMembersCache) {
      const opt = document.createElement("option");
      opt.value = m.id;
      opt.textContent = m.display_name || m.id;
      userSel.appendChild(opt);
    }
    // Default to holding a time for myself — the common human use
    // ("hold this while I check with the other group").
    if (myUserId && holdMembersCache.some((m) => m.id === myUserId)) userSel.value = myUserId;
  }
}
function renderHolds(holdsData, holdsError, myRole, myUserId) {
  const ul = document.getElementById("list-holds");
  if (!ul) return;
  ul.replaceChildren();
  if (holdsError) {
    const li = document.createElement("li");
    li.textContent = "Could not load holds: " + (holdsError.message || "unknown error");
    ul.appendChild(li);
    return;
  }
  const holds = (holdsData && holdsData.holds) || [];
  if (holds.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No live holds in this group.";
    ul.appendChild(li);
    return;
  }
  const canWrite = myRole === "Owner" || myRole === "Admin" || myRole === "Member";
  for (const h of holds) {
    const li = document.createElement("li");
    // Opaque by design: start, end, expiry — never who or why.
    li.textContent = "Held: " + formatWhen(h.start_at) + " – " + formatWhen(h.end_at) + " · until " + formatWhen(h.expires_at);
    if (canWrite && h.mine && h.id) {
      const releaseBtn = document.createElement("button");
      releaseBtn.type = "button"; releaseBtn.textContent = "Release";
      releaseBtn.addEventListener("click", async () => {
        setText("holds-status", "Releasing hold…");
        await withBusy(releaseBtn, "Releasing…", async () => {
          const { error } = await callBoardProxy({ action: "release-hold", hold_id: h.id });
          setText("holds-status", error ? "Could not release hold: " + error.message : "Hold released.");
          // Re-render this section first, in one round trip: the
          // full loadAll() below is a long sequential chain, so
          // waiting for it left the list showing the old state
          // seconds after the status message changed (the Tasks /
          // reminders lesson). Every mutation handler in this
          // section does the same.
          if (!error) { await loadHolds(); await loadAll(); }
        });
      });
      li.appendChild(releaseBtn);
    }
    ul.appendChild(li);
  }
}
async function loadHolds(seq) {
  const ul = document.getElementById("list-holds");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    ul.replaceChildren();
    const li = document.createElement("li");
    li.textContent = "Sign in and select a group to see holds.";
    ul.appendChild(li);
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  const { data, error } = await callBoardProxy({ action: "list-holds", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  // The hold form needs the group's active members with names.
  // list-holds deliberately carries no members (a hold never names
  // anyone), so fetch them the same way loadAllInner does:
  // group_members + profiles.
  let members = [];
  try {
    const { data: gm } = await client.from("group_members").select("user_id, role, status").eq("group_id", selectedGroupId).eq("status", "active");
    const ids = (gm || []).map((m) => m.user_id);
    let names = {};
    if (ids.length > 0) {
      const { data: profiles } = await client.from("profiles").select("id, display_name").in("id", ids);
      for (const pr of (profiles || [])) names[pr.id] = pr.display_name;
    }
    members = (gm || []).map((m) => ({ id: m.user_id, display_name: names[m.user_id] || m.user_id, role: m.role, status: m.status }));
  } catch (e) { members = []; }
  if (seq !== undefined && seq !== loadSeq) return;
  populateHoldForm(members, user.id);
  renderHolds(data, error, myRole, user.id);
}
// Short-notice openings (V3): "I'm free for coffee nearby until
// 4." The list shows the group's live openings plus the caller's
// pairwise matches — names are visible only inside the opted-in
// set, because the server returns [] to anyone without a live
// opening of their own. A Clear button appears only on my own
// openings (or any opening for the Owner/Admin — the server
// decides; a 404 means "not yours or not there"). The form is
// static HTML outside the rendered list (the holds / reminder
// pattern), so a realtime refresh cannot wipe a half-filled
// window.
function openingMatchText(m) {
  const names = (m.members || []).map((x) => x.name || "someone");
  return names.join(" and ") + " are both free " + formatWhen(m.overlap_start) + " – " + formatWhen(m.overlap_end);
}
function renderOpenings(openingsData, openingsError, myRole, myUserId) {
  const ul = document.getElementById("list-openings");
  if (!ul) return;
  ul.replaceChildren();
  if (openingsError) {
    const li = document.createElement("li");
    li.textContent = "Could not load openings: " + (openingsError.message || "unknown error");
    ul.appendChild(li);
    return;
  }
  const openings = (openingsData && openingsData.openings) || [];
  const matches = (openingsData && openingsData.matches) || [];
  if (openings.length === 0) {
    const li = document.createElement("li");
    li.textContent = "You have no live opening — set one above to see who else is free.";
    ul.appendChild(li);
    return;
  }
  const canWrite = myRole === "Owner" || myRole === "Admin" || myRole === "Member";
  for (const o of openings) {
    const li = document.createElement("li");
    const who = o.user_name || "someone";
    li.textContent = who + " free: " + formatWhen(o.starts_at) + " – " + formatWhen(o.ends_at) + (o.note ? " — " + o.note : "");
    if (canWrite && (o.mine || myRole === "Owner" || myRole === "Admin") && o.id) {
      const clearBtn = document.createElement("button");
      clearBtn.type = "button"; clearBtn.textContent = "Clear";
      clearBtn.addEventListener("click", async () => {
        setText("openings-status", "Clearing opening…");
        await withBusy(clearBtn, "Clearing…", async () => {
          const { error } = await callBoardProxy({ action: "clear-opening", opening_id: o.id });
          setText("openings-status", error ? "Could not clear opening: " + error.message : "Opening cleared.");
          if (!error) { await loadOpenings(); await loadAll(); }
        });
      });
      li.appendChild(clearBtn);
    }
    ul.appendChild(li);
  }
  for (const m of matches) {
    const li = document.createElement("li");
    li.textContent = "Match: " + openingMatchText(m);
    ul.appendChild(li);
  }
}
async function loadOpenings(seq) {
  const ul = document.getElementById("list-openings");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    ul.replaceChildren();
    const li = document.createElement("li");
    li.textContent = "Sign in and select a group to see openings.";
    ul.appendChild(li);
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  const { data, error } = await callBoardProxy({ action: "list-openings", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  renderOpenings(data, error, myRole, user.id);
}
// Shared interests, kept private until they match (V3): my own
// interest list plus my matches. A match never names anyone —
// only how many others share the interest ("hiking — 2 others
// interested"). The form is static HTML outside the rendered
// list (the holds / reminder pattern), so a realtime refresh
// cannot wipe a half-typed interest. A Remove button appears
// on my own interests (the server only ever returns my own
// rows, and a 404 means "not yours or not there").
function interestMatchText(m) {
  return (m.interest || "something") + " — " + (m.count || 0) + ((m.count || 0) === 1 ? " other interested" : " others interested");
}
function renderInterests(interestsData, interestsError, myRole, myUserId) {
  const ul = document.getElementById("list-interests");
  if (!ul) return;
  ul.replaceChildren();
  if (interestsError) {
    const li = document.createElement("li");
    li.textContent = "Could not load interests: " + (interestsError.message || "unknown error");
    ul.appendChild(li);
    return;
  }
  const interests = (interestsData && interestsData.interests) || [];
  const matches = (interestsData && interestsData.matches) || [];
  if (interests.length === 0) {
    const li = document.createElement("li");
    li.textContent = "You have no interests yet — add one above to see who else is interested.";
    ul.appendChild(li);
    return;
  }
  for (const i of interests) {
    const li = document.createElement("li");
    li.textContent = i.interest;
    if (i.id) {
      const removeBtn = document.createElement("button");
      removeBtn.type = "button"; removeBtn.textContent = "Remove";
      removeBtn.addEventListener("click", async () => {
        setText("interests-status", "Removing interest…");
        await withBusy(removeBtn, "Removing…", async () => {
          const { error } = await callBoardProxy({ action: "remove-interest", interest_id: i.id });
          setText("interests-status", error ? "Could not remove interest: " + error.message : "Interest removed.");
          if (!error) { await loadInterests(); await loadAll(); }
        });
      });
      li.appendChild(removeBtn);
    }
    ul.appendChild(li);
  }
  for (const m of matches) {
    const li = document.createElement("li");
    li.textContent = "Match: " + interestMatchText(m);
    ul.appendChild(li);
  }
}
async function loadInterests(seq) {
  const ul = document.getElementById("list-interests");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    ul.replaceChildren();
    const li = document.createElement("li");
    li.textContent = "Sign in and select a group to see interests.";
    ul.appendChild(li);
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  const { data, error } = await callBoardProxy({ action: "list-interests", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  renderInterests(data, error, myRole, user.id);
}
// Share the effort fairly (V3): rotate who hosts, drives,
// travels furthest, or takes the awkward time, using rules
// the group agrees to. The history shows who did what — names
// are the point here, like RSVPs — and the suggestion lines
// say who is due next and how many times each person has done
// it. The record form's proposal select comes from postsCache
// (open proposals only); the member select from the history
// response (writers only — an Observer never carries effort).
// The rules form is Owner/Admin only; everyone else sees the
// agreed rules as plain text. The forms are static HTML
// outside the rendered lists (the holds / reminder pattern),
// so a realtime refresh cannot wipe a half-filled record.
// Fix pass 8 Nov 2026: when fair_effort is off, the suggest and
// record sections show the plain-language feature-off line (the
// suggest calls' 403 bodies are never rendered as suggestions),
// and the record submit is disabled for Observers too.
// Fix pass 2, same day: the record form itself is hidden while
// off, so its empty selects (Who, Role, Proposal) never render
// — the tool shows only the feature-off line.
const EFFORT_ROLE_LABELS = { host: "Host", driver: "Driver", traveler: "Travels furthest", awkward: "Awkward time" };
const EFFORT_ROLE_VERBS = { host: "host", driver: "drive", traveler: "travel furthest", awkward: "take the awkward time" };
const EFFORT_ROLE_PAST = { host: "hosted", driver: "drove", traveler: "travelled furthest for", awkward: "took the awkward time for" };
function effortRoleLabel(role) {
  return EFFORT_ROLE_LABELS[role] || role || "something";
}
function effortDigestText(e) {
  const verb = EFFORT_ROLE_VERBS[e.role] || e.role || "help out";
  const n = e.count || 0;
  return "Your turn to " + verb + " (" + n + (n === 1 ? " time" : " times") + " before)";
}
function effortSuggestionText(s) {
  const name = s.suggested_user_name || "someone";
  const mine = (s.counts || []).find((c) => c.user_id === s.suggested_user_id);
  const n = (mine && mine.count) || 0;
  return "Next " + effortRoleLabel(s.role).toLowerCase() + ": " + name + " (" + n + (n === 1 ? " time" : " times") + " before)";
}
function renderEffort(historyData, historyError, rulesData, suggestions, myRole, myUserId, suggestError) {
  const ul = document.getElementById("list-effort-history");
  if (!ul) return;
  const canManage = myRole === "Owner" || myRole === "Admin";
  const canWrite = canManage || myRole === "Member";
  // Flag-off (fix pass, 8 Nov 2026): when fair_effort is off, the
  // gated reads refuse 403 feature_disabled — the history list
  // already says so, but the suggest calls used to push their
  // error bodies as suggestions ("Next something: someone (0
  // times before)") and the record form offered an empty member
  // select ("Choose who took the role."). Both sections now show
  // the same plain-language feature-off line instead, and the
  // record submit is disabled. An Observer never records either
  // (the server refuses 403); the submit is disabled for them
  // too, with a line saying so. The record form itself is hidden
  // while off (fix pass 2) — its selects would be empty.
  const featureOff = (historyError && historyError.code === "feature_disabled") || (suggestError && suggestError.code === "feature_disabled");
  const FEATURE_OFF_TEXT = "That feature is off for this group — enable it in Settings.";
  const OBSERVER_TEXT = "Only group writers can record who took a role.";
  const rules = (rulesData && rulesData.roles) || (historyData && historyData.roles) || null;
  for (const role of ["host", "driver", "traveler", "awkward"]) {
    const box = document.getElementById("effort-role-" + role);
    if (!box) continue;
    box.checked = !!(rules && rules.includes(role));
    box.disabled = !canManage;
  }
  const saveBtn = document.getElementById("effort-rules-submit");
  if (saveBtn) saveBtn.disabled = !canManage;
  const clearRulesBtn = document.getElementById("effort-rules-clear");
  if (clearRulesBtn) clearRulesBtn.disabled = !canManage;
  const roleSel = document.getElementById("effort-role");
  if (roleSel) {
    const prev = roleSel.value;
    roleSel.replaceChildren();
    for (const role of (rules || [])) {
      const opt = document.createElement("option");
      opt.value = role; opt.textContent = effortRoleLabel(role);
      roleSel.appendChild(opt);
    }
    if (prev && (rules || []).includes(prev)) roleSel.value = prev;
  }
  const memberSel = document.getElementById("effort-member");
  if (memberSel) {
    const prev = memberSel.value;
    memberSel.replaceChildren();
    const writers = ((historyData && historyData.members) || []).filter((m) => m.role === "Owner" || m.role === "Admin" || m.role === "Member");
    for (const m of writers) {
      const opt = document.createElement("option");
      opt.value = m.id; opt.textContent = m.display_name || m.id;
      memberSel.appendChild(opt);
    }
    if (prev && writers.some((m) => m.id === prev)) memberSel.value = prev;
  }
  const proposalSel = document.getElementById("effort-proposal");
  if (proposalSel) {
    const prev = proposalSel.value;
    proposalSel.replaceChildren();
    const open = (postsCache || []).filter((p) => p.type === "proposal" && (p.status === "proposed" || p.status === "checking" || p.status === "conflict"));
    for (const p of open) {
      const opt = document.createElement("option");
      opt.value = p.id; opt.textContent = p.title || "(untitled)";
      proposalSel.appendChild(opt);
    }
    if (prev && open.some((p) => p.id === prev)) proposalSel.value = prev;
  }
  // The record submit is dead when the feature is off or the
  // caller cannot write (Observer): the status line says why, so
  // the form never offers a doomed submit. A stale line is
  // cleared when the section becomes usable again, but a
  // confirmation ("Ana recorded as host.") is never wiped.
  const recordSubmit = document.getElementById("effort-record-submit");
  if (recordSubmit) recordSubmit.disabled = featureOff || !canWrite;
  // Fix pass 2, 8 Nov 2026: when the feature is off the record
  // form's selects are empty (no writers, no agreed roles) — hide
  // the whole form so the tool shows only the feature-off line in
  // the status below it. Restored the moment the flag is on again.
  const recordForm = document.getElementById("form-record-effort");
  if (recordForm) recordForm.style.display = featureOff ? "none" : "";
  const recordStatus = document.getElementById("record-effort-status");
  if (recordStatus) {
    if (featureOff) recordStatus.textContent = FEATURE_OFF_TEXT;
    else if (!canWrite) recordStatus.textContent = OBSERVER_TEXT;
    else if (recordStatus.textContent === FEATURE_OFF_TEXT || recordStatus.textContent === OBSERVER_TEXT) recordStatus.textContent = "";
  }
  const suggUl = document.getElementById("list-effort-suggestions");
  if (suggUl) {
    suggUl.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      suggUl.appendChild(li);
    } else if (suggestError) {
      const li = document.createElement("li");
      li.textContent = "Could not load suggestions: " + (suggestError.message || "unknown error");
      suggUl.appendChild(li);
    } else if (!rules) {
      const li = document.createElement("li");
      li.textContent = "No rotation rules agreed yet — the group Owner or an Admin can agree them above.";
      suggUl.appendChild(li);
    } else {
      for (const s of (suggestions || [])) {
        const li = document.createElement("li");
        li.textContent = effortSuggestionText(s);
        suggUl.appendChild(li);
      }
    }
  }
  ul.replaceChildren();
  if (historyError) {
    const li = document.createElement("li");
    li.textContent = "Could not load effort history: " + (historyError.message || "unknown error");
    ul.appendChild(li);
    return;
  }
  const rows = (historyData && historyData.history) || [];
  if (rows.length === 0) {
    const li = document.createElement("li");
    li.textContent = "Nobody has been recorded yet — record who hosted, drove, or took the awkward time above.";
    ul.appendChild(li);
    return;
  }
  for (const h of rows) {
    const li = document.createElement("li");
    li.textContent = (h.user_name || "someone") + " " + (EFFORT_ROLE_PAST[h.role] || h.role) + " " + (h.proposal_title || "(untitled)");
    if (canWrite && h.id) {
      const clearBtn = document.createElement("button");
      clearBtn.type = "button"; clearBtn.textContent = "Clear";
      clearBtn.addEventListener("click", async () => {
        setText("effort-history-status", "Clearing record…");
        await withBusy(clearBtn, "Clearing…", async () => {
          const { error } = await callBoardProxy({ action: "record-effort", proposal_id: h.proposal_id, role: h.role, clear: true });
          setText("effort-history-status", error ? "Could not clear record: " + error.message : "Record cleared.");
          if (!error) { await loadEffort(); await loadAll(); }
        });
      });
      li.appendChild(clearBtn);
    }
    ul.appendChild(li);
  }
}
async function loadEffort(seq) {
  const ul = document.getElementById("list-effort-history");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    ul.replaceChildren();
    const li = document.createElement("li");
    li.textContent = "Sign in and select a group to see the shared effort.";
    ul.appendChild(li);
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  const { data: rulesData } = await callBoardProxy({ action: "get-effort-rules", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  const { data, error } = await callBoardProxy({ action: "list-effort-history", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  let suggestions = [];
  let suggestError = null;
  const roles = (rulesData && rulesData.roles) || (data && data.roles) || [];
  for (const role of roles) {
    // A gated read refuses 403 feature_disabled when the flag is
    // off — callBoardProxy returns the error body as `data`, so
    // only a successful shape is ever a suggestion.
    const { data: s, error: sErr } = await callBoardProxy({ action: "suggest-effort", group_id: selectedGroupId, role }).catch(() => ({ data: null, error: { message: "Board connection failed.", code: "network" }, status: 0 }));
    if (!sErr && s && s.suggested_user_id) suggestions.push(s);
    else if (sErr && !suggestError) suggestError = sErr;
  }
  if (seq !== undefined && seq !== loadSeq) return;
  renderEffort(data, error, rulesData, suggestions, myRole, user.id, suggestError);
}
// Someone has to stay home (V3): household limits the group
// agrees to — one of us must stay home, or we cannot both use
// the car. The rules list shows who each rule binds (names are
// the point here, like RSVPs), and the check area evaluates one
// open proposal against every live rule. The set form is
// Owner/Admin only; everyone else sees the agreed rules as plain
// text. The forms are static HTML outside the rendered lists (the
// holds / reminder pattern), so a realtime refresh cannot wipe a
// half-filled rule — and the set form's unsaved input is
// snapshotted (the dirtyLimits lesson) and re-applied after a
// render. Flag-off: the rules list is NOT gated (a group must
// always see the rules it agreed), so it renders even when the
// flag is off — but the set and check forms are gated surfaces:
// when the flag is off (loadedFlags says so) both forms are
// hidden and the status lines show the plain-language
// feature-off line, so the tool never offers an empty member
// list or a doomed check (the fair-effort fix-pass-2 lesson).
// The check call's 403 body is never rendered as a result.
let dirtyHousehold = null; // { groupId, name, kind, memberIds, minAtHome }
let editingHouseholdId = null;
let lastHouseholdData = null, lastHouseholdError = null, lastHouseholdRole = null;
// The member checkboxes live under #household-members; collect
// them by walking the subtree (the stub-DOM harness cannot do
// querySelectorAll — the descInputs pattern in the T-harnesses).
function householdMemberBoxes() {
  const box = document.getElementById("household-members");
  if (!box) return [];
  const out = [];
  const walk = (node) => { for (const c of (node.children || [])) { if (c.tagName === "INPUT" && c.type === "checkbox") out.push(c); walk(c); } };
  walk(box);
  return out;
}
function householdFormValues() {
  const checked = [];
  householdMemberBoxes().filter((b) => b.checked).forEach((b) => checked.push(b.value));
  return {
    name: document.getElementById("household-name").value,
    kind: document.getElementById("household-kind").value,
    memberIds: checked,
    minAtHome: document.getElementById("household-min").value,
  };
}
function snapshotHouseholdForm() {
  if (!selectedGroupId) return;
  dirtyHousehold = { groupId: selectedGroupId, ...householdFormValues() };
}
function applyDirtyHousehold() {
  if (!dirtyHousehold || dirtyHousehold.groupId !== selectedGroupId) return;
  document.getElementById("household-name").value = dirtyHousehold.name || "";
  document.getElementById("household-kind").value = dirtyHousehold.kind || "stay_home";
  document.getElementById("household-min").value = dirtyHousehold.minAtHome || "1";
  householdMemberBoxes().forEach((b) => { b.checked = dirtyHousehold.memberIds.includes(b.value); });
}
function householdKindLabel(kind) {
  return kind === "exclusive" ? "We cannot both use this" : "Someone must stay home";
}
function householdLimitText(l) {
  const names = (l.members || []).map((m) => m.display_name || m.id).join(", ");
  if (l.kind === "stay_home") return l.name + " — " + l.min_at_home + " of " + (l.member_ids || []).length + " must stay home (" + names + ")";
  return l.name + " — shared by " + names;
}
function householdCheckText(c) {
  return c.name + ": " + c.status + (c.detail ? " — " + c.detail : "");
}
function renderHousehold(listData, listError, myRole) {
  const ul = document.getElementById("list-household-limits");
  if (!ul) return;
  const canManage = myRole === "Owner" || myRole === "Admin";
  const featureOff = !!(loadedFlags && loadedFlags.household_limits === false);
  const FEATURE_OFF_TEXT = "That feature is off for this group — enable it in Settings.";
  const setForm = document.getElementById("form-household-limit");
  if (setForm) setForm.style.display = featureOff ? "none" : "";
  const checkForm = document.getElementById("form-household-check");
  if (checkForm) checkForm.style.display = featureOff ? "none" : "";
  const limitStatus = document.getElementById("household-limit-status");
  if (limitStatus) {
    if (featureOff) limitStatus.textContent = FEATURE_OFF_TEXT;
    else if (limitStatus.textContent === FEATURE_OFF_TEXT) limitStatus.textContent = "";
  }
  const checkStatus = document.getElementById("household-check-status");
  if (checkStatus) {
    if (featureOff) checkStatus.textContent = FEATURE_OFF_TEXT;
    else if (checkStatus.textContent === FEATURE_OFF_TEXT) checkStatus.textContent = "";
  }
  // The member checkboxes come from the list response's members
  // (active members with roles); the min-at-home row shows only
  // for stay_home. A realtime refresh rebuilds the checkboxes,
  // then the unsaved draft is re-applied (dirtyHousehold lesson).
  const membersBox = document.getElementById("household-members");
  const members = (listData && listData.members) || [];
  if (membersBox) {
    membersBox.replaceChildren();
    const label = document.createElement("span");
    label.textContent = "Who this rule binds";
    membersBox.appendChild(label);
    for (const m of members) {
      const lab = document.createElement("label");
      const box = document.createElement("input");
      box.type = "checkbox"; box.value = m.id; box.disabled = !canManage;
      const span = document.createElement("span");
      span.textContent = " " + (m.display_name || m.id);
      lab.appendChild(box);
      lab.appendChild(span);
      membersBox.appendChild(lab);
    }
  }
  const kindSel = document.getElementById("household-kind");
  const minWrap = document.getElementById("household-min-wrap");
  // A non-manager can read the rules but never agrees them:
  // disable the set-form inputs as well as the buttons (the
  // fair-effort rules form disables its checkboxes the same way).
  const nameEl = document.getElementById("household-name");
  if (nameEl) nameEl.disabled = !canManage;
  const kindEl = document.getElementById("household-kind");
  if (kindEl) kindEl.disabled = !canManage;
  const minEl = document.getElementById("household-min");
  if (minEl) minEl.disabled = !canManage;
  const saveBtn = document.getElementById("household-limit-submit");
  if (saveBtn) saveBtn.disabled = !canManage;
  const clearBtn = document.getElementById("household-limit-clear");
  if (clearBtn) clearBtn.disabled = !canManage || !editingHouseholdId;
  applyDirtyHousehold();
  if (kindSel && minWrap) minWrap.style.display = kindSel.value === "exclusive" ? "none" : "";
  // The proposal select for the check area (open proposals only),
  // and the shared-resource selects on the propose + edit forms
  // (exclusive limits only — a plan can only declare the car, not
  // a stay-home rule). A previous selection survives when it is
  // still a live option.
  const limits = (listData && listData.limits) || [];
  const exclusive = limits.filter((l) => l.kind === "exclusive");
  const fillResourceSelect = (id, prev) => {
    const sel = document.getElementById(id);
    if (!sel) return;
    sel.replaceChildren();
    const none = document.createElement("option");
    none.value = ""; none.textContent = "No shared resource";
    sel.appendChild(none);
    for (const l of exclusive) {
      const opt = document.createElement("option");
      opt.value = l.id; opt.textContent = l.name;
      sel.appendChild(opt);
    }
    if (prev && exclusive.some((l) => l.id === prev)) sel.value = prev;
  };
  const proposalResource = document.getElementById("proposal-resource");
  fillResourceSelect("proposal-resource", proposalResource ? proposalResource.value : "");
  const editResource = document.getElementById("edit-proposal-resource");
  const selectedProposal = selectedProposalId ? (postsCache || []).find((p) => p.id === selectedProposalId) : null;
  const editPrev = selectedProposal && selectedProposal.data ? selectedProposal.data.household_resource_id : (editResource ? editResource.value : "");
  fillResourceSelect("edit-proposal-resource", editPrev);
  const checkSel = document.getElementById("household-proposal");
  if (checkSel) {
    const prev = checkSel.value;
    checkSel.replaceChildren();
    const open = (postsCache || []).filter((p) => p.type === "proposal" && (p.status === "proposed" || p.status === "checking" || p.status === "conflict"));
    for (const p of open) {
      const opt = document.createElement("option");
      opt.value = p.id; opt.textContent = p.title || "(untitled)";
      checkSel.appendChild(opt);
    }
    if (prev && open.some((p) => p.id === prev)) checkSel.value = prev;
  }
  ul.replaceChildren();
  // Flag-off: list-household-limits is NOT gated (a group must
  // always see the rules it agreed), so the data comes back even
  // with the flag off — but the rules list itself must say the
  // feature is off, never render the rules as if they applied
  // (the fair-effort fix-pass lesson: no placeholder content
  // while off).
  if (featureOff) {
    const li = document.createElement("li");
    li.textContent = FEATURE_OFF_TEXT;
    ul.appendChild(li);
    return;
  }
  if (listError) {
    const li = document.createElement("li");
    li.textContent = "Could not load household limits: " + (listError.message || "unknown error");
    ul.appendChild(li);
    return;
  }
  if (limits.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No household limits agreed yet — the group Owner or an Admin can agree one above.";
    ul.appendChild(li);
    return;
  }
  for (const l of limits) {
    const li = document.createElement("li");
    li.textContent = householdLimitText(l);
    if (canManage && l.id) {
      const editBtn = document.createElement("button");
      editBtn.type = "button"; editBtn.textContent = "Edit";
      editBtn.addEventListener("click", () => {
        editingHouseholdId = l.id;
        dirtyHousehold = { groupId: selectedGroupId, name: l.name || "", kind: l.kind || "stay_home", memberIds: [...(l.member_ids || [])], minAtHome: l.min_at_home != null ? String(l.min_at_home) : "1" };
        applyDirtyHousehold();
        const mw = document.getElementById("household-min-wrap");
        if (mw) mw.style.display = l.kind === "exclusive" ? "none" : "";
        const cb = document.getElementById("household-limit-clear");
        if (cb) cb.disabled = false;
        setText("household-limit-status", "Editing “" + l.name + "” — save to keep the changes.");
      });
      li.appendChild(editBtn);
      const clearBtnRow = document.createElement("button");
      clearBtnRow.type = "button"; clearBtnRow.textContent = "Clear";
      clearBtnRow.addEventListener("click", async () => {
        setText("household-limit-status", "Clearing rule…");
        await withBusy(clearBtnRow, "Clearing…", async () => {
          const { error } = await callBoardProxy({ action: "set-household-limit", group_id: selectedGroupId, limit_id: l.id, clear: true });
          setText("household-limit-status", error ? "Could not clear rule: " + error.message : "Rule cleared.");
          if (!error) { if (editingHouseholdId === l.id) editingHouseholdId = null; await loadHousehold(); await loadAll(); }
        });
      });
      li.appendChild(clearBtnRow);
    }
    ul.appendChild(li);
  }
}
async function loadHousehold(seq) {
  const ul = document.getElementById("list-household-limits");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    ul.replaceChildren();
    const li = document.createElement("li");
    li.textContent = "Sign in and select a group to see the household limits.";
    ul.appendChild(li);
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  const { data, error } = await callBoardProxy({ action: "list-household-limits", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  lastHouseholdData = data; lastHouseholdError = error; lastHouseholdRole = myRole;
  renderHousehold(data, error, myRole);
}
let lastSwapsData = null, lastSwapsError = null, lastSwapsRole = null, lastSwapsUserId = null;
function swapText(s) {
  const a = s.item_a || {};
  const b = s.item_b || {};
  const base = "“" + (a.title || "(untitled)") + "” (" + (a.holder_name || a.holder_id || "?") + ") for “" + (b.title || "(untitled)") + "” (" + (b.holder_name || b.holder_id || "?") + ")";
  if (s.status === "applied") return base + " — swapped.";
  if (s.status === "declined") return base + " — declined by " + (s.closed_by_name || "someone") + ".";
  if (s.status === "cancelled") return base + " — cancelled by " + (s.closed_by_name || "someone") + ".";
  const waiting = [];
  if (!s.accepted_a_at) waiting.push(a.holder_name || a.holder_id || "?");
  if (!s.accepted_b_at) waiting.push(b.holder_name || b.holder_id || "?");
  return base + " — waiting for " + waiting.join(" and ") + ".";
}
function renderSwaps(listData, listError, myRole, myUserId) {
  const ul = document.getElementById("list-swaps");
  if (!ul) return;
  const isWriter = myRole === "Owner" || myRole === "Admin" || myRole === "Member";
  const featureOff = !!(loadedFlags && loadedFlags.linked_swaps === false);
  const FEATURE_OFF_TEXT = "That feature is off for this group — enable it in Settings.";
  const form = document.getElementById("form-propose-swap");
  if (form) form.style.display = featureOff ? "none" : "";
  const proposeStatus = document.getElementById("swap-propose-status");
  if (proposeStatus) {
    if (featureOff) proposeStatus.textContent = FEATURE_OFF_TEXT;
    else if (proposeStatus.textContent === FEATURE_OFF_TEXT) proposeStatus.textContent = "";
  }
  const swaps = (listData && listData.swaps) || [];
  const tasks = (listData && listData.tasks) || [];
  const members = (listData && listData.members) || [];
  const writerIds = new Set(members.filter((m) => m.role === "Owner" || m.role === "Admin" || m.role === "Member").map((m) => m.id));
  const busyIds = new Set();
  for (const s of swaps) {
    if (s.status === "proposed") { busyIds.add(s.item_a.id); busyIds.add(s.item_b.id); }
  }
  // Swappable duties: live, uncompleted, assigned, held by a writer,
  // not already in a pending swap. The two selects offer the same
  // list; the submit refuses same-duty and same-holder pairs.
  const swappable = tasks.filter((t) => !t.completed && t.assignee_id && writerIds.has(t.assignee_id) && !busyIds.has(t.id));
  const fillSwapSelect = (id, prev) => {
    const sel = document.getElementById(id);
    if (!sel) return;
    sel.replaceChildren();
    for (const t of swappable) {
      const opt = document.createElement("option");
      opt.value = t.id; opt.textContent = (t.title || "(untitled)") + " — " + (t.assignee_name || t.assignee_id);
      sel.appendChild(opt);
    }
    if (prev && swappable.some((t) => t.id === prev)) sel.value = prev;
  };
  const selA = document.getElementById("swap-item-a");
  const selB = document.getElementById("swap-item-b");
  fillSwapSelect("swap-item-a", selA ? selA.value : "");
  fillSwapSelect("swap-item-b", selB ? selB.value : "");
  const submitBtn = document.getElementById("swap-propose-submit");
  // Flag-off (the household fix-pass lesson): the form is hidden
  // above, and the list says the feature is off instead of
  // rendering swaps as if they applied. An Observer never
  // proposes (the server refuses 403), so the form hides for
  // them too with a plain line. Fewer than two swappable duties
  // hides the form as well — a select with one option is not a
  // choice, and an empty select is the fair-effort failure.
  if (form && !featureOff && !isWriter) form.style.display = "none";
  if (form && !featureOff && isWriter && swappable.length < 2) form.style.display = "none";
  if (submitBtn) submitBtn.disabled = !isWriter || swappable.length < 2;
  if (proposeStatus && !featureOff) {
    if (!isWriter) proposeStatus.textContent = "Only group writers can propose a swap.";
    else if (swappable.length < 2) proposeStatus.textContent = "No two duties can be swapped yet — each duty needs a holder, and the two holders must differ.";
    else if (proposeStatus.textContent === "Only group writers can propose a swap." || proposeStatus.textContent === "No two duties can be swapped yet — each duty needs a holder, and the two holders must differ.") proposeStatus.textContent = "";
  }
  ul.replaceChildren();
  if (featureOff) {
    const li = document.createElement("li");
    li.textContent = FEATURE_OFF_TEXT;
    ul.appendChild(li);
    return;
  }
  if (listError) {
    const li = document.createElement("li");
    li.textContent = "Could not load swaps: " + (listError.message || "unknown error");
    ul.appendChild(li);
    return;
  }
  if (swaps.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No swaps yet — propose one above to trade duties.";
    ul.appendChild(li);
    return;
  }
  const canManage = myRole === "Owner" || myRole === "Admin";
  for (const s of swaps) {
    const li = document.createElement("li");
    li.textContent = swapText(s);
    if (s.status === "proposed") {
      const mySide = myUserId === s.item_a.holder_id ? "a" : myUserId === s.item_b.holder_id ? "b" : null;
      const myAccepted = mySide === "a" ? s.accepted_a_at : mySide === "b" ? s.accepted_b_at : null;
      if (mySide && !myAccepted) {
        const acceptBtn = document.createElement("button");
        acceptBtn.type = "button"; acceptBtn.textContent = "Accept";
        acceptBtn.addEventListener("click", async () => {
          setText("swap-list-status", "Accepting…");
          await withBusy(acceptBtn, "Accepting…", async () => {
            const { data, error } = await callBoardProxy({ action: "accept-swap", swap_id: s.id });
            setText("swap-list-status", error ? "Could not accept: " + error.message : (data && data.applied ? "Swap applied — the duties changed hands." : "Accepted — waiting for the other holder."));
            if (!error) { await loadSwaps(); await loadAll(); }
          });
        });
        li.appendChild(acceptBtn);
      }
      if (mySide) {
        const declineBtn = document.createElement("button");
        declineBtn.type = "button"; declineBtn.textContent = "Decline";
        declineBtn.addEventListener("click", async () => {
          setText("swap-list-status", "Declining…");
          await withBusy(declineBtn, "Declining…", async () => {
            const { error } = await callBoardProxy({ action: "decline-swap", swap_id: s.id });
            setText("swap-list-status", error ? "Could not decline: " + error.message : "Swap declined — the duties stay put.");
            if (!error) { await loadSwaps(); await loadAll(); }
          });
        });
        li.appendChild(declineBtn);
      }
      if (myUserId === s.proposed_by || canManage) {
        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button"; cancelBtn.textContent = "Cancel";
        cancelBtn.addEventListener("click", async () => {
          setText("swap-list-status", "Cancelling…");
          await withBusy(cancelBtn, "Cancelling…", async () => {
            const { error } = await callBoardProxy({ action: "cancel-swap", swap_id: s.id });
            setText("swap-list-status", error ? "Could not cancel: " + error.message : "Swap cancelled — the duties stay put.");
            if (!error) { await loadSwaps(); await loadAll(); }
          });
        });
        li.appendChild(cancelBtn);
      }
    }
    ul.appendChild(li);
  }
}
async function loadSwaps(seq) {
  const ul = document.getElementById("list-swaps");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    ul.replaceChildren();
    const li = document.createElement("li");
    li.textContent = "Sign in and select a group to see the swaps.";
    ul.appendChild(li);
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  const { data, error } = await callBoardProxy({ action: "list-swaps", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  lastSwapsData = data; lastSwapsError = error; lastSwapsRole = myRole; lastSwapsUserId = user.id;
  renderSwaps(data, error, myRole, user.id);
}
let lastHandoversData = null, lastHandoversError = null, lastHandoversRole = null, lastHandoversUserId = null;
let lastHelpMatchingData = null, lastHelpMatchingError = null, lastHelpMatchingRole = null, lastHelpMatchingUserId = null;
let lastSharedErrandsData = null, lastSharedErrandsError = null, lastSharedErrandsRole = null, lastSharedErrandsUserId = null;
let lastCarpoolingData = null, lastCarpoolingError = null, lastCarpoolingRole = null, lastCarpoolingUserId = null;
let lastBorrowingItemsData = null, lastBorrowingRequestsData = null, lastBorrowingItemsError = null, lastBorrowingRequestsError = null, lastBorrowingRole = null, lastBorrowingUserId = null;
let lastSharedThingsData = null, lastSharedThingBookingsData = null, lastSharedThingsError = null, lastSharedThingBookingsError = null, lastSharedThingsRole = null, lastSharedThingsUserId = null;
let lastGroupOrdersData = null, lastGroupOrdersError = null, lastGroupOrdersRole = null, lastGroupOrdersUserId = null;
let lastGiftsData = null, lastGiftsError = null, lastGiftsRole = null, lastGiftsUserId = null;
let lastIntroductionsData = null, lastIntroductionsError = null, lastIntroductionsRole = null, lastIntroductionsUserId = null;
function handoverText(h) {
  const it = h.item || {};
  const base = "“" + (it.title || "(untitled)") + "” — " + (it.holder_name || it.holder_id || "?") + " to " + (it.backup_name || it.backup_id || "?");
  if (h.status === "transferred") return base + " — handed over.";
  if (h.status === "declined") return base + " — declined by " + (it.backup_name || "the backup") + ".";
  if (h.status === "cancelled") return base + " — cancelled by " + (h.closed_by_name || "someone") + ".";
  return base + " — waiting for " + (it.backup_name || it.backup_id || "?") + " to accept.";
}
function uncoveredText(u) {
  const reason = u.reason === "no_holder" ? "has no holder yet"
    : u.reason === "holder_left" ? "holder left the group"
    : u.reason === "backup_unavailable" ? "backup can’t cover it"
    : u.reason === "backup_declined" ? "backup declined"
    : u.reason;
  return "“" + (u.title || "(untitled)") + "” — " + reason + " (holder " + (u.holder_name || "nobody") + ", backup " + (u.backup_name || "none") + ")";
}
function renderHandovers(listData, listError, myRole, myUserId) {
  const ul = document.getElementById("list-handovers");
  if (!ul) return;
  const isWriter = myRole === "Owner" || myRole === "Admin" || myRole === "Member";
  const featureOff = !!(loadedFlags && loadedFlags.handovers === false);
  const FEATURE_OFF_TEXT = "That feature is off for this group — enable it in Settings.";
  const setForm = document.getElementById("form-set-backup");
  const proposeForm = document.getElementById("form-propose-handover");
  if (setForm) setForm.style.display = featureOff ? "none" : "";
  if (proposeForm) proposeForm.style.display = featureOff ? "none" : "";
  const setStatus = document.getElementById("handover-set-status");
  const proposeStatus = document.getElementById("handover-propose-status");
  if (setStatus) {
    if (featureOff) setStatus.textContent = FEATURE_OFF_TEXT;
    else if (setStatus.textContent === FEATURE_OFF_TEXT) setStatus.textContent = "";
  }
  if (proposeStatus) {
    if (featureOff) proposeStatus.textContent = FEATURE_OFF_TEXT;
    else if (proposeStatus.textContent === FEATURE_OFF_TEXT) proposeStatus.textContent = "";
  }
  const handovers = (listData && listData.handovers) || [];
  const uncovered = (listData && listData.uncovered) || [];
  const tasks = (listData && listData.tasks) || [];
  const members = (listData && listData.members) || [];
  const writerIds = new Set(members.filter((m) => m.role === "Owner" || m.role === "Admin" || m.role === "Member").map((m) => m.id));
  const writerNames = new Map(members.filter((m) => writerIds.has(m.id)).map((m) => [m.id, m.display_name || m.id]));
  const busyIds = new Set();
  for (const h of handovers) {
    if (h.status === "proposed") busyIds.add(h.item.id);
  }
  // Duties that can take a backup: live, uncompleted (any holder —
  // even unassigned, a backup can be named before anyone holds it).
  const backupable = tasks.filter((t) => !t.completed);
  // Duties that can be handed over: live, uncompleted, assigned,
  // with a backup set, backup still a writer, not already pending.
  const handoverable = tasks.filter((t) => !t.completed && t.assignee_id && t.backup_id && writerIds.has(t.backup_id) && !busyIds.has(t.id));
  const fillDutySelect = (id, prev, list) => {
    const sel = document.getElementById(id);
    if (!sel) return;
    sel.replaceChildren();
    for (const t of list) {
      const opt = document.createElement("option");
      opt.value = t.id; opt.textContent = (t.title || "(untitled)") + " — " + (t.assignee_name || "unassigned") + (t.backup_name ? " (backup " + t.backup_name + ")" : "");
      sel.appendChild(opt);
    }
    if (prev && list.some((t) => t.id === prev)) sel.value = prev;
  };
  const fillBackupSelect = (prev) => {
    const sel = document.getElementById("handover-set-backup");
    if (!sel) return;
    const dutySel = document.getElementById("handover-set-duty");
    const duty = dutySel ? backupable.find((t) => t.id === dutySel.value) : null;
    sel.replaceChildren();
    const noneOpt = document.createElement("option");
    noneOpt.value = ""; noneOpt.textContent = "(no backup — clear)";
    sel.appendChild(noneOpt);
    for (const [id, name] of writerNames) {
      if (duty && duty.assignee_id === id) continue;
      const opt = document.createElement("option");
      opt.value = id; opt.textContent = name;
      sel.appendChild(opt);
    }
    if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
    else if (duty && duty.backup_id && [...sel.options].some((o) => o.value === duty.backup_id)) sel.value = duty.backup_id;
  };
  const setDutySel = document.getElementById("handover-set-duty");
  const setBackupSel = document.getElementById("handover-set-backup");
  const proposeDutySel = document.getElementById("handover-propose-duty");
  fillDutySelect("handover-set-duty", setDutySel ? setDutySel.value : "", backupable);
  fillBackupSelect(setBackupSel ? setBackupSel.value : "");
  fillDutySelect("handover-propose-duty", proposeDutySel ? proposeDutySel.value : "", handoverable);
  const setSubmitBtn = document.getElementById("handover-set-submit");
  const proposeSubmitBtn = document.getElementById("handover-propose-submit");
  // Flag-off (the household fix-pass lesson): the forms are hidden
  // above, and the lists say the feature is off instead of
  // rendering handovers as if they applied. An Observer never
  // sets a backup or proposes (the server refuses 403), so the
  // forms hide for them too with a plain line. No duty to pick
  // hides the form as well — an empty select is the fair-effort
  // failure.
  if (setForm && !featureOff && !isWriter) setForm.style.display = "none";
  if (proposeForm && !featureOff && !isWriter) proposeForm.style.display = "none";
  if (setForm && !featureOff && isWriter && backupable.length === 0) setForm.style.display = "none";
  if (proposeForm && !featureOff && isWriter && handoverable.length === 0) proposeForm.style.display = "none";
  if (setSubmitBtn) setSubmitBtn.disabled = !isWriter || backupable.length === 0;
  if (proposeSubmitBtn) proposeSubmitBtn.disabled = !isWriter || handoverable.length === 0;
  if (setStatus && !featureOff) {
    if (!isWriter) setStatus.textContent = "Only group writers can set a backup.";
    else if (backupable.length === 0) setStatus.textContent = "No duties yet — add a task first.";
    else if (setStatus.textContent === "Only group writers can set a backup." || setStatus.textContent === "No duties yet — add a task first.") setStatus.textContent = "";
  }
  if (proposeStatus && !featureOff) {
    if (!isWriter) proposeStatus.textContent = "Only group writers can propose a handover.";
    else if (handoverable.length === 0) proposeStatus.textContent = "No duty can be handed over yet — each duty needs a holder and a named backup.";
    else if (proposeStatus.textContent === "Only group writers can propose a handover." || proposeStatus.textContent === "No duty can be handed over yet — each duty needs a holder and a named backup.") proposeStatus.textContent = "";
  }
  // Uncovered-duty alert: visible to the whole group, never silent.
  const uncUl = document.getElementById("list-handovers-uncovered");
  if (uncUl) {
    uncUl.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      uncUl.appendChild(li);
    } else if (listError) {
      const li = document.createElement("li");
      li.textContent = "Could not load handovers: " + (listError.message || "unknown error");
      uncUl.appendChild(li);
    } else if (uncovered.length === 0) {
      const li = document.createElement("li");
      li.textContent = "Every duty has a holder and a backup.";
      uncUl.appendChild(li);
    } else {
      for (const u of uncovered) {
        const li = document.createElement("li");
        li.textContent = uncoveredText(u);
        uncUl.appendChild(li);
      }
    }
  }
  ul.replaceChildren();
  if (featureOff) {
    const li = document.createElement("li");
    li.textContent = FEATURE_OFF_TEXT;
    ul.appendChild(li);
    return;
  }
  if (listError) {
    const li = document.createElement("li");
    li.textContent = "Could not load handovers: " + (listError.message || "unknown error");
    ul.appendChild(li);
    return;
  }
  if (handovers.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No handovers yet — name a backup above, then propose one.";
    ul.appendChild(li);
    return;
  }
  const canManage = myRole === "Owner" || myRole === "Admin";
  for (const h of handovers) {
    const li = document.createElement("li");
    li.textContent = handoverText(h);
    if (h.status === "proposed") {
      if (myUserId === h.item.backup_id) {
        const acceptBtn = document.createElement("button");
        acceptBtn.type = "button"; acceptBtn.textContent = "Accept";
        acceptBtn.addEventListener("click", async () => {
          setText("handover-list-status", "Accepting…");
          await withBusy(acceptBtn, "Accepting…", async () => {
            const { data, error } = await callBoardProxy({ action: "accept-handover", handover_id: h.id });
            setText("handover-list-status", error ? "Could not accept: " + error.message : (data && data.applied ? "Handover accepted — the duty is yours now." : "Accepted — the transfer did not land yet."));
            if (!error) { await loadHandovers(); await loadAll(); }
          });
        });
        li.appendChild(acceptBtn);
        const declineBtn = document.createElement("button");
        declineBtn.type = "button"; declineBtn.textContent = "Decline";
        declineBtn.addEventListener("click", async () => {
          setText("handover-list-status", "Declining…");
          await withBusy(declineBtn, "Declining…", async () => {
            const { error } = await callBoardProxy({ action: "decline-handover", handover_id: h.id });
            setText("handover-list-status", error ? "Could not decline: " + error.message : "Handover declined — the duty stays put.");
            if (!error) { await loadHandovers(); await loadAll(); }
          });
        });
        li.appendChild(declineBtn);
      }
      if (myUserId === h.proposed_by || canManage) {
        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button"; cancelBtn.textContent = "Cancel";
        cancelBtn.addEventListener("click", async () => {
          setText("handover-list-status", "Cancelling…");
          await withBusy(cancelBtn, "Cancelling…", async () => {
            const { error } = await callBoardProxy({ action: "cancel-handover", handover_id: h.id });
            setText("handover-list-status", error ? "Could not cancel: " + error.message : "Handover cancelled — the duty stays put.");
            if (!error) { await loadHandovers(); await loadAll(); }
          });
        });
        li.appendChild(cancelBtn);
      }
    }
    ul.appendChild(li);
  }
}
async function loadHandovers(seq) {
  const ul = document.getElementById("list-handovers");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    ul.replaceChildren();
    const li = document.createElement("li");
    li.textContent = "Sign in and select a group to see the handovers.";
    ul.appendChild(li);
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  const { data, error } = await callBoardProxy({ action: "list-handovers", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  lastHandoversData = data; lastHandoversError = error; lastHandoversRole = myRole; lastHandoversUserId = user.id;
  renderHandovers(data, error, myRole, user.id);
}
// --- Help matching (V3): find a friend who already offered the
// help you need — a lift, a meal delivery, a pet visit, or a
// practical favour. Offers are the owner's own list, free text,
// standing until removed. A request matches an offer only on the
// normalised exact label ("lift" == "Lift" == " lift ", "lift" !=
// "lifts" != "airport lift") — never on availability, willingness,
// or anything inferred. Privacy is the shared-interests shape:
// before the offerer confirms, the requester sees a COUNT of
// matching offers (never names); a matching offerer sees the
// request's help + details + needed_at but never the requester's
// name. After the offerer confirms, both sides see each other's
// name — that IS the introduction; contact happens outside the
// platform. Any active member (Observer included) can offer, ask,
// and confirm — the server enforces it. The flag-off line and
// hidden forms follow the fair-effort/household lesson.
//
// Server shapes (migration 041): list-help-offers returns MY
// offers (each with matching_open_requests) + matching_requests
// (open requests from others matching my offers — keyed by
// request_id, with confirmed_by_me and requester_name null until
// I confirm) + confirmed_matches (matches where I am the
// offerer, incl. ones whose request has since closed).
// list-help-requests returns MY OWN requests only, each with
// match_count and an embedded confirmed_matches array
// ({offerer_name, offer, confirmed_at}).
function renderHelpMatching(offersData, requestsData, offersError, requestsError, myRole, myUserId) {
  const FEATURE_OFF_TEXT = "That feature is off for this group — enable it in Settings.";
  const featureOff = !!(loadedFlags && loadedFlags.help_matching === false);
  const offerForm = document.getElementById("form-add-help-offer");
  const requestForm = document.getElementById("form-request-help");
  if (offerForm) offerForm.style.display = featureOff ? "none" : "";
  if (requestForm) requestForm.style.display = featureOff ? "none" : "";
  const offerStatus = document.getElementById("help-offer-status");
  const requestStatus = document.getElementById("help-request-status");
  if (offerStatus) {
    if (featureOff) offerStatus.textContent = FEATURE_OFF_TEXT;
    else if (offerStatus.textContent === FEATURE_OFF_TEXT) offerStatus.textContent = "";
  }
  if (requestStatus) {
    if (featureOff) requestStatus.textContent = FEATURE_OFF_TEXT;
    else if (requestStatus.textContent === FEATURE_OFF_TEXT) requestStatus.textContent = "";
  }
  const offers = (offersData && offersData.offers) || [];
  const myRequests = (requestsData && requestsData.requests) || [];
  const matchingRequests = (offersData && offersData.matching_requests) || [];
  const confirmedAsOfferer = (offersData && offersData.confirmed_matches) || [];
  const openMatchIds = new Set(matchingRequests.map((mr) => mr.request_id));
  // Confirmed matches not in the open matching list any more
  // (their request closed, or my offer was removed since) — the
  // introduction survives, so they still show below.
  const keptConfirmed = confirmedAsOfferer.filter((c) => !openMatchIds.has(c.request_id));
  // My offers.
  const offersUl = document.getElementById("list-help-offers");
  if (offersUl) {
    offersUl.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      offersUl.appendChild(li);
    } else if (offersError) {
      const li = document.createElement("li");
      li.textContent = "Could not load offers: " + (offersError.message || "unknown error");
      offersUl.appendChild(li);
    } else if (offers.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No offers yet — add one above.";
      offersUl.appendChild(li);
    } else {
      for (const o of offers) {
        const li = document.createElement("li");
        let text = "\u201c" + o.offer + "\u201d";
        if (o.matching_open_requests) text += " — " + o.matching_open_requests + (o.matching_open_requests === 1 ? " open request matches this offer" : " open requests match this offer");
        li.textContent = text;
        const removeBtn = document.createElement("button");
        removeBtn.type = "button"; removeBtn.textContent = "Remove";
        removeBtn.addEventListener("click", async () => {
          setText("help-offer-status", "Removing…");
          await withBusy(removeBtn, "Removing…", async () => {
            const { error } = await callBoardProxy({ action: "remove-help-offer", offer_id: o.id });
            setText("help-offer-status", error ? "Could not remove offer: " + error.message : "Offer removed.");
            if (!error) { await loadHelpMatching(); await loadAll(); }
          });
        });
        li.appendChild(removeBtn);
        offersUl.appendChild(li);
      }
    }
  }
  // My requests, with match counts and confirmed introductions
  // (the offerer's name + offer, embedded per request by the
  // server only after that offerer confirmed).
  const myUl = document.getElementById("list-help-my-requests");
  if (myUl) {
    myUl.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      myUl.appendChild(li);
    } else if (requestsError) {
      const li = document.createElement("li");
      li.textContent = "Could not load requests: " + (requestsError.message || "unknown error");
      myUl.appendChild(li);
    } else if (myRequests.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No requests yet — ask for help above.";
      myUl.appendChild(li);
    } else {
      for (const r of myRequests) {
        const li = document.createElement("li");
        let text = "\u201c" + r.help + "\u201d";
        if (r.details) text += " — " + r.details;
        if (r.needed_at) text += " (needed by " + r.needed_at + ")";
        text += " — " + r.status;
        if (r.status === "open") text += " — " + r.match_count + (r.match_count === 1 ? " matching offer" : " matching offers");
        li.textContent = text;
        for (const m of (r.confirmed_matches || [])) {
          const intro = document.createElement("span");
          intro.textContent = " Confirmed: " + (m.offerer_name || "someone") + " offered \u201c" + m.offer + "\u201d — reach out to them.";
          li.appendChild(intro);
        }
        if (r.status === "open") {
          for (const outcome of ["fulfilled", "withdrawn"]) {
            const btn = document.createElement("button");
            btn.type = "button"; btn.textContent = outcome === "fulfilled" ? "Mark fulfilled" : "Withdraw";
            btn.addEventListener("click", async () => {
              setText("help-request-status", "Closing…");
              await withBusy(btn, "Closing…", async () => {
                const { error } = await callBoardProxy({ action: "close-help-request", request_id: r.id, outcome });
                setText("help-request-status", error ? "Could not close the request: " + error.message : (outcome === "fulfilled" ? "Request marked fulfilled." : "Request withdrawn."));
                if (!error) { await loadHelpMatching(); await loadAll(); }
              });
            });
            li.appendChild(btn);
          }
        }
        myUl.appendChild(li);
      }
    }
  }
  // Requests I can help with — open requests from others matching
  // MY live offers. The requester's name is NOT shown here: the
  // offerer sees the request's help + details + needed_at only,
  // until they confirm (confirmed_by_me, and then the server
  // fills in requester_name — that is the introduction). Below
  // them, confirmed matches whose request is no longer in the
  // open list.
  const matchUl = document.getElementById("list-help-matching");
  if (matchUl) {
    matchUl.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      matchUl.appendChild(li);
    } else if (offersError) {
      const li = document.createElement("li");
      li.textContent = "Could not load requests: " + (offersError.message || "unknown error");
      matchUl.appendChild(li);
    } else if (matchingRequests.length === 0 && keptConfirmed.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No requests match your offers yet.";
      matchUl.appendChild(li);
    } else {
      for (const mr of matchingRequests) {
        const li = document.createElement("li");
        let text = "\u201c" + mr.help + "\u201d";
        if (mr.details) text += " — " + mr.details;
        if (mr.needed_at) text += " (needed by " + mr.needed_at + ")";
        text += " — you offered \u201c" + mr.offer + "\u201d";
        li.textContent = text;
        if (mr.confirmed_by_me) {
          const done = document.createElement("span");
          done.textContent = " Confirmed — " + (mr.requester_name ? "reach out to " + mr.requester_name + "." : "the requester knows.");
          li.appendChild(done);
        } else {
          const confirmBtn = document.createElement("button");
          confirmBtn.type = "button"; confirmBtn.textContent = "Confirm — introduce us";
          confirmBtn.addEventListener("click", async () => {
            setText("help-list-status", "Confirming…");
            await withBusy(confirmBtn, "Confirming…", async () => {
              const { error } = await callBoardProxy({ action: "confirm-help-match", request_id: mr.request_id, offer_id: mr.offer_id });
              setText("help-list-status", error ? "Could not confirm: " + error.message : "Confirmed — the requester can now see your name. Sort out contact between yourselves.");
              if (!error) { await loadHelpMatching(); await loadAll(); }
            });
          });
          li.appendChild(confirmBtn);
        }
        matchUl.appendChild(li);
      }
      for (const c of keptConfirmed) {
        const li = document.createElement("li");
        li.textContent = "\u201c" + c.help + "\u201d — confirmed with " + (c.requester_name || "the requester") + " (" + c.request_status + ").";
        matchUl.appendChild(li);
      }
    }
  }
}
async function loadHelpMatching(seq) {
  const ul = document.getElementById("list-help-offers");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    for (const id of ["list-help-offers", "list-help-my-requests", "list-help-matching"]) {
      const el = document.getElementById(id);
      if (!el) continue;
      el.replaceChildren();
      const li = document.createElement("li");
      li.textContent = "Sign in and select a group to see help matching.";
      el.appendChild(li);
    }
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  const { data: offersData, error: offersError } = await callBoardProxy({ action: "list-help-offers", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  const { data: requestsData, error: requestsError } = await callBoardProxy({ action: "list-help-requests", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  lastHelpMatchingData = { offers: offersData, requests: requestsData };
  lastHelpMatchingError = { offers: offersError, requests: requestsError };
  lastHelpMatchingRole = myRole;
  lastHelpMatchingUserId = user.id;
  renderHelpMatching(offersData, requestsData, offersError, requestsError, myRole, user.id);
}
// --- Shared errands (V3): match errands at the same store and
// arrange pickups or deliveries. An errand is the owner's own
// list entry — what is needed, where it is bought, the most the
// runner may spend, and what is acceptable instead — standing
// until removed or fulfilled. Matching is normalised exact text
// only, on the STORE label ("FairPrice Clementi" == "fairprice
// clementi", "FairPrice" != "FairPrice Clementi" != "NTUC") —
// never on availability, willingness, or anything inferred, and
// never on location: the platform has NO location data, so the
// PWA says so plainly. Privacy is the shared-interests /
// help-matching shape, adapted because a runner must see WHAT to
// buy: before the owner accepts, the runner sees the errand text
// but never the owner's name; the owner sees the runner's name +
// their own covered errand; after the owner accepts, both sides
// see each other's name — that IS the arrangement. Any active
// member (Observer included) can list errands and accept a run
// covering their own errand; only writers can propose runs — the
// server enforces it. The flag-off line and hidden form follow
// the fair-effort/household lesson. Reads ONLY the shapes the
// server returns: list-errands {errands, matching_errands,
// fulfilled_errands} and list-runs {my_runs, runs_covering_me}.
function renderSharedErrands(errandsData, runsData, errandsError, runsError, myRole, myUserId) {
  const FEATURE_OFF_TEXT = "That feature is off for this group — enable it in Settings.";
  const featureOff = !!(loadedFlags && loadedFlags.shared_errands === false);
  const addForm = document.getElementById("form-add-errand");
  if (addForm) addForm.style.display = featureOff ? "none" : "";
  const addStatus = document.getElementById("errand-status");
  if (addStatus) {
    if (featureOff) addStatus.textContent = FEATURE_OFF_TEXT;
    else if (addStatus.textContent === FEATURE_OFF_TEXT) addStatus.textContent = "";
  }
  const errands = (errandsData && errandsData.errands) || [];
  const matching = (errandsData && errandsData.matching_errands) || [];
  const fulfilled = (errandsData && errandsData.fulfilled_errands) || [];
  const myRuns = (runsData && runsData.my_runs) || [];
  const covering = (runsData && runsData.runs_covering_me) || [];
  const fmtLimit = (cents) => "$" + (cents / 100).toFixed(2);
  const errandText = (e) => {
    let text = "\u201c" + e.item + "\u201d — " + e.store + " — at most " + fmtLimit(e.spending_limit_cents);
    if (e.substitutes) text += " (or " + e.substitutes + ")";
    return text;
  };
  // My errands.
  const errandsUl = document.getElementById("list-errands");
  if (errandsUl) {
    errandsUl.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      errandsUl.appendChild(li);
    } else if (errandsError) {
      const li = document.createElement("li");
      li.textContent = "Could not load errands: " + (errandsError.message || "unknown error");
      errandsUl.appendChild(li);
    } else if (errands.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No errands yet — add one above.";
      errandsUl.appendChild(li);
    } else {
      for (const e of errands) {
        const li = document.createElement("li");
        let text = errandText(e);
        text += " — " + e.matching_count + (e.matching_count === 1 ? " matching errand" : " matching errands");
        li.textContent = text;
        const removeBtn = document.createElement("button");
        removeBtn.type = "button"; removeBtn.textContent = "Remove";
        removeBtn.addEventListener("click", async () => {
          setText("errand-status", "Removing…");
          await withBusy(removeBtn, "Removing…", async () => {
            const { error } = await callBoardProxy({ action: "remove-errand", errand_id: e.id });
            setText("errand-status", error ? "Could not remove errand: " + error.message : "Errand removed.");
            if (!error) { await loadSharedErrands(); await loadAll(); }
          });
        });
        li.appendChild(removeBtn);
        errandsUl.appendChild(li);
      }
    }
  }
  // Errands at the same store — other members' live errands at
  // stores where I have a live errand. No owner names here: the
  // runner sees WHAT to buy, never WHO asked, until the owner
  // accepts the run.
  const matchUl = document.getElementById("list-errands-matching");
  if (matchUl) {
    matchUl.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      matchUl.appendChild(li);
    } else if (errandsError) {
      const li = document.createElement("li");
      li.textContent = "Could not load errands: " + (errandsError.message || "unknown error");
      matchUl.appendChild(li);
    } else if (matching.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No errands at the same store yet.";
      matchUl.appendChild(li);
    } else {
      for (const m of matching) {
        const li = document.createElement("li");
        li.textContent = errandText(m);
        const runBtn = document.createElement("button");
        runBtn.type = "button"; runBtn.textContent = "Propose a run";
        runBtn.addEventListener("click", async () => {
          setText("errand-list-status", "Proposing run…");
          await withBusy(runBtn, "Proposing…", async () => {
            const { error } = await callBoardProxy({ action: "propose-run", group_id: selectedGroupId, store: m.store, errand_ids: [m.errand_id] });
            setText("errand-list-status", error ? "Could not propose a run: " + error.message : "Run proposed — the errand's owner can accept or decline it.");
            if (!error) { await loadSharedErrands(); await loadAll(); }
          });
        });
        li.appendChild(runBtn);
        matchUl.appendChild(li);
      }
    }
  }
  // My runs — runs I proposed, with covered items and per-item
  // status. Owner names appear only after that owner accepts.
  const runsUl = document.getElementById("list-errand-runs");
  if (runsUl) {
    runsUl.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      runsUl.appendChild(li);
    } else if (runsError) {
      const li = document.createElement("li");
      li.textContent = "Could not load runs: " + (runsError.message || "unknown error");
      runsUl.appendChild(li);
    } else if (myRuns.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No runs yet — propose one from an errand at the same store.";
      runsUl.appendChild(li);
    } else {
      for (const r of myRuns) {
        const li = document.createElement("li");
        li.textContent = r.store + " — " + r.status;
        for (const it of r.items || []) {
          const sub = document.createElement("span");
          let itext = " " + errandText(it) + " — " + it.status;
          if (it.status === "accepted" && it.owner_name) itext += " by " + it.owner_name;
          sub.textContent = itext;
          li.appendChild(sub);
        }
        if (r.status === "proposed") {
          const completeBtn = document.createElement("button");
          completeBtn.type = "button"; completeBtn.textContent = "Complete run";
          completeBtn.addEventListener("click", async () => {
            setText("errand-list-status", "Completing run…");
            await withBusy(completeBtn, "Completing…", async () => {
              const { error } = await callBoardProxy({ action: "complete-run", run_id: r.id });
              setText("errand-list-status", error ? "Could not complete the run: " + error.message : "Run completed — accepted errands are fulfilled.");
              if (!error) { await loadSharedErrands(); await loadAll(); }
            });
          });
          li.appendChild(completeBtn);
          const cancelBtn = document.createElement("button");
          cancelBtn.type = "button"; cancelBtn.textContent = "Cancel run";
          cancelBtn.addEventListener("click", async () => {
            setText("errand-list-status", "Cancelling run…");
            await withBusy(cancelBtn, "Cancelling…", async () => {
              const { error } = await callBoardProxy({ action: "cancel-run", run_id: r.id });
              setText("errand-list-status", error ? "Could not cancel the run: " + error.message : "Run cancelled.");
              if (!error) { await loadSharedErrands(); await loadAll(); }
            });
          });
          li.appendChild(cancelBtn);
        }
        runsUl.appendChild(li);
      }
    }
  }
  // Runs covering my errands — the runner's name is shown (they
  // are offering); only my own items are listed. Accept or
  // decline while the run is still proposed.
  const covUl = document.getElementById("list-errand-runs-covering");
  if (covUl) {
    covUl.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      covUl.appendChild(li);
    } else if (runsError) {
      const li = document.createElement("li");
      li.textContent = "Could not load runs: " + (runsError.message || "unknown error");
      covUl.appendChild(li);
    } else if (covering.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No runs cover your errands yet.";
      covUl.appendChild(li);
    } else {
      for (const r of covering) {
        const li = document.createElement("li");
        li.textContent = r.store + " — run by " + (r.runner_name || "someone") + " — " + r.status;
        for (const it of r.items || []) {
          const sub = document.createElement("span");
          sub.textContent = " " + errandText(it) + " — " + it.status;
          li.appendChild(sub);
          if (r.status === "proposed" && it.status === "pending") {
            const acceptBtn = document.createElement("button");
            acceptBtn.type = "button"; acceptBtn.textContent = "Accept";
            acceptBtn.addEventListener("click", async () => {
              setText("errand-list-status", "Accepting…");
              await withBusy(acceptBtn, "Accepting…", async () => {
                const { error } = await callBoardProxy({ action: "accept-run", run_id: r.id, errand_id: it.errand_id });
                setText("errand-list-status", error ? "Could not accept: " + error.message : "Accepted — the runner can now see your name. Sort out contact between yourselves.");
                if (!error) { await loadSharedErrands(); await loadAll(); }
              });
            });
            li.appendChild(acceptBtn);
            const declineBtn = document.createElement("button");
            declineBtn.type = "button"; declineBtn.textContent = "Decline";
            declineBtn.addEventListener("click", async () => {
              setText("errand-list-status", "Declining…");
              await withBusy(declineBtn, "Declining…", async () => {
                const { error } = await callBoardProxy({ action: "decline-run", run_id: r.id, errand_id: it.errand_id });
                setText("errand-list-status", error ? "Could not decline: " + error.message : "Declined — your errand stays open for another runner.");
                if (!error) { await loadSharedErrands(); await loadAll(); }
              });
            });
            li.appendChild(declineBtn);
          }
        }
        covUl.appendChild(li);
      }
    }
  }
  // Fulfilled errands — the arrangement already happened, so the
  // runner's name is shown.
  const fulUl = document.getElementById("list-errands-fulfilled");
  if (fulUl) {
    fulUl.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      fulUl.appendChild(li);
    } else if (errandsError) {
      const li = document.createElement("li");
      li.textContent = "Could not load errands: " + (errandsError.message || "unknown error");
      fulUl.appendChild(li);
    } else if (fulfilled.length === 0) {
      const li = document.createElement("li");
      li.textContent = "Nothing fulfilled yet.";
      fulUl.appendChild(li);
    } else {
      for (const f of fulfilled) {
        const li = document.createElement("li");
        li.textContent = errandText(f) + " — picked up by " + (f.runner_name || "someone");
        fulUl.appendChild(li);
      }
    }
  }
}
async function loadSharedErrands(seq) {
  const ul = document.getElementById("list-errands");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    for (const id of ["list-errands", "list-errands-matching", "list-errand-runs", "list-errand-runs-covering", "list-errands-fulfilled"]) {
      const el = document.getElementById(id);
      if (!el) continue;
      el.replaceChildren();
      const li = document.createElement("li");
      li.textContent = "Sign in and select a group to see shared errands.";
      el.appendChild(li);
    }
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  const { data: errandsData, error: errandsError } = await callBoardProxy({ action: "list-errands", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  const { data: runsData, error: runsError } = await callBoardProxy({ action: "list-runs", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  lastSharedErrandsData = { errands: errandsData, runs: runsData };
  lastSharedErrandsError = { errands: errandsError, runs: runsError };
  lastSharedErrandsRole = myRole;
  lastSharedErrandsUserId = user.id;
  renderSharedErrands(errandsData, runsData, errandsError, runsError, myRole, user.id);
}
// --- Carpooling (V3): match drivers and passengers, then agree
// seats, pickup points, detours, and arrival times. A trip is the
// driver's own declaration — where they are going (a free-text
// destination label), seats offered, departure time, pickup
// points, and how far they will detour — standing until cancelled
// or departed. Matching is normalised exact text only, on the
// DESTINATION label ("Changi Airport" == "changi airport",
// "Changi Airport" != "Changi Airport T1" != "Jurong East MRT"),
// PLUS departures within 2 hours — never on availability,
// willingness, or anything inferred, and never on location: the
// platform has NO location data, so the PWA says so plainly.
// Privacy is the shared-interests / help-matching shape, adapted
// because a driver must know who to pick up: trips are public
// declarations — any member sees the destination, driver name,
// seats, times, and pickup points — but who asked for a seat is
// visible only to the driver and the requester; every other member
// sees counts only. After the driver accepts, both sides see each
// other's name — that IS the arrangement. Any active member
// (Observer included) can list trips and request a seat; only
// writers can offer trips — the server enforces it, and the form
// is hidden for Observers with a plain line saying so. The
// flag-off line and hidden form follow the fair-effort/household
// lesson. Reads ONLY the shape the server returns: list-trips
// {my_trips, trips, matching_trips}.
function renderCarpooling(tripsData, tripsError, myRole, myUserId) {
  const FEATURE_OFF_TEXT = "That feature is off for this group — enable it in Settings.";
  const OBSERVER_TEXT = "Only group writers can offer trips.";
  const featureOff = !!(loadedFlags && loadedFlags.carpooling === false);
  const isObserver = myRole === "Observer";
  const offerForm = document.getElementById("form-offer-trip");
  if (offerForm) offerForm.style.display = (featureOff || isObserver) ? "none" : "";
  const offerStatus = document.getElementById("trip-status");
  if (offerStatus) {
    if (featureOff) offerStatus.textContent = FEATURE_OFF_TEXT;
    else if (isObserver) offerStatus.textContent = OBSERVER_TEXT;
    else if (offerStatus.textContent === FEATURE_OFF_TEXT || offerStatus.textContent === OBSERVER_TEXT) offerStatus.textContent = "";
  }
  const myTrips = (tripsData && tripsData.my_trips) || [];
  const matching = (tripsData && tripsData.matching_trips) || [];
  const others = (tripsData && tripsData.trips) || [];
  const fmtTime = (iso) => {
    try { return new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); } catch (e) { return iso; }
  };
  const tripText = (t) => {
    let text = "\u201c" + t.destination + "\u201d — " + fmtTime(t.departure_at);
    if (t.arrival_at) text += " \u2192 " + fmtTime(t.arrival_at);
    text += " — " + t.seats_free + " of " + t.seats_total + " seats free — pickup: " + t.pickup_points;
    if (t.detour_note) text += " (detour: " + t.detour_note + ")";
    return text;
  };
  // My trips — with the seat requests on each (the driver sees
  // who asked, because the passenger chose this driver), and a
  // cancel button while the trip is live.
  const myUl = document.getElementById("list-my-trips");
  if (myUl) {
    myUl.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      myUl.appendChild(li);
    } else if (tripsError) {
      const li = document.createElement("li");
      li.textContent = "Could not load trips: " + (tripsError.message || "unknown error");
      myUl.appendChild(li);
    } else if (myTrips.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No trips yet — offer one above.";
      myUl.appendChild(li);
    } else {
      for (const t of myTrips) {
        const li = document.createElement("li");
        li.textContent = tripText(t) + " — " + t.matching_count + (t.matching_count === 1 ? " matching trip" : " matching trips");
        for (const r of t.seat_requests || []) {
          const sub = document.createElement("span");
          let rtext = " " + (r.passenger_name || "someone") + " asked for " + r.seats_needed + (r.seats_needed === 1 ? " seat" : " seats") + ", pickup " + r.pickup_point;
          if (r.note) rtext += " (" + r.note + ")";
          rtext += " — " + r.status;
          sub.textContent = rtext;
          li.appendChild(sub);
          if (r.status === "pending") {
            const acceptBtn = document.createElement("button");
            acceptBtn.type = "button"; acceptBtn.textContent = "Accept seat";
            acceptBtn.addEventListener("click", async () => {
              setText("trip-list-status", "Accepting…");
              await withBusy(acceptBtn, "Accepting…", async () => {
                const { error } = await callBoardProxy({ action: "accept-seat", request_id: r.id });
                setText("trip-list-status", error ? "Could not accept: " + error.message : "Seat accepted — the passenger can now see your name. Sort out contact between yourselves.");
                if (!error) { await loadCarpooling(); await loadAll(); }
              });
            });
            li.appendChild(acceptBtn);
            const declineBtn = document.createElement("button");
            declineBtn.type = "button"; declineBtn.textContent = "Decline seat";
            declineBtn.addEventListener("click", async () => {
              setText("trip-list-status", "Declining…");
              await withBusy(declineBtn, "Declining…", async () => {
                const { error } = await callBoardProxy({ action: "decline-seat", request_id: r.id });
                setText("trip-list-status", error ? "Could not decline: " + error.message : "Declined — the passenger can ask again.");
                if (!error) { await loadCarpooling(); await loadAll(); }
              });
            });
            li.appendChild(declineBtn);
          }
        }
        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button"; cancelBtn.textContent = "Cancel trip";
        cancelBtn.addEventListener("click", async () => {
          setText("trip-list-status", "Cancelling trip…");
          await withBusy(cancelBtn, "Cancelling…", async () => {
            const { error } = await callBoardProxy({ action: "cancel-trip", trip_id: t.id });
            setText("trip-list-status", error ? "Could not cancel the trip: " + error.message : "Trip cancelled.");
            if (!error) { await loadCarpooling(); await loadAll(); }
          });
        });
        li.appendChild(cancelBtn);
        myUl.appendChild(li);
      }
    }
  }
  // Trips matching mine + other trips — the same request controls
  // for both lists: seats + pickup point + a Request button, or
  // the caller's own request with a Withdraw button, or a plain
  // "No seats free" line. Who else asked is never shown here —
  // counts only.
  const requestControls = (t, li) => {
    const mine = t.my_request;
    if (mine) {
      const sub = document.createElement("span");
      sub.textContent = " You asked for " + mine.seats_needed + (mine.seats_needed === 1 ? " seat" : " seats") + " — " + mine.status + ".";
      li.appendChild(sub);
      if (mine.status === "pending" || mine.status === "accepted") {
        const wdBtn = document.createElement("button");
        wdBtn.type = "button"; wdBtn.textContent = "Withdraw request";
        wdBtn.addEventListener("click", async () => {
          setText("trip-list-status", "Withdrawing…");
          await withBusy(wdBtn, "Withdrawing…", async () => {
            const { error } = await callBoardProxy({ action: "withdraw-seat", request_id: mine.id });
            setText("trip-list-status", error ? "Could not withdraw: " + error.message : "Request withdrawn.");
            if (!error) { await loadCarpooling(); await loadAll(); }
          });
        });
        li.appendChild(wdBtn);
      }
      return;
    }
    if (t.seats_free <= 0) {
      const sub = document.createElement("span");
      sub.textContent = " No seats free.";
      li.appendChild(sub);
      return;
    }
    const seatsInput = document.createElement("input");
    seatsInput.type = "number"; seatsInput.min = "1"; seatsInput.max = "4"; seatsInput.step = "1"; seatsInput.value = "1";
    seatsInput.placeholder = "Seats";
    const pickupInput = document.createElement("input");
    pickupInput.type = "text"; pickupInput.maxLength = 200; pickupInput.placeholder = "e.g. Clementi MRT";
    const reqBtn = document.createElement("button");
    reqBtn.type = "button"; reqBtn.textContent = "Request a seat";
    reqBtn.addEventListener("click", async () => {
      const seatsNeeded = Number(seatsInput.value);
      const pickupPoint = (pickupInput.value || "").trim();
      if (!Number.isInteger(seatsNeeded) || seatsNeeded < 1 || seatsNeeded > 4) { setText("trip-list-status", "Seats needed is a whole number, 1 to 4."); return; }
      if (!pickupPoint) { setText("trip-list-status", "Say where you want to be picked up."); return; }
      if (pickupPoint.length > 200) { setText("trip-list-status", "The pickup point is at most 200 characters."); return; }
      setText("trip-list-status", "Requesting a seat…");
      await withBusy(reqBtn, "Requesting…", async () => {
        const { data: result, error } = await callBoardProxy({ action: "request-seat", trip_id: t.id, seats_needed: seatsNeeded, pickup_point: pickupPoint });
        setText("trip-list-status", error ? "Could not request a seat: " + error.message : "Seat requested — the driver can accept or decline it.");
        if (!error) { await loadCarpooling(); await loadAll(); }
      });
    });
    li.appendChild(seatsInput);
    li.appendChild(pickupInput);
    li.appendChild(reqBtn);
  };
  const renderOtherList = (ul, list, emptyText) => {
    if (!ul) return;
    ul.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      ul.appendChild(li);
    } else if (tripsError) {
      const li = document.createElement("li");
      li.textContent = "Could not load trips: " + (tripsError.message || "unknown error");
      ul.appendChild(li);
    } else if (list.length === 0) {
      const li = document.createElement("li");
      li.textContent = emptyText;
      ul.appendChild(li);
    } else {
      for (const t of list) {
        const li = document.createElement("li");
        li.textContent = (t.driver_name || "someone") + ": " + tripText(t) + " — " + t.pending_count + " pending, " + t.accepted_count + " accepted";
        requestControls(t, li);
        ul.appendChild(li);
      }
    }
  };
  renderOtherList(document.getElementById("list-matching-trips"), matching, "No trips match yours yet.");
  renderOtherList(document.getElementById("list-trips"), others, "No other trips yet.");
}
async function loadCarpooling(seq) {
  const ul = document.getElementById("list-my-trips");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    for (const id of ["list-my-trips", "list-matching-trips", "list-trips"]) {
      const el = document.getElementById(id);
      if (!el) continue;
      el.replaceChildren();
      const li = document.createElement("li");
      li.textContent = "Sign in and select a group to see carpooling.";
      el.appendChild(li);
    }
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  const { data: tripsData, error: tripsError } = await callBoardProxy({ action: "list-trips", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  lastCarpoolingData = tripsData;
  lastCarpoolingError = tripsError;
  lastCarpoolingRole = myRole;
  lastCarpoolingUserId = user.id;
  renderCarpooling(tripsData, tripsError, myRole, user.id);
}
// --- Borrowing and lending (V3): match requests with items
// people have offered, agree collection and return, and sort
// out competing requests fairly. An item is the owner's own
// declaration — a free-text item label plus what condition
// it is in — standing until removed. Matching is normalised
// exact text only, on the ITEM label ("Drill" == "drill" ==
// "  DRILL  "; "Drill" != "Drill bits" != "Ladder") — never
// on availability, willingness, or anything inferred, and
// never on a taxonomy: the platform has NO item catalogue,
// so the PWA says so plainly. A loan is agreed only when
// the borrower asks (with collection and return dates) and
// the owner accepts — first confirmed wins: accepting one
// request auto-declines the other pending requests for the
// same item whose dates overlap. Privacy is the
// shared-interests / help-matching shape, adapted because
// an owner must know who is asking and when: offered items
// are public declarations — any member sees the item, owner
// name, and condition — but who requested an item is
// visible only to the owner and the requester; every other
// member sees counts only. After the owner accepts, both
// sides see each other's name — that IS the loan. Any active
// member (Observer included) can list items and request one;
// only writers can offer items — the server enforces it,
// and the form is hidden for Observers with a plain line
// saying so. The flag-off line and hidden form follow the
// fair-effort/household lesson. Reads ONLY the shapes the
// server returns: list-borrow-items {my_items,
// available_items} and list-borrow-requests {my_requests,
// requests_for_me}.
function renderBorrowing(itemsData, requestsData, itemsError, requestsError, myRole, myUserId) {
  const FEATURE_OFF_TEXT = "That feature is off for this group — enable it in Settings.";
  const OBSERVER_TEXT = "Only group writers can offer items.";
  const featureOff = !!(loadedFlags && loadedFlags.borrowing === false);
  const isObserver = myRole === "Observer";
  const addForm = document.getElementById("form-add-borrow-item");
  if (addForm) addForm.style.display = (featureOff || isObserver) ? "none" : "";
  const addStatus = document.getElementById("borrow-item-status");
  if (addStatus) {
    if (featureOff) addStatus.textContent = FEATURE_OFF_TEXT;
    else if (isObserver) addStatus.textContent = OBSERVER_TEXT;
    else if (addStatus.textContent === FEATURE_OFF_TEXT || addStatus.textContent === OBSERVER_TEXT) addStatus.textContent = "";
  }
  const myItems = (itemsData && itemsData.my_items) || [];
  const available = (itemsData && itemsData.available_items) || [];
  const myRequests = (requestsData && requestsData.my_requests) || [];
  const requestsForMe = (requestsData && requestsData.requests_for_me) || [];
  const fmtDate = (d) => {
    try { return new Date(d + "T00:00:00Z").toLocaleDateString([], { month: "short", day: "numeric" }); } catch (e) { return d; }
  };
  const datesText = (r) => fmtDate(r.collect_at) + " \u2192 " + fmtDate(r.return_at);
  const itemText = (t) => {
    let text = "\u201c" + t.item + "\u201d";
    if (t.condition) text += " — " + t.condition;
    return text;
  };
  // My items — with the requests on each (the owner sees who
  // asked and when, because the borrower chose this owner),
  // Accept/Decline for pending requests, a Return button for
  // accepted loans, and a Remove button while the item is
  // offered.
  const myUl = document.getElementById("list-my-borrow-items");
  if (myUl) {
    myUl.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      myUl.appendChild(li);
    } else if (itemsError) {
      const li = document.createElement("li");
      li.textContent = "Could not load items: " + (itemsError.message || "unknown error");
      myUl.appendChild(li);
    } else if (myItems.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No items yet — offer one above.";
      myUl.appendChild(li);
    } else {
      for (const t of myItems) {
        const li = document.createElement("li");
        li.textContent = itemText(t) + " — " + t.matching_count + (t.matching_count === 1 ? " matching item" : " matching items") + " — " + t.pending_request_count + (t.pending_request_count === 1 ? " request waiting" : " requests waiting");
        for (const r of requestsForMe.filter((x) => x.item_id === t.id)) {
          const sub = document.createElement("span");
          let rtext = " " + (r.borrower_name || "someone") + " asked to borrow, " + datesText(r) + " — " + r.status;
          if (r.overdue) rtext += " — OVERDUE, was due " + fmtDate(r.return_at);
          sub.textContent = rtext;
          li.appendChild(sub);
          if (r.status === "pending") {
            const acceptBtn = document.createElement("button");
            acceptBtn.type = "button"; acceptBtn.textContent = "Accept request";
            acceptBtn.addEventListener("click", async () => {
              setText("borrow-list-status", "Accepting…");
              await withBusy(acceptBtn, "Accepting…", async () => {
                const { error } = await callBoardProxy({ action: "accept-borrow-request", request_id: r.id });
                setText("borrow-list-status", error ? "Could not accept: " + error.message : "Loan agreed — the borrower can now see your name. Sort out collection between yourselves.");
                if (!error) { await loadBorrowing(); await loadAll(); }
              });
            });
            li.appendChild(acceptBtn);
            const declineBtn = document.createElement("button");
            declineBtn.type = "button"; declineBtn.textContent = "Decline request";
            declineBtn.addEventListener("click", async () => {
              setText("borrow-list-status", "Declining…");
              await withBusy(declineBtn, "Declining…", async () => {
                const { error } = await callBoardProxy({ action: "decline-borrow-request", request_id: r.id });
                setText("borrow-list-status", error ? "Could not decline: " + error.message : "Declined — the borrower can ask again.");
                if (!error) { await loadBorrowing(); await loadAll(); }
              });
            });
            li.appendChild(declineBtn);
          }
          if (r.status === "accepted") {
            const returnBtn = document.createElement("button");
            returnBtn.type = "button"; returnBtn.textContent = "Mark returned";
            returnBtn.addEventListener("click", async () => {
              setText("borrow-list-status", "Marking returned…");
              await withBusy(returnBtn, "Marking…", async () => {
                const { error } = await callBoardProxy({ action: "return-borrow-item", request_id: r.id });
                setText("borrow-list-status", error ? "Could not mark returned: " + error.message : "Marked returned.");
                if (!error) { await loadBorrowing(); await loadAll(); }
              });
            });
            li.appendChild(returnBtn);
          }
        }
        const removeBtn = document.createElement("button");
        removeBtn.type = "button"; removeBtn.textContent = "Remove item";
        removeBtn.addEventListener("click", async () => {
          setText("borrow-list-status", "Removing item…");
          await withBusy(removeBtn, "Removing…", async () => {
            const { error } = await callBoardProxy({ action: "remove-borrow-item", item_id: t.id });
            setText("borrow-list-status", error ? "Could not remove the item: " + error.message : "Item removed — its pending requests were declined, its loans stay returnable.");
            if (!error) { await loadBorrowing(); await loadAll(); }
          });
        });
        li.appendChild(removeBtn);
        myUl.appendChild(li);
      }
    }
  }
  // Items I can borrow — the request controls for each item
  // (collection + return dates + a Request button), or the
  // caller's own live request on it with a Withdraw button,
  // or the accepted loan with a Return button. Who else
  // asked is never shown here — counts only.
  const availUl = document.getElementById("list-borrow-available");
  if (availUl) {
    availUl.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      availUl.appendChild(li);
    } else if (itemsError) {
      const li = document.createElement("li");
      li.textContent = "Could not load items: " + (itemsError.message || "unknown error");
      availUl.appendChild(li);
    } else if (available.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No items to borrow yet.";
      availUl.appendChild(li);
    } else {
      for (const t of available) {
        const li = document.createElement("li");
        li.textContent = (t.owner_name || "someone") + ": " + itemText(t) + " — " + t.pending_request_count + (t.pending_request_count === 1 ? " request waiting" : " requests waiting");
        const mine = myRequests.find((r) => r.item_id === t.id && (r.status === "pending" || r.status === "accepted"));
        if (mine) {
          const sub = document.createElement("span");
          if (mine.status === "pending") sub.textContent = " You asked to borrow, " + datesText(mine) + " — pending.";
          else sub.textContent = " You have it, due " + fmtDate(mine.return_at) + " — accepted." + (mine.overdue ? " OVERDUE." : "");
          li.appendChild(sub);
          if (mine.status === "pending") {
            const wdBtn = document.createElement("button");
            wdBtn.type = "button"; wdBtn.textContent = "Withdraw request";
            wdBtn.addEventListener("click", async () => {
              setText("borrow-list-status", "Withdrawing…");
              await withBusy(wdBtn, "Withdrawing…", async () => {
                const { error } = await callBoardProxy({ action: "withdraw-borrow-request", request_id: mine.id });
                setText("borrow-list-status", error ? "Could not withdraw: " + error.message : "Request withdrawn.");
                if (!error) { await loadBorrowing(); await loadAll(); }
              });
            });
            li.appendChild(wdBtn);
          } else {
            const returnBtn = document.createElement("button");
            returnBtn.type = "button"; returnBtn.textContent = "Mark returned";
            returnBtn.addEventListener("click", async () => {
              setText("borrow-list-status", "Marking returned…");
              await withBusy(returnBtn, "Marking…", async () => {
                const { error } = await callBoardProxy({ action: "return-borrow-item", request_id: mine.id });
                setText("borrow-list-status", error ? "Could not mark returned: " + error.message : "Marked returned.");
                if (!error) { await loadBorrowing(); await loadAll(); }
              });
            });
            li.appendChild(returnBtn);
          }
        } else {
          const collectInput = document.createElement("input");
          collectInput.type = "date";
          const returnInput = document.createElement("input");
          returnInput.type = "date";
          const reqBtn = document.createElement("button");
          reqBtn.type = "button"; reqBtn.textContent = "Request to borrow";
          reqBtn.addEventListener("click", async () => {
            const collectAt = (collectInput.value || "").trim();
            const returnAt = (returnInput.value || "").trim();
            const today = new Date().toISOString().slice(0, 10);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(collectAt) || !/^\d{4}-\d{2}-\d{2}$/.test(returnAt)) { setText("borrow-list-status", "Pick a collection date and a return date."); return; }
            if (collectAt < today) { setText("borrow-list-status", "Collection must be today or later."); return; }
            if (returnAt < collectAt) { setText("borrow-list-status", "Return must be on or after collection."); return; }
            setText("borrow-list-status", "Requesting to borrow…");
            await withBusy(reqBtn, "Requesting…", async () => {
              const { data: result, error } = await callBoardProxy({ action: "request-borrow", item_id: t.id, collect_at: collectAt, return_at: returnAt });
              setText("borrow-list-status", error ? "Could not request: " + error.message : "Borrow requested — the owner can accept or decline it.");
              if (!error) { await loadBorrowing(); await loadAll(); }
            });
          });
          li.appendChild(collectInput);
          li.appendChild(returnInput);
          li.appendChild(reqBtn);
        }
        availUl.appendChild(li);
      }
    }
  }
  // My requests — as borrower: the item, the owner, the
  // agreed dates, the status, and whether the loan is
  // overdue, with a Return button on accepted loans.
  const reqUl = document.getElementById("list-my-borrow-requests");
  if (reqUl) {
    reqUl.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      reqUl.appendChild(li);
    } else if (requestsError) {
      const li = document.createElement("li");
      li.textContent = "Could not load requests: " + (requestsError.message || "unknown error");
      reqUl.appendChild(li);
    } else if (myRequests.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No borrow requests yet.";
      reqUl.appendChild(li);
    } else {
      for (const r of myRequests) {
        const li = document.createElement("li");
        let text = "\u201c" + r.item + "\u201d from " + (r.owner_name || "someone") + " — " + datesText(r) + " — " + r.status;
        if (r.overdue) text += " — OVERDUE, was due " + fmtDate(r.return_at);
        li.textContent = text;
        if (r.status === "accepted") {
          const returnBtn = document.createElement("button");
          returnBtn.type = "button"; returnBtn.textContent = "Mark returned";
          returnBtn.addEventListener("click", async () => {
            setText("borrow-list-status", "Marking returned…");
            await withBusy(returnBtn, "Marking…", async () => {
              const { error } = await callBoardProxy({ action: "return-borrow-item", request_id: r.id });
              setText("borrow-list-status", error ? "Could not mark returned: " + error.message : "Marked returned.");
              if (!error) { await loadBorrowing(); await loadAll(); }
            });
          });
          li.appendChild(returnBtn);
        }
        if (r.status === "pending") {
          const wdBtn = document.createElement("button");
          wdBtn.type = "button"; wdBtn.textContent = "Withdraw request";
          wdBtn.addEventListener("click", async () => {
            setText("borrow-list-status", "Withdrawing…");
            await withBusy(wdBtn, "Withdrawing…", async () => {
              const { error } = await callBoardProxy({ action: "withdraw-borrow-request", request_id: r.id });
              setText("borrow-list-status", error ? "Could not withdraw: " + error.message : "Request withdrawn.");
              if (!error) { await loadBorrowing(); await loadAll(); }
            });
          });
          li.appendChild(wdBtn);
        }
        reqUl.appendChild(li);
      }
    }
  }
}
async function loadBorrowing(seq) {
  const ul = document.getElementById("list-my-borrow-items");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    for (const id of ["list-my-borrow-items", "list-borrow-available", "list-my-borrow-requests"]) {
      const el = document.getElementById(id);
      if (!el) continue;
      el.replaceChildren();
      const li = document.createElement("li");
      li.textContent = "Sign in and select a group to see borrowing.";
      el.appendChild(li);
    }
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  const { data: itemsData, error: itemsError } = await callBoardProxy({ action: "list-borrow-items", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  const { data: requestsData, error: requestsError } = await callBoardProxy({ action: "list-borrow-requests", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  lastBorrowingItemsData = itemsData;
  lastBorrowingRequestsData = requestsData;
  lastBorrowingItemsError = itemsError;
  lastBorrowingRequestsError = requestsError;
  lastBorrowingRole = myRole;
  lastBorrowingUserId = user.id;
  renderBorrowing(itemsData, requestsData, itemsError, requestsError, myRole, user.id);
}
// --- Shared things, booked fairly (V3): coordinate access to
// a shared car, room, piece of equipment, or other limited
// thing alongside people's availability. A thing is a
// registered name (+ notes) standing until removed — one live
// thing per normalised name per group, because the name IS
// the thing's identity ("Family car" == "family car" ==
// "  FAMILY CAR  "; "Family car" != "Family car 2" != "Car").
// A booking is a time window with a purpose, confirmed the
// moment it is created — there is no propose/confirm flow;
// the conflict check IS the gate. First confirmed wins: two
// BOOKED bookings for the same thing may never overlap
// (half-open — back-to-back bookings do not conflict); the
// second overlapping booking is refused; cancelling frees
// the window. A booking is also checked against the BOOKER's
// own availability over the window (the carpooling shape) —
// the server refuses it when the booker is busy. Privacy is
// the swaps shape, not the shared-interests shape: the whole
// calendar is group-visible by design — any member sees who
// booked the thing and when — because the group needs to
// know why the thing is busy; the protection is the conflict
// check, not secrecy. Any active member (Observer included)
// can list things and book one; only writers can register
// things — the server enforces it, and the form is hidden
// for Observers with a plain line saying so. The flag-off
// line and hidden form follow the fair-effort/household
// lesson. Reads ONLY the shapes the server returns:
// list-shared-things {my_things, available_things} and
// list-shared-thing-bookings {my_bookings, thing_bookings}.
function renderSharedThings(thingsData, bookingsData, thingsError, bookingsError, myRole, myUserId) {
  const FEATURE_OFF_TEXT = "That feature is off for this group — enable it in Settings.";
  const OBSERVER_TEXT = "Only group writers can register things.";
  const featureOff = !!(loadedFlags && loadedFlags.shared_things === false);
  const isObserver = myRole === "Observer";
  const addForm = document.getElementById("form-add-shared-thing");
  if (addForm) addForm.style.display = (featureOff || isObserver) ? "none" : "";
  const addStatus = document.getElementById("shared-thing-status");
  if (addStatus) {
    if (featureOff) addStatus.textContent = FEATURE_OFF_TEXT;
    else if (isObserver) addStatus.textContent = OBSERVER_TEXT;
    else if (addStatus.textContent === FEATURE_OFF_TEXT || addStatus.textContent === OBSERVER_TEXT) addStatus.textContent = "";
  }
  const myThings = (thingsData && thingsData.my_things) || [];
  const available = (thingsData && thingsData.available_things) || [];
  const myBookings = (bookingsData && bookingsData.my_bookings) || [];
  const calendar = (bookingsData && bookingsData.thing_bookings) || [];
  const fmtWhen = (d) => {
    try { return new Date(d).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); } catch (e) { return d; }
  };
  const windowText = (r) => fmtWhen(r.start_at) + " \u2192 " + fmtWhen(r.end_at);
  const thingText = (t) => {
    let text = "\u201c" + t.name + "\u201d";
    if (t.notes) text += " — " + t.notes;
    return text;
  };
  const countText = (n) => n + (n === 1 ? " upcoming booking" : " upcoming bookings");
  const isLiveBooking = (r) => r.status === "booked" && new Date(r.end_at) > new Date();
  const cancelBooking = (bookingId, btn) => {
    setText("shared-thing-list-status", "Cancelling booking…");
    return withBusy(btn, "Cancelling…", async () => {
      const { error } = await callBoardProxy({ action: "cancel-shared-thing-booking", booking_id: bookingId });
      setText("shared-thing-list-status", error ? "Could not cancel: " + error.message : "Booking cancelled — the window is free again.");
      if (!error) { await loadSharedThings(); await loadAll(); }
    });
  };
  // My things — with the upcoming booking count and a Remove
  // button while the thing is registered. Removing cancels
  // its future bookings; past bookings stay as history.
  const myUl = document.getElementById("list-my-shared-things");
  if (myUl) {
    myUl.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      myUl.appendChild(li);
    } else if (thingsError) {
      const li = document.createElement("li");
      li.textContent = "Could not load things: " + (thingsError.message || "unknown error");
      myUl.appendChild(li);
    } else if (myThings.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No things yet — register one above.";
      myUl.appendChild(li);
    } else {
      for (const t of myThings) {
        const li = document.createElement("li");
        li.textContent = thingText(t) + " — " + countText(t.upcoming_booking_count);
        const removeBtn = document.createElement("button");
        removeBtn.type = "button"; removeBtn.textContent = "Remove thing";
        removeBtn.addEventListener("click", async () => {
          setText("shared-thing-list-status", "Removing thing…");
          await withBusy(removeBtn, "Removing…", async () => {
            const { data: result, error } = await callBoardProxy({ action: "remove-shared-thing", thing_id: t.id });
            setText("shared-thing-list-status", error ? "Could not remove the thing: " + error.message : "Thing removed — its future bookings were cancelled, its past bookings stay as history.");
            if (!error) { await loadSharedThings(); await loadAll(); }
          });
        });
        li.appendChild(removeBtn);
        myUl.appendChild(li);
      }
    }
  }
  // Things I can book — the book controls for each thing
  // (purpose + start + end + a Book button), or my live
  // booking on it with a Cancel button. Who else booked it
  // is on the calendar below, not here.
  const availUl = document.getElementById("list-shared-things-available");
  if (availUl) {
    availUl.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      availUl.appendChild(li);
    } else if (thingsError) {
      const li = document.createElement("li");
      li.textContent = "Could not load things: " + (thingsError.message || "unknown error");
      availUl.appendChild(li);
    } else if (available.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No things to book yet.";
      availUl.appendChild(li);
    } else {
      for (const t of available) {
        const li = document.createElement("li");
        li.textContent = (t.registrar_name || "someone") + ": " + thingText(t) + " — " + countText(t.upcoming_booking_count);
        const mine = myBookings.find((r) => r.thing_id === t.id && isLiveBooking(r));
        if (mine) {
          const sub = document.createElement("span");
          sub.textContent = " You have it booked, " + windowText(mine) + " — " + mine.purpose + ".";
          li.appendChild(sub);
          const cancelBtn = document.createElement("button");
          cancelBtn.type = "button"; cancelBtn.textContent = "Cancel booking";
          cancelBtn.addEventListener("click", async () => { await cancelBooking(mine.id, cancelBtn); });
          li.appendChild(cancelBtn);
        } else {
          const purposeInput = document.createElement("input");
          purposeInput.type = "text";
          purposeInput.placeholder = "Purpose, e.g. Airport run";
          const startInput = document.createElement("input");
          startInput.type = "datetime-local";
          const endInput = document.createElement("input");
          endInput.type = "datetime-local";
          const bookBtn = document.createElement("button");
          bookBtn.type = "button"; bookBtn.textContent = "Book";
          bookBtn.addEventListener("click", async () => {
            const purpose = (purposeInput.value || "").trim();
            const startAt = (startInput.value || "").trim();
            const endAt = (endInput.value || "").trim();
            if (!purpose) { setText("shared-thing-list-status", "Say what the booking is for."); return; }
            if (purpose.length > 200) { setText("shared-thing-list-status", "The purpose is at most 200 characters."); return; }
            if (!startAt || !endAt) { setText("shared-thing-list-status", "Pick a start and an end time."); return; }
            if (isNaN(Date.parse(startAt)) || isNaN(Date.parse(endAt))) { setText("shared-thing-list-status", "Pick a start and an end time."); return; }
            if (new Date(startAt) <= new Date()) { setText("shared-thing-list-status", "Start must be in the future."); return; }
            if (new Date(endAt) <= new Date(startAt)) { setText("shared-thing-list-status", "End must be after start."); return; }
            setText("shared-thing-list-status", "Booking…");
            await withBusy(bookBtn, "Booking…", async () => {
              const { data: result, error } = await callBoardProxy({ action: "book-shared-thing", thing_id: t.id, purpose, start_at: startAt, end_at: endAt });
              setText("shared-thing-list-status", error ? "Could not book: " + error.message : "Booked — first come, first served, and the calendar below shows it.");
              if (!error) { await loadSharedThings(); await loadAll(); }
            });
          });
          li.appendChild(purposeInput);
          li.appendChild(startInput);
          li.appendChild(endInput);
          li.appendChild(bookBtn);
        }
        availUl.appendChild(li);
      }
    }
  }
  // My bookings — as booker: the thing, the purpose, the
  // window, the status, with a Cancel button on live ones.
  const myUl2 = document.getElementById("list-my-shared-thing-bookings");
  if (myUl2) {
    myUl2.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      myUl2.appendChild(li);
    } else if (bookingsError) {
      const li = document.createElement("li");
      li.textContent = "Could not load bookings: " + (bookingsError.message || "unknown error");
      myUl2.appendChild(li);
    } else if (myBookings.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No bookings yet.";
      myUl2.appendChild(li);
    } else {
      for (const r of myBookings) {
        const li = document.createElement("li");
        li.textContent = "\u201c" + r.thing + "\u201d — " + r.purpose + " — " + windowText(r) + " — " + r.status;
        if (r.status === "booked") {
          const cancelBtn = document.createElement("button");
          cancelBtn.type = "button"; cancelBtn.textContent = "Cancel booking";
          cancelBtn.addEventListener("click", async () => { await cancelBooking(r.id, cancelBtn); });
          li.appendChild(cancelBtn);
        }
        myUl2.appendChild(li);
      }
    }
  }
  // The group calendar — every booking, with the booker name,
  // the purpose, the window, and the status. A booking is
  // group-visible by design: this list IS the calendar. A
  // Cancel button shows on my own live bookings, and on any
  // live booking when I am Owner/Admin.
  const calUl = document.getElementById("list-shared-thing-calendar");
  if (calUl) {
    calUl.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      calUl.appendChild(li);
    } else if (bookingsError) {
      const li = document.createElement("li");
      li.textContent = "Could not load bookings: " + (bookingsError.message || "unknown error");
      calUl.appendChild(li);
    } else if (calendar.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No bookings yet.";
      calUl.appendChild(li);
    } else {
      for (const r of calendar) {
        const li = document.createElement("li");
        li.textContent = (r.booker_name || "someone") + ": \u201c" + r.thing + "\u201d — " + r.purpose + " — " + windowText(r) + " — " + r.status;
        const canCancel = r.status === "booked" && (myBookings.some((x) => x.id === r.id) || myRole === "Owner" || myRole === "Admin");
        if (canCancel) {
          const cancelBtn = document.createElement("button");
          cancelBtn.type = "button"; cancelBtn.textContent = "Cancel booking";
          cancelBtn.addEventListener("click", async () => { await cancelBooking(r.id, cancelBtn); });
          li.appendChild(cancelBtn);
        }
        calUl.appendChild(li);
      }
    }
  }
}
async function loadSharedThings(seq) {
  const ul = document.getElementById("list-my-shared-things");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    for (const id of ["list-my-shared-things", "list-shared-things-available", "list-my-shared-thing-bookings", "list-shared-thing-calendar"]) {
      const el = document.getElementById(id);
      if (!el) continue;
      el.replaceChildren();
      const li = document.createElement("li");
      li.textContent = "Sign in and select a group to see shared things.";
      el.appendChild(li);
    }
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  const { data: thingsData, error: thingsError } = await callBoardProxy({ action: "list-shared-things", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  const { data: bookingsData, error: bookingsError } = await callBoardProxy({ action: "list-shared-thing-bookings", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  lastSharedThingsData = thingsData;
  lastSharedThingBookingsData = bookingsData;
  lastSharedThingsError = thingsError;
  lastSharedThingBookingsError = bookingsError;
  lastSharedThingsRole = myRole;
  lastSharedThingsUserId = user.id;
  renderSharedThings(thingsData, bookingsData, thingsError, bookingsError, myRole, user.id);
}
// --- Group orders (V3): let one person collect an order for
// the group, for a takeaway or a bulk purchase. The creator
// becomes the collector — exactly one collector per order.
// Lifecycle: open (taking items) -> closed (the collector
// approved the complete order — the approve-before-buy gate:
// nothing is ever bought without the collector approving the
// complete order) -> collected (delivered / picked up) ->
// settled (the expense is recorded). Cancel is allowed from
// open or closed only — a collected order cannot be
// un-bought. Close, collect, settle and cancel are the
// collector's, or Owner/Admin for any order. Money is integer
// cents on the server: a person's total is their own lines
// (price x quantity) PLUS an even share of the delivery fee
// (the expenses equal-split rule — a remainder of 1 cent goes
// one cent each to the first orderers in order-of-first-item
// order); totals are computed, never stored. Settlement is
// the expenses settle-up, NOT a second payment system: ONE
// expense — payer = the collector, amount = the order total,
// currency = the order currency, split = by_item, one item
// per orderer. The platform never adds GST or a service
// charge to an order. Privacy is the swaps shape, not the
// shared-interests shape: the whole order is group-visible
// by design — everyone needs to see it to add to it, and
// the collector needs to see every line to approve and buy
// it. Any active member (Observer included) can add items to
// an open order — an item is the orderer's own data — but
// only writers can open an order, so the create form hides
// for Observers with a plain line saying so (the add-item
// forms stay open to everyone). The flag-off line and hidden
// form follow the fair-effort/household lesson. Reads ONLY
// the shapes the server returns: list-group-orders
// {my_orders, orders}, each order with items, totals,
// order_total, unpriced_count, orderer_count, expense_live.
function renderGroupOrders(ordersData, ordersError, myRole, myUserId) {
  const FEATURE_OFF_TEXT = "That feature is off for this group — enable it in Settings.";
  const OBSERVER_TEXT = "Only group writers can open orders.";
  const featureOff = !!(loadedFlags && loadedFlags.group_orders === false);
  const isObserver = myRole === "Observer";
  const createForm = document.getElementById("form-create-group-order");
  if (createForm) createForm.style.display = (featureOff || isObserver) ? "none" : "";
  const createStatus = document.getElementById("group-order-status");
  if (createStatus) {
    if (featureOff) createStatus.textContent = FEATURE_OFF_TEXT;
    else if (isObserver) createStatus.textContent = OBSERVER_TEXT;
    else if (createStatus.textContent === FEATURE_OFF_TEXT || createStatus.textContent === OBSERVER_TEXT) createStatus.textContent = "";
  }
  const orderMoney = (currency, n) => currency + " " + expenseMoney(n);
  const totalsText = (o) => (o.totals || []).map((t) => (t.user_name || "someone") + " owes " + orderMoney(o.currency, t.total)).join(" · ");
  const canManage = (o) => o.collector_id === myUserId || myRole === "Owner" || myRole === "Admin";
  const refresh = async () => { await loadGroupOrders(); await loadAll(); };
  const doAction = async (action, orderId, btn, busyText, doneText, extra) => {
    setText("group-order-list-status", busyText);
    await withBusy(btn, busyText, async () => {
      const body = { action, order_id: orderId };
      if (extra) Object.assign(body, extra);
      const { error } = await callBoardProxy(body);
      setText("group-order-list-status", error ? "Could not do that: " + error.message : doneText);
      if (!error) await refresh();
    });
  };
  // One order card: header, per-person totals, items with
  // remove buttons, the add-item form while open, and the
  // lifecycle buttons for the collector (or Owner/Admin).
  const orderCard = (o) => {
    const li = document.createElement("li");
    const head = document.createElement("div");
    let headText = "\u201c" + o.title + "\u201d — " + o.kind + " — " + o.status + " — total " + orderMoney(o.currency, o.order_total);
    if (o.status === "open" && o.unpriced_count > 0) headText += " — " + o.unpriced_count + (o.unpriced_count === 1 ? " item still needs a price" : " items still need a price");
    if (o.delivery_fee > 0) headText += " (delivery fee " + orderMoney(o.currency, o.delivery_fee) + " split evenly)";
    if (o.note) headText += " — " + o.note;
    head.textContent = headText;
    li.appendChild(head);
    const totals = document.createElement("div");
    totals.textContent = (o.totals && o.totals.length > 0) ? totalsText(o) : "No items yet.";
    li.appendChild(totals);
    if (o.status === "settled") {
      const settled = document.createElement("div");
      settled.textContent = o.expense_live ? "Settled — see the expense in Expenses." : "Settled — the expense was removed, so the shares live outside the platform now.";
      li.appendChild(settled);
    }
    const itemsUl = document.createElement("ul");
    for (const it of (o.items || [])) {
      const itemLi = document.createElement("li");
      let itemText = (it.user_name || "someone") + ": " + it.item + " ×" + it.quantity;
      if (it.price !== null && it.price !== undefined) itemText += " — " + orderMoney(o.currency, it.price) + " each, " + orderMoney(o.currency, it.line_total);
      else itemText += " — price not set yet";
      if (it.preferences) itemText += " (" + it.preferences + ")";
      if (it.substitutes) itemText += " — instead: " + it.substitutes;
      if (it.spending_limit !== null && it.spending_limit !== undefined) itemText += " — at most " + orderMoney(o.currency, it.spending_limit) + " in total";
      itemLi.textContent = itemText;
      if (o.status === "open" && (it.user_id === myUserId || myRole === "Owner" || myRole === "Admin")) {
        const removeBtn = document.createElement("button");
        removeBtn.type = "button"; removeBtn.textContent = "Remove";
        removeBtn.addEventListener("click", async () => {
          setText("group-order-list-status", "Removing item…");
          await withBusy(removeBtn, "Removing…", async () => {
            const { error } = await callBoardProxy({ action: "remove-order-item", item_id: it.id });
            setText("group-order-list-status", error ? "Could not remove the item: " + error.message : "Item removed.");
            if (!error) await refresh();
          });
        });
        itemLi.appendChild(removeBtn);
      }
      itemsUl.appendChild(itemLi);
    }
    li.appendChild(itemsUl);
    // Add-item form — open to everyone (any active member,
    // Observer included): an item is the orderer's own data.
    if (o.status === "open" && !featureOff) {
      const itemInput = document.createElement("input");
      itemInput.type = "text";
      itemInput.placeholder = "What do you want? e.g. Chicken rice";
      const qtyInput = document.createElement("input");
      qtyInput.type = "number"; qtyInput.min = "1"; qtyInput.max = "99"; qtyInput.value = "1";
      const priceInput = document.createElement("input");
      priceInput.type = "number"; priceInput.min = "0"; priceInput.step = "0.01"; priceInput.placeholder = "Price (optional)";
      const prefsInput = document.createElement("input");
      prefsInput.type = "text"; prefsInput.placeholder = "How you want it (optional)";
      const subsInput = document.createElement("input");
      subsInput.type = "text"; subsInput.placeholder = "Acceptable instead (optional)";
      const limitInput = document.createElement("input");
      limitInput.type = "number"; limitInput.min = "0"; limitInput.step = "0.01"; limitInput.placeholder = "Most I will pay in total (optional)";
      const addBtn = document.createElement("button");
      addBtn.type = "button"; addBtn.textContent = "Add to order";
      addBtn.addEventListener("click", async () => {
        const item = (itemInput.value || "").trim();
        const quantity = parseInt(qtyInput.value || "1", 10);
        const priceRaw = (priceInput.value || "").trim();
        const preferences = (prefsInput.value || "").trim();
        const substitutes = (subsInput.value || "").trim();
        const limitRaw = (limitInput.value || "").trim();
        if (!item) { setText("group-order-list-status", "Say what you want."); return; }
        if (item.length > 200) { setText("group-order-list-status", "The item is at most 200 characters."); return; }
        if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) { setText("group-order-list-status", "Quantity must be 1-99."); return; }
        if (priceRaw && (isNaN(Number(priceRaw)) || Number(priceRaw) < 0)) { setText("group-order-list-status", "Price must be 0 or more."); return; }
        if (preferences.length > 200) { setText("group-order-list-status", "Preferences are at most 200 characters."); return; }
        if (substitutes.length > 200) { setText("group-order-list-status", "Substitutes are at most 200 characters."); return; }
        if (limitRaw && (isNaN(Number(limitRaw)) || Number(limitRaw) < 0)) { setText("group-order-list-status", "The spending limit must be 0 or more."); return; }
        setText("group-order-list-status", "Adding…");
        await withBusy(addBtn, "Adding…", async () => {
          const body = { action: "add-order-item", order_id: o.id, item, quantity };
          if (priceRaw) body.price = Number(priceRaw);
          if (preferences) body.preferences = preferences;
          if (substitutes) body.substitutes = substitutes;
          if (limitRaw) body.spending_limit = Number(limitRaw);
          const { error } = await callBoardProxy(body);
          setText("group-order-list-status", error ? "Could not add: " + error.message : "Added to the order.");
          if (!error) await refresh();
        });
      });
      li.appendChild(itemInput);
      li.appendChild(qtyInput);
      li.appendChild(priceInput);
      li.appendChild(prefsInput);
      li.appendChild(subsInput);
      li.appendChild(limitInput);
      li.appendChild(addBtn);
    }
    // Lifecycle buttons — the collector, or Owner/Admin.
    if (canManage(o)) {
      if (o.status === "open") {
        const closeBtn = document.createElement("button");
        closeBtn.type = "button"; closeBtn.textContent = "Close order — approve for purchase";
        closeBtn.addEventListener("click", async () => { await doAction("close-group-order", o.id, closeBtn, "Closing order…", "Order closed — approved for purchase. Nothing is bought until you buy it."); });
        li.appendChild(closeBtn);
      }
      if (o.status === "closed") {
        const collectBtn = document.createElement("button");
        collectBtn.type = "button"; collectBtn.textContent = "Mark collected";
        collectBtn.addEventListener("click", async () => { await doAction("collect-group-order", o.id, collectBtn, "Marking collected…", "Order collected."); });
        li.appendChild(collectBtn);
      }
      if (o.status === "collected") {
        const settleBtn = document.createElement("button");
        settleBtn.type = "button"; settleBtn.textContent = "Settle through expenses";
        settleBtn.addEventListener("click", async () => { await doAction("settle-group-order", o.id, settleBtn, "Settling…", "Settled — one expense recorded, payer is the collector. See the settle-up in Expenses."); });
        li.appendChild(settleBtn);
      }
      if (o.status === "open" || o.status === "closed") {
        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button"; cancelBtn.textContent = "Cancel order";
        cancelBtn.addEventListener("click", async () => { await doAction("cancel-group-order", o.id, cancelBtn, "Cancelling order…", "Order cancelled — its items stay as history."); });
        li.appendChild(cancelBtn);
      }
    }
    return li;
  };
  const myUl = document.getElementById("list-my-group-orders");
  if (myUl) {
    myUl.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      myUl.appendChild(li);
    } else if (ordersError) {
      const li = document.createElement("li");
      li.textContent = "Could not load orders: " + (ordersError.message || "unknown error");
      myUl.appendChild(li);
    } else {
      const mine = (ordersData && ordersData.my_orders) || [];
      if (mine.length === 0) {
        const li = document.createElement("li");
        li.textContent = "You collect no orders yet.";
        myUl.appendChild(li);
      } else {
        for (const o of mine) myUl.appendChild(orderCard(o));
      }
    }
  }
  const allUl = document.getElementById("list-group-orders");
  if (allUl) {
    allUl.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      allUl.appendChild(li);
    } else if (ordersError) {
      const li = document.createElement("li");
      li.textContent = "Could not load orders: " + (ordersError.message || "unknown error");
      allUl.appendChild(li);
    } else {
      const all = (ordersData && ordersData.orders) || [];
      if (all.length === 0) {
        const li = document.createElement("li");
        li.textContent = "No orders yet — open one above.";
        allUl.appendChild(li);
      } else {
        for (const o of all) allUl.appendChild(orderCard(o));
      }
    }
  }
}
async function loadGroupOrders(seq) {
  const ul = document.getElementById("list-my-group-orders");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    for (const id of ["list-my-group-orders", "list-group-orders"]) {
      const el = document.getElementById(id);
      if (!el) continue;
      el.replaceChildren();
      const li = document.createElement("li");
      li.textContent = "Sign in and select a group to see group orders.";
      el.appendChild(li);
    }
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  const { data: ordersData, error: ordersError } = await callBoardProxy({ action: "list-group-orders", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  lastGroupOrdersData = ordersData;
  lastGroupOrdersError = ordersError;
  lastGroupOrdersRole = myRole;
  lastGroupOrdersUserId = user.id;
  renderGroupOrders(ordersData, ordersError, myRole, user.id);
}
// --- Gifts and surprises (V3): organise a gift or
// surprise for someone in the group without them finding
// out. The creator becomes the organiser — exactly one
// organiser per gift. Lifecycle: draft (organiser only)
// -> open (taking contributions) -> collected (bought) ->
// given (revealed to the recipient — that IS the reveal)
// -> settled (the expense is recorded). Cancel is allowed
// from draft or open only — a collected gift cannot be
// un-bought, a given gift cannot be un-given. Open,
// collect, reveal, settle and cancel are the organiser's,
// or Owner/Admin for any gift. Money is integer cents on
// the server: contributions are as pledged; a second
// contribution from the same person updates the first
// (upsert — 201 on create, 200 on update); duplicate ideas
// are a warning, not a refusal (idea_duplicate_count — how
// many OTHER live contributions on the same gift already
// suggested the same idea, normalised exact text).
// Settlement is the expenses settle-up, NOT a second
// payment system: ONE expense — payer = the organiser,
// amount = the total contributed, currency = the gift
// currency, split = by_item, one item per contributor.
// The platform never adds GST or a service charge to a
// gift. Privacy is server-enforced, never UI-only: the
// recipient sees a gift ONLY once it is given or settled;
// a cancelled gift is NEVER shown to its recipient; a
// draft is visible to the organiser and Owner/Admin only.
// This file renders ONLY what list-gifts returns — a gift
// the server hides from the caller never reaches the PWA,
// so the recipient sees nothing: no placeholder, no
// "hidden gift" line, no count. The PWA must never add
// client-side filtering that could leak by its absence.
// The create form is writer-only (Observers never start
// gifts), but the contribute form on an open gift is open
// to everyone who can see the gift — a contribution is
// the contributor's own data, and Observers can
// contribute. The flag-off line and hidden form follow the
// fair-effort/household lesson. Reads ONLY the shapes the
// server returns: list-gifts {my_gifts, gifts, members},
// each gift with contributions, total_contributed,
// contributor_count, expense_live.
function renderGifts(giftsData, giftsError, myRole, myUserId) {
  const FEATURE_OFF_TEXT = "That feature is off for this group — enable it in Settings.";
  const OBSERVER_TEXT = "Only group writers can start gifts.";
  const featureOff = !!(loadedFlags && loadedFlags.gifts === false);
  const isObserver = myRole === "Observer";
  const createForm = document.getElementById("form-create-gift");
  if (createForm) createForm.style.display = (featureOff || isObserver) ? "none" : "";
  const createStatus = document.getElementById("gift-status");
  if (createStatus) {
    if (featureOff) createStatus.textContent = FEATURE_OFF_TEXT;
    else if (isObserver) createStatus.textContent = OBSERVER_TEXT;
    else if (createStatus.textContent === FEATURE_OFF_TEXT || createStatus.textContent === OBSERVER_TEXT) createStatus.textContent = "";
  }
  // Recipient picker — built from the members list
  // list-gifts returns, excluding the caller (the
  // organiser cannot gift themselves). If nobody else
  // is in the group, one disabled line says so — never
  // an empty select.
  const recipientSelect = document.getElementById("gift-recipient");
  if (recipientSelect) {
    const prev = recipientSelect.value;
    const members = (giftsData && giftsData.members) || [];
    const eligible = members.filter((m) => m.id !== myUserId);
    recipientSelect.replaceChildren();
    if (eligible.length === 0) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.disabled = true;
      opt.textContent = "No one else in this group yet";
      recipientSelect.appendChild(opt);
    } else {
      for (const m of eligible) {
        const opt = document.createElement("option");
        opt.value = m.id;
        opt.textContent = m.display_name || "someone";
        recipientSelect.appendChild(opt);
      }
      if (prev && eligible.some((m) => m.id === prev)) recipientSelect.value = prev;
    }
  }
  const giftMoney = (currency, n) => currency + " " + expenseMoney(n);
  const canManage = (g) => g.organiser_id === myUserId || myRole === "Owner" || myRole === "Admin";
  const refresh = async () => { await loadGifts(); await loadAll(); };
  const doAction = async (action, giftId, btn, busyText, doneText) => {
    setText("gift-list-status", busyText);
    await withBusy(btn, busyText, async () => {
      const { error } = await callBoardProxy({ action, gift_id: giftId });
      setText("gift-list-status", error ? "Could not do that: " + error.message : doneText);
      if (!error) await refresh();
    });
  };
  // One gift card: header, contributions with duplicate
  // warnings, the contribute form while open, and the
  // lifecycle buttons for the organiser (or Owner/Admin).
  const giftCard = (g) => {
    const li = document.createElement("li");
    const head = document.createElement("div");
    let headText = "\u201c" + g.title + "\u201d — for " + (g.recipient_name || "someone") + " — " + g.status + " — " + giftMoney(g.currency, g.total_contributed);
    if (g.target !== null && g.target !== undefined) headText += " of " + giftMoney(g.currency, g.target);
    if (g.occasion) headText += " — " + g.occasion;
    headText += " — organised by " + (g.organiser_name || "someone");
    head.textContent = headText;
    li.appendChild(head);
    if (g.status === "settled") {
      const settled = document.createElement("div");
      settled.textContent = g.expense_live ? "Settled — see the expense in Expenses." : "Settled — the expense was removed, so the shares live outside the platform now.";
      li.appendChild(settled);
    }
    const contribsUl = document.createElement("ul");
    for (const c of (g.contributions || [])) {
      const cLi = document.createElement("li");
      let cText = (c.contributor_name || "someone") + ": " + giftMoney(g.currency, c.amount);
      if (c.idea) cText += " — \u201c" + c.idea + "\u201d";
      if (c.idea_duplicate_count > 0) cText += " (same idea as " + c.idea_duplicate_count + (c.idea_duplicate_count === 1 ? " other" : " others") + " — maybe pick something else)";
      cLi.textContent = cText;
      if (g.status === "open" && (c.contributor_id === myUserId || myRole === "Owner" || myRole === "Admin")) {
        const removeBtn = document.createElement("button");
        removeBtn.type = "button"; removeBtn.textContent = "Remove";
        removeBtn.addEventListener("click", async () => {
          setText("gift-list-status", "Removing contribution…");
          await withBusy(removeBtn, "Removing…", async () => {
            const { error } = await callBoardProxy({ action: "remove-contribution", contribution_id: c.id });
            setText("gift-list-status", error ? "Could not remove the contribution: " + error.message : "Contribution removed.");
            if (!error) await refresh();
          });
        });
        cLi.appendChild(removeBtn);
      }
      contribsUl.appendChild(cLi);
    }
    li.appendChild(contribsUl);
    // Contribute form — open to everyone who can see the
    // gift (any active member, Observer included): a
    // contribution is the contributor's own data. The
    // recipient never sees this card at all — the server
    // never returns their gift to them — so there is no
    // "you cannot contribute to your own gift" line here.
    if (g.status === "open" && !featureOff) {
      const amountInput = document.createElement("input");
      amountInput.type = "number"; amountInput.min = "0.01"; amountInput.step = "0.01"; amountInput.placeholder = "Amount e.g. 25.00";
      const ideaInput = document.createElement("input");
      ideaInput.type = "text"; ideaInput.placeholder = "Gift idea (optional) e.g. Bluetooth speaker";
      const addBtn = document.createElement("button");
      addBtn.type = "button"; addBtn.textContent = "Contribute";
      addBtn.addEventListener("click", async () => {
        const amountRaw = (amountInput.value || "").trim();
        const idea = (ideaInput.value || "").trim();
        if (!amountRaw || isNaN(Number(amountRaw)) || Number(amountRaw) <= 0) { setText("gift-list-status", "Pledge a positive amount."); return; }
        if (idea.length > 200) { setText("gift-list-status", "The idea is at most 200 characters."); return; }
        setText("gift-list-status", "Contributing…");
        await withBusy(addBtn, "Contributing…", async () => {
          const body = { action: "contribute-gift", gift_id: g.id, amount: Number(amountRaw) };
          if (idea) body.idea = idea;
          const { data: result, error } = await callBoardProxy(body);
          if (error) { setText("gift-list-status", "Could not contribute: " + error.message); return; }
          if (result && result.contribution && result.contribution.idea_duplicate_count > 0) {
            setText("gift-list-status", "Contributed — note: " + result.contribution.idea_duplicate_count + (result.contribution.idea_duplicate_count === 1 ? " other person" : " other people") + " suggested the same idea.");
          } else {
            setText("gift-list-status", "Contributed.");
          }
          await refresh();
        });
      });
      li.appendChild(amountInput);
      li.appendChild(ideaInput);
      li.appendChild(addBtn);
    }
    // Lifecycle buttons — the organiser, or Owner/Admin.
    if (canManage(g)) {
      if (g.status === "draft") {
        const openBtn = document.createElement("button");
        openBtn.type = "button"; openBtn.textContent = "Open for contributions";
        openBtn.addEventListener("click", async () => { await doAction("open-gift", g.id, openBtn, "Opening gift…", "Gift open — everyone except the recipient can contribute now."); });
        li.appendChild(openBtn);
      }
      if (g.status === "open") {
        const collectBtn = document.createElement("button");
        collectBtn.type = "button"; collectBtn.textContent = "Mark collected — bought";
        collectBtn.addEventListener("click", async () => { await doAction("collect-gift", g.id, collectBtn, "Marking collected…", "Gift collected — bought."); });
        li.appendChild(collectBtn);
      }
      if (g.status === "collected") {
        const revealBtn = document.createElement("button");
        revealBtn.type = "button"; revealBtn.textContent = "Reveal — give the gift";
        revealBtn.addEventListener("click", async () => { await doAction("reveal-gift", g.id, revealBtn, "Revealing gift…", "Gift revealed — the recipient can see it now."); });
        li.appendChild(revealBtn);
      }
      if (g.status === "given") {
        const settleBtn = document.createElement("button");
        settleBtn.type = "button"; settleBtn.textContent = "Settle through expenses";
        settleBtn.addEventListener("click", async () => { await doAction("settle-gift", g.id, settleBtn, "Settling…", "Settled — one expense recorded, payer is the organiser. See the settle-up in Expenses."); });
        li.appendChild(settleBtn);
      }
      if (g.status === "draft" || g.status === "open") {
        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button"; cancelBtn.textContent = "Cancel gift";
        cancelBtn.addEventListener("click", async () => { await doAction("cancel-gift", g.id, cancelBtn, "Cancelling gift…", "Gift cancelled — its contributions stay as history."); });
        li.appendChild(cancelBtn);
      }
    }
    return li;
  };
  const myUl = document.getElementById("list-my-gifts");
  if (myUl) {
    myUl.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      myUl.appendChild(li);
    } else if (giftsError) {
      const li = document.createElement("li");
      li.textContent = "Could not load gifts: " + (giftsError.message || "unknown error");
      myUl.appendChild(li);
    } else {
      const mine = (giftsData && giftsData.my_gifts) || [];
      if (mine.length === 0) {
        const li = document.createElement("li");
        li.textContent = "You organise no gifts yet.";
        myUl.appendChild(li);
      } else {
        for (const g of mine) myUl.appendChild(giftCard(g));
      }
    }
  }
  const allUl = document.getElementById("list-gifts");
  if (allUl) {
    allUl.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      allUl.appendChild(li);
    } else if (giftsError) {
      const li = document.createElement("li");
      li.textContent = "Could not load gifts: " + (giftsError.message || "unknown error");
      allUl.appendChild(li);
    } else {
      const all = (giftsData && giftsData.gifts) || [];
      if (all.length === 0) {
        const li = document.createElement("li");
        li.textContent = "No gifts yet — start one above.";
        allUl.appendChild(li);
      } else {
        for (const g of all) allUl.appendChild(giftCard(g));
      }
    }
  }
}
async function loadGifts(seq) {
  const ul = document.getElementById("list-my-gifts");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    for (const id of ["list-my-gifts", "list-gifts"]) {
      const el = document.getElementById(id);
      if (!el) continue;
      el.replaceChildren();
      const li = document.createElement("li");
      li.textContent = "Sign in and select a group to see gifts.";
      el.appendChild(li);
    }
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  const { data: giftsData, error: giftsError } = await callBoardProxy({ action: "list-gifts", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  lastGiftsData = giftsData;
  lastGiftsError = giftsError;
  lastGiftsRole = myRole;
  lastGiftsUserId = user.id;
  renderGifts(giftsData, giftsError, myRole, user.id);
}
// --- Mutual introductions (V3): one member proposes
// introducing two OTHER members to each other — the
// introduction happens ONLY after BOTH of them agree.
// Sequential consent: person_a is asked first (they see
// person_b's name, the proposer and the note); if
// person_a declines, person_b never learns anything;
// if person_a accepts, person_b is asked; if person_b
// declines, the introduction ends quietly; only when
// both accept does the status become introduced — and
// only then do both sides see each other's name. That
// IS the introduction; contact happens outside the
// platform. A decline ends it quietly: the platform
// never announces it — if person_a declines, person_b
// never saw the proposal at all; if person_b declines,
// person_a sees only that it "didn't go ahead" (status
// declined, no decliner named, no reason). Honest
// limit: with only two parties, the side that accepted
// can infer the other side declined — the platform
// never says so, but it cannot prevent the inference.
// The proposer (or Owner/Admin) can cancel while
// pending. The propose form is writer-only (Observers
// never propose), but the Accept/Decline buttons on a
// pending introduction are open to the side being
// asked whatever their role — accepting is the side's
// own consent, and an Observer can be a side. Privacy
// is server-enforced, never UI-only: the PWA renders
// ONLY what list-introductions returns — an
// introduction person_b must not see yet never reaches
// the PWA, so they see nothing: no placeholder, no
// "hidden introduction" line, no count. The PWA must
// never add client-side filtering that could leak by
// its absence. The two person pickers are built from
// the members list list-introductions returns, excluding
// the caller (the proposer is neither side); the two
// picks must differ. If fewer than two other members
// are in the group, each select carries one disabled
// line saying so — never an empty select. Reads ONLY
// the shapes the server returns: list-introductions
// {my_introductions, introductions, members}, each
// introduction with proposer/person_a/person_b names,
// note, status, accepted_a, accepted_b.
function renderIntroductions(introData, introError, myRole, myUserId) {
  const FEATURE_OFF_TEXT = "That feature is off for this group — enable it in Settings.";
  const OBSERVER_TEXT = "Only group writers can propose introductions.";
  const featureOff = !!(loadedFlags && loadedFlags.introductions === false);
  const isObserver = myRole === "Observer";
  const proposeForm = document.getElementById("form-propose-introduction");
  if (proposeForm) proposeForm.style.display = (featureOff || isObserver) ? "none" : "";
  const proposeStatus = document.getElementById("introduction-status");
  if (proposeStatus) {
    if (featureOff) proposeStatus.textContent = FEATURE_OFF_TEXT;
    else if (isObserver) proposeStatus.textContent = OBSERVER_TEXT;
    else if (proposeStatus.textContent === FEATURE_OFF_TEXT || proposeStatus.textContent === OBSERVER_TEXT) proposeStatus.textContent = "";
  }
  // Person pickers — built from the members list
  // list-introductions returns, excluding the caller
  // (the proposer is neither side). If fewer than two
  // other members are in the group, each select carries
  // one disabled line saying so — never an empty select.
  const members = (introData && introData.members) || [];
  const eligible = members.filter((m) => m.id !== myUserId);
  for (const selectId of ["intro-person-a", "intro-person-b"]) {
    const select = document.getElementById(selectId);
    if (!select) continue;
    const prev = select.value;
    select.replaceChildren();
    if (eligible.length < 2) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.disabled = true;
      opt.textContent = "Not enough people in this group yet";
      select.appendChild(opt);
    } else {
      for (const m of eligible) {
        const opt = document.createElement("option");
        opt.value = m.id;
        opt.textContent = m.display_name || "someone";
        select.appendChild(opt);
      }
      if (prev && eligible.some((m) => m.id === prev)) select.value = prev;
    }
  }
  const canCancel = (it) => it.proposer_id === myUserId || myRole === "Owner" || myRole === "Admin";
  const refresh = async () => { await loadIntroductions(); await loadAll(); };
  const doAction = async (action, introId, btn, busyText, doneText) => {
    setText("introduction-list-status", busyText);
    await withBusy(btn, busyText, async () => {
      const { error } = await callBoardProxy({ action, introduction_id: introId });
      setText("introduction-list-status", error ? "Could not do that: " + error.message : doneText);
      if (!error) await refresh();
    });
  };
  // One introduction card: who proposed whom, the note, the
  // status, and the buttons for the side being asked (or the
  // proposer/Admin, to cancel). The two accepted flags decide
  // who is being asked: person_a while !accepted_a, person_b
  // once accepted_a and !accepted_b.
  const introCard = (it) => {
    const li = document.createElement("li");
    const head = document.createElement("div");
    let headText = (it.proposer_name || "someone") + " proposed introducing " + (it.person_a_name || "someone") + " and " + (it.person_b_name || "someone") + " — " + it.status;
    if (it.note) headText += " — \u201c" + it.note + "\u201d";
    head.textContent = headText;
    li.appendChild(head);
    if (it.status === "introduced") {
      const done = document.createElement("div");
      done.textContent = "Introduced — you can contact each other outside the platform.";
      li.appendChild(done);
    }
    if (it.status === "declined") {
      const gone = document.createElement("div");
      gone.textContent = "Didn't go ahead.";
      li.appendChild(gone);
    }
    if (it.status === "cancelled") {
      const gone = document.createElement("div");
      gone.textContent = "Cancelled.";
      li.appendChild(gone);
    }
    if (it.status === "pending" && !featureOff) {
      const askedA = it.person_a_id === myUserId && !it.accepted_a;
      const askedB = it.person_b_id === myUserId && it.accepted_a && !it.accepted_b;
      if (askedA || askedB) {
        const who = askedA ? it.person_b_name : it.person_a_name;
        const ask = document.createElement("div");
        ask.textContent = "You are being asked: would you like to meet " + (who || "them") + "?";
        li.appendChild(ask);
        const acceptBtn = document.createElement("button");
        acceptBtn.type = "button"; acceptBtn.textContent = "Accept";
        acceptBtn.addEventListener("click", async () => { await doAction("accept-introduction", it.id, acceptBtn, "Accepting…", "Accepted."); });
        li.appendChild(acceptBtn);
        const declineBtn = document.createElement("button");
        declineBtn.type = "button"; declineBtn.textContent = "Decline";
        declineBtn.addEventListener("click", async () => { await doAction("decline-introduction", it.id, declineBtn, "Declining…", "Declined — quietly, no reason given."); });
        li.appendChild(declineBtn);
      }
      if (canCancel(it)) {
        const cancelBtn = document.createElement("button");
        cancelBtn.type = "button"; cancelBtn.textContent = "Cancel introduction";
        cancelBtn.addEventListener("click", async () => { await doAction("cancel-introduction", it.id, cancelBtn, "Cancelling…", "Introduction cancelled."); });
        li.appendChild(cancelBtn);
      }
    }
    return li;
  };
  const myUl = document.getElementById("list-my-introductions");
  if (myUl) {
    myUl.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      myUl.appendChild(li);
    } else if (introError) {
      const li = document.createElement("li");
      li.textContent = "Could not load introductions: " + (introError.message || "unknown error");
      myUl.appendChild(li);
    } else {
      const mine = (introData && introData.my_introductions) || [];
      if (mine.length === 0) {
        const li = document.createElement("li");
        li.textContent = "You proposed no introductions yet.";
        myUl.appendChild(li);
      } else {
        for (const it of mine) myUl.appendChild(introCard(it));
      }
    }
  }
  const allUl = document.getElementById("list-introductions");
  if (allUl) {
    allUl.replaceChildren();
    if (featureOff) {
      const li = document.createElement("li");
      li.textContent = FEATURE_OFF_TEXT;
      allUl.appendChild(li);
    } else if (introError) {
      const li = document.createElement("li");
      li.textContent = "Could not load introductions: " + (introError.message || "unknown error");
      allUl.appendChild(li);
    } else {
      const all = (introData && introData.introductions) || [];
      if (all.length === 0) {
        const li = document.createElement("li");
        li.textContent = "No introductions yet — propose one above.";
        allUl.appendChild(li);
      } else {
        for (const it of all) allUl.appendChild(introCard(it));
      }
    }
  }
}
async function loadIntroductions(seq) {
  const ul = document.getElementById("list-my-introductions");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    for (const id of ["list-my-introductions", "list-introductions"]) {
      const el = document.getElementById(id);
      if (!el) continue;
      el.replaceChildren();
      const li = document.createElement("li");
      li.textContent = "Sign in and select a group to see introductions.";
      el.appendChild(li);
    }
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  const { data: introData, error: introError } = await callBoardProxy({ action: "list-introductions", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  lastIntroductionsData = introData;
  lastIntroductionsError = introError;
  lastIntroductionsRole = myRole;
  lastIntroductionsUserId = user.id;
  renderIntroductions(introData, introError, myRole, user.id);
}
// --- My availability (Free/busy answers go stale, §11 V2): my own
// free/busy rows for the selected group, most recently answered
// first, each with its age. When the group's free_busy_stale flag is
// on, a row older than 7 days is stale — it no longer counts for or
// against any plan — and shows a Re-confirm button that re-submits
// the same window/status as a fresh answer (a new row; rows are
// insert-only). The section renders unconditionally: my-availability
// is NOT flag-gated (own rows only), so no client-side flag check.
// Focus pass: keep the last my-availability payload so the home
// "needs you" list can read it without a new network call.
let lastMyAvailabilityData = null, lastMyAvailabilityError = null;
async function loadMyAvailability(seq) {
  const ul = document.getElementById("list-my-availability");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    ul.replaceChildren();
    const li = document.createElement("li");
    li.textContent = "Sign in and select a group to see your availability.";
    ul.appendChild(li);
    return;
  }
  const { data, error } = await callBoardProxy({ action: "my-availability", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  lastMyAvailabilityData = data; lastMyAvailabilityError = error;
  renderMyAvailability(data, error);
}
function renderMyAvailability(data, error) {
  const ul = document.getElementById("list-my-availability");
  if (!ul) return;
  ul.replaceChildren();
  if (error) {
    const li = document.createElement("li");
    li.textContent = "Could not load your availability: " + error.message;
    ul.appendChild(li);
    return;
  }
  const rows = (data && data.availability) || [];
  const staleEnforced = data && data.stale_enforced === true;
  if (rows.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No availability answers yet.";
    ul.appendChild(li);
    return;
  }
  for (const r of rows) {
    const li = document.createElement("li");
    const daysAgo = r.updated_at ? Math.floor((Date.now() - new Date(r.updated_at).getTime()) / 86400000) : null;
    const answered = daysAgo === null ? "unknown" : daysAgo <= 0 ? "today" : daysAgo === 1 ? "1 day ago" : daysAgo + " days ago";
    let text = formatWhen(r.start_at) + " \u2013 " + formatWhen(r.end_at) + " \u00b7 " + r.status + " \u00b7 answered " + answered;
    li.textContent = text;
    if (staleEnforced && r.fresh === false) {
      // Honest state label: a stale answer says how old it is, in
      // muted mono — the Re-confirm button beside it is the action.
      const staleLabel = document.createElement("span");
      staleLabel.className = "state-label";
      staleLabel.textContent = "stale — " + (daysAgo === null ? "answer too old" : daysAgo + (daysAgo === 1 ? " day" : " days") + " old");
      li.appendChild(document.createTextNode(" "));
      li.appendChild(staleLabel);
    }
    if (staleEnforced && r.fresh === false) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = "Re-confirm";
      btn.addEventListener("click", async () => {
        const { error: reErr } = await callBoardProxy({ action: "availability", group_id: selectedGroupId, start_at: r.start_at, end_at: r.end_at, status: r.status });
        if (reErr) {
          setText("my-availability-status", "Could not re-confirm: " + reErr.message);
          return;
        }
        setText("my-availability-status", "Availability re-confirmed (" + r.status + ").");
        await loadMyAvailability();
        await loadAll();
      });
      li.appendChild(document.createTextNode(" "));
      li.appendChild(btn);
    }
    ul.appendChild(li);
  }
}
function resetHoldForm() {
  const form = document.getElementById("form-place-hold");
  if (form) form.reset();
  holdFormDirty = false;
  holdFormMembersKey = "";
}

// Memories/albums (V2): a shared photo album per group/event —
// "the JB trip", "Clementi dinner". Each album shows its title,
// note, event date, creator, and — for writers — an Edit button and
// an Archive button (creator / Owner / Admin only). Each photo shows
// a thumbnail, its title, taken date, caption, creator, visibility
// ("Private" when only its uploader + Owner/Admin can see it), and
// a Download link when the photo allows it. Photos arrive by
// taken_on asc, no date last, then created_at asc, so an album reads
// in event order. The create-album form is static HTML outside the
// rendered list (like the reminder form), so a realtime refresh
// cannot wipe a half-filled album form. The per-album add-photo row
// IS rendered inside the list (like the add-stop row), so it uses
// the dirtyStops pattern exactly: a dirtyPhotos map snapshots
// unsaved input on input/change, re-applies it after a rebuild, and
// restores an in-progress photo edit — a refresh must never wipe
// what the user is typing into a photo row (the Trip itineraries
// form-clobber fix, 7 Nov 2026).
let editingAlbumId = null;
let editingPhotoId = null;
let editingPhotoForm = null;
let dirtyPhotos = {};
function snapshotPhotoRow(form) {
  const id = form && form.dataset ? form.dataset.albumId : null;
  if (!id) return;
  const titleInput = form.querySelector(".photo-title");
  const urlInput = form.querySelector(".photo-url");
  const captionInput = form.querySelector(".photo-caption");
  const takenInput = form.querySelector(".photo-taken-on");
  const visibilitySel = form.querySelector(".photo-visibility");
  const downloadCheck = form.querySelector(".photo-allow-download");
  if (!titleInput || !urlInput || !captionInput || !takenInput || !visibilitySel || !downloadCheck) return;
  dirtyPhotos[id] = {
    title: titleInput.value, photo_url: urlInput.value,
    caption: captionInput.value, taken_on: takenInput.value,
    visibility: visibilitySel.value, allow_download: downloadCheck.checked,
    editingPhotoId: editingPhotoForm === form ? editingPhotoId : null,
  };
}
function applyDirtyPhotoRow(form, albumId) {
  const d = dirtyPhotos[albumId];
  if (!d) return;
  const titleInput = form.querySelector(".photo-title");
  const urlInput = form.querySelector(".photo-url");
  const captionInput = form.querySelector(".photo-caption");
  const takenInput = form.querySelector(".photo-taken-on");
  const visibilitySel = form.querySelector(".photo-visibility");
  const downloadCheck = form.querySelector(".photo-allow-download");
  if (!titleInput || !urlInput || !captionInput || !takenInput || !visibilitySel || !downloadCheck) return;
  titleInput.value = d.title || "";
  urlInput.value = d.photo_url || "";
  captionInput.value = d.caption || "";
  takenInput.value = d.taken_on || "";
  visibilitySel.value = d.visibility || "group";
  downloadCheck.checked = d.allow_download !== false;
  if (d.editingPhotoId) {
    editingPhotoId = d.editingPhotoId;
    editingPhotoForm = form;
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.textContent = "Save photo";
    const cancelBtn = form.querySelector(".photo-cancel-edit");
    if (cancelBtn) cancelBtn.hidden = false;
  }
}
function resetPhotoRow(form) {
  if (!form) return;
  form.reset();
  if (form.dataset) delete dirtyPhotos[form.dataset.albumId];
  const submitBtn = form.querySelector('button[type="submit"]');
  if (submitBtn) submitBtn.textContent = "Add photo";
  const cancelBtn = form.querySelector(".photo-cancel-edit");
  if (cancelBtn) cancelBtn.hidden = true;
  if (editingPhotoForm === form) { editingPhotoId = null; editingPhotoForm = null; }
}
function startPhotoEdit(form, photo) {
  if (!form) return;
  if (editingPhotoForm && editingPhotoForm !== form) resetPhotoRow(editingPhotoForm);
  const titleInput = form.querySelector(".photo-title");
  const urlInput = form.querySelector(".photo-url");
  const captionInput = form.querySelector(".photo-caption");
  const takenInput = form.querySelector(".photo-taken-on");
  const visibilitySel = form.querySelector(".photo-visibility");
  const downloadCheck = form.querySelector(".photo-allow-download");
  if (!titleInput || !urlInput || !captionInput || !takenInput || !visibilitySel || !downloadCheck) return;
  titleInput.value = photo.title || "";
  urlInput.value = photo.photo_url || "";
  captionInput.value = photo.caption || "";
  takenInput.value = photo.taken_on || "";
  visibilitySel.value = photo.visibility || "group";
  downloadCheck.checked = photo.allow_download !== false;
  editingPhotoId = photo.id;
  editingPhotoForm = form;
  const submitBtn = form.querySelector('button[type="submit"]');
  if (submitBtn) submitBtn.textContent = "Save photo";
  const cancelBtn = form.querySelector(".photo-cancel-edit");
  if (cancelBtn) cancelBtn.hidden = false;
  setText("albums-status", "Editing " + photo.title + " — save or cancel below.");
  // Record the loaded edit at once: the values came from the server,
  // not from typing, so no input event will snapshot them — without
  // this a refresh before the first keystroke would still lose the
  // edit (the Trip itineraries form-clobber fix).
  snapshotPhotoRow(form);
}
function renderMemories(memoriesData, memoriesError, myRole, myUserId) {
  const ul = document.getElementById("list-albums");
  if (!ul) return;
  ul.replaceChildren();
  if (memoriesError) {
    const li = document.createElement("li");
    li.textContent = "Could not load memories: " + (memoriesError.message || "unknown error");
    ul.appendChild(li);
    return;
  }
  const albums = (memoriesData && memoriesData.albums) || [];
  // Prune drafts for albums no longer in the list (archived or
  // removed elsewhere); a draft for a gone album is dead, and the
  // active edit dies with it so a later submit can never edit a
  // photo that no longer exists. Not pruned on a load error above —
  // a transient failure must not wipe a draft.
  for (const id of Object.keys(dirtyPhotos)) {
    if (!albums.some((x) => x.id === id)) {
      if (dirtyPhotos[id].editingPhotoId !== null && dirtyPhotos[id].editingPhotoId === editingPhotoId) { editingPhotoId = null; editingPhotoForm = null; }
      delete dirtyPhotos[id];
    }
  }
  if (albums.length === 0) {
    const li = document.createElement("li");
    li.textContent = "No photo albums in this group yet.";
    ul.appendChild(li);
    return;
  }
  const canWrite = myRole === "Owner" || myRole === "Admin" || myRole === "Member";
  for (const album of albums) {
    const li = document.createElement("li");
    let text = album.title;
    if (album.event_date) text += " — " + album.event_date;
    if (album.note) text += " — " + album.note;
    text += " — by " + (album.created_by_name || album.created_by);
    li.textContent = text;
    if (canWrite) {
      const editBtn = document.createElement("button");
      editBtn.type = "button"; editBtn.textContent = "Edit";
      editBtn.addEventListener("click", () => { startAlbumEdit(album); });
      li.appendChild(editBtn);
      const canArchive = album.created_by === myUserId || myRole === "Owner" || myRole === "Admin";
      if (canArchive) {
        const archiveBtn = document.createElement("button");
        archiveBtn.type = "button"; archiveBtn.textContent = "Archive album";
        archiveBtn.addEventListener("click", async () => {
          setText("albums-status", "Archiving album…");
          await withBusy(archiveBtn, "Archiving…", async () => {
            const { error } = await callBoardProxy({ action: "archive-album", album_id: album.id });
            setText("albums-status", error ? "Could not archive album: " + error.message : "Archived " + album.title + ".");
            if (!error) { await loadMemories(); await loadAll(); }
          });
        });
        li.appendChild(archiveBtn);
      }
    }
    const photosUl = document.createElement("ul");
    const photos = album.photos || [];
    if (photos.length === 0) {
      const emptyLi = document.createElement("li");
      emptyLi.textContent = "No photos yet.";
      photosUl.appendChild(emptyLi);
    }
    for (const photo of photos) {
      const photoLi = document.createElement("li");
      const img = document.createElement("img");
      img.src = photo.photo_url;
      img.alt = photo.title || "Photo";
      img.style.maxWidth = "320px";
      img.style.display = "block";
      photoLi.appendChild(img);
      let photoText = photo.title;
      if (photo.taken_on) photoText += " — " + photo.taken_on;
      if (photo.caption) photoText += " — " + photo.caption;
      if (photo.visibility === "private") photoText += " — Private";
      photoText += " — by " + (photo.created_by_name || photo.created_by);
      const span = document.createElement("span");
      span.textContent = photoText;
      photoLi.appendChild(span);
      if (photo.allow_download) {
        const dl = document.createElement("a");
        dl.href = photo.photo_url;
        dl.textContent = "Download";
        dl.setAttribute("download", "");
        photoLi.appendChild(dl);
      }
      if (canWrite) {
        const photoEditBtn = document.createElement("button");
        photoEditBtn.type = "button"; photoEditBtn.textContent = "Edit";
        photoEditBtn.addEventListener("click", () => {
          const form = li.querySelector(".form-add-photo");
          startPhotoEdit(form, photo);
        });
        photoLi.appendChild(photoEditBtn);
        const photoRemoveBtn = document.createElement("button");
        photoRemoveBtn.type = "button"; photoRemoveBtn.textContent = "Remove";
        photoRemoveBtn.addEventListener("click", async () => {
          setText("albums-status", "Removing photo…");
          await withBusy(photoRemoveBtn, "Removing…", async () => {
            const { error } = await callBoardProxy({ action: "remove-photo", photo_id: photo.id });
            setText("albums-status", error ? "Could not remove photo: " + error.message : "Removed " + photo.title + ".");
            // Re-render this section first, in one round trip: the
            // full loadAll() below is a long sequential chain, so
            // waiting for it left the list showing the old state
            // seconds after the status message changed (Tasks
            // click-through, 7 Nov 2026). Every mutation handler
            // in this section does the same.
            if (!error) { await loadMemories(); await loadAll(); }
          });
        });
        photoLi.appendChild(photoRemoveBtn);
      }
      photosUl.appendChild(photoLi);
    }
    li.appendChild(photosUl);
    if (canWrite) {
      const form = document.createElement("form");
      form.className = "form-add-photo";
      form.dataset.albumId = album.id;
      // Record unsaved input as it is typed, so a realtime refresh
      // rebuilding this row cannot wipe it (see dirtyPhotos above).
      // Input events bubble from the child inputs to the form in a
      // real browser; change covers date inputs, selects, and
      // checkboxes too.
      form.addEventListener("input", () => snapshotPhotoRow(form));
      form.addEventListener("change", () => snapshotPhotoRow(form));
      const titleInput = document.createElement("input");
      titleInput.type = "text"; titleInput.className = "photo-title"; titleInput.placeholder = "Photo, e.g. Canele at Notre";
      const urlInput = document.createElement("input");
      urlInput.type = "text"; urlInput.className = "photo-url"; urlInput.placeholder = "Photo link, e.g. https://…";
      const captionInput = document.createElement("input");
      captionInput.type = "text"; captionInput.className = "photo-caption"; captionInput.placeholder = "Caption";
      const takenInput = document.createElement("input");
      takenInput.type = "date"; takenInput.className = "photo-taken-on";
      const visibilitySel = document.createElement("select");
      visibilitySel.className = "photo-visibility";
      const groupOpt = document.createElement("option");
      groupOpt.value = "group"; groupOpt.textContent = "Group";
      const privateOpt = document.createElement("option");
      privateOpt.value = "private"; privateOpt.textContent = "Private";
      visibilitySel.appendChild(groupOpt);
      visibilitySel.appendChild(privateOpt);
      const downloadLabel = document.createElement("label");
      const downloadCheck = document.createElement("input");
      downloadCheck.type = "checkbox"; downloadCheck.className = "photo-allow-download"; downloadCheck.checked = true; downloadCheck.defaultChecked = true;
      downloadLabel.appendChild(downloadCheck);
      downloadLabel.appendChild(document.createTextNode("Allow download"));
      const submitBtn = document.createElement("button");
      submitBtn.type = "submit"; submitBtn.textContent = "Add photo";
      const cancelBtn = document.createElement("button");
      cancelBtn.type = "button"; cancelBtn.className = "photo-cancel-edit"; cancelBtn.textContent = "Cancel"; cancelBtn.hidden = true;
      cancelBtn.addEventListener("click", () => {
        resetPhotoRow(form);
        setText("albums-status", "Photo edit cancelled.");
      });
      form.appendChild(titleInput);
      form.appendChild(urlInput);
      form.appendChild(captionInput);
      form.appendChild(takenInput);
      form.appendChild(visibilitySel);
      form.appendChild(downloadLabel);
      form.appendChild(submitBtn);
      form.appendChild(cancelBtn);
      // Re-apply an unsaved draft: a refresh between typing and Save
      // must not silently drop what the user typed.
      applyDirtyPhotoRow(form, album.id);
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const title = titleInput.value.trim();
        if (!title) { setText("albums-status", "A photo needs a title."); return; }
        if (title.length > 200) { setText("albums-status", "A photo title is 1 to 200 characters."); return; }
        const photoUrl = urlInput.value.trim();
        if (!photoUrl) { setText("albums-status", "A photo needs a link."); return; }
        const isEdit = editingPhotoForm === form && editingPhotoId !== null;
        setText("albums-status", isEdit ? "Saving photo…" : "Adding photo…");
        await withBusy(submitBtn, "Saving…", async () => {
          const body = isEdit
            ? { action: "edit-photo", photo_id: editingPhotoId, title, photo_url: photoUrl, caption: captionInput.value.trim() || null, taken_on: takenInput.value || null, visibility: visibilitySel.value, allow_download: downloadCheck.checked }
            : { action: "add-photo", album_id: album.id, title, photo_url: photoUrl, caption: captionInput.value.trim() || undefined, taken_on: takenInput.value || undefined, visibility: visibilitySel.value, allow_download: downloadCheck.checked };
          const { error } = await callBoardProxy(body);
          setText("albums-status", error ? "Could not save photo: " + error.message : (isEdit ? "Photo saved." : "Added " + title + "."));
          if (!error) {
            resetPhotoRow(form);
            await loadMemories();
            await loadAll();
          }
        });
      });
      li.appendChild(form);
    }
    ul.appendChild(li);
  }
}
async function loadMemories(seq) {
  const ul = document.getElementById("list-albums");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    ul.replaceChildren();
    const li = document.createElement("li");
    li.textContent = "Sign in and select a group to see photo albums.";
    ul.appendChild(li);
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  const { data, error } = await callBoardProxy({ action: "list-albums", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  renderMemories(data, error, myRole, user.id);
}
function resetAlbumForm() {
  const form = document.getElementById("form-create-album");
  if (form) form.reset();
  const submitBtn = document.getElementById("album-submit");
  if (submitBtn) submitBtn.textContent = "Create album";
  const cancelBtn = document.getElementById("album-cancel-edit");
  if (cancelBtn) cancelBtn.hidden = true;
  editingAlbumId = null;
}

// Webhooks & API (V2): send this group's proposal and poll events
// to an outside URL (webhooks, HMAC-signed), and let an outside
// tool or AI agent act on the group through the MCP function with
// an API token. Only the Owner or an Admin can manage endpoints
// and tokens; any active member can read the endpoints and the
// delivery list, and any writer can send pending deliveries.
// The create-webhook form is static HTML outside the rendered
// list (like the album form), so a realtime refresh cannot wipe a
// half-filled webhook form. The secret and the raw token are shown
// ONCE, in the status line, at create/rotate time — the server
// never returns them again, and no read ever shows them.
const WEBHOOK_EVENTS = ["proposal.created", "proposal.confirmed", "proposal.rejected", "poll.created", "poll.closed"];
let editingWebhookId = null;
function webhookEventCheckboxId(event) {
  return "webhook-event-" + event.replace(".", "-");
}
function webhookEventsFromForm() {
  const events = [];
  for (const event of WEBHOOK_EVENTS) {
    const box = document.getElementById(webhookEventCheckboxId(event));
    if (box && box.checked) events.push(event);
  }
  return events;
}
function setWebhookEventsOnForm(events) {
  const wanted = new Set(events || []);
  for (const event of WEBHOOK_EVENTS) {
    const box = document.getElementById(webhookEventCheckboxId(event));
    if (box) box.checked = wanted.has(event);
  }
}
function resetWebhookForm() {
  const form = document.getElementById("form-create-webhook");
  if (form) form.reset();
  // form.reset() restores the checked defaults in a real browser,
  // but the state is set explicitly too: a stub DOM (and a future
  // edit load) must never leave a half-set checkbox behind.
  setWebhookEventsOnForm(WEBHOOK_EVENTS);
  const activeBox = document.getElementById("webhook-active");
  if (activeBox) activeBox.checked = true;
  const submitBtn = document.getElementById("webhook-submit");
  if (submitBtn) submitBtn.textContent = "Add webhook";
  const cancelBtn = document.getElementById("webhook-cancel-edit");
  if (cancelBtn) cancelBtn.hidden = true;
  editingWebhookId = null;
}
function startWebhookEdit(endpoint) {
  const urlInput = document.getElementById("webhook-url");
  if (!urlInput) return;
  urlInput.value = endpoint.url || "";
  setWebhookEventsOnForm(endpoint.events || []);
  const activeBox = document.getElementById("webhook-active");
  if (activeBox) activeBox.checked = endpoint.active !== false;
  editingWebhookId = endpoint.id;
  const submitBtn = document.getElementById("webhook-submit");
  if (submitBtn) submitBtn.textContent = "Save changes";
  const cancelBtn = document.getElementById("webhook-cancel-edit");
  if (cancelBtn) cancelBtn.hidden = false;
  setText("create-webhook-status", "Editing " + endpoint.url + " — save or cancel below.");
}
function renderWebhooks(webhooksData, deliveriesData, tokensData, webhooksError, deliveriesError, tokensError, myRole, myUserId) {
  const ul = document.getElementById("list-webhooks");
  if (!ul) return;
  ul.replaceChildren();
  const canManage = myRole === "Owner" || myRole === "Admin";
  const canDispatch = myRole === "Owner" || myRole === "Admin" || myRole === "Member";
  const dispatchBtn = document.getElementById("webhook-dispatch");
  if (dispatchBtn) dispatchBtn.disabled = !canDispatch;
  if (webhooksError) {
    const li = document.createElement("li");
    li.textContent = "Could not load webhooks: " + (webhooksError.message || "unknown error");
    ul.appendChild(li);
  } else {
    const endpoints = (webhooksData && webhooksData.endpoints) || [];
    if (endpoints.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No webhooks in this group yet.";
      ul.appendChild(li);
    }
    for (const endpoint of endpoints) {
      const li = document.createElement("li");
      let text = endpoint.url + " — " + (endpoint.events || []).join(", ");
      text += endpoint.active ? " — active" : " — paused";
      text += " — by " + (endpoint.created_by_name || endpoint.created_by);
      li.textContent = text;
      if (canManage) {
        const editBtn = document.createElement("button");
        editBtn.type = "button"; editBtn.textContent = "Edit";
        editBtn.addEventListener("click", () => { startWebhookEdit(endpoint); });
        li.appendChild(editBtn);
        const testBtn = document.createElement("button");
        testBtn.type = "button"; testBtn.textContent = "Test";
        testBtn.addEventListener("click", async () => {
          setText("webhooks-status", "Sending a test event…");
          await withBusy(testBtn, "Sending…", async () => {
            const { data: result, error } = await callBoardProxy({ action: "test-webhook", webhook_id: endpoint.id });
            setText("webhooks-status", error
              ? "Could not send a test event: " + error.message
              : (result && result.delivered
                ? "Test sent — the endpoint returned " + result.status + "."
                : "Test failed — the endpoint returned " + (result ? result.status : "no response") + "."));
            if (!error) { await loadWebhooks(); await loadAll(); }
          });
        });
        li.appendChild(testBtn);
        const rotateBtn = document.createElement("button");
        rotateBtn.type = "button"; rotateBtn.textContent = "Rotate secret";
        rotateBtn.addEventListener("click", async () => {
          setText("webhooks-status", "Rotating the secret…");
          await withBusy(rotateBtn, "Rotating…", async () => {
            const { data: result, error } = await callBoardProxy({ action: "rotate-webhook-secret", webhook_id: endpoint.id });
            setText("webhooks-status", error
              ? "Could not rotate the secret: " + error.message
              : "Secret rotated — copy it now, it is shown only once: " + (result ? result.secret : ""));
            if (!error) { await loadWebhooks(); await loadAll(); }
          });
        });
        li.appendChild(rotateBtn);
        const removeBtn = document.createElement("button");
        removeBtn.type = "button"; removeBtn.textContent = "Remove";
        removeBtn.addEventListener("click", async () => {
          setText("webhooks-status", "Removing webhook…");
          await withBusy(removeBtn, "Removing…", async () => {
            const { error } = await callBoardProxy({ action: "remove-webhook", webhook_id: endpoint.id });
            setText("webhooks-status", error ? "Could not remove webhook: " + error.message : "Removed " + endpoint.url + ".");
            // Re-render this section first, in one round trip: the
            // full loadAll() below is a long sequential chain, so
            // waiting for it left the list showing the old state
            // seconds after the status message changed (Tasks
            // click-through, 7 Nov 2026). Every mutation handler
            // in this section does the same.
            if (!error) { await loadWebhooks(); await loadAll(); }
          });
        });
        li.appendChild(removeBtn);
      }
      ul.appendChild(li);
    }
  }
  const deliveriesUl = document.getElementById("list-webhook-deliveries");
  if (deliveriesUl) {
    deliveriesUl.replaceChildren();
    if (deliveriesError) {
      const li = document.createElement("li");
      li.textContent = "Could not load deliveries: " + (deliveriesError.message || "unknown error");
      deliveriesUl.appendChild(li);
    } else {
      const deliveries = (deliveriesData && deliveriesData.deliveries) || [];
      if (deliveries.length === 0) {
        const li = document.createElement("li");
        li.textContent = "No deliveries yet.";
        deliveriesUl.appendChild(li);
      }
      for (const d of deliveries) {
        const li = document.createElement("li");
        let text = d.event + " — " + d.status + " — " + d.attempts + " attempt" + (d.attempts === 1 ? "" : "s");
        if (d.last_status !== null && d.last_status !== undefined) text += " — HTTP " + d.last_status;
        if (d.sent_at) text += " — sent " + d.sent_at;
        if (d.last_error) text += " — " + d.last_error;
        li.textContent = text;
        deliveriesUl.appendChild(li);
      }
    }
  }
  const tokensUl = document.getElementById("list-api-tokens");
  if (tokensUl) {
    tokensUl.replaceChildren();
    if (tokensError) {
      const li = document.createElement("li");
      // list-api-tokens is Owner/Admin only: a Member or Observer
      // seeing it refused is expected, not a load failure — say so
      // plainly instead of showing a raw error.
      li.textContent = (tokensError.code === "forbidden")
        ? "Only the Owner or an Admin can see API tokens."
        : "Could not load API tokens: " + (tokensError.message || "unknown error");
      tokensUl.appendChild(li);
    } else {
      const tokens = (tokensData && tokensData.api_tokens) || [];
      if (tokens.length === 0) {
        const li = document.createElement("li");
        li.textContent = "No API tokens in this group yet.";
        tokensUl.appendChild(li);
      }
      for (const t of tokens) {
        const li = document.createElement("li");
        let text = t.name + " — " + (t.scopes || []).join(", ");
        text += " — by " + (t.created_by_name || t.created_by);
        if (t.last_used_at) text += " — last used " + t.last_used_at;
        li.textContent = text;
        if (canManage) {
          const revokeBtn = document.createElement("button");
          revokeBtn.type = "button"; revokeBtn.textContent = "Revoke";
          revokeBtn.addEventListener("click", async () => {
            setText("api-tokens-status", "Revoking token…");
            await withBusy(revokeBtn, "Revoking…", async () => {
              const { error } = await callBoardProxy({ action: "revoke-api-token", api_token_id: t.id });
              setText("api-tokens-status", error ? "Could not revoke token: " + error.message : "Revoked " + t.name + ".");
              if (!error) { await loadWebhooks(); await loadAll(); }
            });
          });
          li.appendChild(revokeBtn);
        }
        tokensUl.appendChild(li);
      }
    }
  }
}
async function loadWebhooks(seq) {
  const ul = document.getElementById("list-webhooks");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    ul.replaceChildren();
    const li = document.createElement("li");
    li.textContent = "Sign in and select a group to see webhooks.";
    ul.appendChild(li);
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  // The three reads are independent — fetch them in parallel, so
  // the section re-renders in one round trip, not three: after a
  // mutation the direct re-fetch must land under 800ms at 200ms
  // per call (the Tasks re-render lesson, 7 Nov 2026).
  const [wh, dl, tk] = await Promise.all([
    callBoardProxy({ action: "list-webhooks", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 })),
    callBoardProxy({ action: "list-webhook-deliveries", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 })),
    callBoardProxy({ action: "list-api-tokens", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 })),
  ]);
  if (seq !== undefined && seq !== loadSeq) return;
  renderWebhooks(wh.data, dl.data, tk.data, wh.error, dl.error, tk.error, myRole, user.id);
}
// Telegram bot bridge (§8, V2): load the group's Telegram link
// state (bot username, linked, link code while pending) and render
// it. One read, unmetered, NOT gated — a group must always be able
// to see its link state.
async function loadTelegramLink(seq) {
  const ul = document.getElementById("list-telegram-link");
  if (!ul) return;
  const user = await currentUser();
  if (!user || !selectedGroupId) {
    ul.replaceChildren();
    const li = document.createElement("li");
    li.textContent = "Sign in and select a group to see the Telegram link.";
    ul.appendChild(li);
    return;
  }
  const myRole = (selectedMembership() || {}).role || null;
  const { data, error } = await callBoardProxy({ action: "get-telegram-link", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed." }, status: 0 }));
  if (seq !== undefined && seq !== loadSeq) return;
  renderTelegramLink(data, error, myRole);
}
function renderTelegramLink(linkData, linkError, myRole) {
  const ul = document.getElementById("list-telegram-link");
  if (!ul) return;
  ul.replaceChildren();
  const unlinkBtn = document.getElementById("telegram-unlink");
  const tokenInput = document.getElementById("telegram-token");
  const submitBtn = document.getElementById("telegram-link-submit");
  const isOwner = myRole === "Owner";
  // Only the Owner can link or unlink — the server refuses anyone
  // else, and the form is disabled for them so the attempt is never
  // made. The link state itself is visible to every member.
  if (tokenInput) tokenInput.disabled = !isOwner;
  if (submitBtn) submitBtn.disabled = !isOwner;
  if (unlinkBtn) unlinkBtn.hidden = true;
  if (linkError) {
    const li = document.createElement("li");
    li.textContent = "Could not load the Telegram link: " + (linkError.message || "unknown error");
    ul.appendChild(li);
    return;
  }
  const link = linkData && linkData.link;
  if (!link) {
    const li = document.createElement("li");
    li.textContent = isOwner
      ? "No Telegram bot linked yet — create one in BotFather and paste its token above."
      : "No Telegram bot linked yet — only the group Owner can link one.";
    ul.appendChild(li);
    return;
  }
  const li = document.createElement("li");
  let text = "@" + link.bot_username;
  if (link.linked) {
    text += " — linked to a Telegram chat" + (link.telegram_chat_id !== null ? " (" + link.telegram_chat_id + ")" : "") + ". Your Muses can read that chat as context.";
  } else {
    text += " — not linked to a chat yet.";
  }
  if (!link.privacy_ok) text += " Privacy mode is on — turn it off in BotFather (or make the bot an admin) and link again.";
  li.textContent = text;
  ul.appendChild(li);
  if (!link.linked && link.link_code) {
    const codeLi = document.createElement("li");
    let codeText = "Link code: " + link.link_code + " — send /link " + link.link_code + " in the Telegram group to bind it.";
    if (link.link_code_expires_at) codeText += " The code expires " + new Date(link.link_code_expires_at).toLocaleString() + ".";
    codeLi.textContent = codeText;
    ul.appendChild(codeLi);
  }
  if (link.linked && isOwner && unlinkBtn) unlinkBtn.hidden = false;
}
function startAlbumEdit(album) {
  // Fill the create form from the album and switch it into edit
  // mode, the same pattern as startItineraryEdit.
  const titleInput = document.getElementById("album-title");
  const noteInput = document.getElementById("album-note");
  const eventInput = document.getElementById("album-event-date");
  if (!titleInput || !noteInput || !eventInput) return;
  titleInput.value = album.title || "";
  noteInput.value = album.note || "";
  eventInput.value = album.event_date || "";
  editingAlbumId = album.id;
  const submitBtn = document.getElementById("album-submit");
  if (submitBtn) submitBtn.textContent = "Save changes";
  const cancelBtn = document.getElementById("album-cancel-edit");
  if (cancelBtn) cancelBtn.hidden = false;
  setText("create-album-status", "Editing " + album.title + " — save or cancel below.");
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
    renderList("list-custom-roles", [], "Configure Supabase to see custom roles.");
    renderList("list-overrides", [], "Configure Supabase to see overrides.");
    renderList("list-auto-confirm-rules", [], "Configure Supabase to see auto-confirm rules.");
    renderList("list-replies", [], "Configure Supabase to see replies.");
    renderList("list-votes", [], "Configure Supabase to see votes.");
    renderList("list-group-invites", [], "Configure Supabase to see group invites.");
    renderHome();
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
    // Signed out: fall back to the shared theme key (a choice made
    // on the landing page, or the last signed-in user's write).
    applyTheme(readTheme(null));
    selectedGroupId = null;
    selectedProposalId = null;
    // G8: signed out — drop the roles/overrides/rules state too,
    // so the next sign-in never shows the previous user's.
    rolesCache = [];
    overridesCache = [];
    pingEnabledKnown = false;
    autoConfirmRulesCache = { version: 1, rules: [] };
    autoConfirmDraft = null;
    autoConfirmDraftGroupId = null;
    editingAutoRuleId = null;
    renderList("list-groups", [], "Sign in to see your groups.");
    renderList("list-posts", [], "Sign in to see the board.");
    renderList("list-members", [], "Sign in to see members.");
    renderList("list-audit", [], "Sign in to see the audit log.");
    renderList("list-custom-roles", [], "Sign in to see custom roles.");
    renderList("list-overrides", [], "Sign in to see overrides.");
    renderList("list-auto-confirm-rules", [], "Sign in to see auto-confirm rules.");
    renderList("list-replies", [], "Sign in to see replies.");
    renderList("list-votes", [], "Sign in to see votes.");
    // G13: this list used to keep its initial "Loading…" while signed
    // out, because the Settings render that fills it never runs
    // without a signed-in user. Say so plainly instead.
    renderList("list-group-invites", [], "Sign in to see group invites.");
    setText("selected-group-text", "No group selected yet.");
    setText("proposal-detail", "Select a proposal from the Board screen.");
    return;
  }

  // Groups: RLS returns only groups where this user is an active member.
  // Deleted groups are filtered out here too: a soft-deleted group
  // must disappear from everyone's list, even though the membership
  // row itself is still there.
  const { data: memberships, error: membershipsError } = await client
    .from("group_members")
    .select("group_id, role, status, groups(name, handle, deleted_at, allow_member_invites)")
    .eq("user_id", user.id)
    .eq("status", "active");
  if (membershipsError) {
    // G12: a failed groups query used to render as an empty list,
    // indistinguishable from "no groups" — and the board then
    // rendered empty too. Say so, and keep the last good board on
    // screen instead of wiping it.
    renderList("list-groups", [], "Could not load your groups: " + membershipsError.message + " Reload the page to try again.");
    setText("board-filter-status", "The board could not be loaded — your groups could not be loaded. Reload the page to try again.");
    return;
  }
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
  // Focus pass: the stored screen is NOT restored here. Boot already
  // landed on Home, and restoring here would yank a returning user
  // off Home on the first load. applyStoredScreen stays defined (the
  // per-user keying is intact) but is no longer called at boot.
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
  // G12: a failed posts query used to render as an empty board,
  // indistinguishable from "nothing said yet". Track failures and
  // say so in the board status line below.
  let postsLoadFailed = false;
  allGroupsPostsCache = await Promise.all(membershipsCache.map(async (m) => {
    const { data: gposts, error: gpostsError } = await client
      .from("posts")
      .select("id, group_id, author_id, parent_id, type, status, title, body, data, created_at, updated_at")
      .eq("group_id", m.group_id)
      .is("deleted_at", null)
      .order("created_at", { ascending: false })
      .limit(50);
    if (gpostsError) postsLoadFailed = true;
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
  pollTallies = {};
  myPollVotes = {};
  boardRsvpCounts = {};
  boardYesVoters = {};
  myRsvps = {};
  for (const p of postsCache) {
    if (p.parent_id) boardReplyCounts[p.parent_id] = (boardReplyCounts[p.parent_id] || 0) + 1;
  }
  // G3 fix round 2: the votes query and the author-names query are
  // independent and used to run one after the other — two sequential
  // round trips before the board could render. Run them together.
  const authorIds = [...new Set(postsCache.map((p) => p.author_id))];
  const [boardVotesRes, profsRes, myCommRes, boardRsvpsRes] = await Promise.allSettled([
    rootPosts.length > 0
      // Polls (V2): user_id is needed alongside choice so the board
      // can mark this user's own poll vote; proposal counts use
      // choice only, as before.
      ? client.from("votes").select("post_id, choice, user_id").in("post_id", rootPosts.map((p) => p.id))
      : Promise.resolve({ data: [] }),
    authorIds.length > 0
      ? client.from("profiles").select("id, display_name").in("id", authorIds)
      : Promise.resolve({ data: [] }),
    // Commitment record: one proxy read per load, in the same batch
    // as votes/profiles so it costs no extra round trip on its own.
    callBoardProxy({ action: "my-commitments" }).catch(() => ({ data: null, error: { message: "Board connection failed.", code: "proxy_failed" }, status: 0 })),
    // RSVP/headcount (V2): one rsvps query for this group's root
    // posts, in the same batch as votes — the board cards need the
    // counts, and the detail pane needs this user's own RSVP.
    rootPosts.length > 0
      ? client.from("rsvps").select("post_id, user_id, status, guests, condition, condition_resolved").in("post_id", rootPosts.map((p) => p.id))
      : Promise.resolve({ data: [] }),
  ]);
  if (myCommRes.status === "fulfilled" && myCommRes.value && myCommRes.value.data && Array.isArray(myCommRes.value.data.commitments)) {
    myCommitmentsCache = myCommRes.value.data.commitments;
    myCommitmentsError = null;
  } else {
    myCommitmentsCache = [];
    myCommitmentsError = (myCommRes.status === "fulfilled" && myCommRes.value && myCommRes.value.error && myCommRes.value.error.message) || "Could not load your commitments.";
  }
  const boardVotes = boardVotesRes.status === "fulfilled" ? (boardVotesRes.value.data || []) : [];
  const profs = profsRes.status === "fulfilled" ? (profsRes.value.data || []) : [];
  // Security audit item 5 (8 Nov 2026): the board card and the
  // client-side transcript say who confirmed a proposal and
  // whether a rule did it — but the Supabase posts rows carry no
  // attribution. Merge confirmed_by from the proxy list action
  // (one unmetered GET read for the selected group) onto the
  // cached rows by id, so the card, the transcript, and the detail
  // all see it. A failed merge leaves the cards without the line
  // rather than breaking the board — the server transcript and
  // the digest still carry it.
  if (selectedGroupId && rootPosts.length > 0) {
    try {
      const listRes = await callBoardProxyGet("list", { group_id: selectedGroupId });
      if (listRes && listRes.data && Array.isArray(listRes.data.posts)) {
        const byId = {};
        for (const lp of listRes.data.posts) if (lp.confirmed_by) byId[lp.id] = lp.confirmed_by;
        for (const p of postsCache) if (byId[p.id]) p.confirmed_by = byId[p.id];
      }
    } catch (e) { /* merge failure never breaks the board */ }
  }
  pollTallies = {};
  myPollVotes = {};
  for (const v of boardVotes) {
    const c = boardVoteCounts[v.post_id] || (boardVoteCounts[v.post_id] = { yes: 0, maybe: 0, no: 0 });
    if (v.choice === "yes" || v.choice === "maybe" || v.choice === "no") c[v.choice] += 1;
    // Polls (V2): every vote choice is an option key — tally it
    // per option, and remember this user's own choice for the
    // "(your vote)" mark. The proposal counts above ignore option
    // keys; the poll tallies below ignore yes/maybe/no.
    const t = pollTallies[v.post_id] || (pollTallies[v.post_id] = {});
    t[v.choice] = (t[v.choice] || 0) + 1;
    if (user && v.user_id === user.id) myPollVotes[v.post_id] = v.choice;
    // Fix pass: a "yes" vote is an attendee for the stack fallback
    // (a confirmed plan with no RSVP rows). Poll option keys named
    // "yes" would land here too, but only proposals read the stack.
    if (v.choice === "yes") {
      if (!boardYesVoters[v.post_id]) boardYesVoters[v.post_id] = [];
      boardYesVoters[v.post_id].push(v.user_id);
    }
  }
  // Optimistic poll votes (Pass 5): a background refresh can run
  // loadAll while a vote is still in flight, and the server rows
  // above do not have it yet — re-apply the pending vote on top of
  // the rebuilt tallies so the count never flickers back to the old
  // value until the vote confirms. Once the server row carries the
  // new choice, the guard leaves the rebuilt tally alone (no
  // double-count); a changed vote also takes back the old choice.
  for (const [pollId, pending] of Object.entries(votePollPending)) {
    const serverHasIt = user && boardVotes.some((v) => v.post_id === pollId && v.user_id === user.id && v.choice === pending.key);
    if (serverHasIt) continue;
    const t = pollTallies[pollId] || (pollTallies[pollId] = {});
    if (pending.prevMine !== undefined && t[pending.prevMine] !== undefined) t[pending.prevMine] = Math.max(0, t[pending.prevMine] - 1);
    t[pending.key] = (t[pending.key] || 0) + 1;
    myPollVotes[pollId] = pending.key;
  }
  // RSVP/headcount (V2): counts per proposal from the same batch.
  // goingUserIds is kept so the card can say how many required
  // people are attending (see rsvpMinimumText). A "maybe" never
  // counts toward headcount.
  boardRsvpCounts = {};
  myRsvps = {};
  const boardRsvps = boardRsvpsRes.status === "fulfilled" ? (boardRsvpsRes.value.data || []) : [];
  for (const r of boardRsvps) {
    const c = boardRsvpCounts[r.post_id] || (boardRsvpCounts[r.post_id] = { going: 0, maybe: 0, cant: 0, conditional: 0, headcount: 0, goingUserIds: [] });
    // "I can come if…" (§11 V2): a going with an unresolved
    // condition is conditional, not going — it counts in
    // `conditional`, never in going, headcount, or goingUserIds,
    // until resolve-condition marks it sorted.
    const cond = (r.condition ?? null) === "" ? null : (r.condition ?? null);
    const firmGoing = r.status === "going" && (cond === null || r.condition_resolved === true);
    if (r.status === "going" && !firmGoing) c.conditional += 1;
    else if (r.status === "going") { c.going += 1; c.headcount += 1 + (r.guests || 0); c.goingUserIds.push(r.user_id); }
    else if (r.status === "maybe") c.maybe += 1;
    else if (r.status === "cant") c.cant += 1;
    if (user && r.user_id === user.id) myRsvps[r.post_id] = { status: r.status, guests: r.guests || 0, condition: cond, condition_resolved: r.condition_resolved === true };
  }
  if (seqStale()) return;
  // Resolve author names before rendering, so the board list shows
  // who said what, not just a status and a title. Chat posts have
  // no title, so without this they showed as "[proposed] (untitled)".
  postAuthorNames = {};
  for (const pr of profs) postAuthorNames[pr.id] = pr.display_name;
  // Fix pass: the profiles batch above only covers post authors,
  // so an RSVP or a yes vote from someone who never posted would
  // never resolve a name in the attendee stack. Fetch the missing
  // names once, then render. A failure leaves the names unknown
  // (the stack falls back to the names it has) rather than breaking
  // the board.
  const needNames = [...new Set([...boardRsvps.map((r) => r.user_id), ...boardVotes.map((v) => v.user_id)])].filter((id) => id && !postAuthorNames[id]);
  if (needNames.length > 0) {
    // Promise.allSettled, like the batch above: the query builder
    // is thenable, and a failure leaves the names unknown (the
    // stack falls back to the names it has) rather than breaking
    // the board.
    const [extraRes] = await Promise.allSettled([
      client.from("profiles").select("id, display_name").in("id", needNames),
    ]);
    const extra = extraRes.status === "fulfilled" ? (extraRes.value.data || []) : [];
    for (const pr of extra) postAuthorNames[pr.id] = pr.display_name;
  }
  renderBoardPosts();
  renderCatchup();
  // Recurring proposals (V2): the group's standing plans, with next
  // occurrence and Skip/Pause/Resume/End.
  await loadRecurrences(mySeq);
  // Shared lists (V2): the group's lists with items, votes, and
  // tried state.
  await loadSharedLists(mySeq);
  // Tasks & checklists (V2): the group's task lists with assignees,
  // due dates, and completion state.
  await loadTaskLists(mySeq);
  // Shared expenses (V2): the group's expenses with who paid, the
  // shares, and the settled state, plus per-currency balances.
  await loadExpenses(mySeq);
  // Trip itineraries (V2): the group's trip plans with stops.
  await loadTripItineraries(mySeq);
  // Reminders (V2): the group's dated (or undated) nudges.
  await loadReminders(mySeq);
  // Short holds while deciding (§11 V2): the group's live holds.
  await loadHolds(mySeq);
  // Short-notice openings (V3): the group's live openings plus the
  // caller's pairwise matches.
  await loadOpenings(mySeq);
  // Shared interests, kept private until they match (V3): my own
  // interests plus my matches.
  await loadInterests(mySeq);
  // Share the effort fairly (V3): the agreed rotating roles, the
  // history of who did what, and who is due next.
  await loadEffort(mySeq);
  // Someone has to stay home (V3): the agreed household limits
  // and the shared-resource options on the propose/edit forms.
  await loadHousehold(mySeq);
  // Linked swaps (V3): the group's swaps, the active members
  // and the live task items for the propose picker.
  await loadSwaps(mySeq);
  // Handovers (V3): the group's handovers, the uncovered-duty
  // alert, the active members and the live task items.
  await loadHandovers(mySeq);
  // Help matching (V3): my offers, my requests with their
  // match counts, and the requests my offers match.
  await loadHelpMatching(mySeq);
  // Shared errands (V3): my errands with matching counts,
  // the matching errands from others, my runs and the runs
  // covering my errands, and my fulfilled errands.
  await loadSharedErrands(mySeq);
  // Carpooling (V3): my trips with matching counts and seat
  // requests, the trips matching mine, and other members'
  // trips with my own request on each.
  await loadCarpooling(mySeq);
  // Borrowing (V3): my offered items with matching counts
  // and the requests on them, the items I can borrow, and
  // my own borrow requests with their loan state.
  await loadBorrowing(mySeq);
  // Shared things (V3): my registered things with their
  // upcoming bookings, the things I can book, my own
  // bookings, and the group calendar.
  await loadSharedThings(mySeq);
  // Group orders (V3): the orders I collect and every
  // order in the group, each with its items, per-person
  // totals, the delivery-fee share, and its state.
  await loadGroupOrders(mySeq);
  // Gifts and surprises (V3): the gifts I organise and
  // every gift I may see, each with its contributions,
  // the running total, and the members list for the
  // recipient picker. The server already hides gifts
  // the caller must not see — the PWA renders only
  // what list-gifts returns.
  await loadGifts(mySeq);
  // Mutual introductions (V3): the introductions I
  // proposed and every introduction I may see, each
  // with the two people, the proposer, the note, the
  // status and the two accepted flags, plus the
  // members list for the two person pickers. The
  // server already hides introductions the caller
  // must not see yet — the PWA renders only what
  // list-introductions returns.
  await loadIntroductions(mySeq);
  // Free/busy answers go stale (§11 V2): my own availability rows
  // with their age, so a stale answer can be re-confirmed.
  await loadMyAvailability(mySeq);
  // Memories/albums (V2): the group's photo albums with photos.
  await loadMemories(mySeq);
  // Webhooks & API (V2): the group's webhook endpoints, delivery
  // list, and API tokens.
  await loadWebhooks(mySeq);
  // Telegram bot bridge (§8, V2): the group's Telegram link state.
  await loadTelegramLink(mySeq);
  // G12: a failed posts/votes/profiles query used to render as an
  // empty board or zero counts, indistinguishable from "nothing
  // there". The error note replaces the counts line for this load.
  if (postsLoadFailed) {
    setText("board-filter-status", "Some posts could not be loaded. Reload the page to try again.");
  } else if (boardVotesRes.status === "rejected" || profsRes.status === "rejected" || boardRsvpsRes.status === "rejected") {
    setText("board-filter-status", "Vote or RSVP counts or author names may be incomplete — they could not be loaded. Reload the page to try again.");
  }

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
        // Threads (V2): replies render indented under the post they
        // answer, depth-first, chronological within each level — the
        // same grouping the server transcript uses. 2 spaces per
        // depth, capped at 5, so nothing is hidden. A post whose
        // parent is missing from the loaded posts renders at indent
        // 0, not dropped.
        const tChildren = {};
        const tRoots = [];
        for (const p of sorted) {
          if (p.parent_id && byId[p.parent_id]) (tChildren[p.parent_id] = tChildren[p.parent_id] || []).push(p);
          else tRoots.push(p);
        }
        const tPad = (depth) => "  ".repeat(Math.min(depth, 5));
        const emitPost = (p, depth) => {
          const pad = tPad(depth);
          // Local time for humans, not a raw UTC string sliced to look local.
          const when = p.created_at ? formatWhen(p.created_at) : "";
          const who = names[p.author_id] || "someone";
          if (p.type === "chat") {
            lines.push(pad + when + " — " + who + " said: " + (p.body || ""));
          } else {
            const kind = p.type === "proposal" ? "proposed" : p.type === "receipt" ? "recorded a receipt for" : "replied";
            const head = p.title ? p.title + " — " : "";
            // A receipt's parent IS the proposal it records, so the
            // "(re: …)" suffix would just repeat its own title.
            const replyTo = p.type === "receipt" ? "" : (p.parent_id && byId[p.parent_id] ? " (re: " + (byId[p.parent_id].title || "proposal") + ")" : "");
            lines.push(pad + when + " — " + who + " " + kind + ": " + head + (p.body || "") + replyTo + " [" + p.status + "]");
            // Plans that change get re-checked (§11 V2): the
            // client-side transcript carries the same Changed line
            // as the server transcript — which axes changed, and
            // whether it was confirmed before. No names.
            if (p.type === "proposal" && p.data && p.data.recheck && Array.isArray(p.data.recheck.changed) && p.data.recheck.changed.length > 0) {
              const words = p.data.recheck.changed.map((a) => a === "attendance" ? "who is coming" : a).join(", ");
              lines.push(pad + "  Changed: " + words + " — needs re-check (" + (p.data.recheck.was_confirmed ? "was confirmed" : "was proposed") + ")");
            }
            // Agree a backup plan in advance (§11 V2): the
            // client-side transcript carries the same Fallback
            // active line as the server transcript. No names.
            if (p.type === "proposal" && p.data && p.data.fallback && typeof p.data.fallback.title === "string" && p.data.fallback.status === "active") {
              lines.push(pad + "  Fallback active: " + p.data.fallback.title + " — " + fallbackTriggerText(p.data.fallback));
            }
            // When talks stall (§11 V2): the client-side transcript
            // carries the same Stalled line as the server transcript.
            if (p.type === "proposal") {
              const stalledLine = stalledLineText(p);
              if (stalledLine) lines.push(pad + "  " + stalledLine);
            }
            // Security audit item 5 (8 Nov 2026): the client-side
            // transcript carries the same Confirmed-by line as the
            // server transcript — who confirmed it, and which rule
            // when a rule did it. The attribution is merged onto
            // the cached row in loadAllInner.
            if (p.type === "proposal" && p.status === "confirmed") {
              const byLine = confirmedByPhrase(p.confirmed_by);
              if (byLine) lines.push(pad + "  " + byLine);
            }
          }
          for (const c of tChildren[p.id] || []) emitPost(c, depth + 1);
        };
        for (const r of tRoots) emitPost(r, 0);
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
      setProposalActionButtons(true);
    } else if (proposal.type === "poll") {
      // Polls (V2): the detail shows the same poll card as the
      // board — question, tallies, Vote buttons, outcome — and
      // none of the proposal fields (venue/times/budget), which a
      // poll does not have.
      detailEl.appendChild(buildPollCard(proposal));
    } else {
      // Overhaul: a confirmed proposal opens as the same real card
      // the board list shows — title, when, where, who said yes —
      // and only the lines the card does not cover follow it. Other
      // proposals keep the plain lines, with start/end times
      // formatted instead of raw ISO strings.
      const vc = boardVoteCounts[proposal.id] || { yes: 0, maybe: 0, no: 0 };
      const replyCount = boardReplyCounts[proposal.id] || 0;
      const lines = [];
      if (proposal.status === "confirmed") {
        detailEl.appendChild(buildPlanCard(proposal, " · " + replyCount + (replyCount === 1 ? " reply" : " replies") + " · votes yes " + vc.yes + " / maybe " + vc.maybe + " / no " + vc.no, null));
      } else {
        lines.push(
          "Title: " + (proposal.title || "(untitled)"),
          "Status: " + proposal.status,
          "Venue: " + ((proposal.data && proposal.data.venue) || "not recorded"),
          "Starts: " + ((proposal.data && proposal.data.starts_at) ? formatWhen(proposal.data.starts_at) : "not recorded"),
          "Ends: " + ((proposal.data && proposal.data.ends_at) ? formatWhen(proposal.data.ends_at) : "not recorded"),
        );
      }
      lines.push("Budget: " + ((proposal.data && (proposal.data.budget !== undefined && proposal.data.budget !== null ? String(proposal.data.budget) : "not recorded")) || "not recorded"));
      // Permission per request (§11 V2): the overnight fact is
      // declared by the proposer at propose time (data.overnight) —
      // never inferred from the window. Shown only when true; a
      // day trip is the default and needs no line.
      if (proposal.data && proposal.data.overnight === true) lines.push("Overnight trip: yes");
      // G3: the reject reason was saved by G1 but never shown
      // anywhere — a rejection's reason is part of the board state.
      if (proposal.status === "rejected" && proposal.data && proposal.data.rejected_reason) lines.push("Reject reason: " + proposal.data.rejected_reason);
      // Plans that change get re-checked (§11 V2): a changed
      // proposal says so in its detail — which axes changed, and
      // whether it was confirmed before. A confirmed proposal never
      // carries a marker (confirm clears it; an edit voids it), so
      // this line only ever appears on the open-proposal lines.
      if (proposal.data && proposal.data.recheck && Array.isArray(proposal.data.recheck.changed) && proposal.data.recheck.changed.length > 0) {
        const recheckWords = proposal.data.recheck.changed.map((a) => a === "attendance" ? "who is coming" : a).join(", ");
        lines.push("Changed: " + recheckWords + " — needs re-check (" + (proposal.data.recheck.was_confirmed ? "was confirmed" : "was proposed") + ")");
      }
      // Agree a backup plan in advance (§11 V2): a proposal with a
      // fallback says so in its detail — which fallback, on what
      // trigger, and whether it is already the plan.
      if (proposal.data && proposal.data.fallback && typeof proposal.data.fallback.title === "string") {
        if (proposal.data.fallback.status === "active") lines.push("Fallback active: " + proposal.data.fallback.title + " — " + fallbackTriggerText(proposal.data.fallback));
        else if (proposal.data.fallback.status === "agreed") lines.push("Backup plan: " + proposal.data.fallback.title + " — if " + fallbackTriggerText(proposal.data.fallback));
      }
      // When talks stall (§11 V2): a stalled proposal says so in
      // its detail — how long it has sat, and why.
      const stalledLine = stalledLineText(proposal);
      if (stalledLine) lines.push(stalledLine);
      if (proposal.data && proposal.data.deadline_at) lines.push("Reply by: " + formatDeadline(proposal.data.deadline_at) + " (display only — this deadline does not send automatic nudges)");
      if (proposal.body) lines.push("Note: " + proposal.body);
      for (const line of lines) {
        const p = document.createElement("p");
        p.textContent = line;
        detailEl.appendChild(p);
      }
      // Honest state label: a proposed plan says so plainly, in
      // muted mono, where the human must act — the card is only
      // green once it is confirmed.
      if (proposal.status === "proposed" || proposal.status === "checking") {
        const label = document.createElement("p");
        label.className = "state-label";
        label.textContent = "proposed, not confirmed";
        detailEl.appendChild(label);
      }
    }
    // Polls (V2): the Proposal screen's vote/confirm/reject
    // buttons belong to proposals. A selected poll shows its own
    // card with Vote buttons instead — the proposal buttons must
    // not be offered for a poll (the server would refuse them
    // anyway, but the UI must not offer an action it cannot take).
    // Ping-toggle fix (7 Nov 2026): with no proposal selected this
    // used to read proposal.type of null and throw, aborting
    // loadAllInner before the Settings block — so the scope
    // checkboxes stayed at their HTML defaults on every fresh load
    // and the ping toggle looked un-savable. The !proposal branch
    // above already set the buttons on, so guard here.
    setProposalActionButtons(proposal ? proposal.type === "proposal" : true);
    // Polls (V2): the confirm/reject boilerplate under the detail
    // belongs to proposals only — hide it for a poll, so the
    // detail never explains actions that are not offered.
    const confirmNoteEl = document.getElementById("proposal-confirm-note");
    if (confirmNoteEl) confirmNoteEl.style.display = proposal && proposal.type === "poll" ? "none" : "";
    // Plans that change get re-checked (§11 V2): show (and
    // pre-fill) the edit form for a proposal this user may edit,
    // hide it otherwise.
    updateEditProposalSection(proposal);
    // Agree a backup plan in advance (§11 V2): show (and
    // pre-fill) the backup form for a proposal this user may
    // edit, hide it otherwise.
    updateBackupProposalSection(proposal);
    // Focus pass (G7): household verdict line for the selected
    // proposal, from the existing check action — read-only display,
    // never a rebuild of the check.
    refreshHouseholdVerdict();
  }
  if (proposal) {
    // G3 fix round: replies, votes, and my own vote are independent
    // queries — run them together instead of one after another.
    // Threads (V2): the thread comes from the proxy's thread action
    // (one nested tree), not a flat PostgREST list of direct
    // children — only the tree shows who answered whom.
    const [threadRes, votesRes, myVoteRes] = await Promise.all([
      callBoardProxy({ action: "thread", post_id: proposal.id }).catch(() => ({ data: null, error: { message: "Board connection failed." } })),
      client.from("votes").select("choice").eq("post_id", proposal.id),
      client.from("votes").select("choice").eq("post_id", proposal.id).eq("user_id", user.id).maybeSingle(),
    ]);
    if (seqStale()) return;
    // Threads (V2): a failed thread load says so (G12) instead of
    // looking like an empty thread.
    if (threadRes.error) renderList("list-replies", [], "Could not load replies: " + (threadRes.error.message || "try again."));
    else renderThreadList(threadRes.data ? threadRes.data.thread : []);
    const votes = votesRes.data;
    if (proposal.type === "poll") {
      // Polls (V2): the Votes list is the per-option tally, not
      // yes/maybe/no. Option keys are never shown raw — the label
      // is what the group voted on.
      const counts = {};
      for (const v of (votes || [])) counts[v.choice] = (counts[v.choice] || 0) + 1;
      renderList("list-votes", pollOptions(proposal).map((o) => o.label + ": " + (counts[o.key] || 0)), "No votes yet.");
    } else {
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
    }
    // G3 fix round: the "Voted: …" line is per proposal. Show it
    // only when this user actually voted on this proposal, and
    // clear it otherwise — it used to persist onto untouched
    // proposals after a switch.
    const myChoice = myVoteRes && myVoteRes.data && myVoteRes.data.choice;
    // Polls (V2): show the option label, not the raw key.
    const myChoiceText = proposal.type === "poll" && myChoice
      ? ((pollOptions(proposal).find((o) => o.key === myChoice) || {}).label || myChoice)
      : myChoice;
    setText("proposal-status", myChoiceText ? ("Voted: " + myChoiceText + ".") : "");
  } else {
    renderList("list-replies", [], "Select a proposal to see its replies.");
    renderList("list-votes", [], "Select a proposal to see its votes.");
    const confirmNoteEl = document.getElementById("proposal-confirm-note");
    if (confirmNoteEl) confirmNoteEl.style.display = "";
  }
  // Slot summary for the selected proposal (feature 1). G3 fix round
  // 2: only load it while the Proposal screen is showing — it costs
  // two cold Edge Function calls, and the summary is only visible on
  // that screen. Switching to the Proposal screen loads it on demand
  // (see refreshSlotSummary, called from showScreen). Polls (V2):
  // a poll has no time window, so there is nothing to summarise —
  // skip it, or the conflict check would fail on a post with no
  // window.
  if (!seqStale() && proposalScreenActive && proposal && proposal.type === "proposal") {
    slotSummaryForProposal = proposal.id;
    await loadSlotSummary(proposal, mySeq);
  }
  // RSVP/headcount (V2): same on-demand rule as the slot summary —
  // the section is only visible on the Proposal screen. Polls have
  // no RSVPs, and refreshRsvpSection hides the section for them.
  if (!seqStale() && proposalScreenActive) await refreshRsvpSection();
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
  // G12: the matching query errors, so a failed load renders as an
  // error line instead of "none yet".
  let settingsTokensError = null, settingsInvitesError = null, settingsGinvError = null;
  if (selectedGroupId) {
    // G3 fix round: these six queries are independent, but they
    // used to run one after another — six round trips in a row is
    // most of why a refresh took 30-60s. Run them together.
    const [membersRes, auditRes, scopeRes, tokensRes, invitesRes, ginvRes, rolesRes, flagsRes, limitsRes, mayAcceptRes] = await Promise.all([
      client.from("group_members").select("user_id, role, status").eq("group_id", selectedGroupId).order("role", { ascending: true }),
      client.from("audit_log").select("action, actor_id, target_id, details, created_at").eq("group_id", selectedGroupId).order("created_at", { ascending: false }).limit(50),
      client.from("sharing_scopes").select("share_free_busy, share_event_titles, share_location, share_photos, quiet_hours_start, quiet_hours_end, ping_enabled, auto_confirm_rules").eq("user_id", user.id).eq("group_id", selectedGroupId).maybeSingle(),
      client.from("board_tokens").select("id, name, group_id, revoked_at, last_used_at, created_at").eq("user_id", user.id).order("created_at", { ascending: false }),
      client.from("platform_invites").select("id, name, max_uses, uses, expires_at, revoked_at, created_at").eq("created_by", user.id).order("created_at", { ascending: false }),
      client.from("group_invites").select("id, uses, max_uses, expires_at, created_at").eq("group_id", selectedGroupId).order("created_at", { ascending: false }),
      // G8: roles + overrides via board-proxy (never direct
      // PostgREST). This also creates the PWA board token on the
      // first load, the same token the first board write would
      // have created anyway — see callBoardProxy. The catch keeps
      // a board-connection failure from taking down the whole
      // Settings load: roles just show as unavailable.
      callBoardProxy({ action: "list-roles", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed.", code: "proxy_failed" }, status: 0 })),
      // Feature flags (V2): the group's flags, one entry per known
      // feature. Same catch as list-roles — a failed call leaves
      // the flags unknown, never defaulted on.
      callBoardProxy({ action: "list-flags", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed.", code: "proxy_failed" }, status: 0 })),
      // Private limits (§11 V2): the caller's own limits row (or
      // null). get-limits is NOT gated, so it loads even when the
      // flag is off — a person must always be able to read their
      // own limits. Same catch as list-roles.
      callBoardProxy({ action: "get-limits", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed.", code: "proxy_failed" }, status: 0 })),
      // Free is not the same as willing (§11 V2): the caller's own
      // may-accept (or false). get-may-accept is NOT gated, so it
      // loads even when the flag is off — a person must always be
      // able to read their own permission. Same catch as list-roles.
      callBoardProxy({ action: "get-may-accept", group_id: selectedGroupId }).catch(() => ({ data: null, error: { message: "Board connection failed.", code: "proxy_failed" }, status: 0 })),
    ]);
    if (seqStale()) return;
    const members = membersRes.data;
    const membersError = membersRes.error;
    const settingsAudit = auditRes.data;
    const auditError = auditRes.error;
    // G8: the scopes select now also asks for auto_confirm_rules.
    // If the server has not added that column yet, the select fails
    // and the scopes below would all read as defaults — so retry
    // once without the column instead of losing the saved scopes.
    // Ping-toggle fix (7 Nov 2026): the retry used to drop
    // ping_enabled too, so any first-select failure silently
    // reverted the toggle to on (`undefined !== false`) and a later
    // save clobbered a saved off with on. The retry keeps
    // ping_enabled now; only auto_confirm_rules is dropped. A second
    // retry without ping_enabled covers a server predating migration
    // 014 — in that case the ping value is genuinely unknown.
    let settingsScope = scopeRes.data;
    let pingKnown = false;
    if (settingsScope && "ping_enabled" in settingsScope) pingKnown = true;
    else if (!settingsScope && !scopeRes.error) pingKnown = true; // no row yet: the default on applies
    if (scopeRes.error) {
      try {
        const retry = await client.from("sharing_scopes").select("share_free_busy, share_event_titles, share_location, share_photos, quiet_hours_start, quiet_hours_end, ping_enabled").eq("user_id", user.id).eq("group_id", selectedGroupId).maybeSingle();
        if (!retry.error) {
          settingsScope = retry.data;
          pingKnown = !!(settingsScope && "ping_enabled" in settingsScope) || !settingsScope;
        } else {
          const retry2 = await client.from("sharing_scopes").select("share_free_busy, share_event_titles, share_location, share_photos, quiet_hours_start, quiet_hours_end").eq("user_id", user.id).eq("group_id", selectedGroupId).maybeSingle();
          if (!retry2.error) { settingsScope = retry2.data; pingKnown = false; }
        }
      } catch (e) { /* scopes stay as loaded (defaults); rules stay empty */ }
    }
    pingEnabledKnown = pingKnown;
    settingsTokens = tokensRes.data;
    settingsTokensError = tokensRes.error || null;
    settingsInvites = invitesRes.data;
    settingsInvitesError = invitesRes.error || null;
    settingsGinv = ginvRes.data;
    settingsGinvError = ginvRes.error || null;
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
    // G8: custom roles + overrides come from list-roles (Owner also
    // gets overrides). A failed call leaves rolesCache null, which
    // the renders below show as "not available right now" instead
    // of an empty list — an empty list would wrongly claim there
    // are no roles.
    if (rolesRes && !rolesRes.error && rolesRes.data) {
      rolesCache = rolesRes.data.roles || [];
      overridesCache = rolesRes.data.overrides || [];
    } else {
      rolesCache = null;
      overridesCache = [];
    }
    // G8: auto-confirm rules ride on the scopes row for this group.
    let autoConfirmFromServer = { version: 1, rules: [] };
    const rawRules = settingsScope && settingsScope.auto_confirm_rules;
    if (rawRules && typeof rawRules === "object" && Array.isArray(rawRules.rules)) autoConfirmFromServer = rawRules;
    else if (Array.isArray(rawRules)) autoConfirmFromServer = { version: 1, rules: rawRules };
    autoConfirmRulesCache = autoConfirmFromServer;
    // Keep an in-progress edit across refreshes: only re-seed the
    // draft when there is none yet, or the group changed. A live
    // refresh must never wipe rules the user has typed but not saved.
    if (!autoConfirmDraft || autoConfirmDraftGroupId !== selectedGroupId) {
      autoConfirmDraft = JSON.parse(JSON.stringify(autoConfirmFromServer));
      autoConfirmDraftGroupId = selectedGroupId;
    }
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
      if (membersError) {
        const li = document.createElement("li"); li.textContent = "Could not load members: " + membersError.message + " Reload the page to try again."; ul.appendChild(li);
      } else if (!members || members.length === 0) {
        const li = document.createElement("li"); li.textContent = "No members found."; ul.appendChild(li);
      }
      for (const m of (members || [])) {
        const li = document.createElement("li");
        li.textContent = (displayNames[m.user_id] || m.user_id) + " (" + m.role + ", " + m.status + ") ";
        if (myRole === "Owner" && m.user_id !== user.id && m.status === "active") {
          const sel = document.createElement("select");
          for (const r of ["Admin", "Member", "Observer"]) {
            const opt = document.createElement("option"); opt.value = r; opt.textContent = r; if (r === m.role) opt.selected = true; sel.appendChild(opt);
          }
          const changeBtn = document.createElement("button"); changeBtn.type = "button"; changeBtn.textContent = "Change role";
          changeBtn.addEventListener("click", async () => {
            // G12: say what is happening while the button is locked —
            // "Changing…" on the button alone gave no explanation.
            setText("settings-status", "Changing role…");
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
              setText("settings-status", "Removing member…");
              const { error } = await callBoardProxy({ action: "member-remove", group_id: selectedGroupId, user_id: m.user_id });
              setText("settings-status", error ? "Could not remove member: " + error.message : "Member removed from this group. This is recorded in the audit log, and an Owner can add them back.");
            });
            removeArmed = false;
            removeBtn.textContent = "Remove";
            await loadAll();
          });
          li.appendChild(sel); li.appendChild(changeBtn); li.appendChild(removeBtn);
          // G13: block an active member. Two-step arm like Remove:
          // blocking sets status 'blocked' — the member loses access
          // at once, cannot re-join through an invite, and can only
          // come back through Unblock below. Recorded in the audit log.
          let blockArmed = false;
          const blockBtn = document.createElement("button"); blockBtn.type = "button"; blockBtn.textContent = "Block";
          blockBtn.addEventListener("click", async () => {
            if (!blockArmed) {
              blockArmed = true;
              blockBtn.textContent = "Confirm block?";
              setText("settings-status", "Block " + (displayNames[m.user_id] || m.user_id) + " in this group? They will lose access at once and cannot re-join through an invite — only an Owner unblocking them brings them back. Tap the button again to confirm.");
              return;
            }
            await withBusy(blockBtn, "Blocking…", async () => {
              setText("settings-status", "Blocking member…");
              const { error } = await callBoardProxy({ action: "member-block", group_id: selectedGroupId, user_id: m.user_id });
              setText("settings-status", error ? "Could not block member: " + error.message : "Member blocked in this group. This is recorded in the audit log, and only an Owner unblocking them brings them back.");
            });
            blockArmed = false;
            blockBtn.textContent = "Block";
            await loadAll();
          });
          li.appendChild(blockBtn);
          // G8: custom role assignment — Owner only, next to the
          // built-in role select. "No custom role" clears it.
          // Skipped entirely when list-roles failed (rolesCache
          // null): offering an assignment that cannot show its
          // current value would invite a wrong clear.
          if (rolesCache !== null) {
            const customSel = document.createElement("select");
            const noneOpt = document.createElement("option");
            noneOpt.value = ""; noneOpt.textContent = "No custom role"; customSel.appendChild(noneOpt);
            for (const r of rolesCache) {
              const opt = document.createElement("option"); opt.value = r.id; opt.textContent = r.name; customSel.appendChild(opt);
            }
            const held = rolesCache.find((r) => (r.members || []).includes(m.user_id));
            if (held) customSel.value = held.id;
            const assignBtn = document.createElement("button"); assignBtn.type = "button"; assignBtn.textContent = "Set custom role";
            assignBtn.addEventListener("click", async () => {
              // G12: say what is happening while the button is locked.
              setText("settings-status", "Setting custom role…");
              await withBusy(assignBtn, "Setting…", async () => {
                const { error } = await callBoardProxy(buildAssignRoleBody(selectedGroupId, m.user_id, customSel.value || null));
                if (error) {
                  setText("settings-status", error.code === "invalid_target" ? "That member cannot be given a custom role this way." : "Could not set custom role: " + error.message);
                  return;
                }
                const picked = customSel.value ? rolesCache.find((r) => r.id === customSel.value) : null;
                // G12: update the local roles list at once, so it
                // shows the new holder without waiting for the next
                // load — the old text ("no members yet") used to
                // linger until a reload.
                if (rolesCache) {
                  for (const r of rolesCache) r.members = (r.members || []).filter((id) => id !== m.user_id);
                  if (picked) picked.members = [...(picked.members || []), m.user_id];
                  renderCustomRoles(myRole, displayNames);
                }
                setText("settings-status", picked ? "Custom role set to " + picked.name + " for " + (displayNames[m.user_id] || m.user_id) + ". This is recorded in the audit log." : "Custom role removed for " + (displayNames[m.user_id] || m.user_id) + ". This is recorded in the audit log.");
              });
              await loadAll();
            });
            li.appendChild(customSel); li.appendChild(assignBtn);
          }
        }
        if (myRole === "Owner" && m.user_id !== user.id && m.status === "left") {
          const readdBtn = document.createElement("button"); readdBtn.type = "button"; readdBtn.textContent = "Add back";
          readdBtn.addEventListener("click", async () => {
            setText("settings-status", "Adding member back…");
            await withBusy(readdBtn, "Adding back…", async () => {
              const { error } = await callBoardProxy({ action: "member-readd", group_id: selectedGroupId, user_id: m.user_id });
              setText("settings-status", error ? "Could not add member back: " + error.message : "Member added back to this group. This is recorded in the audit log.");
            });
            await loadAll();
          });
          li.appendChild(readdBtn);
        }
        // G13: a blocked member can only come back through Unblock
        // (member-readd refuses blocked members by design).
        if (myRole === "Owner" && m.user_id !== user.id && m.status === "blocked") {
          const unblockBtn = document.createElement("button"); unblockBtn.type = "button"; unblockBtn.textContent = "Unblock";
          unblockBtn.addEventListener("click", async () => {
            setText("settings-status", "Unblocking member…");
            await withBusy(unblockBtn, "Unblocking…", async () => {
              const { error } = await callBoardProxy({ action: "member-unblock", group_id: selectedGroupId, user_id: m.user_id });
              setText("settings-status", error ? "Could not unblock member: " + error.message : "Member unblocked in this group — they are active again with their previous role. This is recorded in the audit log.");
            });
            await loadAll();
          });
          li.appendChild(unblockBtn);
        }
        ul.appendChild(li);
      }
    }
    // G8: custom roles list, per-member overrides, auto-confirm rules.
    renderCustomRoles(myRole, displayNames);
    renderOverrides(members, displayNames, myRole, user.id);
    renderAutoConfirmRules();
    renderGroupAutoConfirmRules();
    // Feature flags (V2): the group's flags from list-flags.
    renderFeatureFlags(flagsRes.data, flagsRes.error, myRole);
    // Someone has to stay home (V3): the household tool renders
    // before the flags load (loadHousehold runs above), so its
    // flag-off hiding was last decided on the previous load's
    // flags (or none, on a fresh load) — re-render it now the
    // flags are known, or a fresh load with the flag OFF would
    // leave the set/check forms visible until the next refresh
    // (the backup-plan fix-pass precedent).
    if (lastHouseholdData !== null || lastHouseholdError) renderHousehold(lastHouseholdData, lastHouseholdError, lastHouseholdRole);
    // Linked swaps (V3): same fresh-load problem — re-render
    // now the flags are known, or a fresh load with the flag
    // OFF would leave the propose form visible until the next
    // refresh.
    if (lastSwapsData !== null || lastSwapsError) renderSwaps(lastSwapsData, lastSwapsError, lastSwapsRole, lastSwapsUserId);
    // Handovers (V3): same fresh-load problem — re-render
    // now the flags are known, or a fresh load with the flag
    // OFF would leave the forms visible until the next refresh.
    if (lastHandoversData !== null || lastHandoversError) renderHandovers(lastHandoversData, lastHandoversError, lastHandoversRole, lastHandoversUserId);
    // Help matching (V3): same fresh-load problem — re-render
    // now the flags are known, or a fresh load with the flag
    // OFF would leave the forms visible until the next refresh.
    if (lastHelpMatchingData !== null || lastHelpMatchingError) renderHelpMatching(lastHelpMatchingData.offers, lastHelpMatchingData.requests, lastHelpMatchingError.offers, lastHelpMatchingError.requests, lastHelpMatchingRole, lastHelpMatchingUserId);
    // Shared errands (V3): same fresh-load problem — re-render
    // now the flags are known, or a fresh load with the flag
    // OFF would leave the form visible until the next refresh.
    if (lastSharedErrandsData !== null || lastSharedErrandsError) renderSharedErrands(lastSharedErrandsData.errands, lastSharedErrandsData.runs, lastSharedErrandsError.errands, lastSharedErrandsError.runs, lastSharedErrandsRole, lastSharedErrandsUserId);
    // Carpooling (V3): same fresh-load problem — re-render
    // now the flags are known, or a fresh load with the flag
    // OFF would leave the form visible until the next refresh.
    if (lastCarpoolingData !== null || lastCarpoolingError) renderCarpooling(lastCarpoolingData, lastCarpoolingError, lastCarpoolingRole, lastCarpoolingUserId);
    // Borrowing (V3): same fresh-load problem — re-render
    // now the flags are known, or a fresh load with the flag
    // OFF would leave the form visible until the next refresh.
    if (lastBorrowingItemsData !== null || lastBorrowingItemsError) renderBorrowing(lastBorrowingItemsData, lastBorrowingRequestsData, lastBorrowingItemsError, lastBorrowingRequestsError, lastBorrowingRole, lastBorrowingUserId);
    // Shared things (V3): same fresh-load problem — re-render
    // now the flags are known, or a fresh load with the flag
    // OFF would leave the form visible until the next refresh.
    if (lastSharedThingsData !== null || lastSharedThingsError) renderSharedThings(lastSharedThingsData, lastSharedThingBookingsData, lastSharedThingsError, lastSharedThingBookingsError, lastSharedThingsRole, lastSharedThingsUserId);
    // Group orders (V3): same fresh-load problem — re-render
    // now the flags are known, or a fresh load with the flag
    // OFF would leave the form visible until the next refresh.
    if (lastGroupOrdersData !== null || lastGroupOrdersError) renderGroupOrders(lastGroupOrdersData, lastGroupOrdersError, lastGroupOrdersRole, lastGroupOrdersUserId);
    // Gifts and surprises (V3): same fresh-load problem —
    // re-render now the flags are known, or a fresh load
    // with the flag OFF would leave the form visible until
    // the next refresh.
    if (lastGiftsData !== null || lastGiftsError) renderGifts(lastGiftsData, lastGiftsError, lastGiftsRole, lastGiftsUserId);
    // Mutual introductions (V3): same fresh-load problem —
    // re-render now the flags are known, or a fresh load
    // with the flag OFF would leave the form visible until
    // the next refresh.
    if (lastIntroductionsData !== null || lastIntroductionsError) renderIntroductions(lastIntroductionsData, lastIntroductionsError, lastIntroductionsRole, lastIntroductionsUserId);
    // Agree a backup plan in advance (§11 V2 fix pass): the
    // proposal detail renders before the flags load, so the Backup
    // plan section was last decided on the previous load's flags
    // (or none, on a fresh load) — re-run it now the flags are
    // known, or a fresh load with the flag ON would leave the
    // section hidden until the proposal is re-opened.
    if (selectedProposalId) {
      const sel = postsCache.find((p) => p.id === selectedProposalId);
      if (sel) updateBackupProposalSection(sel);
    }
    // Private limits (§11 V2): the caller's own limits row.
    renderLimits(limitsRes.data, limitsRes.error);
    // Free is not the same as willing (§11 V2): the caller's own
    // may-accept.
    renderMayAccept(mayAcceptRes.data, mayAcceptRes.error);
    // Audit: RLS returns rows only to Owner/Admin; anyone else sees [].
    // G5: rows now say who did what to whom, in plain words.
    // G8: role_assigned rows carry only the role id in details, so
    // the name is resolved from the roles list just loaded.
    const audit = settingsAudit;
    const roleNames = {};
    for (const r of (rolesCache || [])) roleNames[r.id] = r.name;
    renderList("list-audit", formatAuditEntries(audit, displayNames, roleNames), auditError ? "Could not load the audit log: " + auditError.message + " Reload the page to try again." : "No audit entries visible (Owner/Admin only, or none yet).");
    // My scopes: own row only, by RLS.
    const scope = settingsScope;
    document.getElementById("scope-free-busy").checked = scope ? scope.share_free_busy : true;
    document.getElementById("scope-titles").checked = scope ? scope.share_event_titles : false;
    document.getElementById("scope-location").checked = scope ? scope.share_location : false;
    document.getElementById("scope-photos").checked = scope ? scope.share_photos : false;
    document.getElementById("scope-quiet-start").value = scope && scope.quiet_hours_start ? scope.quiet_hours_start : "";
    document.getElementById("scope-quiet-end").value = scope && scope.quiet_hours_end ? scope.quiet_hours_end : "";
    // Structured pings (V2): per-group ping toggle, default on when no
    // scope row exists yet (or the column is missing from an old row).
    // Ping-toggle fix (7 Nov 2026): when the value is unknown (the
    // scope load failed), the checkbox is disabled and says so —
    // it must never silently show the default on, or a later save
    // would clobber a saved off.
    const pingBox = document.getElementById("scope-ping");
    if (pingKnown) {
      pingBox.checked = scope ? scope.ping_enabled !== false : true;
      pingBox.disabled = false;
    } else {
      pingBox.disabled = true;
      setText("settings-status", "Could not load your ping setting for this group — reload the page to try again. Your other scopes are shown as saved.");
    }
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
        // G13: member-invites toggle for this group. The checkbox
        // state comes from the memberships query (groups embed);
        // the change itself is saved by the listener wired once at
        // setup, via a direct groups update (Owner-only by RLS).
        const ami = document.getElementById("allow-member-invites");
        if (ami) ami.checked = !!(selectedMembership() && selectedMembership().groups && selectedMembership().groups.allow_member_invites);
      }
    }
  } else {
    renderList("list-members", [], "Select a group to see its members.");
    renderList("list-audit", [], "Select a group to see its audit log.");
    rolesCache = [];
    overridesCache = [];
    autoConfirmDraft = null;
    autoConfirmDraftGroupId = null;
    editingAutoRuleId = null;
    renderCustomRoles(null, {});
    renderOverrides([], {}, null, user.id);
    renderAutoConfirmRules();
    renderGroupAutoConfirmRules();
    renderFeatureFlags(null, null, null);
    renderLimits(null, null);
    renderMayAccept(null, null);
    updateScopesExplainer(null);
    const manage = document.getElementById("group-manage");
    if (manage) manage.hidden = true;
  }
  // Muse access: my board tokens (metadata only — the plaintext token
  // is never stored, so it cannot be listed here again).
  if (user) {
    const tokensResult = selectedGroupId ? { data: settingsTokens, error: settingsTokensError } : await client.from("board_tokens").select("id, name, group_id, revoked_at, last_used_at, created_at").eq("user_id", user.id).order("created_at", { ascending: false });
    const tokens = tokensResult.data;
    const ul = document.getElementById("list-board-tokens");
    ul.replaceChildren();
    if (tokensResult.error) {
      const li = document.createElement("li");
      li.textContent = "Could not load board tokens: " + tokensResult.error.message + " Reload the page to try again.";
      ul.appendChild(li);
    } else if (!tokens || tokens.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No board tokens yet.";
      ul.appendChild(li);
    }
    for (const t of (tokens || [])) {
      const li = document.createElement("li");
      li.textContent = t.name + " — " + (t.group_id ? "one group" : "all my groups") + " — created " + formatWhen(t.created_at) + (t.last_used_at ? " — last used " + formatWhen(t.last_used_at) : " — never used") + (t.revoked_at ? " — REVOKED" : "");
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
    const invitesResult = selectedGroupId ? { data: settingsInvites, error: settingsInvitesError } : await client.from("platform_invites").select("id, name, max_uses, uses, expires_at, revoked_at, created_at").eq("created_by", user.id).order("created_at", { ascending: false });
    const invites = invitesResult.data;
    const ul2 = document.getElementById("list-platform-invites");
    ul2.replaceChildren();
    if (invitesResult.error) {
      const li = document.createElement("li");
      li.textContent = "Could not load platform invite codes: " + invitesResult.error.message + " Reload the page to try again.";
      ul2.appendChild(li);
    } else if (!invites || invites.length === 0) {
      const li = document.createElement("li");
      li.textContent = "No platform invite codes yet.";
      ul2.appendChild(li);
    }
    for (const inv of (invites || [])) {
      const li = document.createElement("li");
      li.textContent = inv.name + " — uses " + inv.uses + "/" + inv.max_uses + " — expires " + formatWhen(inv.expires_at) + (inv.revoked_at ? " — REVOKED" : "");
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
  // Group invites for the selected group. RLS shows Owners/Admins
  // every invite and members only their own (and only when the
  // group allows member invites, migration 010). Revoking deletes
  // the invite row, because group_invites has no revoked_at column;
  // the token stops working immediately. Tokens are never shown
  // here, only metadata.
  {
    const ul = document.getElementById("list-group-invites");
    if (ul) {
      ul.replaceChildren();
      if (!selectedGroupId) {
        const li = document.createElement("li"); li.textContent = "Select a group to see its invites."; ul.appendChild(li);
      } else {
        const ginv = settingsGinv;
        if (settingsGinvError) {
          const li = document.createElement("li"); li.textContent = "Could not load group invites: " + settingsGinvError.message + " Reload the page to try again."; ul.appendChild(li);
        } else if (!ginv || ginv.length === 0) {
          const li = document.createElement("li"); li.textContent = "No group invites you can see. Owners and Admins see every invite; members see only the invites they created (when the group allows member invites)."; ul.appendChild(li);
        }
        for (const inv of (ginv || [])) {
          const li = document.createElement("li");
          li.textContent = "Invite — uses " + inv.uses + "/" + inv.max_uses + " — expires " + formatWhen(inv.expires_at) + " ";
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
  // Focus pass: home renders again now that every cache it reads —
  // expenses, errands, availability, household and flags — has loaded.
  // renderCatchup() already rendered it early (before those loads),
  // so this is the refresh that fills it in.
  renderHome();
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
  el.textContent = lastRefreshAt ? ("Last updated " + formatWhen(lastRefreshAt.toISOString()) + ".") : "Not updated yet.";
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
    renderList("list-notifications", [], "Could not load notifications.");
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
        setText("add-friend-status", upErr ? "Could not block: " + upErr.message : "Friend blocked. They stay in shared groups until an Owner removes them from a group — blocking is not group removal. They also can't join a group you're in through an invite; only an Owner can add them back.");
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
  if (!configured) { setText("create-group-status", "Configure Supabase first."); return; }
  const name = document.getElementById("group-name").value.trim();
  const handle = document.getElementById("group-handle").value.trim();
  if (!name) { setText("create-group-status", "Group name is required."); return; }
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
  if (!configured) { setText("create-invite-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("create-invite-status", "Sign in and select a group first."); return; }
  const btn = e.target;
  if (btn.disabled) return;
  btn.disabled = true;
  setText("create-invite-status", "Creating invite… please wait.");
  // G13: invites go through board-proxy (create-group-invite), not a
  // direct PostgREST insert — the proxy enforces allow_member_invites
  // (Owner/Admin always; a Member only when the group allows it),
  // hashes the token server-side, and writes an audit row. RLS
  // enforces the same condition on the direct path (migration 010),
  // so the two paths cannot disagree.
  const token = randomTokenHex();
  const { error } = await callBoardProxy({ action: "create-group-invite", group_id: selectedGroupId, token });
  btn.disabled = false;
  if (error) {
    setText("create-invite-status", error.code === "forbidden" ? "Members can't invite in this group — only the Owner or an Admin can invite, unless the group allows member invites." : "Could not create invite: " + error.message);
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
  if (!configured) { setText("join-status", "Configure Supabase first."); return; }
  const token = document.getElementById("join-token").value.trim();
  if (!token) { setText("join-status", "Paste an invite token first."); return; }
  setText("join-status", "Joining…");
  const { data, error } = await callFunction("invite-accept", { token });
  if (error || !data || !data.group_id) {
    // G13: invite-accept error codes are not plain language on their
    // own — translate the ones a joiner can hit.
    const code = error ? error.message : "";
    const plain = code === "invite_blocked" ? "You are blocked by a member of this group — ask a group Owner or Admin to add you back."
      : code === "invite_not_applicable" ? "You can't re-join this group with an invite — ask the group Owner to add you back."
      : code === "invite_expired" ? "That invite has expired — ask for a fresh one."
      : code === "invite_exhausted" ? "That invite has already been used — ask for a fresh one."
      : code === "invalid_token" ? "That invite token doesn't match any group invite — check it and try again."
      : "Could not join: " + (error ? error.message : "unknown error");
    setText("join-status", plain);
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
    // Permission per request (§11 V2): Refresh is an explicit user
    // request for fresh data — reset the per-proposal guard so the
    // permissions section actually re-fetches (the guard exists to
    // avoid refetching on automatic loadAlls, not to defeat an
    // explicit refresh). Scoped to this section only.
    planPermissionsForProposal = null;
    // "I can come if…" (§11 V2, T30b): same guard-reset for the RSVP
    // summary — an external change (another Muse resolving a
    // condition) must show up on Refresh, not only on a reload.
    rsvpSummaryForProposal = null;
    await loadAll();
    await loadSharedLists();
    await loadTaskLists();
    await loadExpenses();
    await loadTripItineraries();
    await loadReminders();
    await loadHolds();
    await loadMyAvailability();
    await loadMemories();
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
  // STEP 0 fix (7 Nov 2026 budget-fidelity fix): the budget goes
  // on the wire as the raw validated string, never a float — a 40.00
  // typed in the live app was once stored as 39.99 (Number() on a
  // type="number" input turned it into 39.9900016784668). The server
  // validates ≤2dp, ≥0 (parseBudgetLimit accepts strings).
  if (budgetRaw !== "") {
    if (!/^\d+(\.\d{1,2})?$/.test(budgetRaw.trim())) { setText("create-proposal-status", "The budget must be 0 or more with at most 2 decimals, like 40.00."); return; }
    data.budget = budgetRaw.trim();
  }
  // Permission per request (§11 V2): the overnight fact is
  // declared here, by the proposer — a ticked box means the plan
  // is an overnight trip. Unticked sends nothing (a day plan is
  // the default); the server validates the flag when present.
  const overnightChecked = document.getElementById("proposal-overnight") ? document.getElementById("proposal-overnight").checked : false;
  if (overnightChecked) data.overnight = true;
  // Someone has to stay home (V3): a plan can declare it uses a
  // shared resource — the select only ever offers live exclusive
  // limits (renderHousehold fills it), so the server's
  // invalid_resource refusal should never fire from here.
  const resourceId = document.getElementById("proposal-resource") ? document.getElementById("proposal-resource").value : "";
  if (resourceId) data.household_resource_id = resourceId;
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

// Plans that change get re-checked (§11 V2): edit the selected
// proposal from the Proposal screen. The budget goes on the wire as
// the raw validated string, never a float (the 40.00 → 39.99 bug
// class from the propose form). Only fields that carry a value are
// sent; a cleared field sends null for that key (so the server
// clears it), and a field the proposal never had is omitted. On
// success the post in postsCache is replaced from the response and
// the board re-renders first, then loadAll() — the section-first
// rule, so the changed line shows at once instead of after a reload.
document.getElementById("form-edit-proposal").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("edit-proposal-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedProposalId) { setText("edit-proposal-status", "Sign in and select a proposal first."); return; }
  const proposal = postsCache.find((p) => p.id === selectedProposalId);
  if (!proposal) { setText("edit-proposal-status", "Select a proposal first."); return; }
  const title = document.getElementById("edit-proposal-title").value.trim();
  if (!title) { setText("edit-proposal-status", "Proposal title is required."); return; }
  const body = document.getElementById("edit-proposal-body") ? document.getElementById("edit-proposal-body").value.trim() : "";
  const venue = document.getElementById("edit-proposal-venue").value.trim();
  const starts = document.getElementById("edit-proposal-starts").value;
  const ends = document.getElementById("edit-proposal-ends").value;
  const deadline = document.getElementById("edit-proposal-deadline") ? document.getElementById("edit-proposal-deadline").value : "";
  const budgetRaw = document.getElementById("edit-proposal-budget").value;
  const data = {};
  if (starts) data.starts_at = new Date(starts).toISOString();
  if (ends) data.ends_at = new Date(ends).toISOString();
  if (!data.starts_at || !data.ends_at) { setText("edit-proposal-status", "A proposal needs a start and end time — pick both before saving."); return; }
  if (new Date(data.ends_at) <= new Date(data.starts_at)) { setText("edit-proposal-status", "A proposal needs an end time after its start time."); return; }
  if (venue) data.venue = venue;
  else if (proposal.data && proposal.data.venue) data.venue = null;
  if (budgetRaw !== "") {
    if (!/^\d+(\.\d{1,2})?$/.test(budgetRaw.trim())) { setText("edit-proposal-status", "The budget must be 0 or more with at most 2 decimals, like 40.00."); return; }
    data.budget = budgetRaw.trim();
  } else if (proposal.data && proposal.data.budget !== undefined && proposal.data.budget !== null) data.budget = null;
  if (deadline) data.deadline_at = new Date(deadline).toISOString();
  else if (proposal.data && proposal.data.deadline_at) data.deadline_at = null;
  const overnightChecked = document.getElementById("edit-proposal-overnight") ? document.getElementById("edit-proposal-overnight").checked : false;
  if (overnightChecked) data.overnight = true;
  else if (proposal.data && proposal.data.overnight === true) data.overnight = null;
  // Someone has to stay home (V3): the resource select only ever
  // offers live exclusive limits; clearing it sends null.
  const editResourceId = document.getElementById("edit-proposal-resource") ? document.getElementById("edit-proposal-resource").value : "";
  if (editResourceId) data.household_resource_id = editResourceId;
  else if (proposal.data && proposal.data.household_resource_id) data.household_resource_id = null;
  const wasConfirmed = proposal.status === "confirmed";
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("edit-proposal-status", "Saving changes…");
  // The button restores as soon as the proxy call returns — the
  // reload below runs after it, so the button never sits on
  // "Saving…" while the status already says saved.
  let saved = false;
  await withBusy(submitBtn, "Saving…", async () => {
    const { data: result, error } = await callBoardProxy({ action: "edit-proposal", post_id: selectedProposalId, title, body: body || null, data });
    if (error) {
      setText("edit-proposal-status", "Could not save changes: " + error.message);
      return;
    }
    const updated = result && result.post ? result.post : null;
    const changed = (result && Array.isArray(result.changed)) ? result.changed : [];
    dirtyEditProposal = false;
    editProposalForId = null;
    if (updated) {
      const idx = postsCache.findIndex((p) => p.id === updated.id);
      if (idx !== -1) postsCache[idx] = updated;
    }
    setText("edit-proposal-status", changed.length > 0 && wasConfirmed ? "Plan updated — the confirmation was voided, it needs re-checking." : changed.length > 0 ? "Plan updated — it needs re-checking." : "Plan updated.");
    saved = true;
  });
  if (saved) { renderBoardPosts(); await loadAll(); }
});
document.getElementById("form-edit-proposal").addEventListener("input", () => { dirtyEditProposal = true; });
document.getElementById("form-edit-proposal").addEventListener("change", () => { dirtyEditProposal = true; });
document.getElementById("edit-proposal-cancel").addEventListener("click", () => {
  const proposal = postsCache.find((p) => p.id === selectedProposalId);
  if (proposal) {
    dirtyEditProposal = false;
    editProposalForId = null;
    fillEditProposalForm(proposal);
  }
  setText("edit-proposal-status", "");
});

// Agree a backup plan in advance (§11 V2): set, clear, or switch
// the selected proposal's backup plan from the Proposal screen.
// The budget goes on the wire as the raw validated string, never a
// float (the 40.00 → 39.99 bug class from the propose form). Only
// fields that carry a value are sent. On success the post in
// postsCache is replaced from the response and the board
// re-renders first, then loadAll() — the section-first rule, so
// the backup line shows at once instead of after a reload.
document.getElementById("form-set-fallback").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("backup-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedProposalId) { setText("backup-status", "Sign in and select a proposal first."); return; }
  const proposal = postsCache.find((p) => p.id === selectedProposalId);
  if (!proposal) { setText("backup-status", "Select a proposal first."); return; }
  const title = document.getElementById("backup-title").value.trim();
  if (!title) { setText("backup-status", "Backup title is required."); return; }
  const body = document.getElementById("backup-body") ? document.getElementById("backup-body").value.trim() : "";
  const trigger = document.getElementById("backup-trigger").value;
  const minRaw = document.getElementById("backup-min-headcount").value.trim();
  let minHeadcount = null;
  if (trigger === "low_attendance") {
    if (!/^\d+$/.test(minRaw) || Number(minRaw) < 1 || Number(minRaw) > 100) { setText("backup-status", "For too few people, say how many people are needed — a whole number from 1 to 100."); return; }
    minHeadcount = Number(minRaw);
  }
  const venue = document.getElementById("backup-venue").value.trim();
  const starts = document.getElementById("backup-starts").value;
  const ends = document.getElementById("backup-ends").value;
  const budgetRaw = document.getElementById("backup-budget").value;
  const terms = {};
  if (!starts || !ends) { setText("backup-status", "A backup plan needs a start and end time — pick both before saving."); return; }
  terms.starts_at = new Date(starts).toISOString();
  terms.ends_at = new Date(ends).toISOString();
  if (new Date(terms.ends_at) <= new Date(terms.starts_at)) { setText("backup-status", "A backup plan needs an end time after its start time."); return; }
  if (venue) terms.venue = venue;
  if (budgetRaw !== "") {
    if (!/^\d+(\.\d{1,2})?$/.test(budgetRaw.trim())) { setText("backup-status", "The budget must be 0 or more with at most 2 decimals, like 20.00."); return; }
    terms.budget = budgetRaw.trim();
  }
  const overnightChecked = document.getElementById("backup-overnight") ? document.getElementById("backup-overnight").checked : false;
  if (overnightChecked) terms.overnight = true;
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("backup-status", "Saving backup plan…");
  // The button restores as soon as the proxy call returns — the
  // reload below runs after it, so the button never sits on
  // "Saving…" while the status already says saved.
  let saved = false;
  await withBusy(submitBtn, "Saving…", async () => {
    const payload = { action: "set-fallback", post_id: selectedProposalId, title, body: body || null, trigger, terms };
    if (minHeadcount !== null) payload.min_headcount = minHeadcount;
    const { data: result, error } = await callBoardProxy(payload);
    if (error) {
      setText("backup-status", "Could not save backup plan: " + error.message);
      return;
    }
    const updated = result && result.post ? result.post : null;
    dirtyBackupProposal = false;
    backupProposalForId = null;
    if (updated) {
      const idx = postsCache.findIndex((p) => p.id === updated.id);
      if (idx !== -1) postsCache[idx] = updated;
      // Refresh the form and the summary line at once from the
      // response, before the reload: the line used to stay stale
      // ("No backup plan agreed yet.") until the proposal was
      // re-opened.
      fillBackupForm(updated);
    }
    setText("backup-status", "Backup plan saved.");
    saved = true;
  });
  if (saved) { renderBoardPosts(); await loadAll(); }
});
document.getElementById("form-set-fallback").addEventListener("input", () => { dirtyBackupProposal = true; });
document.getElementById("form-set-fallback").addEventListener("change", () => { dirtyBackupProposal = true; });
document.getElementById("backup-trigger").addEventListener("change", () => { updateBackupTriggerField(); });
document.getElementById("backup-clear").addEventListener("click", async () => {
  if (!configured) { setText("backup-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedProposalId) { setText("backup-status", "Sign in and select a proposal first."); return; }
  const proposal = postsCache.find((p) => p.id === selectedProposalId);
  if (!proposal) { setText("backup-status", "Select a proposal first."); return; }
  const btn = document.getElementById("backup-clear");
  setText("backup-status", "Clearing backup plan…");
  let saved = false;
  await withBusy(btn, "Clearing…", async () => {
    const { data: result, error } = await callBoardProxy({ action: "set-fallback", post_id: selectedProposalId, clear: true });
    if (error) {
      setText("backup-status", "Could not clear backup plan: " + error.message);
      return;
    }
    const updated = result && result.post ? result.post : null;
    dirtyBackupProposal = false;
    backupProposalForId = null;
    if (updated) {
      const idx = postsCache.findIndex((p) => p.id === updated.id);
      if (idx !== -1) postsCache[idx] = updated;
      fillBackupForm(updated);
    }
    setText("backup-status", "Backup plan cleared.");
    saved = true;
  });
  if (saved) { renderBoardPosts(); await loadAll(); }
});
document.getElementById("backup-switch").addEventListener("click", async () => {
  if (!configured) { setText("backup-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedProposalId) { setText("backup-status", "Sign in and select a proposal first."); return; }
  const proposal = postsCache.find((p) => p.id === selectedProposalId);
  if (!proposal) { setText("backup-status", "Select a proposal first."); return; }
  const wasConfirmed = proposal.status === "confirmed";
  const btn = document.getElementById("backup-switch");
  setText("backup-status", "Switching to the backup plan…");
  let saved = false;
  await withBusy(btn, "Switching…", async () => {
    const { data: result, error } = await callBoardProxy({ action: "switch-fallback", post_id: selectedProposalId });
    if (error) {
      // A second tap while the reload was still running: the first
      // switch already landed (409 fallback_already_active), so
      // the fallback IS active — say so instead of showing an
      // error for a switch that happened.
      if (error.code === "fallback_already_active") {
        setText("backup-status", wasConfirmed ? "Switched to the backup plan — the confirmation was voided, it needs re-checking." : "Switched to the backup plan — it needs re-checking.");
        const cached = postsCache.find((p) => p.id === selectedProposalId);
        if (cached) fillBackupForm(cached);
        saved = true;
        return;
      }
      setText("backup-status", "Could not switch: " + error.message);
      return;
    }
    const updated = result && result.post ? result.post : null;
    dirtyBackupProposal = false;
    backupProposalForId = null;
    if (updated) {
      const idx = postsCache.findIndex((p) => p.id === updated.id);
      if (idx !== -1) postsCache[idx] = updated;
      fillBackupForm(updated);
    }
    setText("backup-status", wasConfirmed ? "Switched to the backup plan — the confirmation was voided, it needs re-checking." : "Switched to the backup plan — it needs re-checking.");
    saved = true;
  });
  if (saved) { renderBoardPosts(); await loadAll(); }
});

// Polls (V2): create a poll from the Board screen. Option keys are
// derived from the labels (lowercase, spaces to _, other characters
// dropped) — the server validates uniqueness and shape, and its
// refusal is shown inline, never as an alert. The rule select maps
// to the server's decision_rule; most_votes_by requires a deadline,
// and the server refuses the combination — the form warns first so
// a human does not have to learn it from an error.
document.getElementById("form-create-poll").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("create-poll-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("create-poll-status", "Sign in and select a group first."); return; }
  const title = document.getElementById("poll-title").value.trim();
  if (!title) { setText("create-poll-status", "A poll needs a question."); return; }
  const rawLines = document.getElementById("poll-options").value.split("\n").map((s) => s.trim()).filter(Boolean);
  if (rawLines.length < 2 || rawLines.length > 10) { setText("create-poll-status", "A poll needs 2 to 10 options, one per line."); return; }
  const options = rawLines.map((label) => ({
    key: label.toLowerCase().replace(/\s+/g, "_").replace(/[^a-z0-9_-]/g, "").slice(0, 20) || "opt",
    label: label.slice(0, 80),
  }));
  const keys = new Set(options.map((o) => o.key));
  if (keys.size !== options.length) { setText("create-poll-status", "Two options would get the same short key — make their first words different."); return; }
  const deadlineRaw = document.getElementById("poll-deadline") ? document.getElementById("poll-deadline").value : "";
  const ruleType = document.getElementById("poll-rule") ? document.getElementById("poll-rule").value : "";
  if (ruleType === "most_votes_by" && !deadlineRaw) { setText("create-poll-status", "“Most votes by the deadline” needs a deadline — set one, or pick another rule."); return; }
  if (deadlineRaw && new Date(deadlineRaw) <= new Date()) { setText("create-poll-status", "The deadline must be in the future."); return; }
  let decision_rule = null;
  if (ruleType === "first_to") {
    const th = Number(document.getElementById("poll-threshold") ? document.getElementById("poll-threshold").value : "2");
    if (!Number.isInteger(th) || th < 1 || th > 50) { setText("create-poll-status", "The first-to threshold must be a whole number from 1 to 50."); return; }
    decision_rule = { type: "first_to", threshold: th };
  } else if (ruleType) decision_rule = { type: ruleType };
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("create-poll-status", "Creating poll…");
  await withBusy(submitBtn, "Creating…", async () => {
    const body = { action: "create-poll", group_id: selectedGroupId, title, options };
    if (deadlineRaw) body.deadline = new Date(deadlineRaw).toISOString();
    if (decision_rule) body.decision_rule = decision_rule;
    const { data: result, error } = await callBoardProxy(body);
    const post = result && result.post ? result.post : null;
    if (error || !post) {
      setText("create-poll-status", "Could not create poll: " + (error ? error.message : "unknown error"));
      return;
    }
    selectedProposalId = post.id;
    const form = document.getElementById("form-create-poll");
    if (form) form.reset();
    setText("create-poll-status", "Poll created.");
    await loadAll();
  });
});

document.getElementById("form-create-recurrence").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("create-recurrence-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("create-recurrence-status", "Sign in and select a group first."); return; }
  const title = document.getElementById("recurrence-title").value.trim();
  if (!title) { setText("create-recurrence-status", "A recurring plan needs a title."); return; }
  const cadence = document.getElementById("recurrence-cadence").value;
  const startsRaw = document.getElementById("recurrence-starts").value;
  const endsRaw = document.getElementById("recurrence-ends").value;
  if (!startsRaw || !endsRaw) { setText("create-recurrence-status", "The first occurrence needs a start and end time."); return; }
  if (new Date(endsRaw) <= new Date(startsRaw)) { setText("create-recurrence-status", "The first occurrence must end after it starts."); return; }
  if (new Date(startsRaw) <= new Date()) { setText("create-recurrence-status", "The first occurrence must be in the future."); return; }
  const endsAtRaw = document.getElementById("recurrence-ends-at").value;
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("create-recurrence-status", "Creating recurring plan…");
  await withBusy(submitBtn, "Creating…", async () => {
    const body = { action: "create-recurrence", group_id: selectedGroupId, title,
      body: document.getElementById("recurrence-body").value.trim() || undefined,
      venue: document.getElementById("recurrence-venue").value.trim() || undefined,
      cadence, anchor_start: new Date(startsRaw).toISOString(), anchor_end: new Date(endsRaw).toISOString() };
    if (cadence === "weekly" || cadence === "monthly_nth") body.weekday = Number(document.getElementById("recurrence-weekday").value);
    if (cadence === "monthly_nth") body.nth = Number(document.getElementById("recurrence-nth").value);
    if (cadence === "monthly_day") body.day_of_month = Number(document.getElementById("recurrence-day").value);
    if (endsAtRaw) body.ends_at = endsAtRaw;
    const { data: result, error } = await callBoardProxy(body);
    if (error || !result || !result.recurrence) {
      setText("create-recurrence-status", "Could not create recurring plan: " + (error ? error.message : "unknown error"));
      return;
    }
    const form = document.getElementById("form-create-recurrence");
    if (form) form.reset();
    setText("create-recurrence-status", "Recurring plan created — its next occurrence is " + (result.recurrence.next_occurrence_at ? formatDateTime(result.recurrence.next_occurrence_at) : "not scheduled") + ".");
    await loadAll();
  });
});

// Shared lists (V2): create a named collection of items.
document.getElementById("form-create-list").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("create-list-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("create-list-status", "Sign in and select a group first."); return; }
  const title = document.getElementById("list-title").value.trim();
  if (!title) { setText("create-list-status", "A list needs a title."); return; }
  if (title.length > 200) { setText("create-list-status", "A list title is 1 to 200 characters."); return; }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("create-list-status", "Creating list…");
  await withBusy(submitBtn, "Creating…", async () => {
    const { data: result, error } = await callBoardProxy({ action: "create-list", group_id: selectedGroupId, title });
    if (error || !result || !result.list) {
      setText("create-list-status", "Could not create list: " + (error ? error.message : "unknown error"));
      return;
    }
    const form = document.getElementById("form-create-list");
    if (form) form.reset();
    setText("create-list-status", "List created — " + result.list.title + ".");
    await loadSharedLists();
    await loadAll();
  });
});

// Tasks & checklists (V2): create a named collection of tasks.
document.getElementById("form-create-task-list").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("create-task-list-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("create-task-list-status", "Sign in and select a group first."); return; }
  const title = document.getElementById("task-list-title").value.trim();
  if (!title) { setText("create-task-list-status", "A task list needs a title."); return; }
  if (title.length > 200) { setText("create-task-list-status", "A task list title is 1 to 200 characters."); return; }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("create-task-list-status", "Creating task list…");
  await withBusy(submitBtn, "Creating…", async () => {
    const { data: result, error } = await callBoardProxy({ action: "create-task-list", group_id: selectedGroupId, title });
    if (error || !result || !result.task_list) {
      setText("create-task-list-status", "Could not create task list: " + (error ? error.message : "unknown error"));
      return;
    }
    const form = document.getElementById("form-create-task-list");
    if (form) form.reset();
    setText("create-task-list-status", "Task list created — " + result.task_list.title + ".");
    await loadTaskLists();
    await loadAll();
  });
});

// Trip itineraries (V2): create a named collection of stops, or
// save an edit loaded by an itinerary row's Edit button.
document.getElementById("itinerary-cancel-edit").addEventListener("click", () => {
  resetItineraryForm();
  setText("create-itinerary-status", "Edit cancelled.");
});
document.getElementById("form-create-itinerary").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("create-itinerary-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("create-itinerary-status", "Sign in and select a group first."); return; }
  const title = document.getElementById("itinerary-title").value.trim();
  if (!title) { setText("create-itinerary-status", "An itinerary needs a title."); return; }
  if (title.length > 200) { setText("create-itinerary-status", "An itinerary title is 1 to 200 characters."); return; }
  const destination = document.getElementById("itinerary-destination").value.trim();
  if (destination.length > 200) { setText("create-itinerary-status", "A destination is at most 200 characters."); return; }
  const startsOn = document.getElementById("itinerary-starts-on").value || null;
  const endsOn = document.getElementById("itinerary-ends-on").value || null;
  if (startsOn && endsOn && endsOn < startsOn) { setText("create-itinerary-status", "The end date must be on or after the start date."); return; }
  const note = document.getElementById("itinerary-note").value.trim();
  if (note.length > 500) { setText("create-itinerary-status", "A note is at most 500 characters."); return; }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  const isEdit = editingItineraryId !== null;
  setText("create-itinerary-status", isEdit ? "Saving itinerary…" : "Creating itinerary…");
  await withBusy(submitBtn, "Saving…", async () => {
    const body = isEdit
      ? { action: "edit-itinerary", itinerary_id: editingItineraryId, title, destination: destination || null, starts_on: startsOn, ends_on: endsOn, note: note || null }
      : { action: "create-itinerary", group_id: selectedGroupId, title, destination: destination || undefined, starts_on: startsOn || undefined, ends_on: endsOn || undefined, note: note || undefined };
    const { data: result, error } = await callBoardProxy(body);
    if (error || !result || !result.itinerary) {
      setText("create-itinerary-status", "Could not save itinerary: " + (error ? error.message : "unknown error"));
      return;
    }
    resetItineraryForm();
    setText("create-itinerary-status", isEdit ? "Itinerary saved — " + result.itinerary.title + "." : "Itinerary created — " + result.itinerary.title + ".");
    await loadTripItineraries();
    await loadAll();
  });
});

// Reminders (display) (V2): create a dated (or undated) nudge, or
// save an edit loaded by a reminder row's Edit button. The form is
// static HTML outside the rendered list, so a realtime refresh
// cannot wipe it — but the dirty flag still guards the assignee
// select repopulation (see populateReminderForm), the same pattern
// as the expense form.
document.getElementById("form-create-reminder").addEventListener("input", () => { reminderFormDirty = true; });
document.getElementById("form-create-reminder").addEventListener("change", () => { reminderFormDirty = true; });
document.getElementById("reminder-cancel-edit").addEventListener("click", () => {
  resetReminderForm();
  setText("create-reminder-status", "Edit cancelled.");
});
document.getElementById("form-create-reminder").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("create-reminder-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("create-reminder-status", "Sign in and select a group first."); return; }
  const title = document.getElementById("reminder-title").value.trim();
  if (!title) { setText("create-reminder-status", "A reminder needs a title."); return; }
  if (title.length > 200) { setText("create-reminder-status", "A reminder title is 1 to 200 characters."); return; }
  const dueDate = document.getElementById("reminder-due-date").value || null;
  if (dueDate && !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) { setText("create-reminder-status", "The due date must be a date, like 2027-05-20."); return; }
  const assigneeId = document.getElementById("reminder-assignee").value || null;
  const note = document.getElementById("reminder-note").value.trim();
  if (note.length > 500) { setText("create-reminder-status", "A note is at most 500 characters."); return; }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  const isEdit = editingReminderId !== null;
  setText("create-reminder-status", isEdit ? "Saving reminder…" : "Adding reminder…");
  await withBusy(submitBtn, "Saving…", async () => {
    const body = isEdit
      ? { action: "edit-reminder", reminder_id: editingReminderId, title, note: note || null, due_date: dueDate, assignee_id: assigneeId }
      : { action: "create-reminder", group_id: selectedGroupId, title, note: note || undefined, due_date: dueDate || undefined, assignee_id: assigneeId || undefined };
    const { data: result, error } = await callBoardProxy(body);
    if (error || !result || !result.reminder) {
      setText("create-reminder-status", "Could not save reminder: " + (error ? error.message : "unknown error"));
      return;
    }
    resetReminderForm();
    setText("create-reminder-status", isEdit ? "Reminder saved — " + result.reminder.title + "." : "Reminder added — " + result.reminder.title + ".");
    await loadReminders();
    await loadAll();
  });
});

// Short holds while deciding (§11 V2): place a hold on a member's
// time. The form is static HTML outside the rendered list, so a
// realtime refresh cannot wipe it — the dirty flag guards the
// member-select repopulation (the reminder-form pattern).
document.getElementById("form-place-hold").addEventListener("input", () => { holdFormDirty = true; });
document.getElementById("form-place-hold").addEventListener("change", () => { holdFormDirty = true; });
document.getElementById("form-place-hold").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("create-hold-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("create-hold-status", "Sign in and select a group first."); return; }
  const userId = document.getElementById("hold-user").value || null;
  if (!userId) { setText("create-hold-status", "Pick who to hold a time for."); return; }
  const startsRaw = document.getElementById("hold-starts").value;
  const endsRaw = document.getElementById("hold-ends").value;
  if (!startsRaw || !endsRaw) { setText("create-hold-status", "A hold needs a start and end time."); return; }
  const starts = new Date(startsRaw);
  const ends = new Date(endsRaw);
  if (isNaN(starts) || isNaN(ends)) { setText("create-hold-status", "Pick a valid start and end time."); return; }
  if (ends <= starts) { setText("create-hold-status", "A hold needs an end time after its start time."); return; }
  if (ends - starts > 24 * 3600 * 1000) { setText("create-hold-status", "A hold window is at most 24 hours."); return; }
  if (starts <= new Date()) { setText("create-hold-status", "A hold window must be in the future."); return; }
  const minutesRaw = document.getElementById("hold-expires-minutes").value;
  const minutes = minutesRaw === "" ? 60 : parseInt(minutesRaw, 10);
  if (isNaN(minutes) || minutes < 1 || minutes > 1440) { setText("create-hold-status", "A hold expires in 1 to 1440 minutes."); return; }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("create-hold-status", "Placing hold…");
  await withBusy(submitBtn, "Placing…", async () => {
    const { data: result, error } = await callBoardProxy({ action: "place-hold", group_id: selectedGroupId, user_id: userId, start_at: starts.toISOString(), end_at: ends.toISOString(), expires_minutes: minutes });
    if (error || !result || !result.hold) {
      setText("create-hold-status", "Could not place hold: " + (error ? error.message : "unknown error"));
      return;
    }
    resetHoldForm();
    setText("create-hold-status", "Hold placed — held until " + formatWhen(result.hold.expires_at) + ".");
    await loadHolds();
    await loadAll();
  });
});

// Short-notice openings (V3): declare "I'm free from X until Y".
// The form is static HTML outside the rendered list (the holds /
// reminder pattern). Client-side validation mirrors the server:
// the window starts at most 24 hours out (5 minutes of past is
// "now"), lasts at most 12 hours, and the note is 1-200 chars.
document.getElementById("form-set-opening").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("create-opening-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("create-opening-status", "Sign in and select a group first."); return; }
  const startsRaw = document.getElementById("opening-starts").value;
  const endsRaw = document.getElementById("opening-ends").value;
  if (!startsRaw || !endsRaw) { setText("create-opening-status", "An opening needs a start and end time."); return; }
  const starts = new Date(startsRaw);
  const ends = new Date(endsRaw);
  if (isNaN(starts) || isNaN(ends)) { setText("create-opening-status", "Pick a valid start and end time."); return; }
  if (ends <= starts) { setText("create-opening-status", "An opening needs an end time after its start time."); return; }
  if (ends - starts > 12 * 3600 * 1000) { setText("create-opening-status", "An opening lasts at most 12 hours."); return; }
  const now = Date.now();
  if (starts.getTime() < now - 5 * 60 * 1000) { setText("create-opening-status", "An opening cannot start more than 5 minutes in the past."); return; }
  if (starts.getTime() > now + 24 * 3600 * 1000) { setText("create-opening-status", "An opening starts at most 24 hours out."); return; }
  const note = (document.getElementById("opening-note").value || "").trim();
  if (note.length > 200) { setText("create-opening-status", "A note is at most 200 characters."); return; }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("create-opening-status", "Setting opening…");
  await withBusy(submitBtn, "Setting…", async () => {
    const { data: result, error } = await callBoardProxy({ action: "set-opening", group_id: selectedGroupId, starts_at: starts.toISOString(), ends_at: ends.toISOString(), note: note || undefined });
    if (error || !result || !result.opening) {
      setText("create-opening-status", "Could not set opening: " + (error ? error.message : "unknown error"));
      return;
    }
    document.getElementById("opening-starts").value = "";
    document.getElementById("opening-ends").value = "";
    document.getElementById("opening-note").value = "";
    setText("create-opening-status", "Opening set — free until " + formatWhen(result.opening.ends_at) + ".");
    await loadOpenings();
    await loadAll();
  });
});

// Shared interests (V3): add one activity to my own private
// interest list. Client-side validation mirrors the server:
// 1-100 characters after trim, no empty interest.
document.getElementById("form-add-interest").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("create-interest-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("create-interest-status", "Sign in and select a group first."); return; }
  const interest = (document.getElementById("interest-text").value || "").trim();
  if (!interest) { setText("create-interest-status", "An interest needs at least one character."); return; }
  if (interest.length > 100) { setText("create-interest-status", "An interest is at most 100 characters."); return; }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("create-interest-status", "Adding interest…");
  await withBusy(submitBtn, "Adding…", async () => {
    const { data: result, error } = await callBoardProxy({ action: "add-interest", group_id: selectedGroupId, interest });
    if (error || !result || !result.interest) {
      setText("create-interest-status", "Could not add interest: " + (error ? error.message : "unknown error"));
      return;
    }
    document.getElementById("interest-text").value = "";
    setText("create-interest-status", "Interest added — \"" + result.interest.interest + "\" is on your list.");
    await loadInterests();
    await loadAll();
  });
});

// Share the effort fairly (V3): agree the rotating roles
// (Owner/Admin only — the server enforces it; the form is
// disabled for everyone else) and record who took a role for
// a proposal. Client-side validation mirrors the server: at
// least one role checked, and a proposal + role + member
// chosen before anything is sent.
document.getElementById("form-effort-rules").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("effort-rules-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("effort-rules-status", "Sign in and select a group first."); return; }
  const myRole = (selectedMembership() || {}).role || null;
  if (myRole !== "Owner" && myRole !== "Admin") { setText("effort-rules-status", "Only the group Owner or an Admin can agree the rotation rules."); return; }
  const roles = ["host", "driver", "traveler", "awkward"].filter((r) => { const box = document.getElementById("effort-role-" + r); return box && box.checked; });
  if (roles.length === 0) { setText("effort-rules-status", "Tick at least one role to rotate."); return; }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("effort-rules-status", "Saving rules…");
  await withBusy(submitBtn, "Saving…", async () => {
    const { data: result, error } = await callBoardProxy({ action: "set-effort-rules", group_id: selectedGroupId, roles });
    if (error || !result || !result.rules) {
      setText("effort-rules-status", "Could not save rules: " + (error ? error.message : "unknown error"));
      return;
    }
    setText("effort-rules-status", "Rules saved — rotating: " + result.rules.roles.map(effortRoleLabel).join(", ") + ".");
    await loadEffort();
    await loadAll();
  });
});
document.getElementById("effort-rules-clear").addEventListener("click", async () => {
  if (!configured) { setText("effort-rules-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("effort-rules-status", "Sign in and select a group first."); return; }
  const myRole = (selectedMembership() || {}).role || null;
  if (myRole !== "Owner" && myRole !== "Admin") { setText("effort-rules-status", "Only the group Owner or an Admin can clear the rotation rules."); return; }
  const btn = document.getElementById("effort-rules-clear");
  setText("effort-rules-status", "Clearing rules…");
  await withBusy(btn, "Clearing…", async () => {
    const { error } = await callBoardProxy({ action: "set-effort-rules", group_id: selectedGroupId, clear: true });
    setText("effort-rules-status", error ? "Could not clear rules: " + error.message : "Rules cleared.");
    if (!error) { await loadEffort(); await loadAll(); }
  });
});
document.getElementById("form-record-effort").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("record-effort-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("record-effort-status", "Sign in and select a group first."); return; }
  const proposalId = document.getElementById("effort-proposal").value || "";
  const role = document.getElementById("effort-role").value || "";
  const holderId = document.getElementById("effort-member").value || "";
  if (!proposalId) { setText("record-effort-status", "Choose a proposal first."); return; }
  if (!role) { setText("record-effort-status", "Choose a role first — agree the rotation rules above if the list is empty."); return; }
  if (!holderId) { setText("record-effort-status", "Choose who took the role."); return; }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("record-effort-status", "Recording…");
  await withBusy(submitBtn, "Recording…", async () => {
    const { data: result, error } = await callBoardProxy({ action: "record-effort", proposal_id: proposalId, role, user_id: holderId });
    if (error || !result || !result.effort) {
      setText("record-effort-status", "Could not record: " + (error ? error.message : "unknown error"));
      return;
    }
    setText("record-effort-status", (result.effort.user_name || "Someone") + " recorded as " + effortRoleLabel(result.effort.role).toLowerCase() + ".");
    await loadEffort();
    await loadAll();
  });
});

// Someone has to stay home (V3): agree (create / update) or clear
// a household rule, and check a plan against the rules. The set
// form is Owner/Admin only (the server enforces it); the min-at-home
// row shows only for stay_home. Client-side validation mirrors the
// server: name 1-100 chars, stay_home needs at least 2 members,
// min_at_home 1..len for stay_home.
document.getElementById("household-kind").addEventListener("change", () => {
  const wrap = document.getElementById("household-min-wrap");
  if (wrap) wrap.style.display = document.getElementById("household-kind").value === "exclusive" ? "none" : "";
  snapshotHouseholdForm();
});
document.getElementById("form-household-limit").addEventListener("input", snapshotHouseholdForm);
document.getElementById("form-household-limit").addEventListener("change", snapshotHouseholdForm);
document.getElementById("form-household-limit").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("household-limit-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("household-limit-status", "Sign in and select a group first."); return; }
  const myRole = (selectedMembership() || {}).role || null;
  if (myRole !== "Owner" && myRole !== "Admin") { setText("household-limit-status", "Only the group Owner or an Admin can agree household limits."); return; }
  const name = document.getElementById("household-name").value.trim();
  if (!name) { setText("household-limit-status", "A rule needs a name."); return; }
  if (name.length > 100) { setText("household-limit-status", "A rule name is 1 to 100 characters."); return; }
  const kind = document.getElementById("household-kind").value;
  const memberIds = householdFormValues().memberIds;
  if (memberIds.length === 0) { setText("household-limit-status", "Tick at least one member this rule binds."); return; }
  if (kind === "stay_home" && memberIds.length < 2) { setText("household-limit-status", "A stay-home rule needs at least 2 members."); return; }
  let minAtHome = null;
  if (kind === "stay_home") {
    minAtHome = parseInt(document.getElementById("household-min").value, 10);
    if (!Number.isInteger(minAtHome) || minAtHome < 1 || minAtHome > memberIds.length) { setText("household-limit-status", "How many must stay home is 1 to " + memberIds.length + " for this rule."); return; }
  }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("household-limit-status", "Saving rule…");
  await withBusy(submitBtn, "Saving…", async () => {
    const body = editingHouseholdId
      ? { action: "set-household-limit", group_id: selectedGroupId, limit_id: editingHouseholdId, name, kind, member_ids: memberIds, min_at_home: minAtHome }
      : { action: "set-household-limit", group_id: selectedGroupId, name, kind, member_ids: memberIds, min_at_home: minAtHome };
    const { data: result, error } = await callBoardProxy(body);
    if (error || !result || !result.limit) {
      setText("household-limit-status", "Could not save rule: " + (error ? error.message : "unknown error"));
      return;
    }
    dirtyHousehold = null;
    editingHouseholdId = null;
    const form = document.getElementById("form-household-limit");
    if (form) form.reset();
    setText("household-limit-status", "Rule saved — " + result.limit.name + ".");
    await loadHousehold();
    await loadAll();
  });
});
document.getElementById("household-limit-clear").addEventListener("click", async () => {
  if (!configured) { setText("household-limit-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("household-limit-status", "Sign in and select a group first."); return; }
  const myRole = (selectedMembership() || {}).role || null;
  if (myRole !== "Owner" && myRole !== "Admin") { setText("household-limit-status", "Only the group Owner or an Admin can clear household limits."); return; }
  if (!editingHouseholdId) { setText("household-limit-status", "Nothing to clear — edit a rule first, or clear it from the list below."); return; }
  const btn = document.getElementById("household-limit-clear");
  setText("household-limit-status", "Clearing rule…");
  await withBusy(btn, "Clearing…", async () => {
    const { error } = await callBoardProxy({ action: "set-household-limit", group_id: selectedGroupId, limit_id: editingHouseholdId, clear: true });
    setText("household-limit-status", error ? "Could not clear rule: " + error.message : "Rule cleared.");
    if (!error) {
      dirtyHousehold = null;
      editingHouseholdId = null;
      const form = document.getElementById("form-household-limit");
      if (form) form.reset();
      await loadHousehold();
      await loadAll();
    }
  });
});
document.getElementById("form-household-check").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("household-check-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("household-check-status", "Sign in and select a group first."); return; }
  const proposalId = document.getElementById("household-proposal").value || "";
  if (!proposalId) { setText("household-check-status", "Choose a plan first."); return; }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("household-check-status", "Checking…");
  const ul = document.getElementById("list-household-check");
  await withBusy(submitBtn, "Checking…", async () => {
    const { data: result, error } = await callBoardProxy({ action: "check-household-limits", proposal_id: proposalId });
    if (ul) ul.replaceChildren();
    if (error || !result || !Array.isArray(result.limits)) {
      // A gated read refuses 403 feature_disabled when the flag is
      // off — the error body is never rendered as a result.
      if (error && error.code === "feature_disabled") setText("household-check-status", "That feature is off for this group — enable it in Settings.");
      else setText("household-check-status", "Could not check this plan: " + (error ? error.message : "unknown error"));
      return;
    }
    if (result.limits.length === 0) {
      setText("household-check-status", "No household limits agreed yet — nothing to check against.");
      return;
    }
    for (const c of result.limits) {
      const li = document.createElement("li");
      li.textContent = householdCheckText(c);
      ul.appendChild(li);
    }
    const violated = result.limits.filter((c) => c.status === "violated");
    setText("household-check-status", violated.length === 0 ? "Fits every household limit." : "Breaks " + violated.length + (violated.length === 1 ? " household limit." : " household limits."));
  });
});

document.getElementById("form-propose-swap").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("swap-propose-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("swap-propose-status", "Sign in and select a group first."); return; }
  const itemA = document.getElementById("swap-item-a").value || "";
  const itemB = document.getElementById("swap-item-b").value || "";
  if (!itemA || !itemB) { setText("swap-propose-status", "Choose two duties first."); return; }
  if (itemA === itemB) { setText("swap-propose-status", "A swap needs two different duties."); return; }
  const tasks = (lastSwapsData && lastSwapsData.tasks) || [];
  const tA = tasks.find((t) => t.id === itemA);
  const tB = tasks.find((t) => t.id === itemB);
  if (tA && tB && tA.assignee_id && tA.assignee_id === tB.assignee_id) { setText("swap-propose-status", "A swap needs two different holders."); return; }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("swap-propose-status", "Proposing…");
  await withBusy(submitBtn, "Proposing…", async () => {
    const { error } = await callBoardProxy({ action: "propose-swap", group_id: selectedGroupId, item_a_id: itemA, item_b_id: itemB });
    if (error && error.code === "feature_disabled") setText("swap-propose-status", "That feature is off for this group — enable it in Settings.");
    else setText("swap-propose-status", error ? "Could not propose the swap: " + error.message : "Swap proposed — nothing changes until both holders accept.");
    if (!error) { await loadSwaps(); await loadAll(); }
  });
});

document.getElementById("form-set-backup").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("handover-set-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("handover-set-status", "Sign in and select a group first."); return; }
  const itemId = document.getElementById("handover-set-duty").value || "";
  const backupId = document.getElementById("handover-set-backup").value || "";
  if (!itemId) { setText("handover-set-status", "Choose a duty first."); return; }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("handover-set-status", backupId ? "Setting backup…" : "Clearing backup…");
  await withBusy(submitBtn, "Saving…", async () => {
    const body = { action: "set-task-backup", item_id: itemId };
    if (backupId) body.backup_id = backupId;
    const { error } = await callBoardProxy(body);
    if (error && error.code === "feature_disabled") setText("handover-set-status", "That feature is off for this group — enable it in Settings.");
    else if (error && error.code === "invalid_backup") setText("handover-set-status", "That person cannot be the backup — pick an active member who is not the holder.");
    else setText("handover-set-status", error ? "Could not save the backup: " + error.message : (backupId ? "Backup set." : "Backup cleared."));
    if (!error) { await loadHandovers(); await loadAll(); }
  });
});
document.getElementById("handover-set-duty").addEventListener("change", () => {
  // Re-fill the backup picker without the newly selected duty's
  // holder — the backup can never be the holder.
  if (lastHandoversData) renderHandovers(lastHandoversData, lastHandoversError, lastHandoversRole, lastHandoversUserId);
});
document.getElementById("form-propose-handover").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("handover-propose-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("handover-propose-status", "Sign in and select a group first."); return; }
  const itemId = document.getElementById("handover-propose-duty").value || "";
  if (!itemId) { setText("handover-propose-status", "Choose a duty first."); return; }
  const tasks = (lastHandoversData && lastHandoversData.tasks) || [];
  const t = tasks.find((x) => x.id === itemId);
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("handover-propose-status", "Proposing…");
  await withBusy(submitBtn, "Proposing…", async () => {
    const { error } = await callBoardProxy({ action: "propose-handover", item_id: itemId });
    if (error && error.code === "feature_disabled") setText("handover-propose-status", "That feature is off for this group — enable it in Settings.");
    else setText("handover-propose-status", error ? "Could not propose the handover: " + error.message : "Handover proposed — nothing changes until " + (t && t.backup_name ? t.backup_name : "the backup") + " accepts.");
    if (!error) { await loadHandovers(); await loadAll(); }
  });
});


// Help matching (V3): add an offer, or ask for help. Client-side
// validation mirrors the server: an offer/help label is 1-100
// chars, details at most 200, needed_at must be a future time
// when given.
document.getElementById("form-add-help-offer").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("help-offer-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("help-offer-status", "Sign in and select a group first."); return; }
  const offer = (document.getElementById("help-offer-text").value || "").trim();
  if (!offer) { setText("help-offer-status", "An offer needs at least one character."); return; }
  if (offer.length > 100) { setText("help-offer-status", "An offer is at most 100 characters."); return; }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("help-offer-status", "Adding offer…");
  await withBusy(submitBtn, "Adding…", async () => {
    const { data: result, error } = await callBoardProxy({ action: "add-help-offer", group_id: selectedGroupId, offer });
    if (error || !result || !result.offer) {
      setText("help-offer-status", "Could not add offer: " + (error ? error.message : "unknown error"));
      return;
    }
    document.getElementById("help-offer-text").value = "";
    setText("help-offer-status", "Offer added — \u201c" + result.offer.offer + "\u201d is on your list.");
    await loadHelpMatching();
    await loadAll();
  });
});
document.getElementById("form-request-help").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("help-request-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("help-request-status", "Sign in and select a group first."); return; }
  const help = (document.getElementById("help-request-kind").value || "").trim();
  const details = (document.getElementById("help-request-details").value || "").trim();
  const neededRaw = (document.getElementById("help-request-needed-at").value || "").trim();
  if (!help) { setText("help-request-status", "Say what help you need."); return; }
  if (help.length > 100) { setText("help-request-status", "The help label is at most 100 characters."); return; }
  if (details.length > 200) { setText("help-request-status", "Details are at most 200 characters."); return; }
  let neededAt = null;
  if (neededRaw) {
    const d = new Date(neededRaw);
    if (Number.isNaN(d.getTime())) { setText("help-request-status", "That date and time did not parse."); return; }
    if (d.getTime() <= Date.now()) { setText("help-request-status", "Needed-by must be in the future."); return; }
    neededAt = d.toISOString();
  }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("help-request-status", "Asking for help…");
  await withBusy(submitBtn, "Asking…", async () => {
    const body = { action: "request-help", group_id: selectedGroupId, help };
    if (details) body.details = details;
    if (neededAt) body.needed_at = neededAt;
    const { data: result, error } = await callBoardProxy(body);
    if (error || !result || !result.request) {
      setText("help-request-status", "Could not ask for help: " + (error ? error.message : "unknown error"));
      return;
    }
    document.getElementById("help-request-kind").value = "";
    document.getElementById("help-request-details").value = "";
    document.getElementById("help-request-needed-at").value = "";
    setText("help-request-status", "Request posted — your requests below show how many people offered that help. No names are shown until someone confirms.");
    await loadHelpMatching();
    await loadAll();
  });
});


// Shared errands (V3): add an errand. Client-side validation
// mirrors the server: item 1-200 chars, store 1-100 chars, the
// spending limit is a dollar amount with at most 2 decimals
// ($0.01-$10,000), substitutes at most 200 chars when given.
document.getElementById("form-add-errand").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("errand-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("errand-status", "Sign in and select a group first."); return; }
  const item = (document.getElementById("errand-item").value || "").trim();
  const store = (document.getElementById("errand-store").value || "").trim();
  const limitRaw = (document.getElementById("errand-limit").value || "").trim();
  const substitutes = (document.getElementById("errand-substitutes").value || "").trim();
  if (!item) { setText("errand-status", "Say what you need."); return; }
  if (item.length > 200) { setText("errand-status", "What you need is at most 200 characters."); return; }
  if (!store) { setText("errand-status", "Say which store."); return; }
  if (store.length > 100) { setText("errand-status", "The store is at most 100 characters."); return; }
  if (!/^\d+(\.\d{1,2})?$/.test(limitRaw)) { setText("errand-status", "The spending limit is a dollar amount like 12.50."); return; }
  const cents = Math.round(parseFloat(limitRaw) * 100);
  if (cents < 1 || cents > 1000000) { setText("errand-status", "The spending limit is $0.01 to $10,000."); return; }
  if (substitutes.length > 200) { setText("errand-status", "Substitutes are at most 200 characters."); return; }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("errand-status", "Adding errand…");
  await withBusy(submitBtn, "Adding…", async () => {
    const body = { action: "add-errand", group_id: selectedGroupId, item, store, spending_limit: limitRaw };
    if (substitutes) body.substitutes = substitutes;
    const { data: result, error } = await callBoardProxy(body);
    if (error || !result || !result.errand) {
      setText("errand-status", "Could not add errand: " + (error ? error.message : "unknown error"));
      return;
    }
    document.getElementById("errand-item").value = "";
    document.getElementById("errand-store").value = "";
    document.getElementById("errand-limit").value = "";
    document.getElementById("errand-substitutes").value = "";
    setText("errand-status", "Errand added — \u201c" + result.errand.item + "\u201d at " + result.errand.store + ".");
    await loadSharedErrands();
    await loadAll();
  });
});


// Carpooling (V3): offer a trip. Client-side validation mirrors
// the server: destination 1-100 chars, seats a whole number 1-8,
// departure a future time, arrival after departure when given,
// pickup points 1-500 chars, detour note at most 200 chars when
// given. datetime-local values parse as local time.
document.getElementById("form-offer-trip").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("trip-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("trip-status", "Sign in and select a group first."); return; }
  const destination = (document.getElementById("trip-destination").value || "").trim();
  const seatsRaw = (document.getElementById("trip-seats").value || "").trim();
  const departureRaw = (document.getElementById("trip-departure").value || "").trim();
  const arrivalRaw = (document.getElementById("trip-arrival").value || "").trim();
  const pickupPoints = (document.getElementById("trip-pickup-points").value || "").trim();
  const detourNote = (document.getElementById("trip-detour").value || "").trim();
  if (!destination) { setText("trip-status", "Say where you are going."); return; }
  if (destination.length > 100) { setText("trip-status", "The destination is at most 100 characters."); return; }
  const seats = Number(seatsRaw);
  if (!Number.isInteger(seats) || seats < 1 || seats > 8) { setText("trip-status", "Seats offered is a whole number, 1 to 8."); return; }
  const depMs = Date.parse(departureRaw);
  if (isNaN(depMs) || depMs <= Date.now()) { setText("trip-status", "Departure must be a future time."); return; }
  let arrivalAt = null;
  if (arrivalRaw) {
    const arrMs = Date.parse(arrivalRaw);
    if (isNaN(arrMs) || arrMs <= depMs) { setText("trip-status", "Arrival must be after departure."); return; }
    arrivalAt = new Date(arrMs).toISOString();
  }
  if (!pickupPoints) { setText("trip-status", "Say where you can pick up."); return; }
  if (pickupPoints.length > 500) { setText("trip-status", "Pickup points are at most 500 characters."); return; }
  if (detourNote.length > 200) { setText("trip-status", "The detour note is at most 200 characters."); return; }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("trip-status", "Offering trip…");
  await withBusy(submitBtn, "Offering…", async () => {
    const body = { action: "offer-trip", group_id: selectedGroupId, destination, seats_total: seats, departure_at: new Date(depMs).toISOString(), pickup_points: pickupPoints };
    if (arrivalAt) body.arrival_at = arrivalAt;
    if (detourNote) body.detour_note = detourNote;
    const { data: result, error } = await callBoardProxy(body);
    if (error || !result || !result.trip) {
      setText("trip-status", "Could not offer trip: " + (error ? error.message : "unknown error"));
      return;
    }
    document.getElementById("trip-destination").value = "";
    document.getElementById("trip-seats").value = "";
    document.getElementById("trip-departure").value = "";
    document.getElementById("trip-arrival").value = "";
    document.getElementById("trip-pickup-points").value = "";
    document.getElementById("trip-detour").value = "";
    setText("trip-status", "Trip offered — \u201c" + result.trip.destination + "\u201d, " + result.trip.seats_free + " seats free.");
    await loadCarpooling();
    await loadAll();
  });
});


// Borrowing (V3): offer an item to lend. Client-side
// validation mirrors the server: item 1-100 chars,
// condition at most 500 chars when given.
document.getElementById("form-add-borrow-item").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("borrow-item-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("borrow-item-status", "Sign in and select a group first."); return; }
  const item = (document.getElementById("borrow-item").value || "").trim();
  const condition = (document.getElementById("borrow-condition").value || "").trim();
  if (!item) { setText("borrow-item-status", "Say what you are lending."); return; }
  if (item.length > 100) { setText("borrow-item-status", "The item is at most 100 characters."); return; }
  if (condition.length > 500) { setText("borrow-item-status", "The condition is at most 500 characters."); return; }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("borrow-item-status", "Offering item…");
  await withBusy(submitBtn, "Offering…", async () => {
    const body = { action: "add-borrow-item", group_id: selectedGroupId, item };
    if (condition) body.condition = condition;
    const { data: result, error } = await callBoardProxy(body);
    if (error || !result || !result.item) {
      setText("borrow-item-status", "Could not offer item: " + (error ? error.message : "unknown error"));
      return;
    }
    document.getElementById("borrow-item").value = "";
    document.getElementById("borrow-condition").value = "";
    setText("borrow-item-status", "Item offered — \u201c" + result.item.item + "\u201d.");
    await loadBorrowing();
    await loadAll();
  });
});


// Shared things (V3): register a shared thing. Client-side
// validation mirrors the server: name 1-100 chars, notes at
// most 500 chars when given.
document.getElementById("form-add-shared-thing").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("shared-thing-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("shared-thing-status", "Sign in and select a group first."); return; }
  const name = (document.getElementById("shared-thing-name").value || "").trim();
  const notes = (document.getElementById("shared-thing-notes").value || "").trim();
  if (!name) { setText("shared-thing-status", "Say what the thing is."); return; }
  if (name.length > 100) { setText("shared-thing-status", "The name is at most 100 characters."); return; }
  if (notes.length > 500) { setText("shared-thing-status", "The notes are at most 500 characters."); return; }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("shared-thing-status", "Registering thing…");
  await withBusy(submitBtn, "Registering…", async () => {
    const body = { action: "add-shared-thing", group_id: selectedGroupId, name };
    if (notes) body.notes = notes;
    const { data: result, error } = await callBoardProxy(body);
    if (error || !result || !result.thing) {
      setText("shared-thing-status", "Could not register thing: " + (error ? error.message : "unknown error"));
      return;
    }
    document.getElementById("shared-thing-name").value = "";
    document.getElementById("shared-thing-notes").value = "";
    setText("shared-thing-status", "Thing registered — \u201c" + result.thing.name + "\u201d.");
    await loadSharedThings();
    await loadAll();
  });
});


// Group orders (V3): open a group order. Client-side
// validation mirrors the server: title 1-200 chars, kind
// takeaway | bulk, delivery fee 0 or more when given, note
// at most 500 chars when given. Currency is SGD for now —
// the server defaults it, and the PWA does not offer a
// picker in v1.
document.getElementById("form-create-group-order").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("group-order-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("group-order-status", "Sign in and select a group first."); return; }
  const title = (document.getElementById("group-order-title").value || "").trim();
  const kind = document.getElementById("group-order-kind").value || "takeaway";
  const feeRaw = (document.getElementById("group-order-fee").value || "").trim();
  const note = (document.getElementById("group-order-note").value || "").trim();
  if (!title) { setText("group-order-status", "Say what the order is."); return; }
  if (title.length > 200) { setText("group-order-status", "The title is at most 200 characters."); return; }
  if (kind !== "takeaway" && kind !== "bulk") { setText("group-order-status", "Kind must be takeaway or bulk buy."); return; }
  if (feeRaw && (isNaN(Number(feeRaw)) || Number(feeRaw) < 0)) { setText("group-order-status", "The delivery fee must be 0 or more."); return; }
  if (note.length > 500) { setText("group-order-status", "The note is at most 500 characters."); return; }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("group-order-status", "Opening order…");
  await withBusy(submitBtn, "Opening…", async () => {
    const body = { action: "create-group-order", group_id: selectedGroupId, title, kind };
    if (feeRaw) body.delivery_fee = Number(feeRaw);
    if (note) body.note = note;
    const { data: result, error } = await callBoardProxy(body);
    if (error || !result || !result.order) {
      setText("group-order-status", "Could not open order: " + (error ? error.message : "unknown error"));
      return;
    }
    document.getElementById("group-order-title").value = "";
    document.getElementById("group-order-fee").value = "";
    document.getElementById("group-order-note").value = "";
    setText("group-order-status", "Order opened — \u201c" + result.order.title + "\u201d. You are the collector.");
    await loadGroupOrders();
    await loadAll();
  });
});


// Gifts and surprises (V3): start a gift for a named
// recipient. Client-side validation mirrors the server:
// recipient must be a group member other than the caller
// (the picker excludes the caller), title 1-200 chars,
// occasion at most 100 chars when given, target positive
// when given. Currency is SGD for now — the server
// defaults it, and the PWA does not offer a picker in v1.
document.getElementById("form-create-gift").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("gift-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("gift-status", "Sign in and select a group first."); return; }
  const recipientId = document.getElementById("gift-recipient").value || "";
  const title = (document.getElementById("gift-title").value || "").trim();
  const occasion = (document.getElementById("gift-occasion").value || "").trim();
  const targetRaw = (document.getElementById("gift-target").value || "").trim();
  if (!recipientId) { setText("gift-status", "Pick who the gift is for."); return; }
  if (recipientId === user.id) { setText("gift-status", "The gift must be for someone else."); return; }
  if (!title) { setText("gift-status", "Say what the gift is."); return; }
  if (title.length > 200) { setText("gift-status", "The title is at most 200 characters."); return; }
  if (occasion.length > 100) { setText("gift-status", "The occasion is at most 100 characters."); return; }
  if (targetRaw && (isNaN(Number(targetRaw)) || Number(targetRaw) <= 0)) { setText("gift-status", "The target must be a positive amount."); return; }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("gift-status", "Starting gift…");
  await withBusy(submitBtn, "Starting…", async () => {
    const body = { action: "create-gift", group_id: selectedGroupId, recipient_id: recipientId, title };
    if (occasion) body.occasion = occasion;
    if (targetRaw) body.target = Number(targetRaw);
    const { data: result, error } = await callBoardProxy(body);
    if (error || !result || !result.gift) {
      setText("gift-status", "Could not start gift: " + (error ? error.message : "unknown error"));
      return;
    }
    document.getElementById("gift-title").value = "";
    document.getElementById("gift-occasion").value = "";
    document.getElementById("gift-target").value = "";
    setText("gift-status", "Gift started — \u201c" + result.gift.title + "\u201d for " + (result.gift.recipient_name || "someone") + ". Only you can see it until you open it — the recipient never sees the plan.");
    await loadGifts();
    await loadAll();
  });
});


// Mutual introductions (V3): propose introducing two other
// members to each other. Client-side validation mirrors the
// server: both people must be group members other than the
// caller (the pickers exclude the caller), the two picks
// must differ, the note is at most 200 chars when given.
// The note input carries NO maxlength attribute (the T39
// lesson — a maxlength silently truncates); the limit is
// enforced here with a plain line.
document.getElementById("form-propose-introduction").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("introduction-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("introduction-status", "Sign in and select a group first."); return; }
  const personAId = document.getElementById("intro-person-a").value || "";
  const personBId = document.getElementById("intro-person-b").value || "";
  const note = (document.getElementById("intro-note").value || "").trim();
  if (!personAId || !personBId) { setText("introduction-status", "Pick two people to introduce."); return; }
  if (personAId === user.id || personBId === user.id) { setText("introduction-status", "The introduction must be between two other members."); return; }
  if (personAId === personBId) { setText("introduction-status", "Pick two different people."); return; }
  if (note.length > 200) { setText("introduction-status", "The note is at most 200 characters."); return; }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("introduction-status", "Proposing introduction…");
  await withBusy(submitBtn, "Proposing…", async () => {
    const body = { action: "propose-introduction", group_id: selectedGroupId, person_a_id: personAId, person_b_id: personBId };
    if (note) body.note = note;
    const { data: result, error } = await callBoardProxy(body);
    if (error || !result || !result.introduction) {
      setText("introduction-status", "Could not propose introduction: " + (error ? error.message : "unknown error"));
      return;
    }
    document.getElementById("intro-note").value = "";
    setText("introduction-status", "Introduction proposed — " + (result.introduction.person_a_name || "someone") + " is asked first. If they say no, " + (result.introduction.person_b_name || "the second person") + " never learns anything.");
    await loadIntroductions();
    await loadAll();
  });
});

// Memories/albums (V2): create a shared photo album for a group/event,
// or save an edit loaded by an album row's Edit button. The form is
// static HTML outside the rendered list, so a realtime refresh
// cannot wipe it — the same pattern as the reminder form.
document.getElementById("album-cancel-edit").addEventListener("click", () => {
  resetAlbumForm();
  setText("create-album-status", "Edit cancelled.");
});
document.getElementById("form-create-album").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("create-album-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("create-album-status", "Sign in and select a group first."); return; }
  const title = document.getElementById("album-title").value.trim();
  if (!title) { setText("create-album-status", "An album needs a title."); return; }
  if (title.length > 200) { setText("create-album-status", "An album title is 1 to 200 characters."); return; }
  const eventDate = document.getElementById("album-event-date").value || null;
  if (eventDate && !/^\d{4}-\d{2}-\d{2}$/.test(eventDate)) { setText("create-album-status", "The event date must be a date, like 2026-11-01."); return; }
  const note = document.getElementById("album-note").value.trim();
  if (note.length > 500) { setText("create-album-status", "A note is at most 500 characters."); return; }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  const isEdit = editingAlbumId !== null;
  setText("create-album-status", isEdit ? "Saving album…" : "Creating album…");
  await withBusy(submitBtn, "Saving…", async () => {
    const body = isEdit
      ? { action: "edit-album", album_id: editingAlbumId, title, note: note || null, event_date: eventDate }
      : { action: "create-album", group_id: selectedGroupId, title, note: note || undefined, event_date: eventDate || undefined };
    const { data: result, error } = await callBoardProxy(body);
    if (error || !result || !result.album) {
      setText("create-album-status", "Could not save album: " + (error ? error.message : "unknown error"));
      return;
    }
    resetAlbumForm();
    setText("create-album-status", isEdit ? "Album saved — " + result.album.title + "." : "Album created — " + result.album.title + ".");
    await loadMemories();
    await loadAll();
  });
});

// Webhooks & API (V2): add a webhook endpoint for the group, or
// save an edit loaded by an endpoint row's Edit button. The form
// is static HTML outside the rendered list, so a realtime refresh
// cannot wipe it — the same pattern as the album form. The secret
// is returned once, at create/rotate time, and shown in the status
// line for the user to copy — it is never shown again.
document.getElementById("webhook-cancel-edit").addEventListener("click", () => {
  resetWebhookForm();
  setText("create-webhook-status", "Edit cancelled.");
});
document.getElementById("form-create-webhook").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("create-webhook-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("create-webhook-status", "Sign in and select a group first."); return; }
  const url = document.getElementById("webhook-url").value.trim();
  if (!url) { setText("create-webhook-status", "A webhook needs a URL."); return; }
  const events = webhookEventsFromForm();
  if (events.length === 0) { setText("create-webhook-status", "Pick at least one event."); return; }
  const active = document.getElementById("webhook-active").checked;
  const submitBtn = e.target.querySelector('button[type="submit"]');
  const isEdit = editingWebhookId !== null;
  setText("create-webhook-status", isEdit ? "Saving webhook…" : "Adding webhook…");
  await withBusy(submitBtn, "Saving…", async () => {
    const body = isEdit
      ? { action: "edit-webhook", webhook_id: editingWebhookId, url, events, active }
      : { action: "create-webhook", group_id: selectedGroupId, url, events };
    const { data: result, error } = await callBoardProxy(body);
    if (error || !result || !result.endpoint) {
      setText("create-webhook-status", "Could not save webhook: " + (error ? error.message : "unknown error"));
      return;
    }
    resetWebhookForm();
    setText("create-webhook-status", isEdit
      ? "Webhook saved — " + result.endpoint.url + "."
      : "Webhook created — copy the secret now, it is shown only once: " + (result.secret || ""));
    await loadWebhooks();
    await loadAll();
  });
});

// Telegram bot bridge (§8, V2): link a Telegram bot to the group.
// The token is pasted by the Owner and never shown again — the
// field is cleared on submit either way, and the token is never
// rendered into the list. A failed link (bad token, privacy on)
// keeps the old link state; the status line says what to fix.
document.getElementById("form-link-telegram").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("link-telegram-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("link-telegram-status", "Sign in and select a group first."); return; }
  const tokenInput = document.getElementById("telegram-token");
  const token = tokenInput ? tokenInput.value.trim() : "";
  if (!token) { setText("link-telegram-status", "Paste the bot token from BotFather."); return; }
  if (tokenInput) tokenInput.value = "";
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("link-telegram-status", "Linking Telegram bot…");
  await withBusy(submitBtn, "Linking…", async () => {
    const { data: result, error } = await callBoardProxy({ action: "link-telegram", group_id: selectedGroupId, token });
    if (error || !result || !result.link) {
      setText("link-telegram-status", "Could not link the Telegram bot: " + (error ? error.message : "unknown error"));
      return;
    }
    setText("link-telegram-status", "Telegram bot @" + result.link.bot_username + " linked — send /link " + (result.link.link_code || "") + " in the Telegram group to bind it.");
    await loadTelegramLink();
    await loadAll();
  });
});
document.getElementById("telegram-unlink").addEventListener("click", async (e) => {
  if (!configured) { setText("telegram-link-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("telegram-link-status", "Sign in and select a group first."); return; }
  setText("telegram-link-status", "Unlinking Telegram bot…");
  await withBusy(e.currentTarget, "Unlinking…", async () => {
    const { error } = await callBoardProxy({ action: "unlink-telegram", group_id: selectedGroupId });
    if (error) {
      setText("telegram-link-status", "Could not unlink the Telegram bot: " + error.message);
      return;
    }
    setText("telegram-link-status", "Telegram bot unlinked — the webhook is removed and messages are no longer read.");
    await loadTelegramLink();
    await loadAll();
  });
});
// Webhooks & API (V2): send the group's pending deliveries now.
// Any writer can dispatch — it only sends what is already queued.
document.getElementById("webhook-dispatch").addEventListener("click", async (e) => {
  if (!configured) { setText("deliveries-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("deliveries-status", "Sign in and select a group first."); return; }
  setText("deliveries-status", "Sending pending deliveries…");
  await withBusy(e.target, "Sending…", async () => {
    const { data: result, error } = await callBoardProxy({ action: "dispatch-webhooks", group_id: selectedGroupId });
    if (error || !result || !result.results) {
      setText("deliveries-status", "Could not send pending deliveries: " + (error ? error.message : "unknown error"));
      return;
    }
    const sent = result.results.filter((r) => r.status === "sent").length;
    const failed = result.results.length - sent;
    setText("deliveries-status", result.results.length === 0
      ? "No pending deliveries."
      : "Sent " + sent + " deliveries" + (failed ? ", " + failed + " failed" : "") + ".");
    await loadWebhooks();
    await loadAll();
  });
});
// Webhooks & API (V2): create an API token for an outside tool or
// AI agent. The raw token is returned once and shown in the status
// line for the user to copy — only the hash is stored, and no read
// ever shows it again. Write scope lets the token create proposals
// and reply to them; read scope is read-only.
document.getElementById("form-create-api-token").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("create-api-token-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("create-api-token-status", "Sign in and select a group first."); return; }
  const name = document.getElementById("api-token-name").value.trim();
  if (!name) { setText("create-api-token-status", "A token needs a name."); return; }
  if (name.length > 100) { setText("create-api-token-status", "A token name is 1 to 100 characters."); return; }
  const scope = document.getElementById("api-token-scope").value;
  const scopes = scope === "write" ? ["read", "write"] : ["read"];
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("create-api-token-status", "Creating API token…");
  await withBusy(submitBtn, "Creating…", async () => {
    const { data: result, error } = await callBoardProxy({ action: "create-api-token", group_id: selectedGroupId, name, scopes });
    if (error || !result || !result.api_token) {
      setText("create-api-token-status", "Could not create API token: " + (error ? error.message : "unknown error"));
      return;
    }
    const form = document.getElementById("form-create-api-token");
    if (form) form.reset();
    setText("create-api-token-status", "API token created — copy it now, it is shown only once: " + (result.token || ""));
    await loadWebhooks();
    await loadAll();
  });
});

// Shared expenses (V2): record an expense the group tracks
// together, or save an edit loaded by an expense row's Edit button.
// The split editor switches with the split type: equal (one
// checkbox per member), custom (one amount per member), by item
// (rows added with Add item, each with its own participants). The
// server validates the split and computes the shares; the client
// pre-checks the shape and the sum so a typo fails inline instead
// of after a round trip.
document.getElementById("expense-split-type").addEventListener("change", (e) => {
  showExpenseSplitEditor(e.target.value);
});
document.getElementById("expense-add-item-row").addEventListener("click", () => {
  addExpenseItemRow(null);
});
document.getElementById("expense-cancel-edit").addEventListener("click", () => {
  resetExpenseForm();
  setText("create-expense-status", "Edit cancelled.");
});
document.getElementById("form-create-expense").addEventListener("input", () => { expenseFormDirty = true; });
document.getElementById("form-create-expense").addEventListener("change", () => { expenseFormDirty = true; });
// GST + service charge (v39): keep the tax section in sync on every
// keystroke / change — the preview total, the disabled amount field,
// and the SGD warning. Idempotent and cheap; setting .value here
// fires no input event, so this cannot loop.
document.getElementById("form-create-expense").addEventListener("input", updateExpenseTaxUI);
document.getElementById("form-create-expense").addEventListener("change", updateExpenseTaxUI);
document.getElementById("form-create-expense").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("create-expense-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("create-expense-status", "Sign in and select a group first."); return; }
  const title = document.getElementById("expense-title").value.trim();
  const payerId = document.getElementById("expense-payer").value;
  const amountRaw = document.getElementById("expense-amount").value.trim();
  // Focus pass (Q6): expenses are SGD-only — the form carries fixed
  // SGD, never a typed code.
  const currency = "SGD";
  const note = document.getElementById("expense-note").value.trim();
  if (!title) { setText("create-expense-status", "An expense needs a title."); return; }
  if (title.length > 200) { setText("create-expense-status", "An expense title is 1 to 200 characters."); return; }
  if (note.length > 500) { setText("create-expense-status", "A note is at most 500 characters."); return; }
  // GST + service charge (v39): while the box is checked the amount
  // is derived — the server computes the total from the pre-tax
  // subtotal, so the typed amount is ignored and the split checks
  // below run against the computed total. The tax goes on the wire
  // as raw validated strings, never floats (the amount-fidelity
  // lesson). While the box is unchecked the amount is typed directly,
  // exactly as before.
  const taxOn = expenseTaxOn();
  let amountNum;
  let tax = null;
  if (taxOn) {
    if (currency !== "SGD") { setText("create-expense-status", "Service charge and GST only apply to SGD expenses."); return; }
    const subtotalRaw = document.getElementById("expense-tax-subtotal").value.trim();
    const scRaw = document.getElementById("expense-tax-sc-rate").value.trim();
    const gstRaw = document.getElementById("expense-tax-gst-rate").value.trim();
    const computed = expenseTaxTotalCents(subtotalRaw, scRaw, gstRaw);
    if (!computed) { setText("create-expense-status", "The pre-tax subtotal must be a positive number with at most 2 decimals, like 40.00, and the rates numbers from 0 to 100 with at most 2 decimals."); return; }
    amountNum = computed.totalCents / 100;
    tax = { subtotal: subtotalRaw, service_charge_rate: scRaw, gst_rate: gstRaw };
  } else {
    if (amountRaw === "" || !/^\d+(\.\d{1,2})?$/.test(amountRaw)) { setText("create-expense-status", "The amount must be a positive number with at most 2 decimals, like 12.50."); return; }
    // amountNum is for the tolerance checks below only. The amount sent
    // to the server is the raw validated string amountRaw — money is
    // never a float on the wire (see the 7 Nov 2026 amount-fidelity
    // fix: a 37.50 typed in the live app was once stored as 37.46).
    amountNum = parseFloat(amountRaw);
    if (!Number.isFinite(amountNum) || amountNum <= 0) { setText("create-expense-status", "The amount must be a positive number, like 12.50."); return; }
  }
  if (!/^[A-Z]{3}$/.test(currency)) { setText("create-expense-status", "The currency must be a 3-letter code, like SGD."); return; }
  if (!payerId) { setText("create-expense-status", "Pick who paid."); return; }
  const split = readExpenseSplit();
  if (split.type === "equal" && split.participants.length === 0) { setText("create-expense-status", "Pick at least one person to split with."); return; }
  if (split.type === "custom") {
    if (split.shares.length === 0) { setText("create-expense-status", "Give at least one person a custom amount."); return; }
    const sum = split.shares.reduce((a, s) => a + Number(s.amount), 0);
    if (split.shares.some((s) => !Number.isFinite(Number(s.amount)) || Number(s.amount) <= 0) || Math.abs(sum - amountNum) > 0.005) { setText("create-expense-status", "The custom amounts must add up to the expense amount."); return; }
  }
  if (split.type === "by_item") {
    if (split.items.length === 0) { setText("create-expense-status", "Add at least one item to split by item."); return; }
    for (const it of split.items) {
      if (!it.label || !Number.isFinite(Number(it.amount)) || Number(it.amount) <= 0 || it.participants.length === 0) { setText("create-expense-status", "Each item needs a label, an amount, and at least one person."); return; }
    }
    const sum = split.items.reduce((a, it) => a + Number(it.amount), 0);
    if (Math.abs(sum - amountNum) > 0.005) { setText("create-expense-status", "The item amounts must add up to the expense amount."); return; }
  }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  const isEdit = editingExpenseId !== null;
  const fields = { title, payer_id: payerId, currency, split, note: isEdit ? (note === "" ? null : note) : (note || undefined) };
  if (tax) {
    // Tax on: the server computes the total, so no amount is sent.
    fields.tax = tax;
  } else {
    fields.amount = amountRaw;
    // Tax off on an expense that had a breakdown: clear it, so the
    // expense does not silently stay taxed after the box is unchecked.
    if (isEdit && editingExpenseHadTax) fields.tax = null;
  }
  setText("create-expense-status", isEdit ? "Saving changes…" : "Adding expense…");
  await withBusy(submitBtn, "Saving…", async () => {
    const body = isEdit ? { action: "edit-expense", expense_id: editingExpenseId, ...fields } : { action: "create-expense", group_id: selectedGroupId, ...fields };
    const { data: result, error } = await callBoardProxy(body);
    if (error || !result || !result.expense) {
      setText("create-expense-status", "Could not save expense: " + (error ? error.message : "unknown error"));
      return;
    }
    resetExpenseForm();
    setText("create-expense-status", isEdit ? "Expense updated — " + result.expense.title + "." : "Expense added — " + result.expense.title + ".");
    await loadExpenses();
    await loadAll();
  });
});

// Expenses settle-up (v37): the per-group exchange-rate logging
// toggle (Owner/Admin only — renderExpenses shows the row) and the
// rate-log form. The rate goes on the wire as the raw validated
// string, never a float (a rate is a decimal too — the Expenses
// amount-fidelity lesson). On success the rate field clears but the
// date and pair stay, so logging several pairs for one day is quick;
// the section re-fetches first, then the whole board.
document.getElementById("exchange-rate-logging").addEventListener("change", async () => {
  if (!configured) { setText("exchange-rate-logging-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("exchange-rate-logging-status", "Sign in and select a group first."); return; }
  const enabled = document.getElementById("exchange-rate-logging").checked;
  setText("exchange-rate-logging-status", enabled ? "Turning on exchange-rate logging…" : "Turning off exchange-rate logging…");
  const { error } = await callBoardProxy({ action: "set-exchange-rate-logging", group_id: selectedGroupId, enabled });
  setText("exchange-rate-logging-status", error ? "Could not save: " + error.message : (enabled ? "Exchange-rate logging is on — log the day's rate below." : "Exchange-rate logging is off."));
  if (!error) { await loadExpenses(); await loadAll(); }
});

document.getElementById("form-log-exchange-rate").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("log-exchange-rate-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("log-exchange-rate-status", "Sign in and select a group first."); return; }
  const date = document.getElementById("exchange-rate-date").value.trim();
  const from = document.getElementById("exchange-rate-from").value.trim().toUpperCase();
  const to = document.getElementById("exchange-rate-to").value.trim().toUpperCase();
  const rateRaw = document.getElementById("exchange-rate-rate").value.trim();
  if (!date) { setText("log-exchange-rate-status", "Pick the date the rate is for."); return; }
  if (!/^[A-Z]{3}$/.test(from) || !/^[A-Z]{3}$/.test(to)) { setText("log-exchange-rate-status", "Both currencies must be 3-letter codes, like SGD and USD."); return; }
  if (from === to) { setText("log-exchange-rate-status", "The two currencies must be different."); return; }
  if (rateRaw === "" || !/^\d+(\.\d{1,8})?$/.test(rateRaw)) { setText("log-exchange-rate-status", "The rate must be a positive number with at most 8 decimals, like 0.79."); return; }
  const rateNum = parseFloat(rateRaw);
  if (!Number.isFinite(rateNum) || rateNum <= 0) { setText("log-exchange-rate-status", "The rate must be a positive number, like 0.79."); return; }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  setText("log-exchange-rate-status", "Logging rate…");
  await withBusy(submitBtn, "Logging…", async () => {
    const { data: result, error } = await callBoardProxy({ action: "log-exchange-rate", group_id: selectedGroupId, rate_date: date, from_currency: from, to_currency: to, rate: rateRaw });
    if (error || !result || !result.exchange_rate) {
      setText("log-exchange-rate-status", "Could not log rate: " + (error ? error.message : "unknown error"));
      return;
    }
    document.getElementById("exchange-rate-rate").value = "";
    setText("log-exchange-rate-status", "Logged " + from + "→" + to + " " + rateRaw + " for " + date + ".");
    await loadExpenses();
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
    // Free/busy answers go stale (§11 V2): the new answer is my
    // freshest row — re-fetch this section first, then loadAll().
    await loadMyAvailability();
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
  // Threads (V2): the parent is the reply target when one is set —
  // the reply the user tapped Reply on — otherwise the proposal.
  // A counter-proposal always answers the proposal itself, never a
  // nested reply: it proposes a different time/place for the plan.
  const parentId = prefix ? selectedProposalId : (replyTargetId || selectedProposalId);
  const { error } = await callBoardProxy({
    action: "reply", group_id: selectedGroupId, parent_id: parentId,
    title: "", body: prefix ? (prefix + body) : body, data: {},
  });
  if (error) { setText("proposal-status", "Could not send reply: " + error.message); return false; }
  if (bodyInput) bodyInput.value = "";
  // Threads (V2): after sending, the target resets to the proposal —
  // the next reply answers the proposal unless the user taps Reply
  // on a reply again.
  replyTargetId = null;
  replyTargetLabel = "";
  updateReplyTargetLine();
  await loadAll();
  return true;
}
document.getElementById("form-reply").addEventListener("submit", async (e) => {
  e.preventDefault();
  await withBusy(e.target.querySelector('button[type="submit"]'), "Sending…", async () => { await createReply(""); });
});
document.getElementById("btn-reply-target-cancel").addEventListener("click", () => {
  replyTargetId = null;
  replyTargetLabel = "";
  updateReplyTargetLine();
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

// RSVP/headcount (V2): the RSVP buttons and the attendance
// requirement form act on the selected proposal through board-proxy,
// like vote/confirm/reject. The requirement buttons are only shown
// to the creator/Owner/Admin (see refreshRsvpSection); the server
// enforces the same rule, so a hidden button is never the only guard.
document.getElementById("btn-rsvp-going").addEventListener("click", (e) => rsvp("going", e.target));
document.getElementById("btn-rsvp-maybe").addEventListener("click", (e) => rsvp("maybe", e.target));
document.getElementById("btn-rsvp-cant").addEventListener("click", (e) => rsvp("cant", e.target));
document.getElementById("btn-resolve-condition").addEventListener("click", (e) => resolveCondition(e.target));
document.getElementById("rsvp-condition").addEventListener("input", snapshotRsvpConditionForm);
document.getElementById("btn-rsvp-requirement").addEventListener("click", (e) => setRsvpRequirement(false, e.target));
document.getElementById("btn-rsvp-requirement-clear").addEventListener("click", (e) => setRsvpRequirement(true, e.target));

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
  // Motion with meaning: the confirmed plan animates row → green
  // card once, on the next render, then the flag clears.
  justConfirmedId = selectedProposalId;
  await loadAll();
  justConfirmedId = null;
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
  if (!configured) { setText("settings-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user) { setText("settings-status", "Sign in first."); return; }
  const scope = document.getElementById("board-token-scope").value;
  if (scope === "selected" && !selectedGroupId) { setText("settings-status", "Select a group first, or choose 'All my groups'."); return; }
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
  if (!configured) { setText("settings-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user) { setText("settings-status", "Sign in first."); return; }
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
  if (!configured) { setText("settings-status", "Configure Supabase first (see README). Scopes were not saved."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("settings-status", "Sign in and select a group first."); return; }
  const quietStart = document.getElementById("scope-quiet-start").value || null;
  const quietEnd = document.getElementById("scope-quiet-end").value || null;
  // G12: say what is happening while the save runs.
  setText("settings-status", "Saving scopes…");
  // RLS: sharing_scopes_own_only — own rows only, and only as a
  // member of the group. Upsert on the (user_id, group_id) key.
  // Ping-toggle fix (7 Nov 2026): only send ping_enabled when its
  // current value is known — a save while the setting could not be
  // loaded must not clobber a saved off with the checkbox default.
  const scopePayload = {
    user_id: user.id,
    group_id: selectedGroupId,
    share_free_busy: document.getElementById("scope-free-busy").checked,
    share_event_titles: document.getElementById("scope-titles").checked,
    share_location: document.getElementById("scope-location").checked,
    share_photos: document.getElementById("scope-photos").checked,
    quiet_hours_start: quietStart,
    quiet_hours_end: quietEnd,
  };
  if (pingEnabledKnown) scopePayload.ping_enabled = document.getElementById("scope-ping").checked;
  const { error } = await client
    .from("sharing_scopes")
    .upsert(scopePayload, { onConflict: "user_id,group_id" });
  if (error) {
    setText("settings-status", "Could not save scopes: " + error.message);
    return;
  }
  setText("settings-status", "Scopes saved for the selected group." + (pingEnabledKnown ? "" : " Ping setting left unchanged — it could not be loaded."));
  await loadAll();
});

// --- Private limits (§11 V2): save my limits, check a plan ---
// The form always shows the saved row, so saving sends every
// field, with a blank field meaning clear it (null). The budget
// goes on the wire as the raw typed string, never a float (the
// expenses amount-fidelity rule); travel as a whole number. An
// all-blank save is refused inline (the server would refuse it
// 400 invalid_edit). On success the limits section is re-fetched
// and re-rendered first, then the whole board — the same
// section-first-then-loadAll order as the other V2 sections — and
// the confirmation is written after both, so the re-render cannot
// wipe it. A failed save keeps the typing (no re-render follows).
["limits-budget-max", "limits-budget-currency", "limits-travel", "limits-food", "limits-access", "limits-energy"].forEach((id) => {
  const el = document.getElementById(id);
  if (el) el.addEventListener("input", snapshotLimitsForm);
});
document.getElementById("form-limits").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("limits-status", "Configure Supabase first (see README). Limits were not saved."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("limits-status", "Sign in and select a group first."); return; }
  const v = limitsFormValues();
  const budgetMax = v.budgetMax.trim();
  const budgetCurrency = v.budgetCurrency.trim();
  const travelRaw = v.maxTravelMinutes.trim();
  const foodNeeds = v.foodNeeds.trim();
  const accessNeeds = v.accessNeeds.trim();
  const energyLevel = v.energyLevel || "";
  if (!budgetMax && !budgetCurrency && !travelRaw && !foodNeeds && !accessNeeds && !energyLevel) {
    setText("limits-status", "Nothing to save — fill in at least one limit.");
    return;
  }
  snapshotLimitsForm();
  setText("limits-status", "Saving limits…");
  const body = { action: "set-limits", group_id: selectedGroupId };
  body.budget_max = budgetMax ? budgetMax : null;
  body.budget_currency = budgetCurrency ? budgetCurrency : null;
  body.max_travel_minutes = travelRaw ? Number(travelRaw) : null;
  body.food_needs = foodNeeds ? foodNeeds : null;
  body.access_needs = accessNeeds ? accessNeeds : null;
  body.energy_level = energyLevel ? energyLevel : null;
  const { error } = await callBoardProxy(body);
  if (error) {
    setText("limits-status", "Could not save limits: " + error.message);
    return;
  }
  dirtyLimits = null;
  await loadLimits();
  await loadAll();
  setText("limits-status", "Limits saved for this group. Only you can see them.");
});
document.getElementById("form-may-accept").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("may-accept-status", "Configure Supabase first (see README). May-accept was not saved."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("may-accept-status", "Sign in and select a group first."); return; }
  snapshotMayAcceptForm();
  setText("may-accept-status", "Saving may-accept…");
  const cb = document.getElementById("may-accept-checkbox");
  const { error } = await callBoardProxy({ action: "set-may-accept", group_id: selectedGroupId, may_accept: cb ? cb.checked : false });
  if (error) {
    setText("may-accept-status", "Could not save may-accept: " + error.message);
    return;
  }
  dirtyMayAccept = null;
  // Section first, then the whole board (the PWA lesson): the
  // section re-fetch shows the saved value immediately.
  await loadMayAccept();
  await loadAll();
  setText("may-accept-status", "May-accept saved for this group.");
});
// Snapshot the toggle on change (the limits pattern: a per-field
// listener, so a realtime refresh cannot clobber an unsaved toggle).
const mayAcceptBox = document.getElementById("may-accept-checkbox");
if (mayAcceptBox) mayAcceptBox.addEventListener("change", snapshotMayAcceptForm);
document.getElementById("form-check-limits").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("check-limits-result", "Configure Supabase first (see README)."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("check-limits-result", "Sign in and select a group first."); return; }
  const cost = document.getElementById("check-cost").value.trim();
  const currency = document.getElementById("check-currency").value.trim();
  const travelRaw = document.getElementById("check-travel").value.trim();
  const energyRequired = document.getElementById("check-energy").value || "";
  if (!cost && !travelRaw && !energyRequired) {
    setText("check-limits-result", "Enter at least one thing to check — a cost, travel time, or energy level.");
    return;
  }
  setText("check-limits-result", "Checking…");
  const body = { action: "check-limits", group_id: selectedGroupId };
  if (cost) body.cost = cost;
  if (currency) body.currency = currency;
  if (travelRaw) body.travel_minutes = Number(travelRaw);
  if (energyRequired) body.energy_required = energyRequired;
  const { data, error } = await callBoardProxy(body);
  if (error) {
    setText("check-limits-result", "Could not check this plan: " + error.message);
    return;
  }
  setText("check-limits-result", checkResultLine(data));
});

// --- Feature flags (V2): save changed flags for the selected group ---
// Only features whose checkbox differs from the last loaded state
// are sent (one set-flag call each — the management bucket is
// 20/hour, and an unchanged flag needs no write). A save while the
// flags could not be loaded is refused: it must not clobber a saved
// off with a checkbox default (same lesson as the ping toggle).
// A save that changes nothing says so instead of claiming a save:
// the old code reported success with zero calls, which is how the
// flaky save hid (7 Nov 2026). A failed save keeps the dirty
// toggles, so the retry still carries the user's intent through the
// loadAll() re-render that follows the error.
document.getElementById("btn-save-feature-flags").addEventListener("click", async () => {
  if (!configured) { setText("feature-flags-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("feature-flags-status", "Sign in and select a group first."); return; }
  if (!loadedFlags) { setText("feature-flags-status", "Feature flags were not loaded — reload the page and try again."); return; }
  setText("feature-flags-status", "Saving feature flags…");
  let savedCount = 0;
  for (const feature of Object.keys(loadedFlags)) {
    const cb = document.getElementById("flag-" + feature);
    if (!cb) continue;
    if (cb.checked === loadedFlags[feature]) continue;
    const { error } = await callBoardProxy({ action: "set-flag", group_id: selectedGroupId, feature, enabled: cb.checked });
    if (error) {
      setText("feature-flags-status", "Could not save feature flags: " + error.message);
      await loadAll();
      return;
    }
    loadedFlags[feature] = cb.checked;
    delete dirtyFlags[feature];
    savedCount++;
  }
  if (savedCount === 0) {
    setText("feature-flags-status", "No feature flags changed — nothing to save.");
    return;
  }
  setText("feature-flags-status", "Feature flags saved for the selected group.");
  await loadAll();
});

// --- G8: create a custom role (Owner only) ---
// Name + ticked permissions go to board-proxy create-role. Only the
// two V1 features are offered, and at least one permission must be
// ticked — a role with nothing in it helps nobody. After a success
// the form clears and loadAll reloads the roles list and the audit
// list, so the new role_created line shows.
document.getElementById("form-create-role").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { setText("create-role-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("create-role-status", "Sign in and select a group first."); return; }
  const nameInput = document.getElementById("custom-role-name");
  const name = nameInput ? nameInput.value : "";
  const nameErr = validateRoleName(name);
  if (nameErr) { setText("create-role-status", nameErr); return; }
  const permissions = permissionsFromRoleForm();
  if (permissions.length === 0) { setText("create-role-status", "Tick at least one permission for the new role."); return; }
  const submitBtn = e.target.querySelector('button[type="submit"]');
  // G12: say what is happening while the button is locked.
  setText("create-role-status", "Creating custom role…");
  await withBusy(submitBtn, "Creating…", async () => {
    const { data, error } = await callBoardProxy(buildCreateRoleBody(selectedGroupId, name, permissions));
    if (error) {
      setText("create-role-status", error.code === "invalid_name" ? "Role name must be 1 to 40 characters, no newlines." : error.code === "role_exists" ? "A custom role with that name already exists in this group." : "Could not create custom role: " + error.message);
      return;
    }
    if (nameInput) nameInput.value = "";
    for (const id of ["custom-role-board-read", "custom-role-board-write", "custom-role-avail-read", "custom-role-avail-write"]) {
      const cb = document.getElementById(id);
      if (cb) cb.checked = false;
    }
    setText("create-role-status", "Custom role “" + ((data && data.role && data.role.name) || name.trim()) + "” created. This is recorded in the audit log.");
    await loadAll();
  });
});

// --- G8: auto-confirm rule add/edit (draft only — Save sends it) ---
// The form builds one rule and validates it; a valid rule joins
// the working draft (replacing the rule being edited, if any) and
// the list re-renders. Nothing is sent yet — the draft is only
// sent by Save auto-confirm rules below, as one whole set.
document.getElementById("form-auto-confirm-rule").addEventListener("submit", (e) => {
  e.preventDefault();
  if (!selectedGroupId) { setText("auto-confirm-status", "Select a group first."); return; }
  const { rule, error } = ruleFromAutoConfirmForm();
  if (error) { setText("auto-confirm-status", error); return; }
  const draft = autoConfirmDraft || { version: 1, rules: [] };
  const candidate = draft.rules.filter((r) => editingAutoRuleId ? r.id !== editingAutoRuleId : true);
  if (candidate.some((r) => r.id === rule.id)) { setText("auto-confirm-status", "A rule with the id “" + rule.id + "” already exists — pick a different id."); return; }
  if (!editingAutoRuleId && candidate.length >= G8_MAX_RULES) { setText("auto-confirm-status", "At most 10 auto-confirm rules are allowed."); return; }
  candidate.push(rule);
  const err = validateAutoConfirmRuleSet({ version: 1, rules: candidate });
  if (err) { setText("auto-confirm-status", err); return; }
  autoConfirmDraft = { version: 1, rules: candidate };
  autoConfirmDraftGroupId = selectedGroupId;
  clearAutoConfirmForm();
  renderAutoConfirmRules();
  setText("auto-confirm-status", "Rule “" + rule.id + "” ready — tap Save auto-confirm rules to apply it.");
});
document.getElementById("btn-cancel-auto-rule-edit").addEventListener("click", () => {
  clearAutoConfirmForm();
  setText("auto-confirm-status", "Edit cancelled — nothing changed.");
});

// --- G8: save the whole auto-confirm rule set ---
// Sends the working draft as one set via board-proxy
// set-auto-confirm-rules. Client validation runs first; if the
// server still rejects it, its invalid_rule detail is shown inline.
document.getElementById("btn-save-auto-confirm-rules").addEventListener("click", async (e) => {
  if (!selectedGroupId) { setText("auto-confirm-status", "Sign in and select a group first."); return; }
  const draft = autoConfirmDraft || { version: 1, rules: [] };
  const err = validateAutoConfirmRuleSet(draft);
  if (err) { setText("auto-confirm-status", err); return; }
  // G12: say what is happening while the button is locked.
  setText("auto-confirm-status", "Saving auto-confirm rules…");
  await withBusy(e.target, "Saving…", async () => {
    const { data, error } = await callBoardProxy(buildSetAutoConfirmRulesBody(selectedGroupId, draft));
    if (error) {
      setText("auto-confirm-status", error.code === "invalid_rule" ? "The server did not accept these rules: " + error.message : "Could not save auto-confirm rules: " + error.message);
      return;
    }
    if (data && data.rules) {
      autoConfirmRulesCache = data.rules;
      autoConfirmDraft = JSON.parse(JSON.stringify(data.rules));
      autoConfirmDraftGroupId = selectedGroupId;
    }
    setText("auto-confirm-status", "Auto-confirm rules saved for this group.");
    await loadAll();
  });
});

document.getElementById("btn-leave").addEventListener("click", async () => {
  if (!configured) { setText("settings-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("settings-status", "Sign in and select a group first."); return; }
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
  // G14: a 429 from auth-signin is a hard failure — the per-username
  // throttle must not fall through to the direct synthetic sign-in,
  // or the throttle would be bypassed for synthetic accounts.
  if (res && res.status === 429) {
    return { error: { message: "Too many sign-in attempts right now — please wait a bit and try again." } };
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
    setAuthStatus("Not signed in. Sign in with your username.");
  }
  await refreshRecoveryEmail();
}
// G12: plain text for a failed sign-up, so the reason is shown in
// the auth status line in place — a failed sign-up used to show a
// popup, then silently revert to "Not signed in.", with no reason.
function signUpErrorText(data, res) {
  if (data && data.error === "username_taken") return "That username is already taken. Try a different username.";
  if (data && data.error === "invalid_invite") return "That invite code is invalid, expired, revoked, or already used. Check the code and try again.";
  if (data && data.error === "invalid_email") return "That recovery email does not look like a real email address.";
  return "Sign-up failed: " + (data && data.error ? data.error : (res ? res.status : "no response")) + " Try again.";
}
async function doSignUp() {
  if (!configured) { setAuthStatus("Configure Supabase first."); return; }
  const username = document.getElementById("auth-username").value;
  const password = document.getElementById("auth-password").value;
  const inviteCode = (document.getElementById("auth-invite-code") ? document.getElementById("auth-invite-code").value.trim() : "");
  const recoveryEmail = (document.getElementById("auth-recovery-email") ? document.getElementById("auth-recovery-email").value.trim() : "");
  const email = usernameToEmail(username);
  if (!email) { setAuthStatus("Username must be 3 to 30 characters: letters, numbers, underscore, hyphen."); return; }
  if (!password || password.length < 8) { setAuthStatus("Password must be at least 8 characters."); return; }
  if (!inviteCode) { setAuthStatus("Muse Friends is invite-only: enter a platform invite code, or a group invite token."); return; }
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
    // G12: show the reason in the auth status line and leave it
    // there — the old code popped an alert, then called
    // refreshAuthStatus(), which wiped the message back to
    // "Not signed in." with no reason given.
    setAuthStatus(signUpErrorText(data, res));
    if (signupBtn) signupBtn.disabled = false;
    return;
  }
  const { error } = await signInWithUsername(username, password);
  if (signupBtn) signupBtn.disabled = false;
  if (error) { setAuthStatus("Account created, but sign-in failed: " + error.message + " Try signing in with your new username and password."); return; }
  setAuthStatus("Signed up. Loading your groups.");
  await refreshAuthStatus();
  await loadAll();
  showSetupScreen();
  setSetupStep(2);
  setText("setup-next", "You're signed up — next step: create or join a group (step 2), then generate a board token in Settings (step 3).");
}
async function doSignIn() {
  if (!configured) { setAuthStatus("Configure Supabase first."); return; }
  const username = document.getElementById("auth-username").value;
  const password = document.getElementById("auth-password").value;
  // G12: sign-in can take ~20 seconds on a cold start, and the old
  // code showed nothing while it ran — a second click looked like
  // the only way to make anything happen. Lock the button and say
  // so, so the wait is visible.
  const signinBtn = document.getElementById("btn-signin");
  if (signinBtn && signinBtn.disabled) return;
  if (signinBtn) signinBtn.disabled = true;
  setAuthStatus("Signing in… please wait.");
  const { error } = await signInWithUsername(username, password);
  if (signinBtn) signinBtn.disabled = false;
  if (error) { setAuthStatus(error.message); return; }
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
wireThemeControls();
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
// G12: plain text for a GoTrue error link, or null when the hash
// carries no error. An expired/invalid link lands with
// error=access_denied&error_code=otp_expired in the hash — the old
// code only looked for type=recovery, so the failure was silent.
function resetLinkErrorText(hash) {
  const params = new URLSearchParams((hash || "").replace(/^#/, ""));
  if (!params.get("error")) return null;
  if (params.get("error_code") === "otp_expired") return "That link has expired or was already used. Request a fresh reset link from the sign-in screen (Forgot password).";
  const desc = params.get("error_description");
  return desc ? "That link did not work: " + desc + " Request a fresh reset link from the sign-in screen (Forgot password)." : "That link did not work. Request a fresh reset link from the sign-in screen (Forgot password).";
}
function maybeShowResetForm() {
  const hash = window.location.hash || "";
  if (hash.includes("type=recovery")) { showResetForm(); return; }
  const errText = resetLinkErrorText(hash);
  if (errText) {
    // Show the form box (it carries the status line) with the error
    // in place, so the user knows to request a fresh link.
    showResetForm();
    setText("reset-status", errText);
  }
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
document.getElementById("btn-server-search").addEventListener("click", runServerSearch);
document.getElementById("btn-clear-server-search").addEventListener("click", clearServerSearch);
document.getElementById("form-find-slots").addEventListener("submit", async (e) => {
  e.preventDefault();
  await runFindSlots();
});
document.getElementById("form-digest").addEventListener("submit", async (e) => {
  e.preventDefault();
  await runDigest();
});
document.getElementById("board-status-filter").addEventListener("change", renderBoardPosts);
document.getElementById("board-tag-filter").addEventListener("input", renderBoardPosts);
// --- Composer (revamp): one entry point for the Board's tool
// sections. The tools live below the list in the DOM; the composer
// opens one at a time, in place, and closes the rest. Telegram is
// not a tool — it always stays visible, between Webhooks and
// Availability, so it is never in this list.
const COMPOSER_TOOLS = ["create-proposal", "create-poll", "shared-lists", "expenses", "find-slots", "digest", "recurring", "tasks", "itineraries", "reminders", "holds", "short-notice", "shared-interests", "fair-effort", "household", "linked-swaps", "handovers", "help-matching", "shared-errands", "carpooling", "borrowing", "shared-things", "group-orders", "gifts", "introductions", "memories", "webhooks", "availability", "my-availability", "chat", "transcript"];
// Focus pass (18 Nov 2026): parked tools sit behind feature flags — a
// flag-off tool must not open, in the Board composer or from home.
// Map is tool name -> flag key, for the parked tools plus household
// and shared errands (core tools whose renders already enforce their
// flag). Core/supporting tools with no render-time flag enforcement
// (proposal, poll, expenses, find-slots, digest, recurring,
// availability, my-availability, chat, transcript) are not gated
// here — gating them would newly hide them with no decision behind
// it. Server-side enforcement is untouched; this is UI gating only.
const COMPOSER_FLAG_MAP = {
  "shared-lists": "shared_lists",
  "tasks": "tasks",
  "itineraries": "trip_itineraries",
  "reminders": "reminders",
  "holds": "short_holds",
  "short-notice": "short_notice",
  "shared-interests": "shared_interests",
  "fair-effort": "fair_effort",
  "household": "household_limits",
  "linked-swaps": "linked_swaps",
  "handovers": "handovers",
  "help-matching": "help_matching",
  "shared-errands": "shared_errands",
  "carpooling": "carpooling",
  "borrowing": "borrowing",
  "shared-things": "shared_things",
  "group-orders": "group_orders",
  "gifts": "gifts",
  "introductions": "introductions",
  "memories": "memories",
  "webhooks": "webhooks",
};
function toolFlagOff(name) {
  const flag = COMPOSER_FLAG_MAP[name];
  if (!flag) return false;
  return !!(loadedFlags && loadedFlags[flag] === false);
}
// Gate the composer buttons themselves: a flag-off tool's button is
// disabled with the flag-off text as its title, so it can never open
// a dead end. Unknown flags (not loaded yet) leave buttons enabled.
function renderComposerFlagGating() {
  for (const t of COMPOSER_TOOLS) {
    const btn = document.getElementById("btn-composer-" + t);
    if (!btn) continue;
    const off = toolFlagOff(t);
    btn.disabled = off;
    if (off) btn.title = "Off — enable in Settings";
    else if (btn.title === "Off — enable in Settings") btn.title = "";
  }
}
function setComposerTool(name) {
  // Flag gate (backstop to the disabled buttons): refuse to open a
  // flag-off tool — treat it as closing whatever was open.
  if (name && toolFlagOff(name)) name = null;
  for (const t of COMPOSER_TOOLS) {
    const el = document.getElementById("tool-" + t);
    if (el) el.classList.toggle("tool-open", t === name);
    const btn = document.getElementById("btn-composer-" + t);
    if (btn) btn.setAttribute("aria-pressed", String(t === name));
  }
  const more = document.getElementById("composer-more");
  if (more) more.hidden = true;
  const moreBtn = document.getElementById("btn-composer-more");
  if (moreBtn) moreBtn.setAttribute("aria-expanded", "false");
  if (name) {
    const open = document.getElementById("tool-" + name);
    if (open && open.scrollIntoView) open.scrollIntoView({ block: "nearest" });
  }
}
for (const t of COMPOSER_TOOLS) {
  const btn = document.getElementById("btn-composer-" + t);
  if (btn) btn.addEventListener("click", () => {
    if (toolFlagOff(t)) return;
    const el = document.getElementById("tool-" + t);
    const isOpen = el && el.classList.contains("tool-open");
    setComposerTool(isOpen ? null : t);
  });
}
const composerMoreBtn = document.getElementById("btn-composer-more");
if (composerMoreBtn) composerMoreBtn.addEventListener("click", () => {
  const more = document.getElementById("composer-more");
  if (!more) return;
  more.hidden = !more.hidden;
  composerMoreBtn.setAttribute("aria-expanded", String(!more.hidden));
});
document.getElementById("catchup-group-filter").addEventListener("change", (e) => {
  catchupFilter = e.target.value || "all";
  renderCatchup();
});

// Home launchers (focus pass): the home composer is a launcher, not a
// second copy of the forms — it shows the Board and opens the tool
// there, so dirty-form protection never forks.
for (const [id, tool] of [
  ["btn-home-create-proposal", "create-proposal"],
  ["btn-home-create-poll", "create-poll"],
  ["btn-home-expenses", "expenses"],
  ["btn-home-find-slots", "find-slots"],
  ["btn-home-household", "household"],
]) {
  const b = document.getElementById(id);
  if (b) b.addEventListener("click", () => openBoardTool(tool));
}
// Home "More": collapsed by default, same pattern as the composer
// More — one toggle, aria-expanded, list hidden until opened.
// Focus pass (G6): "Find a time first" in the propose form opens the
// slot finder — the form itself is untouched.
const proposalFindSlotsBtn = document.getElementById("btn-proposal-find-slots");
if (proposalFindSlotsBtn) proposalFindSlotsBtn.addEventListener("click", () => setComposerTool("find-slots"));
const homeMoreBtn = document.getElementById("btn-home-more");
if (homeMoreBtn) homeMoreBtn.addEventListener("click", () => {
  const list = document.getElementById("list-home-more");
  if (!list) return;
  list.hidden = !list.hidden;
  homeMoreBtn.setAttribute("aria-expanded", String(!list.hidden));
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
  if (!configured) { setText("rename-group-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("rename-group-status", "Sign in and select a group first."); return; }
  const name = document.getElementById("rename-group-name").value.trim();
  if (!name || name.length > 80) { setText("rename-group-status", "Group name must be 1 to 80 characters."); return; }
  const handleRaw = document.getElementById("rename-group-handle").value.trim();
  const body = { action: "rename-group", group_id: selectedGroupId, name };
  if (handleRaw) body.handle = handleRaw.toLowerCase();
  setText("rename-group-status", "Renaming group…");
  const { error } = await callBoardProxy(body);
  if (error) { setText("rename-group-status", "Could not rename: " + error.message); return; }
  setText("rename-group-status", "Group renamed to " + name + ". This is recorded in the audit log.");
  await loadAll();
});
// G13: member-invites toggle (Owner only, in the group-manage
// section). A direct groups update — Owner-only by RLS
// (groups_update_owner) — and the server enforces the setting in
// both the proxy and RLS, so flipping it here changes who can
// invite at once. The checkbox state itself is synced from the
// memberships query on every load (see the group-manage render).
document.getElementById("allow-member-invites").addEventListener("change", async (e) => {
  if (!configured) { setText("rename-group-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("rename-group-status", "Sign in and select a group first."); return; }
  const on = e.target.checked;
  setText("rename-group-status", on ? "Switching member invites on…" : "Switching member invites off…");
  const { error } = await client.from("groups").update({ allow_member_invites: on }).eq("id", selectedGroupId);
  if (error) {
    setText("rename-group-status", "Could not change member invites: " + error.message + " (changing this is Owner only.)");
    e.target.checked = !on;
    return;
  }
  setText("rename-group-status", on ? "Member invites are on for this group — any active member can create an invite." : "Member invites are off for this group — only the Owner or an Admin can invite.");
  await loadAll();
});
document.getElementById("btn-delete-group").addEventListener("click", async (e) => {
  if (!configured) { setText("delete-group-status", "Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { setText("delete-group-status", "Sign in and select a group first."); return; }
  if (!deleteGroupArmed) {
    deleteGroupArmed = true;
    e.target.textContent = "Confirm delete group?";
    setText("delete-group-status", "Delete this group? This cannot be undone from here — members will lose access, and the group will disappear from everyone's list. Tap the button again to confirm.");
    return;
  }
  deleteGroupArmed = false;
  e.target.textContent = "Delete group";
  setText("delete-group-status", "Deleting group…");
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
    // Focus pass (18 Nov 2026): a fresh boot always lands on Home.
    // The per-user stored-screen keying (rememberScreen /
    // restoreScreen / applyStoredScreen) stays in place — nav taps
    // still persist the screen — but boot no longer restores a
    // stored screen, so a returning user lands on Home too. Landing
    // here, synchronously before auth settles, keeps the no-flash
    // gate: the first paint is already Home.
    showScreen("catchup");
    const lastUser = restoreLastUser();
    // Theme: apply the stored choice (per user, else the shared
    // key) before the first load renders, so the page never flashes
    // the wrong theme.
    applyTheme(readTheme(lastUser));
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
        // Focus pass: boot already landed on Home above — the stored
        // screen is not restored on sign-in either, or it would yank
        // the user off Home the moment the session settles.
        // The per-user theme may differ from the shared key (another
        // account on this browser) — apply it now the user is known.
        applyTheme(readTheme(session.user.id));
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
