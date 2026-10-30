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
let membershipsCache = [];
let postsCache = [];

// --- screen switching (Setup + Friends + board screens, V1) ---
document.querySelectorAll("nav button").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll("nav button").forEach((b) => b.classList.remove("active"));
    document.querySelectorAll(".screen").forEach((s) => s.classList.remove("active"));
    btn.classList.add("active");
    document.getElementById("screen-" + btn.dataset.screen).classList.add("active");
  });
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

async function currentUser() {
  if (!configured || !client) return null;
  const { data: { user } } = await client.auth.getUser();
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
    renderList("list-replies", [], "Configure Supabase to see replies.");
    renderList("list-votes", [], "Configure Supabase to see votes.");
    return;
  }
  const user = await currentUser();
  if (!user) {
    membershipsCache = [];
    postsCache = [];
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
  const { data: memberships } = await client
    .from("group_members")
    .select("group_id, role, status, groups(name, handle)")
    .eq("user_id", user.id)
    .eq("status", "active");
  membershipsCache = memberships || [];
  if (selectedGroupId && !membershipsCache.find((m) => m.group_id === selectedGroupId)) {
    selectedGroupId = null;
    selectedProposalId = null;
  }
  if (!selectedGroupId && membershipsCache.length > 0) {
    selectedGroupId = membershipsCache[0].group_id;
  }
  renderClickableList("list-groups", membershipsCache.map((m) => ({
    label: (m.groups ? m.groups.name : "(unnamed group)") + " (" + m.role + ")" + (m.groups && m.groups.handle ? " — " + m.groups.handle : ""),
    onClick: async () => {
      selectedGroupId = m.group_id;
      selectedProposalId = null;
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

  // Board + catchup: root posts (parent_id null) for the selected group.
  postsCache = [];
  if (selectedGroupId) {
    const { data: posts } = await client
      .from("posts")
      .select("id, group_id, author_id, parent_id, type, status, title, body, data, created_at")
      .eq("group_id", selectedGroupId)
      .is("deleted_at", null)
      .order("status", { ascending: true })
      .order("created_at", { ascending: false })
      .limit(50);
    postsCache = posts || [];
  }
  const rootPosts = postsCache.filter((p) => !p.parent_id);
  renderClickableList("list-posts", rootPosts.map((p) => ({
    label: "[" + p.status + "] " + (p.title || "(untitled)"),
    onClick: async () => {
      selectedProposalId = p.id;
      await loadAll();
    },
  })), "No posts in this group yet.");
  const confirmed = rootPosts.filter((p) => p.status === "confirmed").map((p) => p.title || "(untitled)");
  const checking = rootPosts.filter((p) => p.status === "checking").map((p) => p.title || "(untitled)");
  const conflict = rootPosts.filter((p) => p.status === "conflict").map((p) => p.title || "(untitled)");
  renderList("list-confirmed", confirmed, "No confirmed plans today/tomorrow in this group.");
  renderList("list-awaiting-you", checking, "Nothing awaiting you in this group.");
  renderList("list-awaiting-others", checking, "Nothing awaiting others in this group.");
  renderList("list-conflicts", conflict, "No conflicts in this group.");
  renderList("list-quiet", membershipsCache.length > 1 ? ["Other groups: see Groups screen."] : [], "No quiet groups.");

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
        const authorIds = [...new Set(postsCache.map((p) => p.author_id))];
        let names = {};
        if (authorIds.length > 0) {
          const { data: profs } = await client.from("profiles").select("id, display_name").in("id", authorIds);
          for (const pr of (profs || [])) names[pr.id] = pr.display_name;
        }
        const byId = {};
        for (const p of postsCache) byId[p.id] = p;
        const lines = ["Group: " + (selectedGroupName() || "")];
        const sorted = [...postsCache].sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
        for (const p of sorted) {
          const when = p.created_at ? p.created_at.replace("T", " ").slice(0, 16) : "";
          const who = names[p.author_id] || "someone";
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
      if (proposal.body) lines.push("Note: " + proposal.body);
      for (const line of lines) {
        const p = document.createElement("p");
        p.textContent = line;
        detailEl.appendChild(p);
      }
    }
  }
  if (proposal) {
    const { data: replies } = await client
      .from("posts")
      .select("id, title, body, author_id, created_at")
      .eq("parent_id", proposal.id)
      .is("deleted_at", null)
      .order("created_at", { ascending: true });
    renderList("list-replies", (replies || []).map((r) => (r.body || r.title || "(reply)")), "No replies yet.");
    const { data: votes } = await client
      .from("votes")
      .select("choice")
      .eq("post_id", proposal.id);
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
  } else {
    renderList("list-replies", [], "Select a proposal to see its replies.");
    renderList("list-votes", [], "Select a proposal to see its votes.");
  }

  // Settings: members, audit, and my scopes for the selected group.
  if (selectedGroupId) {
    const { data: members } = await client
      .from("group_members")
      .select("user_id, role, status")
      .eq("group_id", selectedGroupId)
      .order("role", { ascending: true });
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
    // another member's role and remove a member here. You cannot
    // change your own role, and you cannot remove yourself this way
    // (use Leave in Settings). Non-Owners see a plain list.
    {
      const ul = document.getElementById("list-members");
      ul.replaceChildren();
      if (!members || members.length === 0) {
        const li = document.createElement("li"); li.textContent = "No members found."; ul.appendChild(li);
      }
      for (const m of (members || [])) {
        const li = document.createElement("li");
        li.textContent = (displayNames[m.user_id] || m.user_id) + " (" + m.role + ", " + m.status + ") ";
        if (myRole === "Owner" && m.user_id !== user.id) {
          const sel = document.createElement("select");
          for (const r of ["Owner", "Admin", "Member", "Observer"]) {
            const opt = document.createElement("option"); opt.value = r; opt.textContent = r; if (r === m.role) opt.selected = true; sel.appendChild(opt);
          }
          const changeBtn = document.createElement("button"); changeBtn.type = "button"; changeBtn.textContent = "Change role";
          changeBtn.addEventListener("click", async () => {
            if (sel.value === "Owner") { setText("settings-status", "Transferring ownership is not supported here — an Owner cannot hand ownership to someone else from this screen."); return; }
            const { error: upErr } = await client.from("group_members").update({ role: sel.value }).eq("group_id", selectedGroupId).eq("user_id", m.user_id);
            setText("settings-status", upErr ? "Could not change role: " + upErr.message : "Role changed to " + sel.value + ".");
            await loadAll();
          });
          const removeBtn = document.createElement("button"); removeBtn.type = "button"; removeBtn.textContent = "Remove";
          removeBtn.addEventListener("click", async () => {
            const { error: delErr } = await client.from("group_members").delete().eq("group_id", selectedGroupId).eq("user_id", m.user_id);
            setText("settings-status", delErr ? "Could not remove member: " + delErr.message : "Member removed from this group.");
            await loadAll();
          });
          li.appendChild(sel); li.appendChild(changeBtn); li.appendChild(removeBtn);
        }
        ul.appendChild(li);
      }
    }
    // Audit: RLS returns rows only to Owner/Admin; anyone else sees [].
    const { data: audit } = await client
      .from("audit_log")
      .select("action, actor_id, created_at")
      .eq("group_id", selectedGroupId)
      .order("created_at", { ascending: false })
      .limit(50);
    renderList("list-audit", (audit || []).map((a) => a.created_at + " — " + a.action), "No audit entries visible (Owner/Admin only, or none yet).");
    // My scopes: own row only, by RLS.
    const { data: scope } = await client
      .from("sharing_scopes")
      .select("share_free_busy, share_event_titles, share_location, share_photos, quiet_hours_start, quiet_hours_end")
      .eq("user_id", user.id)
      .eq("group_id", selectedGroupId)
      .maybeSingle();
    document.getElementById("scope-free-busy").checked = scope ? scope.share_free_busy : true;
    document.getElementById("scope-titles").checked = scope ? scope.share_event_titles : false;
    document.getElementById("scope-location").checked = scope ? scope.share_location : false;
    document.getElementById("scope-photos").checked = scope ? scope.share_photos : false;
    document.getElementById("scope-quiet-start").value = scope && scope.quiet_hours_start ? scope.quiet_hours_start : "";
    document.getElementById("scope-quiet-end").value = scope && scope.quiet_hours_end ? scope.quiet_hours_end : "";
  } else {
    renderList("list-members", [], "Select a group to see its members.");
    renderList("list-audit", [], "Select a group to see its audit log.");
  }
  // Muse access: my board tokens (metadata only — the plaintext token
  // is never stored, so it cannot be listed here again).
  if (user) {
    const { data: tokens } = await client
      .from("board_tokens")
      .select("id, name, group_id, revoked_at, last_used_at, created_at")
      .eq("user_id", user.id)
      .order("created_at", { ascending: false });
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
    const { data: invites } = await client
      .from("platform_invites")
      .select("id, name, max_uses, uses, expires_at, revoked_at, created_at")
      .eq("created_by", user.id)
      .order("created_at", { ascending: false });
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
        const { data: ginv } = await client.from("group_invites").select("id, uses, max_uses, expires_at, created_at").eq("group_id", selectedGroupId).order("created_at", { ascending: false });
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
  await loadFriends(user);
}

// --- Friends: list, requests, add, remove, make a group with friends.
// Names come from the friend-list function, because profiles RLS would
// hide a friend who shares no group with you yet.
async function loadFriends(user) {
  if (!user) {
    renderList("list-friends", [], "Sign in to see your friends.");
    renderList("list-friend-requests", [], "Sign in to see friend requests.");
    renderList("list-notifications", [], "Sign in to see notifications.");
    return;
  }
  const { data, error } = await callFunction("friend-list", {});
  const friends = (data && data.friends) || [];
  if (error) {
    renderList("list-friends", [], "Could not load friends.");
    renderList("list-friend-requests", [], "Could not load friend requests.");
  } else {
    const accepted = friends.filter((f) => f.status === "accepted");
    const requests = friends.filter((f) => f.status === "pending");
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
      li.appendChild(btn); friendsUl.appendChild(li);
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
  setText("join-status", data.already_member ? "You are already a member of this group." : "Joined the group.");
  await loadAll();
});

// --- Board: group select, create proposal, availability ---
document.getElementById("board-group").addEventListener("change", async (e) => {
  selectedGroupId = e.target.value || null;
  selectedProposalId = null;
  await loadAll();
});

document.getElementById("form-create-proposal").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { alert("Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { alert("Sign in and select a group first."); return; }
  const title = document.getElementById("proposal-title").value.trim();
  if (!title) { alert("Proposal title is required."); return; }
  const venue = document.getElementById("proposal-venue").value.trim();
  const starts = document.getElementById("proposal-starts").value;
  const ends = document.getElementById("proposal-ends").value;
  const budgetRaw = document.getElementById("proposal-budget").value;
  const data = {};
  if (venue) data.venue = venue;
  if (starts) data.starts_at = new Date(starts).toISOString();
  if (ends) data.ends_at = new Date(ends).toISOString();
  if (budgetRaw !== "") data.budget = Number(budgetRaw);
  // RLS: posts_insert_contributors requires an active Owner/Admin/
  // Member contributor and author_id = the caller.
  const { data: post, error } = await client
    .from("posts")
    .insert({
      group_id: selectedGroupId,
      author_id: user.id,
      type: "proposal",
      status: "proposed",
      title,
      data,
    })
    .select("id")
    .single();
  if (error || !post) {
    setText("create-proposal-status", "Could not create proposal: " + (error ? error.message : "unknown error"));
    return;
  }
  selectedProposalId = post.id;
  setText("create-proposal-status", "Proposal created.");
  await loadAll();
});

document.getElementById("form-availability").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!configured) { alert("Configure Supabase first."); return; }
  const user = await currentUser();
  if (!user || !selectedGroupId) { alert("Sign in and select a group first."); return; }
  const starts = document.getElementById("avail-starts").value;
  const ends = document.getElementById("avail-ends").value;
  const status = document.getElementById("avail-status").value;
  if (!starts || !ends) { alert("Availability start and end are required."); return; }
  if (new Date(ends) <= new Date(starts)) { alert("Availability end must be after start."); return; }
  // RLS: availability_insert_own requires user_id = caller and an
  // active membership in the group. Rows carry free/busy + times
  // only; no titles are stored here.
  const { error } = await client
    .from("availability")
    .insert({
      user_id: user.id,
      group_id: selectedGroupId,
      start_at: new Date(starts).toISOString(),
      end_at: new Date(ends).toISOString(),
      status,
    });
  if (error) {
    setText("availability-status", "Could not add availability: " + error.message);
    return;
  }
  setText("availability-status", "Availability added (" + status + ").");
});

// --- Proposal: reply, counter-propose, vote, confirm ---
async function createReply(prefix) {
  const user = await currentUser();
  if (!user || !selectedGroupId || !selectedProposalId) { alert("Sign in, select a group, and select a proposal first."); return false; }
  const bodyInput = document.getElementById("reply-body");
  const body = (bodyInput ? bodyInput.value.trim() : "");
  if (!body) { alert("Write a reply first."); return false; }
  const { error } = await client
    .from("posts")
    .insert({
      group_id: selectedGroupId,
      author_id: user.id,
      parent_id: selectedProposalId,
      type: "reply",
      status: "proposed",
      body: prefix ? (prefix + body) : body,
    });
  if (error) { alert("Could not send reply: " + error.message); return false; }
  if (bodyInput) bodyInput.value = "";
  await loadAll();
  return true;
}
document.getElementById("form-reply").addEventListener("submit", async (e) => {
  e.preventDefault();
  await createReply("");
});
document.getElementById("btn-counter").addEventListener("click", async () => {
  await createReply("[Counter-proposal] ");
});

async function vote(choice) {
  const user = await currentUser();
  if (!user || !selectedProposalId) { alert("Sign in and select a proposal first."); return; }
  // RLS: votes_insert_own / votes_update_own require user_id = caller
  // and a contributor membership in the proposal's group. Upsert on
  // the (post_id, user_id) primary key keeps one vote per user.
  const { error } = await client
    .from("votes")
    .upsert({ post_id: selectedProposalId, user_id: user.id, choice }, { onConflict: "post_id,user_id" });
  if (error) { setText("proposal-status", "Could not vote: " + error.message); return; }
  setText("proposal-status", "Voted: " + choice + ".");
  await loadAll();
}
document.getElementById("btn-vote-yes").addEventListener("click", () => vote("yes"));
document.getElementById("btn-vote-maybe").addEventListener("click", () => vote("maybe"));
document.getElementById("btn-vote-no").addEventListener("click", () => vote("no"));

document.getElementById("btn-confirm").addEventListener("click", async () => {
  const user = await currentUser();
  if (!user || !selectedProposalId) { alert("Sign in and select a proposal first."); return; }
  // Human approval in the PWA: this button only flips the board
  // status. RLS (posts_update_own_or_admin) allows the proposal
  // author (if a contributor) or an Owner/Admin; anyone else gets
  // an RLS error, surfaced below instead of hidden.
  const { data: updated, error } = await client
    .from("posts")
    .update({ status: "confirmed" })
    .eq("id", selectedProposalId)
    .select("id");
  if (error || !updated || updated.length === 0) {
    setText("proposal-status", "Could not confirm: " + (error ? error.message : "not permitted for this user (only the proposal author or an Owner/Admin can confirm)."));
    return;
  }
  setText("proposal-status", "Proposal confirmed.");
  await loadAll();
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
  selectedGroupId = null;
  selectedProposalId = null;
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
  try { await navigator.clipboard.writeText(megaPromptText); setText("setup-status", "Mega prompt copied. Paste it into a chat with your own Muse, then submit your board token through secure entry when it asks."); }
  catch { setText("setup-status", "Copy failed — select the prompt text below manually."); }
});
loadMegaPrompt();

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
    if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
  });
});

// --- test-phase username sign-in ---
// Supabase Auth signs in with an email address, not a bare username.
// For testing, a username maps to a synthetic email behind the scenes:
//   <username>@muse-friends.test
// This keeps sign-in simple and keeps usernames unique, because Auth
// rejects a duplicate email. Later, real-email login can be added by
// storing a real email in Auth and resolving a username to that email
// server-side (an Edge Function, so one user's email is never exposed
// to another user through a public lookup). No service-role key is
// used here; this runs in the browser with the anon key only.
function usernameToEmail(username) {
  const clean = (username || "").trim().toLowerCase();
  if (!/^[a-z0-9_-]{3,30}$/.test(clean)) return null;
  return clean + "@muse-friends.test";
}
function setAuthStatus(text) {
  const el = document.getElementById("auth-status");
  if (el) el.textContent = text;
}
async function refreshAuthStatus() {
  if (!configured || !client) return;
  const { data: { user } } = await client.auth.getUser();
  if (user) {
    const { data: profile } = await client.from("profiles").select("display_name").eq("id", user.id).maybeSingle();
    setAuthStatus("Signed in as " + (profile && profile.display_name ? profile.display_name : user.email));
  } else {
    setAuthStatus("Not signed in. Test phase: sign in with a username, not an email.");
  }
}
async function doSignUp() {
  if (!configured) { alert("Configure Supabase first."); return; }
  const username = document.getElementById("auth-username").value;
  const password = document.getElementById("auth-password").value;
  const inviteCode = (document.getElementById("auth-invite-code") ? document.getElementById("auth-invite-code").value.trim() : "");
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
  // call cannot be bypassed with the anon key.
  const res = await fetch(SUPABASE_URL + "/functions/v1/platform-signup", {
    method: "POST",
    headers: { "Content-Type": "application/json", "apikey": SUPABASE_ANON_KEY },
    body: JSON.stringify({ username: username.trim().toLowerCase(), password, invite_code: inviteCode }),
  });
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  if (!res.ok) {
    alert(data && data.error === "username_taken" ? "That username is already taken." : data && data.error === "invalid_invite" ? "That invite code is invalid, expired, revoked, or already used." : "Sign-up failed: " + (data && data.error ? data.error : res.status));
    await refreshAuthStatus();
    if (signupBtn) signupBtn.disabled = false;
    return;
  }
  const { error } = await client.auth.signInWithPassword({ email, password });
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
  const email = usernameToEmail(username);
  if (!email) { alert("Username must be 3 to 30 characters: letters, numbers, underscore, hyphen."); return; }
  const { error } = await client.auth.signInWithPassword({ email, password });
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

loadAll();
refreshAuthStatus();
