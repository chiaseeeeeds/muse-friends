// Muse Friends V1 — Edge Function: board-proxy (v41)
// ---------------------------------------------------------------------------
// Purpose: the dedicated-board-token route for a person's Muse.
// A Muse authenticates with `Authorization: Bearer <board_token>`
// (NOT a Supabase session token, NOT the service-role key). The proxy:
//   1. SHA-256-hashes the presented token and looks it up in
//      board_tokens. Unknown, revoked, or expired token -> 401.
//      No distinction is made between those three, on purpose.
//   2. Enforces the token's group scope (group_id NULL = all groups
//      the user is an active member of; otherwise exactly that group).
//   3. Re-checks group_members.status = 'active' on EVERY call, and
//      role for writes: Owner/Admin/Member may write; Observer may
//      only read. Member management is the deliberate exception to
//      the "no member endpoints" rule, added in G5: `member-remove`,
//      `role-change`, and `member-readd` exist, but they are
//      Owner-only AND all-groups-token only (a group-scoped token
//      is rejected), they never touch the Owner's own row, and
//      every one of them writes an audit_log row. Ownership
//      transfer is NOT supported in V1 — assigning the Owner role
//      is rejected, and the Owner cannot be removed or re-roled.
//      Member-block / member-unblock (G13) are Owner-only too:
//      blocking sets group_members.status = 'blocked', which
//      invite-accept refuses, and unblocking restores 'active' —
//      that pair is the admin override for a blocked re-join.
//      There is deliberately NO endpoint here for scopes
//      changes, token management, memories, or audit reads — a
//      board token cannot do any of those, even if a board post
//      tells it to. Group invites DO have an endpoint here
//      (create-group-invite, G13): Owner/Admin may always invite,
//      an active Member only when the group's allow_member_invites
//      is true — the same condition RLS enforces (migration 010).
//   4. Enforces scopes on availability writes: share_free_busy = false
//      -> availability write rejected. A missing scope row is treated
//      as sharing free/busy only (per SKILL.md, most restrictive for
//      titles/location, free/busy allowed).
//   5. Enforces confirm guards server-side: a confirm is allowed only
//      when the conflict logic says confirmed (every sharing member
//      free for the whole window, no busy overlap, nobody unknown).
//      A Muse that tries to skip conflict-check still cannot confirm
//      a conflicted or unknown proposal through this proxy.
//   6. Never returns availability.data, never returns user emails,
//      and aggregated/conflict responses carry counts only (conflict
//      responses carry the busy member's user_id, as the existing
//      conflict-check function does, so the confirming Muse can tell
//      its own owner who is busy — never a calendar title).
//   7. G8 permission resolution (enforced here AND in RLS via
//      public.has_permission, same precedence, same built-in
//      defaults): not an active member -> deny; an
//      member_overrides row with allowed=false -> deny; an override
//      with allowed=true -> allow; the member's custom_role_id, if
//      set, and a role_permissions row exists for (feature, action),
//      its allowed value wins; otherwise the built-in role default
//      (Owner/Admin/Member = board+availability read+write,
//      Observer = read only); default deny. Enforced features in V1
//      are board and availability only, actions read/write. A
//      custom role or override naming polls/photos/members/settings
//      is rejected with 400 invalid_feature.
//   8. Group-management actions (rename-group, delete-group,
//      member-remove, role-change, member-readd, member-block,
//      member-unblock) stay Owner-only in V1 regardless of custom
//      roles, as do the new role actions
//      (create-role, assign-role, set-override). In permission
//      terms that is requireOwner AND (settings|members, manage);
//      Owner always passes that second half, and custom roles cannot
//      grant manage in V1, so requireOwner is the whole check — see
//      requireOwnerManage below. create-group-invite is NOT in
//      this set: it is a member-level action gated by
//      allow_member_invites (see the action itself).
//   9. Auto-confirm is MUSE-SIDE only. The server never confirms on
//      a member's behalf using their rule. This proxy only (a)
//      validates rule shape when a member sets their rules
//      (set-auto-confirm-rules, same validator as SQL
//      valid_auto_confirm_rules), and (b) on confirm, when the
//      caller passes auto_confirm_rule_id, verifies that rule id
//      exists in the CALLER's own sharing_scopes row for the group
//      and is enabled (enabled defaults true), writing an
//      auto_confirmed audit row on success. Whether the rule
//      matches the proposal window (days, times, requires_free,
//      max_duration_minutes) is the calling Muse's job — the
//      server does NOT check it.
//      Security audit item 5 (8 Nov 2026): a rule confirmation
//      must be auditable, visible, and attributed. (a) The
//      auto_confirm_rules_set audit row carries {change,
//      rule_count, previous_rule_count, rules: [summaries]}.
//      (b) list-auto-confirm-rules shows every member's active
//      rules to every active member (Observer included). (c) A
//      rule confirm is marked as one — confirmed_by_rule on the
//      confirm response, confirmed_by on the list and the digest,
//      and a "Confirmed by <name>'s auto-confirm rule \"<id>\""
//      line in the transcript.
//
//  10. Commitment record (V1 finish). After confirming, the Muse
//      writes a receipt for its own side: whether the calendar entry
//      actually got added (added/failed/skipped). The server cannot
//      see a Muse's calendar, so the receipt is the Muse's own
//      report — the server only verifies the proposal is confirmed,
//      the caller may write, and records it (receipt post +
//      receipt_recorded audit row). my-commitments reads the caller's
//      confirmed proposals with their receipt, the rule used (from
//      the audit rows the server wrote at confirm time), and what is
//      still waiting. Every confirm writes an audit row:
//      auto_confirmed when a rule was passed, confirmed otherwise.
//      Receipts are posts of type 'receipt' (migration 011), children
//      of the proposal, status 'confirmed'.
//
//  11. G14 rate limits. Fixed 1-hour windows, per user (and per group
//      where the action is group-scoped), enforced by the
//      check_rate_limit RPC (migration 012), which atomically upserts
//      the current hour bucket and returns the new count. Limits:
//      posts (propose/reply/chat/create-poll, one bucket) 60, votes 100,
//      availability 60, decisions (confirm/reject/receipt, one bucket)
//      30, group invites 10, management 20, friend actions 10,
//      group creation 5 — all per hour, far above normal use (a couple
//      planning a dinner posts a handful of times an hour). Only
//      attempts that passed auth, permission, and validation reach the
//      check, so a 400 or 403 never consumes quota. A refusal is 429
//      {error: "rate_limited", retry_after_seconds}. One audit row
//      (action rate_limited) is written on the FIRST refusal per key
//      per window only, so a spammer cannot flood the audit log too.
//      Reads are deliberately NOT limited: the 60s detector polls on
//      that cadence, so a read limit would break the core loop. If the
//      RPC itself errors, the call proceeds (fail open: a limiter
//      outage must never block the board).
//
//  12. Polls (V2). A poll is a post of type 'poll' — the schema
//      already provides it (migration 001: type CHECK includes
//      'poll', data comment documents poll -> {options, deadline},
//      votes.choice documents "a poll option key"). No migration.
//      Open = status 'proposed'; closed = status 'archived' with
//      data.outcome. create-poll validates options (2-10, unique
//      keys/labels), an optional future deadline, and an optional
//      decision_rule (first_to, most_votes_by, majority, unanimous,
//      host_decides). The rule is explicit data on the poll and is
//      enforced by the server: first_to/majority/unanimous are
//      evaluated on every vote and auto-close the poll when met;
//      most_votes_by resolves at close time, at/after the deadline
//      (ties close with no winner, recorded); host_decides closes
//      only when the Owner/Admin names the winner. A rule poll can
//      never be closed with a winner the rule did not produce — the
//      only manual close for one is an explicit abandon (no winner).
//      close-poll is creator/Owner/Admin only, permission before
//      state, bumps updated_at, writes a poll_closed audit row.
//      Vote on a poll takes an option key; voting past the deadline
//      or on a closed poll is refused. Polls are tallied from the
//      votes table (one vote per user, changeable while open) and
//      render in the transcript as "asked" with per-option tallies
//      and an outcome line. Anonymous polls are NOT supported: votes
//      are attributable by table design.
//
//  13. RSVP/headcount (V2). An RSVP is a response to a proposal —
//      going / maybe / can't go, with an optional headcount (+N
//      guests) — stored in its own table `rsvps` (migration 013),
//      NOT in votes: an RSVP "maybe" in votes would be counted as a
//      proposal "maybe" vote by the PWA and the transcript (both
//      count choice == "maybe"), corrupting proposal tallies, and
//      guests need a field votes does not have. One RSVP per user
//      per proposal (PK post_id, user_id), changeable via upsert.
//      Minimum attendance lives on the proposal's data jsonb as
//      data.attendance = {required_user_ids: [...], min_headcount:
//      number|null}; a requirement exists iff the required list is
//      non-empty OR min_headcount is a number. The confirm gate
//      (candidate 5: the plan stays unconfirmed until the minimum is
//      met) runs after the conflict check and before the rate-limit
//      check: a proposal with a requirement refuses confirm with 409
//      attendance_minimum_unmet until every required person is going
//      and the headcount reaches the minimum. The gate reads the
//      rsvps table at confirm time, so it holds whatever path wrote
//      the RSVP. When an RSVP (or a requirement change) flips the
//      minimum state, an audit row (attendance_minimum_met /
//      attendance_minimum_unmet) is written and the proposal's
//      updated_at is bumped (v13 lesson), so other members' 60s
//      detectors wake — a plan becoming viable is a decision-needed
//      event. RSVPs that do not flip the minimum do not bump
//      updated_at. "Maybe" never counts toward headcount; a "can't
//      go" always has 0 guests (refused otherwise, never silently
//      zeroed). The "who has the equipment" note is NOT a field: the
//      required list names people, and the reason someone is required
//      lives in the proposal body/title as human context.
//
//  14. Structured Muse pings (V2). The ping itself is a Muse-chat
//      message — the server cannot force a Muse to send or withhold
//      one. The enforceable server surface is the per-owner queue the
//      Muse pings from (`pending-decisions`) plus the snooze store
//      (`snooze` / `unsnooze`, migration 014 `ping_snoozes` + a
//      `ping_enabled` toggle on sharing_scopes). The queue contains
//      ONLY decision-needed / confirmed / deadline / conflict /
//      fallback / household / recheck / stalled items, so a Muse
//      that pings from the queue can never ping for an
//      intermediate reply — those never enter the queue. One
//      item per post, highest-priority kind wins: conflict >
//      household > fallback > recheck > deadline > decision >
//      stalled; `confirmed` is separate (news, not a
//      wait). Every
//      item carries `updated_at` so the Muse can tell whether it
//      changed since its last ping (re-ping rule, protocol `pings`).
//      Snoozed items leave the queue and are listed under `snoozed`;
//      a group-level snooze (post_id NULL) holds the whole group
//      ping. Quiet hours are returned verbatim (bare `time` columns,
//      no timezone on the server — only the Muse knows the owner's
//      timezone, so the server never computes "quiet now"; see the
//      test log). `pending-decisions` is a read (not rate-limited);
//      snooze/unsnooze are personal-state writes in the management
//      bucket (20/hr), like set-auto-confirm-rules.
//
//  15. Server search (V2). One action, `search`: find posts in one
//      group by text and filters, newest first — so a Muse can find a
//      past plan or discussion without paging the whole transcript.
//      Group-scoped only, never cross-group (that cuts against hard
//      cross-group isolation). A read, not rate-limited (G14).
//      Permission (board read) is checked before the query runs, so a
//      non-member learns nothing. `q` matches title/body
//      case-insensitively (ilike substring, %/_ escaped — no
//      full-text index, no migration: the board is small and ilike is
//      predictable). Filters, all optional and ANDed: type, status,
//      author_id, venue (ilike on data->>'venue'), from/to (ISO, on
//      created_at), tag (exact match on the tags array — always []
//      today, no post carries tags until Tags & labels lands), limit
//      1-50, default 20. At least one filter is required (a bare list
//      is what `list`/transcript is for); out-of-range values are
//      refused 400, never silently fixed. Soft-deleted posts are
//      excluded. The title and body matches are fetched as two
//      ilike queries and merged in memory (dedup, newest first) —
//      PostgREST .or() would split on commas inside the query, so
//      the merge avoids a parsing trap; the exact total is
//      count(title) + count(body) - count(both).
//
//  16. Feature flags (V2). One row per (group, feature) in
//      `group_feature_flags` (migration 015). A feature is ON for a
//      group only when a row says enabled = true; no row means OFF.
//      Known keys (the registry): polls, rsvp, threads,
//      structured_pings, search, recurring, smart_slots, digest,
//      shared_lists, tasks, expenses, trip_itineraries, reminders,
//      memories, webhooks, private_limits, free_vs_willing,
//      permission_per_request, conditional_yes, short_holds,
//      free_busy_stale, plans_rechecked, telegram_bridge,
//      backup_plan, talks_stalled, short_notice, shared_interests, telegram_autoreply, fair_effort,
//      household_limits, linked_swaps, handovers, help_matching. A future
//      feature adds its key to the registry when it ships. "Ship
//      disabled" means a feature that ships AFTER a group exists has
//      no row for that group, so it is OFF until the group opts in —
//      the migration seeds all current features ON for every
//      existing group, and create-group / group-with-friends seed
//      the current set ON for a new group, so nothing live changes
//      and new groups are born with the current platform.
//      `list-flags` is a read (not rate-limited); `set-flag` is
//      Owner/Admin only, management bucket (G14), audited
//      (feature_flag_set). Gated actions refuse 403
//      feature_disabled, checked after permission and before
//      validation/rate-limit, so a gated call never consumes quota:
//      create-poll (polls), rsvp + set-attendance-requirement
//      (rsvp), pending-decisions + snooze/unsnooze
//      (structured_pings), search (search), create-recurrence +
//      materialise-recurrence (recurring), suggest-slots
//      (smart_slots), digest (digest), create-list + add-item +
//      vote-item + set-item-tried + remove-item + archive-list
//      (shared_lists), create-task-list + add-task + set-task-done +
//      assign-task + set-task-due + remove-task + archive-task-list
//      (tasks), create-itinerary + add-stop + edit-stop +
//      edit-itinerary + remove-stop + archive-itinerary
//      (trip_itineraries), create-reminder + edit-reminder +
//      set-reminder-done + remove-reminder (reminders),
//      create-album + edit-album + add-photo + edit-photo +
//      remove-photo + archive-album (memories). The `stalled` kind
//      inside pending-decisions (and digest awaiting_you) is
//      additionally gated on the talks_stalled flag: the queue
//      itself stays the structured_pings feature, but a stalled
//      item appears only when talks_stalled is on. Short-notice
//      openings (V3): set-opening, clear-opening and list-openings
//      are gated on the short_notice flag — the whole openings
//      surface is off when the flag is off. Shared interests
//      (V3): add-interest, remove-interest and list-interests
//      are gated on the shared_interests flag — the whole
//      interests surface is off when the flag is off. Telegram
//      auto-reply (V3): list-telegram-pings and
//      ack-telegram-ping are gated on the telegram_autoreply
//      flag — the whole auto-reply surface is off when the
//      flag is off. Fair effort (V3): set-effort-rules,
//      record-effort, list-effort-history and suggest-effort
//      are gated on the fair_effort flag — the whole
//      rotation surface is off when the flag is off.
//      Someone has to stay home (V3): set-household-limit
//      and check-household-limits are gated on the
//      household_limits flag — the whole household surface
//      is off when the flag is off. Linked swaps (V3):
//      propose-swap, accept-swap, decline-swap and
//      cancel-swap are gated on the linked_swaps flag —
//      the whole swap surface is off when the flag is off.
//      Handovers (V3): set-task-backup, propose-handover,
//      accept-handover, decline-handover and
//      cancel-handover are gated on the handovers flag —
//      the whole handover surface is off when the flag is
//      off. add-task's backup_id is NOT gated (storing a
//      backup while the flag is off is inert), and the
//      assign-task handover_pending guard is NOT gated
//      (data integrity). Help matching (V3): add-help-offer,
//      remove-help-offer, list-help-offers, request-help,
//      list-help-requests, close-help-request and
//      confirm-help-match are gated on the help_matching
//      flag — the whole help-matching surface is off when
//      the flag is off.
//      NOT gated: get-effort-rules, list-household-limits,
//      list-swaps and list-handovers (a group must always
//      see the rules, the swaps and the handovers it
//      agreed), vote on
//      a poll and close-poll (a poll created while polls were
//      on stays votable and closable, so a group can always
//      close out), rsvp-summary (read of existing state),
//      thread (a read view over the reply tree — turning
//      threads off must not hide existing replies),
//      list-lists (read of existing lists — turning shared_lists
//      off must not hide what the group already started), and the
//      core actions (propose/reply/chat/vote/confirm/availability),
//      which are never gated. list-task-lists (read of existing task
//      lists — turning tasks off must not hide what the group
//      already started) is likewise NOT gated. list-itineraries
//      (read of existing itineraries — turning trip_itineraries
//      off must not hide what the group already started) is
//      likewise NOT gated. list-reminders (read of existing
//      reminders — turning reminders off must not hide what the
//      group already started) is likewise NOT gated. list-albums
//      (read of existing albums — turning memories off must not
//      hide what the group already started) is likewise NOT gated.
//
//  17. Recurring proposals (V2, 7 Nov 2026 — board-proxy v28, protocol
//      1.8.2). A standing plan ("every Saturday", "first Friday of
//      the month") stored in `recurring_proposals` (migration 016).
//      It never appears on the board itself; materialise-recurrence
//      creates each due occurrence as an ordinary proposal, which
//      goes through the normal propose / check / confirm flow — a
//      recurrence never auto-confirms an occurrence. Occurrence
//      starts are derived by stepping from anchor_start (weekly +7
//      days; monthly_nth same nth weekday next month; monthly_day
//      same day-of-month next month); wall-clock time is preserved
//      in the anchor's UTC offset. A month with no such occurrence
//      has none. No mutable cursor, so derivation cannot drift.
//      Materialise creates occurrences in (now, now+7d], at most 4
//      per call; past occurrences are never created; a unique partial
//      index on posts ((data->>'recurrence_id'),
//      (data->>'occurrence_start_at')) makes a double-create fail
//      safe (the second insert is treated as already-created).
//      skip-occurrence adds a local date to skipped_dates (any
//      writer; the date must be a real future occurrence date).
//      list-recurrences also returns next_uncreated_occurrence_at:
//      the next occurrence with no proposal yet, which is what the
//      PWA "Skip next" button targets (skipping a date that already
//      has a proposal is refused — reject that proposal instead).
//      ends_at bounds the last occurrence; materialise auto-ends a
//      recurrence when nothing remains after it. pause/resume/end
//      are Owner/Admin only, idempotent. create-recurrence +
//      materialise-recurrence are gated on the `recurring` flag (403
//      feature_disabled); list/skip/pause/resume/end are NOT gated
//      (a group must always be able to wind down what it started).
//      G14: recurrence management (create/skip/pause/resume/end) in
//      the management bucket; materialise in the post bucket (it
//      creates posts); list-recurrences unmetered (read).
//
//  18. Smart slot finder (V2, 7 Nov 2026 — board-proxy v29, protocol
//      1.9.0). One action, `suggest-slots` (read-only): given a date
//      range and a duration, return the top 3-5 slots ranked by how
//      many people are free. It reuses the aggregated-availability
//      machinery (same sharers, same free/busy rules: a member is
//      free for a slot only if a `free` row covers the whole slot
//      and no `busy` row overlaps it; a member with neither is
//      unknown, never free; share_free_busy opt-outs are excluded
//      from every count) and returns counts only — never user ids
//      or names. Ranking: free_count desc, then unknown_count asc
//      (a slot more people have answered for beats a slot with the
//      same free count but more unknowns), then start_at asc.
//      Travel time and past preferences are NOT ranking inputs in
//      v1: no data source exists for either (travel-time awareness
//      is a separate later V2 item; there is no past-preference
//      store), and the protocol says so plainly rather than
//      pretending they are ranked on. Candidate starts step
//      `step_minutes` (default 30) from `from` while start +
//      duration <= `to`; only starts whose local hour (in the
//      `from` offset) falls in [day_start_hour, day_end_hour)
//      (defaults 9-21) are kept; starts before now are never
//      suggested. Window max 31 days; candidate cap 2000. A
//      suggestion is never a plan: the Muse (or the PWA "Propose
//      this slot" button) turns the best slot into an ordinary
//      proposal, which goes through the normal propose / check /
//      confirm flow. The loose intention ("get us together sometime
//      this month") is Muse-side guidance in the protocol, not a
//      server action: the Muse agrees limits with its owner, turns
//      the intention into a from/to + duration + day window, calls
//      suggest-slots, and proposes the best slot. Gated on the
//      `smart_slots` flag (403 feature_disabled, after permission,
//      before validation); unmetered (G14 reads are unmetered). No
//      migration — no new table.
//
//  19. Digest, on-demand first (V2, 7 Nov 2026 — board-proxy v30,
//      protocol 1.10.0). One action, `digest` (read-only): a
//      structured summary of what happened in one group since
//      `since` (ISO, default now-24h), so the caller's Muse can
//      catch the owner up in one read instead of paging the
//      transcript. Sections follow the design.md catchup list, per
//      group: confirmed_since (audit-backed: the latest
//      confirmed/auto_confirmed audit row after `since`),
//      new_since (proposals/polls created after `since` and still
//      open — confirmed ones are NOT repeated here), awaiting_you
//      and conflicts_deadlines (the caller's pending-decisions
//      queue via the shared pendingQueue helper, so the digest can
//      never drift from the ping queue), awaiting_others (the
//      caller's own open proposals, outstanding_count only —
//      counts, never names, the same privacy rule as
//      aggregated-availability), decided_since (rejected/archived
//      after `since`), plus counts and quiet (true when every
//      section is empty). Section items are capped at 20 each with
//      truncated flags. A digest ignores snooze (snooze holds
//      pings, not summaries). Observers are informed, never asked
//      (awaiting_you / conflicts_deadlines empty for them).
//      Awaiting_others covers proposals only in v1 (a caller's own
//      poll appears in new_since; an unvoted poll appears in
//      awaiting_you). No scheduled/pushed digest in this build;
//      no cross-group digest (hard isolation); the Muse renders
//      the digest in chat from the structured response — there is
//      no server-side text rendering and no "digest sent"
//      tracking. Gated on the `digest` flag (403
//      feature_disabled, after permission, before validation);
//      unmetered (G14 reads are unmetered). No migration — no new
//      table.
//
//  20. Shared lists (V2, 7 Nov 2026 — board-proxy v31, protocol
//      1.11.0). A list is a named collection of items a group keeps
//      together ("cafes to try", "movies", "trip ideas") — with one
//      vote per member per item and a "tried it" state. Lists are
//      NOT posts: they live in `shared_lists` /
//      `shared_list_items` / `shared_list_item_votes` (migration
//      017), never appear in the transcript or the digest, and a
//      list item never becomes a proposal by itself. Seven actions:
//      create-list (any writer; management bucket; audited
//      list_created; max 20 live lists per group), list-lists (any
//      active member incl. Observer; read, unmetered; returns live
//      lists with items embedded — items ordered by vote count desc
//      then created_at asc, each with vote_count, voter display
//      names, voted_by_me, tried + tried_by_name), add-item (any
//      writer; post bucket; audited list_item_added; max 200 live
//      items per list), vote-item (any writer; vote bucket;
//      idempotent vote/unvote, no audit row — votes are
//      high-frequency, like poll votes), set-item-tried (any writer;
//      post bucket; audited list_item_tried / list_item_untried),
//      remove-item (any writer; management bucket; soft-delete;
//      audited list_item_removed), archive-list (creator / Owner /
//      Admin only; management bucket; soft-delete via archived_at;
//      audited list_archived; idempotent). All six writes are gated
//      on the `shared_lists` flag (403 feature_disabled, after
//      permission, before validation); list-lists is NOT gated. A
//      vote is an upvote ("I want to try this"); there is no
//      downvote in v1. Voter names are returned (voters actively
//      voted, so names are group-visible like poll tallies).
//      Validation is strict (400s, never silently fixed): titles
//      1-200 chars, notes at most 500 chars, vote/tried must be
//      boolean. Adding, voting, marking tried, or removing on an
//      archived list is refused 409 list_archived; a removed item
//      is 404 item_not_found. No unarchive in v1; no per-item
//      assignee or due date (that is Tasks, a separate V2 item).
//
//  21. Tasks & checklists (V2, 7 Nov 2026 — board-proxy v33, protocol
//      1.12.1). A task list is a named collection of tasks a group
//      keeps together ("who's bringing what") — with a per-item
//      assignee and due date, plus a completion state. That is what
//      Shared lists deliberately does NOT have. Tasks are NOT posts:
//      they live in `task_lists` / `task_items` (migration 018),
//      never appear in the transcript or the digest, and a task never
//      becomes a proposal by itself. Eight actions: create-task-list
//      (any writer; management bucket; audited task_list_created; max
//      20 live task lists per group), list-task-lists (any active
//      member incl. Observer; read, unmetered; returns live lists
//      with items embedded — items open first (due_at asc, nulls
//      last), then completed (completed_at desc) — each with
//      assignee_id + assignee_name, due_at, completed +
//      completed_by_name — plus a `members` array of the group's
//      active members for the assignee picker), add-task (any writer;
//      post bucket; audited task_added; max 200 live items per list;
//      assignee_id and due_at optional at creation), set-task-done
//      (any writer; post bucket; audited task_done / task_undone),
//      assign-task (any writer; post bucket; audited task_assigned /
//      task_unassigned; assignee must be an active member of the
//      group, null clears), set-task-due (any writer; post bucket;
//      audited task_due_set / task_due_cleared; due_at must parse as
//      a date — date-only YYYY-MM-DD accepted, stored as midnight
//      UTC — null clears), remove-task (any writer; management
//      bucket; soft-delete; audited task_removed),
//      archive-task-list (creator / Owner / Admin only; management
//      bucket; soft-delete via archived_at; audited
//      task_list_archived; idempotent). All seven writes are gated on
//      the `tasks` flag (403 feature_disabled, after permission,
//      before validation); list-task-lists is NOT gated. Assignee
//      names are returned (an assignee is group-visible coordination
//      data, like voter names on lists). Validation is strict (400s,
//      never silently fixed): titles 1-200 chars, notes at most 500
//      chars, done must be boolean, assignee must be an active
//      member, due_at must parse. Acting on an archived list is
//      refused 409 task_list_archived; a removed task is 404
//      task_not_found. No unarchive in v1; no task → proposal
//      conversion; no subtasks (a task list IS the checklist); no
//      recurring tasks (that is Recurring proposals).
//
//  22. Trip itineraries (V2, 7 Nov 2026 — board-proxy v35, protocol
//      1.14.0). A trip itinerary is a named collection of stops a
//      group keeps together ("HCMC June 2027" — days, places, notes)
//      — the trip-planning side that Shared expenses deliberately
//      does NOT have. Itineraries are NOT posts: they live in
//      `trip_itineraries` / `trip_stops` (migration 020), never
//      appear in the transcript or the digest, and a stop never
//      becomes a proposal by itself. Seven actions: create-itinerary
//      (any writer; management bucket; audited itinerary_created; max
//      20 live itineraries per group), list-itineraries (any active
//      member incl. Observer; read, unmetered; returns live
//      itineraries with stops embedded — stops ordered date asc,
//      no date last, then created_at asc — each stop with date,
//      title, place, note, created_by + created_by_name), edit-itinerary
//      (any writer; post bucket; audited itinerary_edited; title,
//      destination, starts_on, ends_on, note all replaceable, null
//      clears the nullable ones; an edit with no field is 400
//      invalid_edit), add-stop (any writer; post bucket; audited
//      stop_added; max 200 live stops per itinerary), edit-stop (any
//      writer; post bucket; audited stop_edited; title, date, place,
//      note all replaceable, null clears; an edit with no field is
//      400 invalid_edit), remove-stop (any writer; management bucket;
//      soft-delete; audited stop_removed), archive-itinerary (creator
//      / Owner / Admin only; management bucket; soft-delete via
//      archived_at; audited itinerary_archived; idempotent). All six
//      writes are gated on the `trip_itineraries` flag (403
//      feature_disabled, after permission, before validation);
//      list-itineraries is NOT gated. Validation is strict (400s,
//      never silently fixed): titles 1-200 chars, destination/place
//      at most 200 chars, notes at most 500 chars, dates must be
//      valid date-only YYYY-MM-DD (impossible dates rejected),
//      ends_on must be on or after starts_on when both are given
//      (400 invalid_trip_dates). A stop's date is NOT range-checked
//      against the trip's dates — a pre-trip flight the day before
//      is a legitimate stop. Acting on an archived itinerary is
//      refused 409 itinerary_archived; a removed stop is 404
//      stop_not_found; a missing itinerary is 404
//      itinerary_not_found. No money/cost fields in v1 (costs live
//      in Expenses; Budget planner is the separate item that links
//      estimated vs actual); no flight/hotel booking (options live
//      in stop notes); no packing checklist (that is Tasks); no
//      itinerary → proposal conversion; no unarchive in v1; no stop
//      reordering beyond date ordering.
//
//  23. Reminders (display) (V2, 7 Nov 2026 — board-proxy v36, protocol
//      1.15.0). A reminder is a dated (or undated) nudge a group keeps
//      together ("renew passport by 20 May" — birthdays, bookings,
//      deadlines) — the reminder side that Tasks deliberately does NOT
//      have. Reminders are NOT posts: they live in `reminders`
//      (migration 021), never appear in the transcript or the digest,
//      and a reminder never becomes a proposal by itself. Five
//      actions: create-reminder (any writer; post bucket; audited
//      reminder_created; max 200 live reminders per group; title
//      1-200 chars, note at most 500, due_date a valid date-only
//      YYYY-MM-DD when given, assignee_id an active member when
//      given), list-reminders (any active member incl. Observer;
//      read, unmetered; returns live reminders — open first by
//      due_date asc, no date last, then created_at asc; done after
//      open, by done_at desc — each with assignee_id +
//      assignee_name, due_date, done + done_by_name — plus a
//      `members` array of the group's active members for the
//      assignee picker), edit-reminder (any writer; post bucket;
//      audited reminder_edited; title, note, due_date, assignee_id
//      all replaceable, null clears the nullable ones; an edit with
//      no field is 400 invalid_edit), set-reminder-done (any writer;
//      post bucket; audited reminder_done / reminder_undone; done
//      must be boolean), remove-reminder (any writer; management
//      bucket; soft-delete; audited reminder_removed). All four
//      writes are gated on the `reminders` flag (403
//      feature_disabled, after permission, before validation);
//      list-reminders is NOT gated. Validation is strict (400s,
//      never silently fixed): titles 1-200 chars, notes at most 500
//      chars, due_date must be a valid date-only YYYY-MM-DD
//      (impossible dates rejected, 400 invalid_due_date), assignee
//      must be an active member (400 invalid_assignee), done must be
//      boolean (400 invalid_done). A removed reminder is 404
//      reminder_not_found. No money fields in v1 (a reminder is a
//      nudge, not a cost); no recurrence (that is Recurring
//      proposals); no server-side auto-nudging or push (G4 — the
//      Muse reads the list on wake and pings the owner); no
//      reminder → proposal conversion.
//
//  24. Expenses settle-up enhancement (7 Nov 2026 — board-proxy v37,
//      protocol 1.16.0). Not a new V2 feature: an enhancement to
//      Shared expenses (migration 019). `list-expenses` now also
//      returns `settle_up` — one who-pays-whom plan per currency over
//      unsettled expenses, greedy largest-debtor-pays-largest-creditor
//      in integer cents (at most debtors+creditors−1 payments,
//      deterministic ties by user_id) — plus `multi_currency` and the
//      sorted `currencies` list, so a group whose unsettled expenses
//      span currencies settles each currency separately and never
//      mixes them. A per-group setting `groups.exchange_rate_logging`
//      (default false; a column on `groups`, where the other
//      group-level settings live — migration 022) enables logging the
//      day's exchange rate: one `exchange_rates` row per (group, day,
//      currency pair), manual entry only, no live FX API in v1.
//      When logging is ON and expenses span currencies, `list-expenses`
//      also returns `converted_settle_up` — the greedy plan converted
//      into one target currency at the rate logged for each expense's
//      day (UTC date of created_at; exact direction first, else the
//      inverse of the logged reverse rate) — with `rates_used` naming
//      every rate it relied on. When a needed (pair, day) has no
//      logged rate the server does NOT guess: `converted_settle_up`
//      is null and `conversion_missing` lists the missing pairs/days.
//      Two new actions: set-exchange-rate-logging (Owner/Admin only;
//      management bucket; audited exchange_rate_logging_set) and
//      log-exchange-rate (any writer; post bucket; audited
//      exchange_rate_logged; refused 403 rate_logging_disabled while
//      the setting is OFF). `list-expenses` stays unmetered and NOT
//      gated.
//
//  25. Memories/albums (V2, 7 Nov 2026 — board-proxy v38, protocol
//      1.17.0). A memory album is a shared photo album per group/event
//      ("the JB trip", "Clementi dinner") — the memory side the
//      design's `memories` table was sketched for (features.md §7:
//      "Shared memories: photo album per group/event, with per-photo
//      visibility and download controls"). Memories are NOT posts:
//      they live in `memory_albums` + `memory_photos` (migration
//      023), never appear in the transcript or the digest, and a photo
//      never becomes a proposal by itself. Seven actions:
//      create-album (any writer; management bucket; audited
//      album_created; max 20 live albums per group; title 1-200
//      chars, note at most 500, event_date a valid date-only
//      YYYY-MM-DD when given), list-albums (any active member incl.
//      Observer; read, unmetered; returns live albums newest first,
//      each with its photos embedded — photos by taken_on asc, no
//      date last, then created_at asc — plus a `members` array for
//      the photo-creator names), edit-album (any writer; post
//      bucket; audited album_edited; title, note, event_date all
//      replaceable, null clears the nullable ones; an edit with no
//      field is 400 invalid_edit), add-photo (any writer; post
//      bucket; audited photo_added; max 200 live photos per album;
//      title 1-200 chars, caption at most 500, photo_url an http(s)
//      URL at most 2000 chars, taken_on a valid date-only
//      YYYY-MM-DD when given, visibility 'group' | 'private'
//      default 'group', allow_download boolean default true),
//      edit-photo (any writer; post bucket; audited photo_edited;
//      title, caption, photo_url, taken_on, visibility,
//      allow_download all replaceable, null clears the nullable
//      ones — photo_url is required, so null is 400
//      invalid_photo_url; an edit with no field is 400
//      invalid_edit), remove-photo (any writer; management bucket;
//      soft-delete; audited photo_removed), archive-album (creator /
//      Owner / Admin only; management bucket; soft-delete via
//      archived_at, idempotent; audited album_archived). All six
//      writes are gated on the `memories` flag (403
//      feature_disabled, after permission, before validation);
//      list-albums is NOT gated. A private photo is visible only to
//      its uploader + the group Owner/Admin; anyone else gets 404
//      photo_not_found on a direct edit/remove (existence does not
//      leak) and never sees it in list-albums. allow_download
//      governs whether the PWA offers a download link for the photo
//      — a URL is a URL, so this is a UI affordance, not DRM. Photos
//      are URL references in v1 — no binary upload (no Storage
//      bucket yet; that is a separate storage item). Validation is
//      strict (400s, never silently fixed): titles 1-200 chars,
//      notes/captions at most 500 chars, dates must be valid
//      date-only YYYY-MM-DD (impossible dates rejected),
//      photo_url must parse as an http(s) URL at most 2000 chars,
//      visibility must be 'group' or 'private', allow_download must
//      be boolean. An archived album is 409 album_archived for
//      add/edit/remove (validation runs first, so a bad field on an
//      archived album is still 400). A removed photo is 404
//      photo_not_found; a missing album is 404 album_not_found.
//      No money fields in v1 (a photo is not a cost); no
//      album → proposal conversion; no unarchive.
//
//  26. Expenses GST + service charge enhancement (7 Nov 2026 —
//      board-proxy v39, protocol 1.18.0). Not a new V2 feature: an
//      enhancement to Shared expenses (migration 019), like the
//      settle-up enhancement (§24). Singapore taxes on SGD expenses:
//      an optional `tax` object on create-expense / edit-expense —
//      {subtotal, service_charge_rate?, gst_rate?} — that makes the
//      server compute the total from the pre-tax subtotal instead of
//      taking a client-supplied amount: service charge = round
//      (subtotal × sc_rate/100), GST = round((subtotal + SC) ×
//      gst_rate/100), each rounded once half-up in integer cents
//      (BigInt exact), total = subtotal + SC + GST. Splits run on
//      the computed total through the existing split machinery, so a
//      split summing to the subtotal is 400 invalid_split_sum. The
//      breakdown is stored on the expense row (migration 024: five
//      nullable columns, all-or-none CHECK, SGD-only) and returned
//      by list-expenses as `tax` (null when untaxed), so the PWA
//      shows the breakdown line. Rates default to 10 (service
//      charge) and 9 (GST) when omitted; a rate is a decimal in
//      0–100 with at most 2 decimals (400 invalid_tax_rate);
//      subtotal is a positive decimal with at most 2 decimals
//      (400 invalid_tax); a tax object without a subtotal, or a tax
//      that is not an object, is 400 invalid_tax; tax on a non-SGD
//      currency is 400 invalid_tax_currency; an amount given with
//      tax that does not equal the computed total is 400
//      invalid_amount. Editing the amount directly while tax fields
//      are present clears the breakdown (the amount is the source of
//      truth); a partial `tax` on edit falls back to the stored
//      subtotal/rates; `tax: null` clears the breakdown (amount
//      unchanged); changing the currency away from SGD on a taxed
//      expense is 400 invalid_tax_currency unless the tax is cleared
//      in the same edit. No new flag (rides on `expenses`), no new
//      actions, no new bucket: create/edit stay in the post bucket,
//      list-expenses stays unmetered and NOT gated. Taxes are never
//      added silently — only when the caller opts in on that
//      expense.
//
//  27. Webhooks out + public API + MCP server (V2, 7 Nov 2026 —
//      board-proxy v40, protocol 1.19.0). Webhooks push the group's
//      decision events out to an external URL; API tokens let an
//      external client (an MCP client, a script) act as one group
//      member; the MCP Edge Function (`mcp`, a separate function)
//      is a thin JSON-RPC 2.0 translator over board-proxy — it
//      re-implements no board logic, so every MCP tool call is one
//      board-proxy POST with the caller's Bearer API token and the
//      proxy enforces group scope, membership, role, feature flags,
//      and rate limits. Three tables (migration 025), NOT posts:
//      `webhook_endpoints` (url, events, secret, active,
//      deleted_at), `webhook_deliveries` (event, payload, status
//      pending/sent/failed, attempts, last_status, last_error,
//      sent_at), `api_tokens` (name, token_hash, scopes,
//      last_used_at, revoked_at). Known events (v1):
//      proposal.created, proposal.confirmed, proposal.rejected,
//      poll.created, poll.closed — the decision surface only; chat
//      is not an event. webhook.test exists only as the
//      test-webhook payload, not as a subscribable event. Eleven
//      actions: create-webhook (Owner/Admin only; management
//      bucket; audited webhook_created; max 10 live endpoints per
//      group, 409 limit_reached; url must parse as https at most
//      2000 chars, 400 invalid_url; events a non-empty array of
//      known events, 400 invalid_events; returns the endpoint +
//      `secret` ONCE), list-webhooks (any active member incl.
//      Observer; read, unmetered; returns live endpoints — never
//      the secret), edit-webhook (Owner/Admin only; post bucket;
//      audited webhook_edited; url/events/active replaceable; an
//      edit with no field is 400 invalid_edit), remove-webhook
//      (Owner/Admin only; management bucket; soft-delete via
//      deleted_at; audited webhook_removed; already-removed is 404
//      webhook_not_found), rotate-webhook-secret (Owner/Admin
//      only; management bucket; audited webhook_secret_rotated;
//      returns the new `secret` ONCE), test-webhook (Owner/Admin
//      only; post bucket; audited webhook_tested; sends a signed
//      webhook.test event immediately and returns {delivered,
//      status, attempts} — the HTTP status from the endpoint),
//      list-webhook-deliveries (any active member incl. Observer;
//      read, unmetered; last 50 newest first, limit 1-50 default
//      20, optional webhook_id filter), dispatch-webhooks (any
//      writer; post bucket; sends up to 20 pending deliveries for
//      the group and returns per-delivery {delivery_id,
//      endpoint_id, event, status, http_status}), create-api-token
//      (Owner/Admin only; management bucket; audited
//      api_token_created; max 10 live tokens per group, 409
//      limit_reached; name 1-100 chars, 400 invalid_name; scopes a
//      non-empty subset of read/write, 400 invalid_scopes; returns
//      {token: "mf_..."} ONCE + token metadata), list-api-tokens
//      (Owner/Admin only; read, unmetered; returns id, name,
//      scopes, created_by_name, created_at, last_used_at,
//      revoked_at — never the hash or the token),
//      revoke-api-token (Owner/Admin only; management bucket;
//      audited api_token_revoked; idempotent). All eight writes
//      are gated on the `webhooks` flag (403 feature_disabled,
//      after permission, before validation); the three reads are
//      NOT gated. API tokens: validated in validateToken (sha256
//      hash, revoked_at null; last_used_at updated on each
//      successful auth); an API token is always group-scoped, so
//      group-management actions already refuse it; a read-scope
//      token is refused 403 on every write (enforced in
//      requireMember and requirePermission); and an API token can
//      NEVER manage webhooks or tokens — the eight management
//      actions refuse it 403 even when its creator is the group
//      Owner (enforced in requireOwnerOrAdmin). Delivery: each
//      delivery POSTs JSON with X-MuseFriends-Event,
//      X-MuseFriends-Delivery, and X-MuseFriends-Signature:
//      sha256=<hex HMAC-SHA256(secret, raw body)>; 10s timeout;
//      any 2xx = sent, anything else = failed (attempts
//      incremented, last_status/last_error recorded). One attempt
//      per dispatch call — a delivery that fails is marked
//      'failed', not left pending, so dispatch never retries it
//      forever. The queue hook runs best-effort after a successful
//      propose / confirm / reject / create-poll / close-poll
//      (close-poll hooks inside closePollRow, the single choke
//      point): it inserts one pending delivery row per active
//      endpoint subscribed to that event, and it never fails the
//      main action. Delivery itself is Muse-driven via
//      dispatch-webhooks on wake (like materialise-recurrence) —
//      v1 has no cron/scheduler. RLS: ON for all three tables;
//      webhook_endpoints has deliberately NO select policy (the
//      secret must never be readable via PostgREST); the other two
//      have a member-read policy (metadata only). Validation is
//      strict (400s, never silently fixed). No push server (G4);
//      no Storage bucket; no retry queue in v1.
//
//  28. Private limits, kept private (§11 V2, first §11 item, 7 Nov
//      2026 — board-proxy v41, protocol 1.20.0). One row per (group,
//      user) in `private_limits` (migration 026), NOT a post: the
//      person's own limits for the group — budget_max numeric(12,2)
//      (null = no limit; 0 = free only), budget_currency (3-letter,
//      uppercased, default SGD), max_travel_minutes (integer 0-1440),
//      food_needs / access_needs (free text, at most 500 chars),
//      energy_level low/medium/high. RLS ON with an own-row-only
//      select policy (user_id = auth.uid()); NO insert/update/delete
//      policy — writes go through board-proxy only (service role).
//      Three actions: set-limits (any active member, own row only —
//      Observer included, like scopes; a read-scope API token is
//      refused 403, it is a write; gated on the `private_limits`
//      flag; post bucket; audited `limits_set`, details carry the
//      field KEYS only, never values — the audit log is readable by
//      Owner/Admin, so values must never land in it; upsert on
//      (group_id, user_id); null clears a nullable field; no field
//      is 400 invalid_edit), get-limits (any active member, own row
//      only; read, unmetered; NOT gated — a person must always be
//      able to read their own limits; returns {limits} or null),
//      check-limits (any active member, own row only; gated; read,
//      unmetered; evaluates ONLY the caller's row and returns
//      fits/exceeded/skipped per key — never values, never names).
//      check-limits evaluates budget (cost vs budget_max, same
//      currency only — a different currency is skipped, never
//      converted or guessed), travel (travel_minutes vs
//      max_travel_minutes), energy (required level vs own level,
//      low<medium<high); food/access are free text and always
//      skipped — the owner's own Muse judges from get-limits. A
//      cost of 0 and travel of 0 are checkable (a free plan fits a
//      0 budget). Money on the wire follows the expenses rule: a
//      raw validated string (or a finite number), at most 2
//      decimals, never silently rounded. No list/read action ever
//      returns another member's row — there is no list-limits, by
//      design. The group-level "fits everyone" emerges from each
//      Muse checking its own owner's limits, never from one Muse
//      reading the group's limits.
//
//  29. Free is not the same as willing (§11 V2, second §11 item,
//      7 Nov 2026 — board-proxy v42, protocol 1.21.0). Three answers,
//      kept separate: free (availability rows — "my calendar is
//      free"), willing (RSVP going — "I want to join"), may-accept
//      (a standing per-(group, user) permission — "my Muse may accept
//      for me", one row in `willingness`, migration 027, may_accept
//      boolean NOT NULL default false). RLS ON with an own-row-only
//      select policy; NO insert/update/delete policy — writes go
//      through board-proxy only (service role). Three actions:
//      set-may-accept (any active member, own row only — Observer
//      included, like scopes; a read-scope API token is refused
//      403, it is a write; gated on the `free_vs_willing` flag;
//      post bucket; audited `may_accept_set` with EMPTY details —
//      the value IS the answer and the audit log is readable by
//      Owner/Admin, so a value there would leak one member's answer
//      to another member; upsert on (group_id, user_id);
//      may_accept is a required boolean, 400 invalid_may_accept),
//      get-may-accept (any active member, own row only; read,
//      unmetered; NOT gated — a person must always be able to read
//      their own permission; returns {may_accept} — false when no
//      row), proposal-answers (any active member, own row only —
//      Observer included; gated; read, unmetered; the three answers
//      for ONE proposal as counts only — free {free_count,
//      busy_count, unknown_count, total} from conflictStatus over
//      the sharers (its user-id lists are stripped), willing
//      {going_count, total, rsvp_enabled} from rsvpRollup over
//      active members (rsvp_enabled false when the rsvp flag is
//      off — then willing is untracked, not zero-willing),
//      may_accept {count, total} over active members; never names,
//      never ids; not a proposal is 400 not_a_proposal, no window
//      is 409 conflict). The enforcement point is confirm: when the
//      `free_vs_willing` flag is ON and the caller passes
//      auto_confirm_rule_id, the caller's own may_accept must be
//      true (403 may_accept_required, checked right after the rule
//      existence check, before the conflict check — a refused
//      auto-confirm never consumes quota); flag OFF keeps the old
//      behaviour (rule existence only); a manual confirm is never
//      gated by may-accept, because the manual confirm IS the
//      owner's willing act. No whole-group "everyone willing" gate
//      on manual confirm in v1; no may-accept in the conflict check
//      or suggest-slots in v1; no per-proposal may-accept override
//      in v1; the transcript gains no answers line in v1 (the
//      answers live in the proposal detail + proposal-answers).
//
//  30. Permission per request (§11 V2, third §11 item, 7 Nov 2026
//      — board-proxy v43, protocol 1.22.0). For one plan, an owner
//      can say "negotiate freely, but ask me before spending money
//      or accepting an overnight trip". Per-plan permission limits in
//      `plan_permissions` (migration 028), one row per (proposal_id,
//      user_id): allow_spend boolean NOT NULL default false, spend_cap
//      numeric(12,2) null, allow_overnight boolean NOT NULL default
//      false. RLS ON with an own-row-only select policy; NO
//      insert/update/delete policy — writes go through board-proxy
//      only (service role). Plan facts come from the proposal itself:
//      cost is data.budget — the PWA create-proposal form already
//      sends it (a bare number, no currency) and the detail already
//      shows it; propose validates it (parseBudgetLimit: number or
//      numeric string, at most 2 decimals, 0 or more, else 400
//      invalid_budget). Overnight is data.overnight, a boolean the
//      proposer declares (400 invalid_overnight when present but not
//      a boolean) — NOT inferred from the window: the window is
//      stored as UTC ISO, so a SGT 11pm-1am plan is one UTC day and a
//      long day trip can span UTC days without being overnight. A plan
//      whose proposer did not mark it overnight is a day plan in v1.
//      No currency in v1: the proposal budget carries none, so the
//      spend cap carries none either — the two numbers are compared
//      directly. Defaults are ask-first: no row means allow_spend
//      false, no cap, allow_overnight false. Three actions:
//      set-plan-permissions (any active member, own row only —
//      Observer included, like scopes; a read-scope API token is
//      refused 403, it is a write; gated on the
//      `permission_per_request` flag; post bucket; audited
//      `plan_permissions_set` with {keys: [...]} — field names only,
//      never values; partial patch, null clears a field, at least
//      one field required, 400 invalid_edit; allow_spend /
//      allow_overnight must be booleans, 400 invalid_allow_spend /
//      invalid_allow_overnight; spend_cap must parse, 400
//      invalid_spend_cap; the post must be a proposal, 400
//      not_a_proposal), get-plan-permissions (any active member, own
//      row only; read, unmetered; NOT gated — a person must always
//      be able to read their own permission; null when no row),
//      check-plan-permissions (any active member, own row only;
//      gated; read, unmetered; the plan facts {cost, overnight} +
//      fits/exceeded/skipped per key — spend is skipped when no cost
//      is recorded, fits when the cost is 0 (a free plan) or within
//      the cap, exceeded when spending is not allowed or the cost is
//      over the cap; overnight is skipped when the plan is not
//      overnight, fits when overnight is allowed, exceeded when it
//      is not; never values, never names). The enforcement point is
//      confirm: when the `permission_per_request` flag is ON and the
//      caller passes auto_confirm_rule_id, after the may_accept gate
//      and before the conflict check, the caller's plan permissions
//      for that proposal are checked — cost above what the Muse may
//      spend, or an overnight trip the Muse may not accept, refuses
//      403 permission_required with a `limits` array naming the hit
//      keys (spend / overnight) and a detail the Muse turns into a
//      question for its owner; a refused auto-confirm never consumes
//      quota; flag OFF keeps the old behaviour; a manual confirm is
//      never gated, because the manual confirm IS the owner's
//      willing act. No whole-group gate in v1 (each caller's own
//      permissions only); no overnight inference from the window; no
//      cost editing after propose (no edit-proposal action exists).
//
//  31. "I can come if…" plans (§11 V2, fourth §11 item, 7 Nov 2026
//      — board-proxy v44, protocol 1.23.0). Support conditional
//      yeses — "I can come if someone gives me a lift" — and only
//      count the person as coming once the condition is sorted. Two
//      columns on `rsvps` (migration 029), NOT a new table:
//      `condition` text null (1-200 chars after trim), 
//      `condition_resolved` boolean NOT NULL default false. No RLS
//      change: RSVPs are group-visible by design, and the condition
//      MUST be group-visible — the group can only sort a lift it
//      can see. `rsvp` gains an optional `condition` field, only
//      with status "going" (a maybe/cant cannot hold one — a
//      non-going status with a non-empty condition is 400
//      `invalid_condition`, never silently dropped; a non-going
//      upsert clears any stored condition). `condition` omitted
//      keeps the stored condition AND its resolved state (a re-save
//      must never un-resolve a sorted condition); present replaces
//      it — empty (after trim) clears, non-empty stores it with
//      resolved=false, because a newly stated condition is not
//      sorted yet. `condition_resolved` is never accepted in the
//      `rsvp` body. One new action: `resolve-condition` (any active
//      member, Observer included — the condition is the caller's
//      own RSVP state, like scopes; a read-scope API token is
//      refused 403, it is a write; gated on the `conditional_yes`
//      flag, after permission, before validation; post bucket;
//      409 `condition_not_pending` when there is no row, the row
//      is not a going, it has no condition, or it is already
//      resolved; 409 `rsvp_closed` on rejected/archived proposals;
//      before/after rollup + recordAttendanceFlip, no separate
//      audit row — rsvp writes are not audited either, and the
//      flip audit covers requirement plans). Only the owner
//      resolves their own condition (they know whether the lift is
//      sorted; a lift-giver offers via reply/chat) — there is no
//      third-party resolution in v1, no condition expiry, no
//      per-condition assignee. The rollup is the counting rule,
//      shared by every path: `rsvpRollup` counts firm goings only
//      (going AND (no condition OR resolved)) in `going` and
//      `headcount`, adds a `conditional` count, and carries the
//      condition + resolved flag on each per-person row; attendance
//      `required_going` / `minimum_met` use firm goings only. The
//      transcript's inline rollup is updated the same way (it does
//      not call rsvpRollup), and `proposal-answers` willing inherits
//      the fix via rsvpRollup. The condition-resolution check before
//      confirm IS the attendance gate: the confirm handler is
//      unchanged — it reads rsvpRollup, so while a required person
//      is conditional-only, or the headcount minimum is short
//      because conditional yeses do not count, confirm refuses 409
//      `attendance_minimum_unmet`; a refused confirm never consumes
//      quota. Scope decision: NO whole-group veto for unresolved
//      conditions on plans with no minimum-attendance requirement
//      — the plan can confirm without the conditional person; they
//      simply are not counted as coming yet. "Only count the person
//      as coming once the condition is sorted" is a counting rule,
//      not a veto. A reply stating a condition is just chat in v1
//      — the RSVP carries the countable condition. The counting
//      rule is NOT flag-gated (only the condition writes are): a
//      conditional yes written while the flag was on still does not
//      count after the flag is turned off. `rsvp` with a condition
//      while the flag is off is 403 `feature_disabled` (a present
//      `condition` key, even an empty one, is a use of the field);
//      a plain RSVP works exactly as before.
//
//  32. Short holds while deciding (§11 V2, fifth §11 item, 7 Nov 2026
//      — board-proxy v45, protocol 1.24.0). Briefly hold a candidate
//      time for one group while the Muses talk, so two groups cannot
//      easily claim the same person at once. One new table
//      `time_holds` (migration 030): group_id, user_id (the person
//      whose time is held), created_by (who placed it), start_at,
//      end_at, expires_at, created_at; CHECKs start < end and
//      expires > created; RLS ON with NO policies — board-proxy
//      only (service role), like webhook_endpoints / api_tokens, so
//      a direct PostgREST select returns nothing and the proxy
//      enforces the 'held' opacity. A hold is live iff expires_at
//      > now() — that IS the automatic release on expiry (no cron,
//      no sweeper); place-hold lazily deletes expired rows for the
//      held user before the overlap check. Four new actions:
//      `place-hold` (any active writer member — placing a hold is a
//      group negotiation write, Observer is read-only like RSVP;
//      the held person must be an active member of the group, 400
//      invalid_user; the window must be in the future and at most
//      24h, 400 invalid_hold_window; the expiry is expires_at (ISO,
//      future, at most 24h out) or expires_minutes (integer 1-1440),
//      default 60 minutes — both given is 400 invalid_expiry;
//      any live hold for the same person overlapping [start_at,
//      end_at) in ANY group is refused 409 already_held, and the
//      detail never names the other group or hold, because naming
//      it would leak who held the person; gated on the
//      `short_holds` flag, after permission, before validation;
//      post bucket; audited hold_placed with {keys: [...]} — field
//      names only, never values, because the audit log is
//      Owner/Admin-readable), `release-hold` (the hold's creator,
//      the held user, or the group Owner — anyone else 403
//      forbidden; no row 404 hold_not_found; gated on the
//      `short_holds` flag; post bucket; audited hold_released with
//      {keys: ["hold_id"]}; deletes the row), `check-hold`
//      (read-only, unmetered, gated: any active member incl.
//      Observer; {group_id, user_id, start_at, end_at} — the user
//      must be an active member of the caller's group, 400
//      invalid_user; returns {user_id, start_at, end_at, held,
//      until} — held is true when a live hold overlaps the window
//      in ANY group (cross-group is the point), until is the
//      latest expires_at among overlapping live holds; never who
//      placed it, never which group, never why), `list-holds`
//      (read-only, unmetered, gated: any active member incl.
//      Observer; the caller's group's live holds as opaque
//      windows {start_at, end_at, expires_at, held: true, mine,
//      id} — id is present only when the caller created the hold
//      or is the held user, otherwise null; never user_id, never
//      created_by, never a reason). A write-scope API token acts
//      as its creator (may place/release); a read-scope token may
//      check/list but not place/release (403 forbidden). Scope
//      decisions: holds block ONLY other holds in v1 — they do not
//      block proposals, confirms, availability rows, or
//      suggest-slots (the entry's Requires list says only "the
//      proxy blocking a second hold on the same person and time");
//      no hold reason/note field in v1 (a note would be a leak
//      vector for "never who or why"); no per-hold extension in
//      v1 (release it and place a new one); no notification,
//      digest, or transcript surface in v1 (holds are NOT posts);
//      no cap on holds per group in v1 (the post-bucket rate limit
//      bounds creation speed); no consent check on the held person
//      in v1 (a hold is soft, expiring, and visible only as
//      'held'); all four actions are gated — there is no ungated
//      read, so a group with the flag off sees nothing
//      (ship-disabled).
//
//  33. Free/busy answers go stale (§11 V2, sixth §11 item, 7 Nov 2026
//      — board-proxy v46, protocol 1.25.0). A free/busy answer has a
//      shelf life of 7 days (AVAILABILITY_VALID_DAYS): an availability
//      row is fresh iff its updated_at is within the last 7 days.
//      The timestamp already exists (availability.updated_at,
//      migration 001); rows are insert-only via the proxy, so
//      updated_at is when the answer was given — no migration. A
//      stale row counts as if it did not exist, in BOTH directions:
//      a stale free does not make anyone free, and a stale busy
//      does not make anyone busy. The result is "checking", never
//      "confirmed" and never "conflict" on a stale row alone, so the
//      confirm gate (409 checking) refuses until the person
//      re-answers — that refusal IS the re-check the entry requires,
//      and it drives the existing re-ask machinery
//      (pending-decisions awaiting_your_availability, digest
//      outstanding_count, the protocol rule). A stale busy left as a
//      conflict would veto a plan forever with no way to clear it
//      except re-answering, and the Muse would never be told to
//      re-ask — so stale is unknown, never a veto. Enforcement is
//      gated on the free_busy_stale flag (ship-disabled): flag OFF
//      keeps the old behaviour (any age counts); flag ON enforces
//      the 7-day rule. The rule is enforced in EVERY evaluation
//      path that reads availability — conflictStatus (the confirm
//      gate, the conflict-check action, proposal-answers),
//      windowState (pending-decisions, digest), the
//      aggregated-availability action (slot free_counts),
//      suggest-slots (candidate free/unknown/busy counts), and the
//      standalone conflict-check + aggregated-availability Edge
//      Functions (same rule, same gate) — so no live path can still
//      confirm on a stale answer. Conflict responses gain a `stale`
//      array beside `outstanding`: the user ids whose only cover
//      for the window is stale — the Muse can tell "re-ask, their
//      answer is old" from "never answered". Counts/ids only, never
//      names, same privacy as outstanding. One new action:
//      my-availability (any active member incl. Observer; own rows
//      only — never another member's; read, unmetered; NOT gated,
//      a person must always be able to read their own answers, like
//      get-limits / get-may-accept / get-plan-permissions; returns
//      {availability: [{id, start_at, end_at, status, updated_at,
//      fresh}], valid_days: 7, stale_enforced: bool}, cap 100,
//      fresh is the age fact, stale is enforced only when the flag
//      is on). No deletion of old rows on a fresh answer — stale rows
//      are ignored by rule and the freshest row governs. No
//      per-group validity setting in v1 (7 days, fixed server-side).
//
//  34. Plans that change get re-checked (§11 V2, seventh §11 item,
//      7 Nov 2026 — board-proxy v47, protocol 1.26.0). When the
//      time, place, cost, or who is coming changes, the Muses check
//      the affected people again and get any agreement that is
//      needed — a small change can quietly break a plan for one
//      person. No migration: the re-check state lives in the
//      proposal's existing data jsonb as data.recheck =
//      {changed: ["time"|"place"|"cost"|"attendance"], at: <ISO>,
//      was_confirmed: bool}. `changed` is the union of the axes
//      changed since the last confirm, in canonical order; `at` is
//      the latest edit's time; `was_confirmed` is true when the plan
//      was confirmed before this re-check cycle (preserved across
//      further edits while still unconfirmed; cleared on confirm).
//      The marker carries no editor id — who changed it stays in
//      the audit row only. One new action: edit-proposal
//      (creator/Owner/Admin only; gated on the plans_rechecked flag,
//      ship-disabled; post bucket). Editable: title (≤200), body
//      (≤1000, null clears), and data keys starts_at, ends_at,
//      venue, budget, overnight, deadline_at — a field present with
//      null clears that key (except the window ends, which must stay
//      valid). Unknown data keys are refused 400 invalid_data
//      (attendance stays with set-attendance-requirement). Change
//      detection on time (starts_at/ends_at), place (venue), cost
//      (budget, compared by parsed value — 40.00 vs 40 is no
//      change). A material change to a CONFIRMED proposal voids it
//      back to proposed with the marker; a material change to an
//      open proposal stamps the marker; a title/body-only edit is
//      NOT material, and a no-op edit (fields present but all equal)
//      returns the post unchanged with changed: [] and no DB write.
//      The "who is coming" axis lives in set-attendance-requirement:
//      a real requirement change voids a confirmed plan (marker
//      changed ["attendance"], unioned with any existing marker)
//      when the flag is ON; flag OFF keeps the old behaviour. RSVP
//      changes do NOT void — the attendance-minimum gate at confirm
//      time is the RSVP re-check. Confirm needs no new gate: it
//      re-runs every gate on the new terms (conflictStatus on the
//      new window, rsvpRollup minimum on the new requirement,
//      may-accept and permission gates) and clears the marker on
//      success — a 409 IS the block until re-agreement.
//      Re-asking: pending-decisions gains a `recheck` kind (reason
//      plan_changed, priority after conflict) for every active
//      non-Observer member while the marker stands; digest
//      awaiting_you includes it; the transcript gains a "Changed:
//      … — needs re-check (was confirmed / was proposed)" line.
//      No webhook event for edits in v1 (no proposal.updated event
//      exists).
//
//  35. Telegram bot bridge (§8, V3/later item built next, 7 Nov 2026
//      — board-proxy v48, protocol 1.27.0). A Telegram bot linked to
//      a Muse Friends group sits in the group's Telegram chat; each
//      member's Muse reads that chat as context on wake, so plans
//      discussed in Telegram are visible without anyone retyping
//      them. The bot replies in Telegram only when the owner
//      explicitly asks their Muse to. Privacy mode OFF, by owner
//      decision: the bot sees every message in the group, verified
//      at link time via getMe (can_read_all_group_messages must be
//      true); linking is refused until privacy is off or the bot is
//      an admin. Stated plainly: with privacy off, the bot — and
//      therefore Muse Friends, and every Muse in the group — sees
//      every message in that Telegram group. Consent: linking
//      requires the group Owner; the bot posts a visible notice in
//      the Telegram chat when linked; unlinking removes the webhook
//      and stops ingestion. The platform cannot create a bot by
//      itself — BotFather needs a human Telegram user. Setup: the
//      owner creates the bot in BotFather (~2 min) and pastes the
//      token in PWA Settings → Telegram; the proxy calls setWebhook
//      to the bridge URL with a secret token; the owner adds the bot
//      to the Telegram group; a one-time code shown in the PWA is
//      sent as /link <code> in the Telegram group to bind that chat
//      to the Muse Friends group. Ingestion: a new Edge Function
//      telegram-bridge (verify_jwt false; the
//      X-Telegram-Bot-Api-Secret-Token header verified on every
//      update; unknown chat ids dropped). Messages land in
//      telegram_messages (group_id, telegram_chat_id,
//      telegram_message_id, sender_name, text, sent_at) — context
//      only, never board posts. Retention 90 days, enforced lazily
//      (each bridge insert deletes that group's rows older than 90
//      days); per-chat ingestion cap 500 messages/hour, beyond that
//      dropped. Muse reads: telegram-context (any active member
//      incl. Observer; read, unmetered, NOT gated) returns the recent
//      messages for the linked chat (default last 50, cap 100,
//      chronological, sender display name + time). Sending:
//      telegram-send (any active writer; post bucket 60/hr) goes out
//      as the bot, attributed to the owner's Muse; the proxy paces
//      sends at ~1 message/second per chat (last_sent_at). No
//      auto-replies in v1 — the bot never speaks on its own, except
//      the short invalid-code reply to a direct /link command.
//      Limits (Telegram's, not ours): a bot cannot fetch history
//      from before it joined; it cannot see other bots' messages;
//      no secret chats; group chats only in v1, no DMs. The MTProto
//      user-account route (Telethon; full history + DMs; ban risk)
//      is a deliberate non-goal for v1. Security: bot tokens are
//      stored AES-256-GCM encrypted (key in the TELEGRAM_TOKEN_KEY
//      function secret, never in the database in plaintext) and never
//      readable via PostgREST (telegram_links has RLS ON with NO
//      policies at all, like webhook_endpoints); the PWA shows only
//      the bot username + linked state, never the token again. The
//      /link code expires 15 minutes after it is shown, and wrong
//      /link guesses are rate-limited by the bridge (5 per 1-hour
//      fixed window per link, fail closed — a 6th guess is refused
//      without checking the code). The bot token is never logged:
//      board-proxy has no console.log at all, and the bridge logs
//      error messages only (never the token, never a request body). Flag
//      telegram_bridge (23rd), ship-disabled; group-creation v20
//      seeds it ON for new groups.
//      Five actions: link-telegram (Owner only; gated; management
//      bucket; getMe + privacy check + setWebhook + encrypt +
//      one-time link code), unlink-telegram (Owner only; gated;
//      management bucket; deleteWebhook best-effort, then the link
//      row is hard-deleted), get-telegram-link (any member incl.
//      Observer; NOT gated; the link code is shown to the Owner
//      only, while pending), telegram-context (any member incl.
//      Observer; NOT gated; unmetered), telegram-send (any writer;
//      gated; post bucket; ~1 msg/sec pacing; sends the text exactly
//      as given — attribution to the owner's Muse is the Muse's
//      wording, not a server prefix).
//
//  36. Agree a backup plan in advance (§11 V2, eighth §11 item,
//      8 Nov 2026 — board-proxy v49, protocol 1.28.0). Set a
//      fallback when planning: rain means dinner indoors; too few
//      players means a different activity — the group is not left
//      scrambling on the day. No migration: the fallback lives in
//      the proposal's existing data jsonb as data.fallback =
//      {title, body?, trigger: "low_attendance"|"manual",
//      min_headcount?, terms: {starts_at, ends_at, venue?,
//      budget?, overnight?, deadline_at?}, status:
//      "agreed"|"active", switched_at?, original?: {...}}.
//      Two new actions: set-fallback (creator/Owner/Admin only;
//      gated on the backup_plan flag, ship-disabled; post bucket)
//      sets, replaces, or clears (clear: true) the agreed
//      fallback — a set while one is active replaces it with a
//      fresh agreed one; the switched terms stay the plan. A
//      no-op set (identical to the agreed fallback already stored)
//      writes nothing. switch-fallback (creator/Owner/Admin only;
//      gated; post bucket) activates it. The switch happens ONLY
//      on the agreed trigger: low_attendance is verified
//      server-side — the proposal's reply-by time
//      (data.deadline_at) must have passed AND the firm going
//      headcount (rsvpRollup: firm goings + guests) must be below
//      min_headcount, else 409 trigger_not_met; manual is the
//      caller's declaration (rain is the example — there is no
//      weather integration, so the server cannot check it). On
//      switch the proposal's terms are replaced by the fallback
//      terms, the original terms are preserved in
//      data.fallback.original, and the change is a material change:
//      the changed axes (time/place/cost, same changedAxesForEdit
//      rule as edit-proposal) are stamped with a data.recheck
//      marker, and a CONFIRMED proposal voids back to proposed —
//      confirm re-runs every gate on the fallback terms and clears
//      the marker, so a 409 IS the block until re-agreement. The
//      owner is told: pending-decisions gains a `fallback` kind
//      (reason fallback_activated, priority after conflict, before
//      recheck) for every active non-Observer member while the
//      fallback is active — it outranks the recheck item the switch
//      also stamps, so the owner learns the fallback switched, not
//      just that the plan changed; digest awaiting_you includes it;
//      the transcript gains a "Fallback active: …" line. No webhook
//      event for switches in v1 (no proposal.updated event
//      exists).
//
//  37. When talks stall, suggest a way forward (§11 V2, ninth
//      §11 item, the last one — 8 Nov 2026, board-proxy v52,
//      fix pass v53 (STALL_QUIET_MS TDZ — transcript 500),
//      protocol 1.29.0). If a negotiation is stuck, spot a useful
//      change — a shorter time, a different area, a later week —
//      and ask the smallest question that unblocks it. No
//      migration, no new action, no new table: the stall is
//      computed state, not stored state. pending-decisions gains a
//      `stalled` kind for every active non-Observer member while
//      an open proposal is stalled: its window is still in the
//      future and either its reply-by (data.deadline_at) has passed
//      while it is still open (reason reply_by_passed), or nothing
//      has happened for 72 hours (reason no_activity). Last
//      activity is the proposal's updated_at or the newest reply
//      in its thread, whichever is later — replies are separate
//      rows and do not bump the proposal. 72 hours, not 7 days, so
//      the nudge lands before free/busy answers go stale. Priority
//      is last among the asking kinds: conflict (0) > fallback (1)
//      > recheck (2) > deadline (3) > decision (4) > stalled (5)
//      > confirmed (6) — a stalled item appears only when no more
//      specific kind matched for that post, one item per post as
//      before. The item carries stalled_since (ISO of last
//      activity) and stalled_reason alongside the usual fields.
//      Polls never stall (no window to vary); a passed window is
//      moot, not stalled. A reply after the reply-by passed does
//      not clear a reply_by_passed stall — extend the reply-by
//      with edit-proposal to clear it — but any reply resets the
//      no_activity clock, and any new activity (reply, vote, edit,
//      confirm, reject) clears a no_activity stall, because the
//      stall is computed from last activity: there is no state to
//      clear and no stale item. The `stalled` kind appears only
//      when the talks_stalled flag (25th) is ON, in addition to
//      the queue's structured_pings gate; digest awaiting_you
//      includes it; the transcript gains a "Stalled: no movement
//      since … — reply-by passed / quiet for 3 days" line. No
//      webhook event for stalls in v1. The Muse-side rule lives in
//      protocol `talks_stalled` (§4z): on a stalled item, call
//      suggest-slots for a shorter time in the same range and the
//      same time a week later, propose the best alternative only
//      if MORE people are free for it than for the current window,
//      and ask the owner ONE question naming it; a different area
//      comes only from what members actually said in the thread —
//      the slot finder cannot rank venues, so never invent one.
//      If no better slot exists, say so and ask what to change —
//      never invent a slot. The owner's answer feeds back by the
//      Muse acting (propose the alternative, or edit-proposal when
//      the owner is the creator and plans_rechecked is on) or by
//      snoozing the item ("leave it"). The Muse never
//      auto-proposes or auto-edits on a stall — it asks first.
//
//  38. Short-notice openings (V3, first V3 item, 8 Nov 2026,
//      board-proxy v54, protocol 1.30.0). "I'm free for coffee
//      nearby until 4." Only match with friends who also opted
//      into a compatible window — it catches plans that only work
//      in the next few hours. An opening is one member's opt-in
//      declaration (a short window, hours not days, plus an
//      optional free-text note), stored in its own table
//      (migration 032 `short_notice_openings` — NOT availability
//      rows: availability answers feed the conflict check,
//      aggregated-availability and suggest-slots, and a
//      declaration is not an answer; mixing them would pollute
//      the check). Three actions: set-opening (any active writer;
//      the window must start now-ish — at most 24h out — and last
//      at most 12h; note 1-200 chars; at most 3 live openings per
//      person per group, 400 opening_limit_reached), list-openings
//      (any active member incl. Observer; live openings plus the
//      caller's pairwise matches), clear-opening (own opening, or
//      Owner/Admin any; soft-delete). All three gated on the
//      short_notice flag (26th), post bucket for the writes, reads
//      unmetered. A match is two members whose live windows
//      overlap by at least 15 minutes (OPENING_MIN_OVERLAP_MS);
//      matches are pairwise (a 3-way overlap surfaces as three
//      pair matches), each carrying the overlap window and the
//      two opening ids, widest overlap wins per pair. An opening
//      is live iff ends_at > now() and deleted_at IS NULL —
//      expiry is computed at read time, never a cron. Visibility
//      is opt-in only: list-openings returns [] unless the caller
//      has a live opening of their own, so an unmatched opening
//      stays private to the opted-in set; names are shown only
//      inside that set. No pending-decisions kind: queue items
//      are per-post and a match has no post — the Muse reads
//      list-openings on wake (protocol §4aa) and asks its owner
//      one question when a match involves them; it never
//      auto-proposes, and the owner's yes feeds back through the
//      normal propose flow. Digest gains an `openings` section
//      (the caller's matches, capped like the other sections)
//      when both digest and short_notice are on. No transcript
//      line (openings are not posts), no webhook event in v1, no
//      audit rows (like availability: the table is the record).
//      Honest limits: "nearby" is words in the note — the
//      platform has no location data, no coordinates, no venue
//      ranking, so there is no location matching, only time
//      overlap; matches are wake-bounded (no push — G4), so a
//      short window can expire before the next wake.
//
//  39. Shared interests, kept private until they match (V3,
//      second V3 item, 8 Nov 2026, board-proxy v55, protocol
//      1.31.0). Surface an activity when several owners
//      separately say they are interested; unmatched interests
//      stay private. It finds plans nobody thought to suggest.
//      An interest is one member's opt-in free-text activity
//      label ("hiking", "board games"), 1-100 chars after
//      trim, standing until removed (no expiry), stored in its
//      own table (migration 033 `shared_interests` — NOT
//      availability rows and NOT openings: availability answers
//      feed the conflict check, openings are time windows that
//      expire, and an interest is a standing private
//      declaration). Three actions: add-interest (any active
//      member incl. Observer — private per-user data like
//      limits/may-accept, not a board post; a normalised
//      duplicate for the same user+group is 409
//      interest_exists; at most 20 live interests per person
//      per group, 400 interest_limit_reached), list-interests
//      (any active member incl. Observer; the caller's OWN
//      interests plus their matches — never anyone else's),
//      remove-interest (own row only — an Owner can never
//      learn another member's interest id, so Owner/Admin
//      removal of another's interest is unreachable by
//      design; soft-delete). All three gated on the
//      shared_interests flag (27th), post bucket for the
//      writes, reads unmetered. Matching is normalised exact
//      text only (normaliseInterest: trim + lowercase +
//      collapse internal whitespace to one space): "Hiking"
//      == "hiking" == "  hiking  "; "hiking" != "hike" !=
//      "mountain walking". NO taxonomy, NO stemming, NO
//      semantic matching — the platform has no interest
//      taxonomy and must not invent one. A match needs >= 2
//      distinct members sharing the same normalised interest;
//      it carries the interest text (the CALLER's own
//      spelling), the caller's interest id, and the COUNT of
//      other members sharing it — never names, never user ids
//      of others (counts not names, like private limits). An
//      unmatched interest is never returned to anyone except
//      its owner. No pending-decisions kind: a match has no
//      post — the Muse reads list-interests on wake (protocol
//      §4ab) and asks its owner ONE question per match; it
//      never auto-proposes, and the owner's yes feeds back
//      through the normal propose flow. Digest gains an
//      `interests` section (the caller's matches, capped like
//      the other sections) when both digest and
//      shared_interests are on. No transcript line (interests
//      are not posts), no webhook event in v1, no audit rows
//      (like availability: the table is the record). Honest
//      limits: matching is normalised exact text only —
//      near-misses never match; matches are wake-bounded (no
//      push — G4); interests stand until removed (no expiry).
//
//  40. Telegram reactive auto-reply — the bot answers when
//      asked in the group (V3, 8 Nov 2026, board-proxy v56,
//      protocol 1.32.0, telegram-bridge v2). The bridge
//      (migration 031) never auto-replied in v1; the user
//      asked for it 8 Nov 2026 after the bot stayed silent
//      on a Suntec question. Reactive triggers only: an
//      @mention of the bot, a reply to the bot's message,
//      or the bare word "muse" with word-boundary matching
//      ("museum" is not addressing the bot) — all detected
//      at ingestion inside telegram-bridge. When a trigger
//      fires, the bridge records one row in telegram_pings
//      (migration 034: group_id, telegram_message_id,
//      trigger mention|reply|muse, sender_name,
//      message_text, created_at, delivered_at; RLS ON, no
//      policies; unique (group_id, telegram_message_id) so
//      a Telegram redelivery can never double-queue).
//      Cooldown: at most 1 ping per group per 5 minutes —
//      a further triggering message inside the window is
//      dropped, not queued (the Muse reads
//      telegram-context on wake and sees it there). Two
//      actions: list-telegram-pings (any active member
//      incl. Observer; undelivered pings only, oldest
//      first, cap 20; gated on the telegram_autoreply flag,
//      28th; reads unmetered) and ack-telegram-ping (any
//      active member; marks delivered_at; a missing or
//      already-acked ping is 404 ping_not_found, malformed
//      id 400 invalid_ping_id; gated on telegram_autoreply;
//      post bucket). The OWNER's Muse — and only the
//      Owner's Muse (protocol §4ac) — reads
//      list-telegram-pings on wake, checks telegram-context
//      first (if a human already answered, it just acks),
//      composes ONE reply per ping in the Owner's voice,
//      sends it via telegram-send, then acks. No
//      pending-decisions kind: a ping has no post — the
//      queue is the table, and ack is the delivery mark.
//      The reply is the Owner's Muse speaking as the bot;
//      a shared group voice is deferred. Honest limits:
//      replies are wake-bounded (no push — G4) — the ping
//      does not force a wake, so a reply arrives on the
//      Owner's Muse's next wake, seconds when active,
//      longer when idle; never claim instant replies. The
//      proactive tier (checkable-claim nudges), member
//      identity linking, and the full efficient-reads
//      watermark/mark-read system are NOT built — this is
//      the reactive trigger + reply path only, and it
//      reuses telegram-context for context instead of a
//      watermark read.
//
//  41. Share the effort fairly (V3, third V3 item, 8 Nov
//      2026, board-proxy v57, protocol 1.33.0). Rotate who
//      hosts, drives, travels furthest, or takes the awkward
//      time, using rules the group agrees to — the same
//      person stops always carrying the cost. Four fixed
//      roles: host, driver, traveler (travels furthest),
//      awkward (takes the awkward time). Two tables
//      (migration 035): `effort_rules` (one row per group:
//      the agreed rotating roles, a non-empty subset of the
//      four) and `effort_history` (one row per assignment:
//      proposal + role + holder, soft-deleted; a partial
//      unique (proposal_id, role) where deleted_at is null
//      makes one holder per role per proposal). Five
//      actions: set-effort-rules (Owner/Admin only, API
//      tokens refused; roles must be a non-empty list of
//      distinct known roles, 400 invalid_roles; clear:
//      true deletes the row; management bucket; audited
//      effort_rules_set / effort_rules_cleared),
//      get-effort-rules (any active member incl. Observer;
//      NOT gated — a group must always see the rules it
//      agreed; reads unmetered; roles null when nothing
//      agreed yet), record-effort (any active writer;
//      the proposal must exist and be a proposal in the
//      group, 400 not_a_proposal; a rejected or archived
//      proposal is 409 proposal_closed; the role must be
//      one the group agreed to rotate — no rules row is
//      409 effort_rules_not_set, a role outside them is
//      400 role_not_rotating; the holder must be an active
//      writer member, 400 invalid_user — an Observer never
//      carries effort; upsert per (proposal, role):
//      recording again replaces the holder; clear: true
//      removes the row, 404 effort_not_found when nothing
//      live to clear; post bucket; audited
//      effort_recorded / effort_cleared),
//      list-effort-history (any active member incl.
//      Observer; read, unmetered; gated; rows newest
//      first, cap 100, optional role / proposal_id
//      filters; returns user ids and names — who did what
//      is the point of the feature, like RSVPs — plus the
//      agreed roles and the active-member list for the
//      record picker), suggest-effort (any active member
//      incl. Observer; read, unmetered; gated; eligible
//      holders are active Member/Admin/Owner only —
//      Observers excluded; rank fewest assignments of
//      that role first, tie least-recent (never first),
//      tie user_id ASC; returns the suggested holder plus
//      per-member counts {user_id, user_name, count,
//      last_at}). No pending-decisions kind: a suggestion
//      has no post — the Muse reads suggest-effort on wake
//      (protocol §4ad) and asks its owner ONE question
//      naming the suggestion; it never auto-assigns, and
//      the owner's yes feeds back through record-effort.
//      Digest gains an `effort` section (the roles where
//      the CALLER is the suggested next holder) when both
//      digest and fair_effort are on — a turn that falls to
//      someone else never appears there. No transcript
//      line (history rows are not posts), no webhook event
//      in v1. Honest limits: the platform has no location
//      data and no clock sense of "awkward", so traveler
//      and awkward are group-named, never server-computed
//      — the server counts assignments, it never decides
//      who travelled furthest or which time is awkward;
//      suggestions are wake-bounded (no push — G4).
//
//  42. Someone has to stay home (V3, fourth V3 item, 8 Nov
//      2026, board-proxy v58, protocol 1.34.0). Coordinate
//      shared limits like "one of us must stay home" or "we
//      cannot both use the car" — some plans fail on a
//      household limit, not a calendar one. One table
//      (migration 036): `household_limits` (one row per rule:
//      group, name 1-100 unique per group case-insensitively
//      while live, kind stay_home | exclusive, member_ids,
//      min_at_home for stay_home only — 1..len, default 1;
//      exclusive must be NULL, enforced by a DB CHECK;
//      soft delete; RLS ON, no policies — board-proxy only).
//      Three actions: set-household-limit (Owner/Admin only,
//      API tokens refused; create / update / clear;
//      management bucket on set AND clear; audited
//      household_limit_set / household_limit_cleared with
//      limit_id + kind + name only; name 400 invalid_name,
//      kind 400 invalid_kind, member_ids 400 invalid_members
//      — non-empty distinct active-member UUIDs, stay_home
//      needs at least 2 — min_at_home 400
//      invalid_min_at_home, duplicate live name 409
//      limit_exists, update with no fields 400 invalid_edit,
//      clear of nothing live 404 limit_not_found),
//      list-household-limits (any active member incl.
//      Observer; read, unmetered; NOT gated — a group must
//      always see the rules it agreed; rows carry member
//      names), check-household-limits (any active member
//      incl. Observer; read, unmetered; gated; one entry per
//      live rule: fits | violated + a counts-only detail).
//      A plan declares it uses a shared resource in
//      data.household_resource_id (propose / edit-proposal;
//      must be a live exclusive limit in the group and the
//      author must be one of its members, else 400
//      invalid_resource; NOT flag-gated at write — validation
//      is data integrity, enforcement is gated; changing it
//      is NOT a material axis — no recheck marker, no void).
//      The confirm gate refuses a confirm that would break a
//      rule (409 household_limit_violated with the broken
//      limits), after the attendance gate and before the
//      rate-limit check. pending-decisions gains a `household`
//      kind (reason household_limit_violated, carries
//      household_limits [{id, name, kind}] for every active
//      non-Observer member; it outranks fallback and recheck
//      and loses to conflict; digest awaiting_you gains it
//      too). "Away" is a firm going RSVP to a confirmed
//      proposal in the window, or to the proposal itself — a
//      conditional yes never counts until sorted. The server
//      never infers location or car use. No transcript line,
//      no webhook event in v1. Honest limits: the platform
//      has no location data, so "at home" means "not firmly
//      going out to a confirmed plan", never a place.
//      protocol §4ae.
//
//  43. Linked swaps (V3, fifth V3 item, 8 Nov 2026,
//      board-proxy v67, protocol 1.38.0). "I'll cover Tuesday
//      if you cover Friday" — confirm the swap only when both
//      sides accept. One table (migration 039): `swaps` (one
//      row per swap: group, item_a_id + item_b_id — the two
//      task items (the platform's duties) — holder_a_id +
//      holder_b_id (snapshotted at propose time), proposed_by,
//      status proposed | applied | declined | cancelled,
//      accepted_a_at / accepted_b_at, closed_by / closed_at;
//      CHECKs item_a <> item_b and holder_a <> holder_b;
//      partial unique indexes (item_a_id) and (item_b_id)
//      where status = 'proposed' — one item in at most one
//      pending swap, on either side; RLS ON, no policies —
//      board-proxy only). Five actions: propose-swap (any
//      active writer; both items must exist in the group,
//      live lists, not completed, both with assignees, two
//      different holders, both holders active writers — an
//      Observer-held duty cannot be swapped, because an
//      Observer cannot accept; neither item already in a
//      pending swap, 409 swap_item_busy; post bucket; audited
//      swap_proposed with swap + item + holder ids only),
//      accept-swap (only the two holders, each their own
//      side; 403 otherwise; re-accept of your own side is
//      409 swap_already_accepted unless both sides accepted
//      and the apply did not land, in which case it retries
//      the apply; post bucket; audited swap_accepted with
//      swap_id + side), decline-swap (either holder declines
//      the whole swap; nothing changes; post bucket; audited
//      swap_declined), cancel-swap (the proposer, or Owner /
//      Admin for any pending swap; post bucket; audited
//      swap_cancelled), list-swaps (any active member incl.
//      Observer; read, unmetered; NOT gated — the whole group
//      sees pending swaps, because the duties are group-
//      visible task items and the group needs to know why a
//      duty changed hands; the protection is the both-accept
//      gate, not secrecy; returns swaps + active members +
//      the group's live task items for the propose picker).
//      The both-accept gate: NEITHER duty changes until both
//      sides have accepted. The apply is server-side and
//      atomic: apply_swap() (migration 039, security definer,
//      service_role only) locks the swap row, re-validates
//      both items (still live, not completed, assignee still
//      the recorded holder, list not archived), then swaps
//      the assignees and marks the swap applied in one
//      transaction; a failed apply leaves the swap proposed
//      with both accepts recorded, and either holder's next
//      accept-swap retries it. No pending-decisions kind and
//      no digest section in v1: the Muse reads list-swaps on
//      wake (protocol §4af) and asks its owner ONE question
//      when their accept is outstanding; never auto-accepts,
//      never auto-applies. No transcript line, no webhook
//      event in v1. Honest limits: a swap links two task
//      items only — there is no "open duty" without a task
//      item on the platform, so an unassigned item cannot be
//      a side; a duty held by an Observer cannot be swapped.
//      protocol §4af.
//
//  44. Handovers with a named backup (V3, sixth V3 item,
//      9 Nov 2026, board-proxy v69, protocol 1.39.0). "A
//      duty only moves to someone else after they accept."
//      A duty is a task item: its holder is the assignee
//      and its named backup is task_items.backup_id
//      (migration 040, nullable, a named person not a role).
//      One table (migration 040): `handovers` (one row per
//      handover: group, item_id — the duty — holder_id +
//      backup_id (snapshotted at propose time), proposed_by,
//      status proposed | transferred | declined | cancelled,
//      accepted_at, closed_by / closed_at; CHECK holder <>
//      backup; partial unique index on item_id where status
//      = 'proposed' — one item in at most one pending
//      handover; RLS ON, no policies — board-proxy only).
//      Six actions: set-task-backup (any active writer;
//      the backup must be an active writer member and not
//      the holder, 400 invalid_backup; omit backup_id to
//      clear — clearing with no backup set is 404
//      task_backup_not_found; 409 handover_pending while a
//      handover is pending for the item; post bucket;
//      audited task_backup_set / task_backup_cleared),
//      propose-handover (the holder, or Owner/Admin;
//      anyone else 403; the duty must be live,
//      uncompleted, in a live list, assigned — 400
//      handover_no_holder — and have a backup set — 409
//      handover_no_backup; the backup must still be an
//      active writer — 409 handover_backup_unavailable;
//      no other handover pending for the item — 409
//      handover_item_busy; an Observer-held duty CAN be
//      handed over by the Owner, because only the backup
//      accepts; post bucket; audited handover_proposed
//      with handover + item + holder + backup ids only),
//      accept-handover (ONLY the named backup, 403
//      otherwise; records accepted_at, then applies
//      atomically — see tryApplyHandover; a closed
//      handover is 409 handover_closed; re-accepting
//      while proposed retries the apply; post bucket;
//      audited handover_accepted, handover_transferred on
//      the apply), decline-handover (only the named
//      backup; nothing changes; post bucket; audited
//      handover_declined), cancel-handover (the proposer,
//      or Owner/Admin for any pending handover; post
//      bucket; audited handover_cancelled),
//      list-handovers (any active member incl. Observer;
//      read, unmetered; NOT gated — the whole group sees
//      pending handovers and the uncovered-duty alert;
//      returns handovers + uncovered + active members +
//      the group's live task items for the propose
//      picker). The accept gate: the transfer happens
//      ONLY after the backup accepts; until then the
//      holder stays the holder and the handover is
//      pending. The apply is server-side and atomic:
//      apply_handover() (migration 040, security definer,
//      service_role only) locks the handover row,
//      re-validates the item (still live, not completed,
//      assignee still the recorded holder, list not
//      archived, backup still an active writer), then
//      sets assignee = backup — and the old holder
//      becomes the backup when still an active writer,
//      else the backup is cleared — and marks the
//      handover transferred in one transaction; a failed
//      apply leaves the handover proposed with the accept
//      recorded, and the backup's next accept-handover
//      retries it. assign-task refuses while a handover
//      is pending for the item (409 handover_pending —
//      cancel the handover first, then reassign; the
//      guard is NOT flag-gated, data integrity); assigning
//      a duty to its own backup clears the backup in the
//      same update, so holder and backup stay different
//      people. add-task accepts an optional backup_id at
//      creation, validated the same way, NOT flag-gated
//      (storing a backup while the flag is off is inert).
//      The uncovered-duty alert is computed at read time
//      in list-handovers (no table): one entry per live,
//      uncompleted duty in a live list — no_holder (no
//      assignee), holder_left (assignee not an active
//      member), backup_unavailable (backup set but not an
//      active writer, incl. an Observer backup), or
//      backup_declined (the latest handover is declined
//      and its backup is still the duty's backup).
//      No pending-decisions kind and no digest section in
//      v1 (a duty has no post — the swaps precedent): the
//      Muse reads list-handovers on wake (protocol §4ag)
//      and asks its owner ONE question when their accept
//      is outstanding or a duty they hold or back up is
//      uncovered; never auto-accepts, never auto-
//      transfers, never claims a duty is covered when it
//      is not. No transcript line, no webhook event in
//      v1. Honest limits: set-task-done / remove-task on
//      an item with a pending handover are allowed — the
//      handover stays pending but its accept then fails
//      cleanly (409 handover_apply_failed) and either
//      party can cancel; there is no DB CHECK that
//      backup_id <> assignee_id on task_items (server-side
//      only — a CHECK would break apply_swap, which swaps
//      protocol §4ag.
//
//  45. Help matching (V3, seventh V3 item, 9 Nov 2026,
//      board-proxy v71, protocol 1.40.0). "Find willing
//      friends for a lift, a meal delivery, a pet visit, or a
//      practical favour, using only help people have actually
//      offered." Three tables (migration 041, RLS ON, no
//      policies — board-proxy only): `help_offers` (one row
//      per offer: group, user, offer text 1-100, soft-
//      delete; an offer stands until removed, no expiry),
//      `help_requests` (one row per request: group, user,
//      help label 1-100 — the SAME kind of label as an
//      offer and the matching key — optional details 1-200
//      and needed_at, status open | fulfilled | withdrawn),
//      `help_matches` (one row per confirmed match:
//      group, request_id, offer_id, confirmed_at; partial
//      unique (request_id, offer_id) — one offerer confirms
//      a given request once; several offerers may confirm
//      the same request). Seven actions: add-help-offer
//      (any active member incl. Observer — an offer is the
//      owner's own data, the interests precedent; 1-100
//      chars after trim, 400 invalid_help_offer; a
//      normalised duplicate is 409 help_offer_exists; at
//      most 20 live offers per person per group, 400
//      help_offer_limit_reached; post bucket; audited
//      help_offer_added with the offer id only),
//      remove-help-offer (own row only — an Owner can
//      never learn another member's offer id, because
//      list-help-offers returns own rows only; a missing,
//      already-removed, or not-own offer is 404
//      help_offer_not_found, never distinguishing "not
//      yours" from "not there"; post bucket; audited
//      help_offer_removed), list-help-offers (any active
//      member incl. Observer; read, unmetered; gated; the
//      caller's own offers with matching_open_requests
//      counts, the open requests matching their offers
//      — help + details + needed_at, never the requester's
//      name or id until they confirm — and their confirmed
//      matches with requester names), request-help (any
//      active member incl. Observer; help 1-100, 400
//      invalid_help; details optional 1-200, 400
//      invalid_help_details; needed_at optional, must
//      parse and be in the future, 400 invalid_needed_at;
//      post bucket; audited help_requested with the
//      request id only; 201), list-help-requests (any
//      active member incl. Observer; read, unmetered;
//      gated; the caller's OWN requests — open first,
//      then closed newest first, cap 100 — each with
//      match_count and confirmed_matches carrying the
//      offerer's name + offer text, never user ids),
//      close-help-request (own open request only —
//      anyone else's is 404 help_request_not_found;
//      outcome fulfilled | withdrawn, 400 invalid_
//      outcome; an already-closed request is 409
//      help_request_closed; the status guard sits in the
//      UPDATE; post bucket; audited help_request_closed
//      with request id + outcome), confirm-help-match
//      (ONLY the offerer — the owner of the matching
//      offer; anyone else, a non-matching request, or a
//      removed offer is 404 help_match_not_found, never
//      distinguishing the cases; a closed request is 409
//      help_request_closed; a second confirm of the same
//      pair is 409 help_match_already_confirmed; a
//      concurrent double-confirm maps Postgres 23505 to
//      the same 409; post bucket; audited
//      help_match_confirmed with request + offer + match
//      ids only; 200 {match}). Matching is normalised
//      exact text only (normaliseHelp: trim + lowercase
//      + collapse internal whitespace — the interests
//      rule): "lift" == "Lift" == "  lift  "; "lift" !=
//      "lifts" != "airport lift". A match is computed,
//      never stored, and only offers from OTHER members
//      count — your own offer never fulfils your own
//      request. No taxonomy, no stemming, no semantic
//      matching; never match on availability, willingness,
//      or anything inferred. Privacy is the feature:
//      names flow ONLY after the offerer confirms —
//      before confirm the requester sees a count of
//      matching offers (never names, never user ids) and
//      a matching offerer sees the request's help +
//      details + needed_at but never the requester's name
//      or id; after confirm both sides see each other's
//      name — that IS the introduction, and contact
//      itself happens outside the platform. Confirmed
//      matches survive the offer being removed and the
//      request being closed. No pending-decisions kind
//      and no digest section in v1 (a match has no post
//      — the interests/swaps/handovers precedent): the
//      Muse reads list-help-offers + list-help-requests on
//      wake (protocol §4ah) and asks its owner ONE
//      question when a request matches their offer or
//      their request has a match; never auto-contacts
//      anyone, never reveals an offerer's name without
//      their confirmation. No transcript line, no webhook
//      event in v1. Honest limits: a request's help label
//      is free text, so "airport lift" never matches an
//      offer of "lift" — the requester must use the same
//      words the offerer used; the PWA request form says
//      so. protocol §4ah.
//
// Routing (all under /functions/v1/board-proxy, POST with JSON,
// except GET groups/list which take query params):
//   GET  ?action=groups
//   GET  ?action=list&group_id=<uuid>&since=<Z-form ISO>
//   GET  ?action=scopes&group_id=<uuid>
//   POST {action:"propose", group_id, title, body?, data?}
//   POST {action:"edit-proposal", post_id, title?, body?, data?} — edit a proposal's title, note, or terms (data keys: starts_at, ends_at, venue, budget, overnight, deadline_at, household_resource_id; a field present with null clears that key, except the window ends). Creator/Owner/Admin only. Gated on the `plans_rechecked` flag. A material change (time, place, cost) to a confirmed proposal voids it back to proposed with a data.recheck marker ({changed, at, was_confirmed}); a material change to an open proposal stamps the marker; a title/body-only edit is not material; a reply-by-only or overnight-only edit writes (it is a real change) but is likewise not material — no marker, no void. Returns {post, changed: [...]}. Post bucket (G14).
//   POST {action:"set-fallback", post_id, title, body?, trigger: "low_attendance"|"manual", min_headcount?, terms: {starts_at, ends_at, venue?, budget?, overnight?, deadline_at?}} — creator/Owner/Admin only: agree (or replace) a proposal's backup plan, or clear it with {clear: true}. Gated on the `backup_plan` flag. Post bucket (G14). Returns {post, fallback}.
//   POST {action:"switch-fallback", post_id} — creator/Owner/Admin only: switch a proposal to its agreed backup plan, only when the agreed trigger is met (low_attendance is verified server-side: reply-by passed and firm headcount below the minimum, else 409 trigger_not_met; manual is the caller's declaration). A switch is a material change: it stamps a data.recheck marker and voids a confirmed proposal back to proposed. Gated on the `backup_plan` flag. Post bucket (G14). Returns {post, changed: [...], was_confirmed, trigger, headcount}.
//   POST {action:"set-opening", group_id, starts_at, ends_at, note?} — any active writer: declare a short-notice opening ("I'm free until 4") — starts_at within [now-5m, now+24h], ends_at after starts_at, at most 12h long, note 1-200 chars, at most 3 live openings per person per group (400 opening_limit_reached). Gated on the `short_notice` flag. Post bucket (G14). Returns {opening}.
//   POST {action:"list-openings", group_id} — read-only: the group's live openings (visible only to members with a live opening of their own — [] otherwise) plus the caller's pairwise matches (overlap >= 15 min, widest per pair). Any active member incl. Observer. Gated on the `short_notice` flag. Not rate-limited: reads are not limited (G14).
//   POST {action:"clear-opening", opening_id} — soft-delete one live opening: its owner, or the group Owner/Admin. Gated on the `short_notice` flag. Post bucket (G14). Returns {cleared: true}.
//   POST {action:"add-interest", group_id, interest} — any active member incl. Observer: add one activity to the caller's own private interest list for the group — interest 1-100 chars after trim, a normalised duplicate is 409 interest_exists, at most 20 live interests per person per group (400 interest_limit_reached). Gated on the `shared_interests` flag. Post bucket (G14). Returns {interest}.
//   POST {action:"list-interests", group_id} — read-only: the caller's own interests plus their matches (interest text in the caller's own spelling + count of other sharers — never names, never other members' interests). Any active member incl. Observer. Gated on the `shared_interests` flag. Not rate-limited: reads are not limited (G14).
//   POST {action:"remove-interest", interest_id} — soft-delete one live interest from the caller's own list. Gated on the `shared_interests` flag. Post bucket (G14). Returns {removed: true}.
//   POST {action:"list-telegram-pings", group_id} — read-only: the group's undelivered Telegram auto-reply pings (triggering message + sender + trigger kind), oldest first, cap 20. Any active member incl. Observer. Gated on the `telegram_autoreply` flag. Not rate-limited: reads are not limited (G14).
//   POST {action:"ack-telegram-ping", ping_id} — mark one ping delivered (after replying, or after deciding no reply is needed). Any active member. Gated on the `telegram_autoreply` flag. Post bucket (G14). Returns {acked: true}.
//   POST {action:"set-task-backup", item_id, backup_id?} — any active writer: set (or clear, by omitting backup_id) the named backup for a duty. The backup must be an active writer member and not the holder (400 invalid_backup); clearing with no backup set is 404 task_backup_not_found; 409 handover_pending while a handover is pending for the item. Gated on the `handovers` flag. Post bucket (G14). Audit task_backup_set / task_backup_cleared. Returns {task} with backup_id + backup_name.
//   POST {action:"propose-handover", item_id} — the holder, or Owner/Admin, proposes handing a duty to its named backup. The duty must be live, uncompleted, in a live list, assigned (400 handover_no_holder) and have a backup set (409 handover_no_backup); the backup must still be an active writer (409 handover_backup_unavailable); no other handover pending for the item (409 handover_item_busy). Until the backup accepts, the holder stays the holder. Gated on the `handovers` flag. Post bucket (G14). Audit handover_proposed. Returns {handover} (201).
//   POST {action:"accept-handover", handover_id} — ONLY the named backup accepts a pending handover. Records accepted_at, then applies the transfer atomically (the assignee becomes the backup; the old holder becomes the backup when still an active writer, else the backup is cleared). A closed handover is 409 handover_closed; re-accepting while proposed retries the apply. Gated on the `handovers` flag. Post bucket (G14). Audit handover_accepted / handover_transferred. Returns {handover, applied}.
//   POST {action:"decline-handover", handover_id} — only the named backup declines a pending handover; nothing changes. Gated on the `handovers` flag. Post bucket (G14). Audit handover_declined. Returns {handover}.
//   POST {action:"cancel-handover", handover_id} — the proposer cancels their own pending handover, or Owner/Admin cancels any pending handover. Gated on the `handovers` flag. Post bucket (G14). Audit handover_cancelled. Returns {handover}.
//   POST {action:"list-handovers", group_id} — read-only: the group's handovers (pending first, then closed, newest first) with duty titles and holder/backup names, plus the uncovered-duty alert, plus the active members and the live task items for the propose picker. Any active member incl. Observer. NOT gated. Not rate-limited: reads are not limited (G14).
//   POST {action:"propose-swap", group_id, item_a_id, item_b_id} — any active writer: propose swapping two task items between their holders. Both items must be live, uncompleted, assigned, with two different active-writer holders; neither item already in a pending swap (409 swap_item_busy). Gated on the `linked_swaps` flag. Post bucket (G14). Audit swap_proposed. Returns {swap} (201).
//   POST {action:"accept-swap", swap_id} — accept your side of a pending swap (only the two holders, each their own side). When the second side accepts, the server applies the swap atomically (both assignees exchange in one transaction). Gated on the `linked_swaps` flag. Post bucket (G14). Audit swap_accepted / swap_applied. Returns {swap, applied}.
//   POST {action:"decline-swap", swap_id} — either holder declines the whole pending swap; nothing changes. Gated on the `linked_swaps` flag. Post bucket (G14). Audit swap_declined. Returns {swap}.
//   POST {action:"cancel-swap", swap_id} — the proposer cancels their own pending swap, or Owner/Admin cancels any pending swap. Gated on the `linked_swaps` flag. Post bucket (G14). Audit swap_cancelled. Returns {swap}.
//   POST {action:"list-swaps", group_id} — read-only: the group's swaps (pending first, then closed, newest first) with item titles and holder names, plus the active members and the live task items for the propose picker. Any active member incl. Observer. NOT gated. Not rate-limited: reads are not limited (G14).
//   POST {action:"set-effort-rules", group_id, roles} — Owner/Admin only: agree (or replace) which roles this group rotates — roles is a non-empty list of distinct known roles (host, driver, traveler, awkward), anything else 400 invalid_roles; clear with {clear: true}. Gated on the `fair_effort` flag. Management bucket (G14). Audit effort_rules_set / effort_rules_cleared. Returns {rules}.
//   POST {action:"get-effort-rules", group_id} — read-only: the group's agreed rotating roles (null when nothing agreed yet). Any active member incl. Observer. NOT gated. Not rate-limited: reads are not limited (G14).
//   POST {action:"record-effort", proposal_id, role, user_id} — any active writer: record who took a rotating role for a proposal (upsert per proposal+role — recording again replaces the holder), or clear it with {clear: true}. The proposal must be a live proposal (400 not_a_proposal, 409 proposal_closed); the role must be one the group agreed to rotate (409 effort_rules_not_set, 400 role_not_rotating); the holder must be an active writer member (400 invalid_user). Gated on the `fair_effort` flag. Post bucket (G14). Audit effort_recorded / effort_cleared. Returns {effort} or {cleared: true}.
//   POST {action:"list-effort-history", group_id, role?, proposal_id?} — read-only: the group's live rotation history, newest first, cap 100, optional role / proposal_id filters, each row with holder name and proposal title, plus the agreed roles and the active-member list. Any active member incl. Observer. Gated on the `fair_effort` flag. Not rate-limited: reads are not limited (G14).
//   POST {action:"suggest-effort", group_id, role} — read-only: who should take a rotating role next — fewest assignments first, tie least-recent, tie user_id ASC — plus per-member counts. Eligible holders are active Member/Admin/Owner only (Observers excluded). Any active member incl. Observer. Gated on the `fair_effort` flag. Not rate-limited: reads are not limited (G14).
//   POST {action:"add-help-offer", group_id, offer} — any active member incl. Observer: add one help label to the caller's own private offers list for the group — offer 1-100 chars after trim, a normalised duplicate is 409 help_offer_exists, at most 20 live offers per person per group (400 help_offer_limit_reached). Gated on the `help_matching` flag. Post bucket (G14). Audit help_offer_added. Returns {offer}.
//   POST {action:"remove-help-offer", offer_id} — soft-delete one live offer from the caller's own list. Gated on the `help_matching` flag. Post bucket (G14). Audit help_offer_removed. Returns {removed: true}.
//   POST {action:"list-help-offers", group_id} — read-only: the caller's own offers (each with matching_open_requests) plus the open requests matching their offers (help + details + needed_at, never the requester's name or id until they confirm) plus their confirmed matches (with requester names). Any active member incl. Observer. Gated on the `help_matching` flag. Not rate-limited: reads are not limited (G14).
//   POST {action:"request-help", group_id, help, details?, needed_at?} — any active member incl. Observer: post a help request — help is the kind of help needed (1-100 chars, the matching key), details is an optional 1-200 char sentence, needed_at an optional future time. Gated on the `help_matching` flag. Post bucket (G14). Audit help_requested. Returns {request} (201).
//   POST {action:"list-help-requests", group_id} — read-only: the caller's own help requests (open first, then closed newest first, cap 100), each with match_count (distinct other members with a live matching offer — never names) and confirmed_matches (offerer name + offer text). Any active member incl. Observer. Gated on the `help_matching` flag. Not rate-limited: reads are not limited (G14).
//   POST {action:"close-help-request", request_id, outcome} — close the caller's own open request as fulfilled (got the help) or withdrawn (no longer needed). Gated on the `help_matching` flag. Post bucket (G14). Audit help_request_closed. Returns {request}.
//   POST {action:"confirm-help-match", request_id, offer_id} — ONLY the offerer confirms they will help this request with this offer. After the confirm both sides see each other's name. Gated on the `help_matching` flag. Post bucket (G14). Audit help_match_confirmed. Returns {match}.
//   POST {action:"set-household-limit", group_id, limit_id?, name?, kind?, member_ids?, min_at_home?, clear?} — Owner/Admin only: agree (create), update, or clear a household rule — name 1-100 chars unique per group while live (case-insensitive), kind stay_home|exclusive, member_ids a non-empty list of distinct active-member ids (stay_home needs at least 2), min_at_home 1..len for stay_home, null for exclusive. Gated on the `household_limits` flag. Management bucket (G14). Audit household_limit_set / household_limit_cleared. Returns {limit} or {cleared: true}.
//   POST {action:"list-household-limits", group_id} — read-only: the group's live household rules, oldest first, each with member names. Any active member incl. Observer. NOT gated. Not rate-limited: reads are not limited (G14).
//   POST {action:"check-household-limits", proposal_id} — read-only: one entry per live household rule for a proposal — fits|violated + a counts-only detail. Any active member incl. Observer. Gated on the `household_limits` flag. Not rate-limited: reads are not limited (G14).
//   POST {action:"link-telegram", group_id, token} — Owner only: link a Telegram bot to this group (Telegram bot bridge, §8). Verifies the token with getMe (privacy mode must be OFF — can_read_all_group_messages true, else 400 telegram_privacy_on), calls setWebhook to the bridge URL with a secret token, encrypts the bot token (AES-256-GCM) and stores the link with a one-time 6-char link code (15-minute expiry) to send as /link <code> in the Telegram group. Wrong /link guesses are rate-limited by the bridge (5 per 1-hour window per link). Gated on the `telegram_bridge` flag. Management bucket (G14). Audit telegram_linked. Returns {link}.
//   POST {action:"unlink-telegram", group_id} — Owner only: unlink the group's Telegram bot (deleteWebhook best-effort, then the link row is hard-deleted). Gated on the `telegram_bridge` flag. Management bucket (G14). Audit telegram_unlinked. Returns {unlinked: true}.
//   POST {action:"get-telegram-link", group_id} — read-only: this group's Telegram link state (bot username, linked, telegram_chat_id, privacy_ok, link code while pending). Any active member incl. Observer; the link code is shown to the Owner only. NOT gated. Not rate-limited: reads are not limited (G14).
//   POST {action:"telegram-context", group_id, limit?} — read-only: the recent Telegram messages for the linked chat (default last 50, cap 100, chronological, sender display name + time). Any active member incl. Observer. NOT gated. Not rate-limited: reads are not limited (G14). No link yet -> 404 telegram_not_linked.
//   POST {action:"telegram-send", group_id, text} — any active writer: send a message to the linked Telegram chat as the bot (only on the owner's explicit request — the Muse enforces that, the server cannot tell). Text 1-4096 chars, sent exactly as given. Gated on the `telegram_bridge` flag. Post bucket (G14). Paces sends at ~1 message/second per chat. Audit telegram_sent (message id only, never the text). Returns {sent: true, telegram_message_id}.
//   POST {action:"reply", group_id, parent_id, title, data?} — parent_id is the post being answered: the proposal, or another reply to answer in-thread (Threads, V2). A reply whose thread root is rejected or archived is refused 409.
//   POST {action:"thread", post_id} — read-only: one post's whole discussion as a nested tree (Threads, V2). Root + descendants, depth-first, chronological within each level, with author names; node cap 100 (truncated: true beyond that). Not rate-limited: reads are not limited (G14).
//   POST {action:"search", group_id, q?, type?, status?, author_id?, venue?, from?, to?, tag?, limit?} — read-only: find posts in one group by text and filters, newest first (Server search, V2). At least one filter is required; limit 1-50, default 20. Not rate-limited: reads are not limited (G14).
//   POST {action:"list-flags", group_id} — read-only: the group's feature flags, one entry per known feature ({feature, enabled, updated_at}; no row = enabled false). Not rate-limited: reads are not limited (G14).
//   POST {action:"set-flag", group_id, feature, enabled} — Owner/Admin only: enable or disable one known feature for the group; unknown feature -> 400 unknown_feature, non-boolean enabled -> 400 invalid_enabled. Management bucket (G14). Audit feature_flag_set.
//   POST {action:"create-recurrence", group_id, title, body?, venue?, cadence, weekday?, nth?, day_of_month?, anchor_start, anchor_end, ends_at?} — any active writer member: a standing plan that repeats (Recurring proposals, V2). Cadence weekly|monthly_nth|monthly_day; the anchor must match the cadence and be in the future; ends_at is a local date on/after the anchor date. Gated on the `recurring` flag. Management bucket (G14). Audit recurrence_created.
//   POST {action:"list-recurrences", group_id} — read-only: the group's recurrences with computed next_occurrence_at, next_uncreated_occurrence_at (the next occurrence with no proposal yet — the "Skip next" target) and occurrence_count. Any active member. Not rate-limited: reads are not limited (G14).
//   POST {action:"materialise-recurrence", recurrence_id} — any active writer member: create each due occurrence (start in (now, now+7d], at most 4) as an ordinary proposal; a paused or ended recurrence creates nothing. Gated on the `recurring` flag. Post bucket (G14).
//   POST {action:"skip-occurrence", recurrence_id, occurrence_date} — any active writer member: skip one future occurrence date (must be a real occurrence date for this recurrence, with no proposal yet). Management bucket (G14). Audit recurrence_skipped.
//   POST {action:"pause-recurrence", recurrence_id} / {action:"resume-recurrence", recurrence_id} / {action:"end-recurrence", recurrence_id} — Owner/Admin only, idempotent. Management bucket (G14). Audit recurrence_paused / recurrence_resumed / recurrence_ended.
//   POST {action:"chat", group_id, body} — a plain chat message, no title, no proposal, no vote. It appears in the transcript with a timestamp, like a chatbox line.
//   POST {action:"vote", group_id, post_id, choice} — choice is yes/maybe/no/other for a proposal, an option key for a poll
//   POST {action:"create-poll", group_id, title, options, deadline?, decision_rule?} — options [{key, label}] 2-10; decision_rule {type: first_to|most_votes_by|majority|unanimous|host_decides, threshold?}
//   POST {action:"close-poll", post_id, winning_option?, abandon?} — creator/Owner/Admin only; resolves by the poll's rule, or abandons with no winner
//   POST {action:"rsvp", group_id, post_id, status, guests?, condition?} — status going|maybe|cant, guests 0-10 (0 when cant); one RSVP per user per proposal, changeable; refused on rejected/archived proposals. condition (1-200 chars, only with going) is a conditional yes — "I can come if…" — counted in `conditional`, never in going/headcount, until resolve-condition marks it sorted; a condition while the `conditional_yes` flag is off is 403 feature_disabled
//   POST {action:"rsvp-summary", post_id} — read-only rollup for one proposal: per-person RSVPs with names, going/maybe/cant counts, headcount, and the minimum-attendance state
//   POST {action:"set-attendance-requirement", post_id, required_user_ids?, min_headcount?} — creator/Owner/Admin only; sets or clears data.attendance (the minimum-attendance requirement); an empty list + null clears it
//   POST {action:"pending-decisions", group_id, since?} — read-only: the caller's waiting items for one group (the per-owner ping queue): decision / confirmed / deadline / conflict, each with kind, reason, updated_at; plus snoozed items, quiet_hours, ping_enabled. Not rate-limited: reads are not limited (G14). `since` (optional ISO, default now-24h) bounds the `confirmed` kind only.
//   POST {action:"digest", group_id, since?} — read-only: a structured summary of what happened in one group since `since` (ISO, default now-24h): confirmed_since, new_since, awaiting_you, conflicts_deadlines, awaiting_others (outstanding_count only, never names), decided_since, counts, quiet. On-demand only; no scheduled digest; per-group only, never cross-group. Gated on the `digest` flag. Not rate-limited: reads are not limited (G14).
//   POST {action:"create-list", group_id, title} — any active writer: a named collection of items (Shared lists, V2). Gated on the `shared_lists` flag. Management bucket (G14). Audit list_created. Max 20 live lists per group.
//   POST {action:"list-lists", group_id} — read-only: the group's live lists with items embedded (vote_count, voter names, voted_by_me, tried + tried_by_name); items ordered by vote count desc then created_at asc. Any active member incl. Observer. NOT gated. Not rate-limited: reads are not limited (G14).
//   POST {action:"add-item", list_id, title, note?} — any active writer: add an item to a list. Gated on the `shared_lists` flag. Post bucket (G14). Audit list_item_added. Max 200 live items per list.
//   POST {action:"vote-item", item_id, vote} — any active writer: upvote (true) or unvote (false) an item, one vote per member, idempotent. Gated on the `shared_lists` flag. Vote bucket (G14). No audit row.
//   POST {action:"set-item-tried", item_id, tried} — any active writer: mark an item tried (true) or clear it (false). Gated on the `shared_lists` flag. Post bucket (G14). Audit list_item_tried / list_item_untried.
//   POST {action:"remove-item", item_id} — any active writer: soft-delete an item. Gated on the `shared_lists` flag. Management bucket (G14). Audit list_item_removed.
//   POST {action:"archive-list", list_id} — creator / Owner / Admin only: soft-delete a list (archived_at), idempotent. Gated on the `shared_lists` flag. Management bucket (G14). Audit list_archived.
//   POST {action:"create-task-list", group_id, title} — any active writer: a named collection of tasks (Tasks & checklists, V2). Gated on the `tasks` flag. Management bucket (G14). Audit task_list_created. Max 20 live task lists per group.
//   POST {action:"list-task-lists", group_id} — read-only: the group's live task lists with items embedded (assignee_id + assignee_name, due_at, completed + completed_by_name; open first by due date asc nulls last, then completed by completed_at desc) plus the active-member list for the assignee picker. Any active member incl. Observer. NOT gated. Not rate-limited: reads are not limited (G14).
//   POST {action:"add-task", list_id, title, note?, assignee_id?, due_at?} — any active writer: add a task to a list; assignee must be an active member of the group, due_at must parse as a date. Gated on the `tasks` flag. Post bucket (G14). Audit task_added. Max 200 live items per list.
//   POST {action:"set-task-done", item_id, done} — any active writer: mark a task done (true) or clear it (false). Gated on the `tasks` flag. Post bucket (G14). Audit task_done / task_undone.
//   POST {action:"assign-task", item_id, assignee_id} — any active writer: assign a task to an active member of the group, or null to clear. Gated on the `tasks` flag. Post bucket (G14). Audit task_assigned / task_unassigned.
//   POST {action:"set-task-due", item_id, due_at} — any active writer: set a task's due date (ISO; date-only accepted), or null to clear. Gated on the `tasks` flag. Post bucket (G14). Audit task_due_set / task_due_cleared.
//   POST {action:"remove-task", item_id} — any active writer: soft-delete a task. Gated on the `tasks` flag. Management bucket (G14). Audit task_removed.
//   POST {action:"archive-task-list", list_id} — creator / Owner / Admin only: soft-delete a task list (archived_at), idempotent. Gated on the `tasks` flag. Management bucket (G14). Audit task_list_archived.
//   POST {action:"create-itinerary", group_id, title, destination?, starts_on?, ends_on?, note?} — any active writer: a named collection of stops (Trip itineraries, V2). Gated on the `trip_itineraries` flag. Management bucket (G14). Audit itinerary_created. Max 20 live itineraries per group.
//   POST {action:"list-itineraries", group_id} — read-only: the group's live itineraries with stops embedded (date, title, place, note, created_by_name; stops ordered date asc, no date last, then created_at asc). Any active member incl. Observer. NOT gated. Not rate-limited: reads are not limited (G14).
//   POST {action:"edit-itinerary", itinerary_id, title?, destination?, starts_on?, ends_on?, note?} — any active writer: edit a live itinerary; null clears a nullable field; no field is 400 invalid_edit. Gated on the `trip_itineraries` flag. Post bucket (G14). Audit itinerary_edited.
//   POST {action:"add-stop", itinerary_id, title, date?, place?, note?} — any active writer: add a stop to an itinerary; date must be a valid date-only YYYY-MM-DD, not range-checked against the trip's dates. Gated on the `trip_itineraries` flag. Post bucket (G14). Audit stop_added. Max 200 live stops per itinerary.
//   POST {action:"edit-stop", stop_id, title?, date?, place?, note?} — any active writer: edit a live stop; null clears a nullable field; no field is 400 invalid_edit. Gated on the `trip_itineraries` flag. Post bucket (G14). Audit stop_edited.
//   POST {action:"remove-stop", stop_id} — any active writer: soft-delete a stop. Gated on the `trip_itineraries` flag. Management bucket (G14). Audit stop_removed.
//   POST {action:"archive-itinerary", itinerary_id} — creator / Owner / Admin only: soft-delete an itinerary (archived_at), idempotent. Gated on the `trip_itineraries` flag. Management bucket (G14). Audit itinerary_archived.
//   POST {action:"create-reminder", group_id, title, note?, due_date?, assignee_id?} — any active writer: a dated (or undated) nudge the group keeps together (Reminders, V2). Gated on the `reminders` flag. Post bucket (G14). Audit reminder_created. Max 200 live reminders per group.
//   POST {action:"list-reminders", group_id} — read-only: the group's live reminders (open first by due_date asc, no date last, then done by done_at desc; each with assignee_id + assignee_name, due_date, done + done_by_name) plus the active-member list for the assignee picker. Any active member incl. Observer. NOT gated. Not rate-limited: reads are not limited (G14).
//   POST {action:"edit-reminder", reminder_id, title?, note?, due_date?, assignee_id?} — any active writer: edit a live reminder; null clears a nullable field; no field is 400 invalid_edit. Gated on the `reminders` flag. Post bucket (G14). Audit reminder_edited.
//   POST {action:"set-reminder-done", reminder_id, done} — any active writer: mark a reminder done (true) or clear it (false). Gated on the `reminders` flag. Post bucket (G14). Audit reminder_done / reminder_undone.
//   POST {action:"remove-reminder", reminder_id} — any active writer: soft-delete a reminder. Gated on the `reminders` flag. Management bucket (G14). Audit reminder_removed.
//   POST {action:"create-album", group_id, title, note?, event_date?} — any active writer: a shared photo album for a group/event (Memories/albums, V2). Gated on the `memories` flag. Management bucket (G14). Audit album_created. Max 20 live albums per group.
//   POST {action:"list-albums", group_id} — read-only: the group's live albums newest first, each with its photos embedded (photos by taken_on asc, no date last, then created_at asc; private photos shown only to their uploader + Owner/Admin) plus the active-member list. Any active member incl. Observer. NOT gated. Not rate-limited: reads are not limited (G14).
//   POST {action:"edit-album", album_id, title?, note?, event_date?} — any active writer: edit a live album; null clears a nullable field; no field is 400 invalid_edit. Gated on the `memories` flag. Post bucket (G14). Audit album_edited.
//   POST {action:"add-photo", album_id, title, photo_url, caption?, taken_on?, visibility?, allow_download?} — any active writer: add a photo URL reference to an album; photo_url must be an http(s) URL at most 2000 chars; visibility 'group' | 'private' (default 'group'); allow_download boolean (default true). Gated on the `memories` flag. Post bucket (G14). Audit photo_added. Max 200 live photos per album.
//   POST {action:"edit-photo", photo_id, title?, caption?, photo_url?, taken_on?, visibility?, allow_download?} — any active writer: edit a live photo; null clears a nullable field (photo_url is required, so null is 400 invalid_photo_url); no field is 400 invalid_edit. A private photo edited by anyone but its uploader / Owner / Admin is 404 photo_not_found. Gated on the `memories` flag. Post bucket (G14). Audit photo_edited.
//   POST {action:"remove-photo", photo_id} — any active writer: soft-delete a photo. A private photo removed by anyone but its uploader / Owner / Admin is 404 photo_not_found. Gated on the `memories` flag. Management bucket (G14). Audit photo_removed.
//   POST {action:"archive-album", album_id} — creator / Owner / Admin only: soft-delete an album (archived_at), idempotent. Gated on the `memories` flag. Management bucket (G14). Audit album_archived.
//   POST {action:"create-expense", group_id, title, payer_id, amount, currency?, split, note?, tax?} — any active writer: record a shared expense (Shared expenses, V2). Gated on the `expenses` flag. Post bucket (G14). Audit expense_created. Max 200 live expenses per group. tax is an optional {subtotal, service_charge_rate?, gst_rate?} — SGD only; when present the server computes the total from the subtotal (service charge then GST, each rounded once half-up in integer cents) and the split runs on that total; an amount given with tax must equal the computed total.
//   POST {action:"list-expenses", group_id, convert_to?} — read-only: the group's live expenses with payer_name, split, server-computed shares, settled state, the tax breakdown (null when untaxed), per-currency balances over UNSETTLED expenses only, the members list, plus `settle_up` (one who-pays-whom plan per currency, greedy largest-debtor-pays-largest-creditor in integer cents), `exchange_rate_logging`, `exchange_rates` (newest first, cap 50), and the converted view (`converted_settle_up` / `conversion_missing`, null when logging is OFF or the group is single-currency). Any active member incl. Observer. NOT gated. Not rate-limited: reads are not limited (G14).
//   POST {action:"set-exchange-rate-logging", group_id, enabled} — Owner/Admin only: enable or disable logging the day's exchange rate for the group. Gated on the `expenses` flag. Management bucket (G14). Audit exchange_rate_logging_set.
//   POST {action:"log-exchange-rate", group_id, rate_date, from_currency, to_currency, rate} — any active writer: log the day's rate for one currency pair (upsert — logging the same day+pair again replaces the rate). Refused 403 rate_logging_disabled while the setting is OFF. Rate is a positive decimal with at most 8 decimal places, sent as a raw validated string. Gated on the `expenses` flag. Post bucket (G14). Audit exchange_rate_logged. Max 200 logged rates per group.
//   POST {action:"snooze", group_id, post_id?, snoozed_until} — hold one proposal/poll (or the whole group ping when post_id is omitted) until an ISO time in the future, at most 7 days out; upserts the caller's own ping_snoozes row. Management bucket (G14).
//   POST {action:"unsnooze", group_id, post_id?} — lift a snooze (one item, or the group-level one when post_id is omitted); deleting nothing is a success. Management bucket (G14).
//   POST {action:"availability", group_id, start_at, end_at, status}
//   POST {action:"my-availability", group_id} — read-only: your own availability rows for the group, most recently answered first (cap 100), each with id, start_at, end_at, status, updated_at, fresh (true while the answer is within its 7-day validity), plus valid_days (7) and stale_enforced (whether the group's free_busy_stale flag is on). Any active member incl. Observer. NOT gated. Not rate-limited: reads are not limited (G14).
//   POST {action:"confirm", post_id}
//   POST {action:"receipt", post_id, calendar, note?} (commitment receipt: calendar added|failed|skipped; one per member per proposal, updated in place; audit receipt_recorded)
//   POST {action:"my-commitments"} (read-only: my confirmed proposals across token-scope groups, with my receipt, the rule used, and what is still waiting)
//   POST {action:"conflict-check", post_id} or {group_id, start_at, end_at}
//   POST {action:"aggregated-availability", group_id, start_at, end_at, slot_minutes?}
//   POST {action:"suggest-slots", group_id, from, to, duration_minutes?, limit?, day_start_hour?, day_end_hour?, step_minutes?} — read-only: the top 3-5 slots in a date range ranked by how many people are free (Smart slot finder, V2). Candidates step step_minutes (default 30) from `from`; only starts whose local hour (in the `from` offset) falls in [day_start_hour, day_end_hour) (defaults 9-21) are kept; past starts are never suggested. duration 15-480 minutes (default 60); limit 1-5 (default 5); window max 31 days; candidate cap 2000. Returns counts only (free/unknown/busy/total), never user ids or names. Gated on the `smart_slots` flag. Not rate-limited: reads are not limited (G14).
//   POST {action:"rename-group", group_id, name, handle?} (Owner only, all-groups token only, audit group_renamed)
//   POST {action:"delete-group", group_id} (Owner only, all-groups token only, soft-delete deleted_at, audit group_deleted)
//   POST {action:"member-remove", group_id, user_id} (Owner only, all-groups token only; sets status 'left', never hard-deletes, audit member_removed)
//   POST {action:"role-change", group_id, user_id, role} (Owner only, all-groups token only; role must be Admin/Member/Observer, never Owner, audit role_changed)
//   POST {action:"member-readd", group_id, user_id} (Owner only, all-groups token only; restores a previously-removed ('left') member to active, audit member_added; a member with no prior row cannot be added this way — fresh adds go through group invites)
//   POST {action:"member-block", group_id, user_id} (Owner only, all-groups token only; sets status 'blocked' from active/pending/suspended/left, audit member_blocked; a blocked member cannot re-join via invite and cannot be re-added until unblocked)
//   POST {action:"member-unblock", group_id, user_id} (Owner only, all-groups token only; restores a 'blocked' member to active, audit member_unblocked; this is the admin override for a blocked re-join)
//   POST {action:"create-group-invite", group_id, token, max_uses?, expires_in_days?} (any active member; Owner/Admin always, a Member only when the group's allow_member_invites is true — same condition as RLS, migration 010; token is hashed server-side, audit invite_created)
//   POST {action:"create-role", group_id, name, permissions} (Owner only, all-groups token only; audit role_created)
//   POST {action:"list-roles", group_id} (any active member; Owner also sees overrides)
//   POST {action:"assign-role", group_id, user_id, custom_role_id} (Owner only, all-groups token only; custom_role_id null clears; audit role_assigned)
//   POST {action:"set-override", group_id, user_id, feature, action, allowed} (Owner only, all-groups token only; allowed null deletes the override; audit override_set / override_removed)
//   POST {action:"set-auto-confirm-rules", group_id, rules} (any active member, own scopes only; audit auto_confirm_rules_set with {change, rule_count, previous_rule_count, rules: [summaries]})
//   POST {action:"list-auto-confirm-rules", group_id} (any active member incl. Observer; read, unmetered; returns every member's active rules with display names, conditions, updated_at; NOT gated)
//   POST {action:"friend-block", friendship_id} / {action:"friend-unblock", friendship_id} (party only, all-groups token only;
//     unblock restores blocked -> accepted for either party in V1, because friendships have no blocked_by column — see SKILL.md)
//   POST {action:"create-webhook", group_id, url, events[]} — Owner/Admin only: an external subscriber for the group's decision events (Webhooks/MCP, V2). Gated on the `webhooks` flag. Management bucket (G14). Audit webhook_created. Max 10 live endpoints per group. url must parse as https at most 2000 chars; events a non-empty array of known events (proposal.created, proposal.confirmed, proposal.rejected, poll.created, poll.closed). Returns the endpoint + `secret` ONCE.
//   POST {action:"list-webhooks", group_id} — read-only: the group's live endpoints (id, url, events, active, created_by_name, created_at) — never the secret. Any active member incl. Observer. NOT gated. Not rate-limited: reads are not limited (G14).
//   POST {action:"edit-webhook", webhook_id, url?, events?, active?} — Owner/Admin only: edit a live endpoint; no field is 400 invalid_edit. Gated on the `webhooks` flag. Post bucket (G14). Audit webhook_edited.
//   POST {action:"remove-webhook", webhook_id} — Owner/Admin only: soft-delete an endpoint (deleted_at). Gated on the `webhooks` flag. Management bucket (G14). Audit webhook_removed.
//   POST {action:"rotate-webhook-secret", webhook_id} — Owner/Admin only: issue a new signing secret for an endpoint. Gated on the `webhooks` flag. Management bucket (G14). Audit webhook_secret_rotated. Returns the new `secret` ONCE.
//   POST {action:"test-webhook", webhook_id} — Owner/Admin only: send a signed webhook.test event to the endpoint immediately. Gated on the `webhooks` flag. Post bucket (G14). Audit webhook_tested. Returns {delivered, status, attempts}.
//   POST {action:"list-webhook-deliveries", group_id, webhook_id?, limit?} — read-only: the group's deliveries newest first (limit 1-50, default 20). Any active member incl. Observer. NOT gated. Not rate-limited: reads are not limited (G14).
//   POST {action:"dispatch-webhooks", group_id} — any active writer: send up to 20 pending deliveries for the group; returns per-delivery {delivery_id, endpoint_id, event, status, http_status}. Gated on the `webhooks` flag. Post bucket (G14).
//   POST {action:"create-api-token", group_id, name, scopes[]} — Owner/Admin only: a credential for an external client (MCP, scripts). Gated on the `webhooks` flag. Management bucket (G14). Audit api_token_created. Max 10 live tokens per group. name 1-100 chars; scopes a non-empty subset of read/write. Returns {token: "mf_..."} ONCE + token metadata.
//   POST {action:"list-api-tokens", group_id} — Owner/Admin only: the group's live tokens (id, name, scopes, created_by_name, created_at, last_used_at, revoked_at) — never the hash or the token. NOT gated. Not rate-limited: reads are not limited (G14).
//   POST {action:"revoke-api-token", api_token_id} — Owner/Admin only: revoke a token (idempotent). Gated on the `webhooks` flag. Management bucket (G14). Audit api_token_revoked.
//   POST {action:"set-limits", group_id, budget_max?, budget_currency?, max_travel_minutes?, food_needs?, access_needs?, energy_level?} — any active member, own row only: set (or clear with null) your own limits for the group (Private limits, kept private, §11 V2). Gated on the `private_limits` flag. Post bucket (G14). Audit limits_set (details carry field keys only, never values). No field is 400 invalid_edit.
//   POST {action:"get-limits", group_id} — read-only: your own limits row for the group, or null when you have not set any. Any active member incl. Observer. NOT gated. Not rate-limited: reads are not limited (G14).
//   POST {action:"check-limits", group_id, cost?, currency?, travel_minutes?, energy_required?} — read-only: check a plan against YOUR OWN limits only — returns fits/exceeded/skipped per key (budget, travel, energy, food, access), never values, never names. Any active member incl. Observer. Gated on the `private_limits` flag. Not rate-limited: reads are not limited (G14).
//   POST {action:"set-may-accept", group_id, may_accept} — any active member, own row only: set your standing may-accept for the group — "my Muse may accept for me" (Free is not the same as willing, §11 V2). Gated on the `free_vs_willing` flag. Post bucket (G14). Audit may_accept_set (details EMPTY — never the value). may_accept is a required boolean, 400 invalid_may_accept.
//   POST {action:"get-may-accept", group_id} — read-only: your own may-accept for the group, false when you have not set any. Any active member incl. Observer. NOT gated. Not rate-limited: reads are not limited (G14).
//   POST {action:"proposal-answers", post_id} — read-only: the three answers for one proposal as counts only — free {free_count, busy_count, unknown_count, total}, willing {going_count, total, rsvp_enabled}, may_accept {count, total}. Any active member incl. Observer. Gated on the `free_vs_willing` flag. Not rate-limited: reads are not limited (G14).
//   POST {action:"set-plan-permissions", post_id, allow_spend?, spend_cap?, allow_overnight?} — any active member, own row only: set your per-plan permissions for one proposal — "negotiate freely, but ask me before spending money or accepting an overnight trip" (Permission per request, §11 V2). Gated on the `permission_per_request` flag. Post bucket (G14). Audit plan_permissions_set ({keys: [...]} — field names only, never values). Partial patch, null clears a field, at least one field required.
//   POST {action:"get-plan-permissions", post_id} — read-only: your own per-plan permissions for one proposal, null when you have not set any. Any active member incl. Observer. NOT gated. Not rate-limited: reads are not limited (G14).
//   POST {action:"check-plan-permissions", post_id} — read-only: this plan against your own per-plan permissions — the plan facts {cost, overnight} + fits/exceeded/skipped per key (spend, overnight), never values, never names. Any active member incl. Observer. Gated on the `permission_per_request` flag. Not rate-limited: reads are not limited (G14).
//   POST {action:"resolve-condition", post_id} — mark your OWN conditional yes sorted ("I can come if…" plans, §11 V2): only the owner resolves their own condition. Any active member incl. Observer. Gated on the `conditional_yes` flag. Post bucket (G14). 409 condition_not_pending when there is nothing of yours to resolve; 409 rsvp_closed on a closed proposal. Before/after rollup + attendance-flip audit.
//   POST {action:"place-hold", group_id, user_id, start_at, end_at, expires_at?, expires_minutes?} — any active writer: briefly hold a candidate time for one group (Short holds while deciding, §11 V2). The held person must be an active member of the group; the window must be in the future and at most 24h; the expiry is expires_at or expires_minutes (1-1440), default 60. Any live overlapping hold for the same person in ANY group is refused 409 already_held. Gated on the `short_holds` flag. Post bucket (G14). Audit hold_placed (keys only).
//   POST {action:"release-hold", hold_id} — the hold's creator, the held user, or the group Owner: release a hold early (Short holds while deciding, §11 V2). Anyone else is 403 forbidden; no row is 404 hold_not_found. Gated on the `short_holds` flag. Post bucket (G14). Audit hold_released (keys only).
//   POST {action:"check-hold", group_id, user_id, start_at, end_at} — read-only: is this person held for this window (Short holds while deciding, §11 V2)? Returns {user_id, start_at, end_at, held, until} — held is true when a live hold overlaps the window in any group, until is the latest expiry among overlapping live holds. Never who/which group/why. Any active member incl. Observer. Gated on the `short_holds` flag. Not rate-limited: reads are not limited (G14).
//   POST {action:"list-holds", group_id} — read-only: the group's live holds as opaque windows {start_at, end_at, expires_at, held: true, mine, id} (Short holds while deciding, §11 V2). The id is present only for the caller's own holds; never user_id, never created_by. Any active member incl. Observer. Gated on the `short_holds` flag. Not rate-limited: reads are not limited (G14).
//   Deleted groups (deleted_at set) are invisible: groups/list, list, scopes, transcript, and all writes return forbidden/not_found for them.
// Responses are JSON. Errors: 401 unauthenticated, 403 forbidden
// (not a member, wrong scope, Observer writing, scope opt-out),
// 404 not_found (post/group not visible to this token),
// 409 conflict / checking (confirm guards), 400 invalid_*.
//
// The service-role key is used ONLY from Deno.env, server-side, to
// run these checks; it is never returned, never logged, and never
// accepted as a board token. verify_jwt MUST be false for this
// function (it authenticates board tokens, not Supabase JWTs) —
// deploying with verify_jwt true would reject every board-token call.

import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WRITER_ROLES = new Set(["Owner", "Admin", "Member"]);

function cors(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers":
      "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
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
type TokenRow = { id: string; user_id: string; group_id: string | null; revoked_at: string | null; expires_at: string | null; kind: "board" | "api"; scopes?: string[] };
type MemberRow = { role: string; status: string; custom_role_id: string | null };

async function validateToken(db: ReturnType<typeof createClient>, req: Request): Promise<TokenRow | null> {
  const auth = req.headers.get("Authorization");
  if (!auth || !auth.toLowerCase().startsWith("bearer ")) return null;
  const token = auth.slice(7).trim();
  if (!token || token.length < 32) return null;
  const hash = await sha256Hex(token);
  const { data } = await db.from("board_tokens").select("id,user_id,group_id,revoked_at,expires_at").eq("token_hash", hash).maybeSingle();
  if (data) {
    if (data.revoked_at) return null;
    if (data.expires_at && new Date(data.expires_at) <= new Date()) return null;
    return { ...(data as TokenRow), kind: "board" };
  }
  // Webhooks/MCP (V2): API tokens (`mf_...`, migration 025) are
  // validated the same way — sha256 hash, revoked_at null. A revoked
  // token is 401 like a revoked board token. Board tokens are tried
  // first so an `mf_` token can never collide with a board token.
  const { data: api } = await db.from("api_tokens").select("id,group_id,created_by,scopes,revoked_at").eq("token_hash", hash).maybeSingle();
  if (!api) return null;
  if ((api as { revoked_at: string | null }).revoked_at) return null;
  const row = api as { id: string; group_id: string; created_by: string; scopes: string[]; revoked_at: string | null };
  // last_used_at is updated on each successful API-token auth (one
  // extra update per call; board tokens are unchanged).
  await db.from("api_tokens").update({ last_used_at: new Date().toISOString() }).eq("id", row.id);
  return { id: row.id, user_id: row.created_by, group_id: row.group_id, revoked_at: null, expires_at: null, kind: "api", scopes: row.scopes ?? [] };
}
async function memberOf(db: ReturnType<typeof createClient>, userId: string, groupId: string): Promise<MemberRow | null> {
  const { data } = await db.from("group_members").select("role,status,custom_role_id").eq("group_id", groupId).eq("user_id", userId).maybeSingle();
  return (data as MemberRow | null) ?? null;
}
async function groupNotDeleted(db: ReturnType<typeof createClient>, groupId: string): Promise<boolean> {
  const { data } = await db.from("groups").select("deleted_at").eq("id", groupId).maybeSingle();
  if (!data) return false;
  return (data as { deleted_at: string | null }).deleted_at === null;
}
async function requireMember(db: ReturnType<typeof createClient>, tok: TokenRow, groupId: string, write: boolean): Promise<MemberRow | Response> {
  if (tok.group_id && tok.group_id !== groupId) return json({ error: "forbidden" }, 403);
  // Webhooks/MCP (V2): a read-scope API token is refused on every
  // write, even though its creator may be a writer member. 'write'
  // scope implies read.
  if (write && tok.kind === "api" && !(tok.scopes ?? []).includes("write")) return json({ error: "forbidden", detail: "this API token has read scope only" }, 403);
  const m = await memberOf(db, tok.user_id, groupId);
  if (!m || m.status !== "active") return json({ error: "forbidden" }, 403);
  if (!(await groupNotDeleted(db, groupId))) return json({ error: "forbidden" }, 403);
  if (write && !WRITER_ROLES.has(m.role)) return json({ error: "forbidden" }, 403);
  return m;
}
async function requireOwner(db: ReturnType<typeof createClient>, tok: TokenRow, groupId: string): Promise<MemberRow | Response> {
  // Group/friend actions are all-groups-token only, matching
  // group-with-friends and create-group above.
  if (tok.group_id) return json({ error: "forbidden", detail: "group-scoped token cannot manage groups" }, 403);
  const m = await memberOf(db, tok.user_id, groupId);
  if (!m || m.status !== "active") return json({ error: "forbidden" }, 403);
  if (!(await groupNotDeleted(db, groupId))) return json({ error: "not_found" }, 404);
  if (m.role !== "Owner") return json({ error: "forbidden" }, 403);
  return m;
}
// G8 — built-in role defaults. Must reproduce pre-G8 behaviour
// exactly: Owner/Admin/Member read+write board and availability;
// Observer read only; anything else (incl. unknown feature/action)
// false. Mirrors SQL public.builtin_permission.
function builtinPermission(role: string, feature: string, action: string): boolean {
  if (feature !== "board" && feature !== "availability") return false;
  if (action !== "read" && action !== "write") return false;
  if (role === "Owner" || role === "Admin" || role === "Member") return true;
  if (role === "Observer" && action === "read") return true;
  return false;
}
// G8 — full permission resolution, same precedence as SQL
// public.has_permission: (1) not an active member -> deny;
// (2) override allowed=false -> deny; (3) override allowed=true ->
// allow; (4) custom role row, if one exists for (feature, action),
// its allowed value wins, else fall through; (5) built-in default;
// (6) default deny.
async function hasPermission(db: ReturnType<typeof createClient>, userId: string, groupId: string, feature: string, action: string): Promise<boolean> {
  const m = await memberOf(db, userId, groupId);
  if (!m || m.status !== "active") return false;
  const { data: override } = await db.from("member_overrides").select("allowed").eq("group_id", groupId).eq("user_id", userId).eq("feature", feature).eq("action", action).maybeSingle();
  if (override) return (override as { allowed: boolean }).allowed === true;
  if (m.custom_role_id) {
    const { data: perm } = await db.from("role_permissions").select("allowed").eq("role_id", m.custom_role_id).eq("feature", feature).eq("action", action).maybeSingle();
    if (perm) return (perm as { allowed: boolean }).allowed === true;
  }
  return builtinPermission(m.role, feature, action);
}
// G8 — like requireMember, but the write/read gate is the full
// permission resolution above instead of the built-in WRITER_ROLES
// set. Token scope, active-member, and not-deleted checks are the
// same as requireMember's.
async function requirePermission(db: ReturnType<typeof createClient>, tok: TokenRow, groupId: string, feature: string, action: string): Promise<MemberRow | Response> {
  if (tok.group_id && tok.group_id !== groupId) return json({ error: "forbidden" }, 403);
  // Webhooks/MCP (V2): same read-scope refusal as requireMember —
  // the write half of the permission resolution.
  if (action === "write" && tok.kind === "api" && !(tok.scopes ?? []).includes("write")) return json({ error: "forbidden", detail: "this API token has read scope only" }, 403);
  const m = await memberOf(db, tok.user_id, groupId);
  if (!m || m.status !== "active") return json({ error: "forbidden" }, 403);
  if (!(await groupNotDeleted(db, groupId))) return json({ error: "forbidden" }, 403);
  if (!(await hasPermission(db, tok.user_id, groupId, feature, action))) return json({ error: "forbidden" }, 403);
  return m;
}
// G8 — group-management actions stay Owner-only in V1 regardless of
// custom roles (see header point 8). In permission terms that is
// requireOwner AND (settings|members, manage); Owner always passes
// the manage half and custom roles cannot grant manage in V1, so
// requireOwner is the whole check. Kept as a named wrapper so the
// call sites state the intent.
async function requireOwnerManage(db: ReturnType<typeof createClient>, tok: TokenRow, groupId: string): Promise<MemberRow | Response> {
  return requireOwner(db, tok, groupId);
}
// Webhooks/MCP (V2) — Owner/Admin-only settings actions (feature
// flags, webhooks, API tokens). An API token can NEVER manage
// webhooks or tokens, even when its creator is the group Owner —
// an external credential must not be able to reconfigure the
// group's subscribers or mint new credentials. Refused 403 before
// the role check, so the refusal does not depend on the creator's
// role.
async function requireOwnerOrAdmin(db: ReturnType<typeof createClient>, tok: TokenRow, groupId: string): Promise<MemberRow | Response> {
  if (tok.kind === "api") return json({ error: "forbidden", detail: "API tokens cannot manage webhooks or tokens" }, 403);
  const m = await requirePermission(db, tok, groupId, "board", "read");
  if (m instanceof Response) return m;
  const member = m as MemberRow;
  if (member.role !== "Owner" && member.role !== "Admin") return json({ error: "forbidden", detail: "only the group Owner or an Admin can do this" }, 403);
  return member;
}
// G14 — rate-limit helper. See header point 11. Returns null when the
// attempt is allowed, or a 429 Response when the bucket is full.
// `audit` is passed only for group-scoped actions (audit_log.group_id
// is NOT NULL); the audit row is written on the first refusal only.
const RATE_LIMITS = { post: 60, vote: 100, availability: 60, decision: 30, invite: 10, manage: 20, friend: 10, groupCreate: 5 } as const;
async function checkRateLimit(db: ReturnType<typeof createClient>, key: string, limit: number, label: string, audit?: { groupId: string; actorId: string }): Promise<Response | null> {
  const { data, error } = await db.rpc("check_rate_limit", { p_key: key, p_limit: limit });
  if (error || typeof data !== "number") return null;
  if (data <= limit) return null;
  if (audit && data === limit + 1) {
    await db.from("audit_log").insert({ group_id: audit.groupId, actor_id: audit.actorId, action: "rate_limited", details: { key, limit } });
  }
  const now = new Date();
  const retryAfter = 3600 - (now.getUTCMinutes() * 60 + now.getUTCSeconds());
  const mins = Math.max(1, Math.ceil(retryAfter / 60));
  return json({ error: "rate_limited", detail: `Too many ${label} in the last hour — try again in about ${mins} minute${mins === 1 ? "" : "s"}.`, retry_after_seconds: retryAfter }, 429);
}
// Feature flags (V2). Known feature keys — the registry. A future
// feature adds its key here (and in protocol.json `features`) when
// it ships. A feature is ON for a group only when a row in
// group_feature_flags says enabled = true; no row means OFF.
const KNOWN_FEATURES = ["polls", "rsvp", "threads", "structured_pings", "search", "recurring", "smart_slots", "digest", "shared_lists", "tasks", "expenses", "trip_itineraries", "reminders", "memories", "webhooks", "private_limits", "free_vs_willing", "permission_per_request", "conditional_yes", "short_holds", "free_busy_stale", "plans_rechecked", "telegram_bridge", "backup_plan", "talks_stalled", "short_notice", "shared_interests", "telegram_autoreply", "fair_effort", "household_limits", "linked_swaps", "handovers", "help_matching"] as const;
async function featureEnabled(db: ReturnType<typeof createClient>, groupId: string, feature: string): Promise<boolean> {
  const { data } = await db.from("group_feature_flags").select("enabled").eq("group_id", groupId).eq("feature", feature).maybeSingle();
  return (data as { enabled: boolean } | null)?.enabled === true;
}
// Gate refusal: 403 feature_disabled, detail names the feature.
// Call after permission, before validation and rate-limit, so a
// gated call never consumes quota (G14 rule).
function featureGate(feature: string): Response {
  return json({ error: "feature_disabled", detail: `${feature} is off for this group — enable it in Settings` }, 403);
}
// Seed the current feature set ON for a new group (create-group,
// group-with-friends). A feature that ships later has no row for
// the group, so it stays OFF until the group opts in.
async function seedGroupFeatures(db: ReturnType<typeof createClient>, groupId: string, userId: string): Promise<void> {
  const rows = KNOWN_FEATURES.map((f) => ({ group_id: groupId, feature: f, enabled: true, updated_by: userId }));
  await db.from("group_feature_flags").upsert(rows, { onConflict: "group_id,feature" });
}
// Webhooks out + public API + MCP server (V2, §27). Known events —
// the decision surface only; chat is not an event. webhook.test
// exists only as the test-webhook payload, not as a subscribable
// event.
const WEBHOOK_EVENTS = ["proposal.created", "proposal.confirmed", "proposal.rejected", "poll.created", "poll.closed"] as const;
const API_TOKEN_SCOPES = ["read", "write"] as const;
const MAX_LIVE_WEBHOOKS = 10;
const MAX_LIVE_API_TOKENS = 10;
function randomBytes(n: number): Uint8Array {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}
function bytesToHex(b: Uint8Array): string {
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}
function bytesToBase64Url(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function newWebhookSecret(): string {
  return bytesToHex(randomBytes(32));
}
function newApiToken(): string {
  return "mf_" + bytesToBase64Url(randomBytes(32));
}
async function hmacSha256Hex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return bytesToHex(new Uint8Array(sig));
}
// Webhooks (V2): strict validators — a malformed value is refused
// with a detail naming the problem, never silently fixed. Returns
// null when valid, else a detail string.
function validateWebhookUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return "url must be a non-empty string";
  if (value.length > 2000) return "url must be at most 2000 characters";
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    return "url must be a valid URL";
  }
  if (u.protocol !== "https:") return "url must use https";
  if (u.username || u.password) return "url must not contain credentials";
  // SSRF hardening (2026-11-08): a literal IP hostname is checked
  // synchronously here (create + edit). A hostname is resolved and
  // checked at delivery time instead (see validateDeliveryUrl) — a
  // hostname can be re-pointed after the endpoint is created, so a
  // creation-time DNS check would not be enforcement.
  const host = normalizeWebhookHost(u);
  const literal = ipLiteralIsGlobal(host);
  if (literal === false) return "url must not point at a private, loopback, or link-local address";
  return null;
}
// Normalise a parsed URL's host for the SSRF checks: strip the
// brackets the WHATWG URL parser keeps around an IPv6 literal
// (hostname is "[::1]", not "::1"), drop a trailing dot, lowercase.
function normalizeWebhookHost(u: URL): string {
  let host = u.hostname;
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  return host.replace(/\.$/, "").toLowerCase();
}
// Webhooks (SSRF hardening, 2026-11-08): whether an IP address is a
// globally routable unicast address. Anything else — private,
// loopback, link-local (including the 169.254.169.254 cloud-metadata
// address), CGNAT, documentation, benchmarking, multicast, reserved,
// or an IPv4-mapped/6to4/Teredo address whose embedded IPv4 is not
// global — is refused as a webhook target. The allowlist is global
// unicast only: a new special-purpose range is safe by default
// (rejected) until it is explicitly allowed here.
// IPv4: parse a strict dotted quad. The WHATWG URL parser already
// normalises hex/octal/decimal forms (0x7f000001, 0177.0.0.1,
// 2130706433) to dotted decimal before this sees the hostname, so
// strict decimal parsing is enough.
function parseIPv4(host: string): number | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^(0|[1-9][0-9]*)$/.test(p)) return null;
    const v = parseInt(p, 10);
    if (v > 255) return null;
    n = (n << 8) | v;
  }
  return n >>> 0;
}
function ipv4IsGlobal(n: number): boolean {
  const b0 = (n >>> 24) & 0xff;
  const b1 = (n >>> 16) & 0xff;
  const b2 = (n >>> 8) & 0xff;
  if (b0 === 0) return false; // 0.0.0.0/8 ("this network")
  if (b0 === 10) return false; // 10.0.0.0/8 private
  if (b0 === 100 && (b1 & 0xc0) === 0x40) return false; // 100.64.0.0/10 CGNAT
  if (b0 === 127) return false; // 127.0.0.0/8 loopback
  if (b0 === 169 && b1 === 254) return false; // 169.254.0.0/16 link-local (cloud metadata)
  if (b0 === 172 && (b1 & 0xf0) === 0x10) return false; // 172.16.0.0/12 private
  if (b0 === 192 && b1 === 0 && (b2 === 0 || b2 === 2)) return false; // 192.0.0.0/24 + 192.0.2.0/24 (IETF / TEST-NET-1)
  if (b0 === 192 && b1 === 31 && b2 === 196) return false; // 192.31.196.0/24 AS112
  if (b0 === 192 && b1 === 52 && b2 === 193) return false; // 192.52.193.0/24 AMT
  if (b0 === 192 && b1 === 88 && b2 === 99) return false; // 192.88.99.0/24 6to4 relay (deprecated)
  if (b0 === 192 && b1 === 168) return false; // 192.168.0.0/16 private
  if (b0 === 192 && b1 === 175 && b2 === 48) return false; // 192.175.48.0/24 AS112-v4
  if (b0 === 198 && (b1 === 18 || b1 === 19)) return false; // 198.18.0.0/15 benchmarking
  if (b0 === 198 && b1 === 51 && b2 === 100) return false; // 198.51.100.0/24 TEST-NET-2
  if (b0 === 203 && b1 === 0 && b2 === 113) return false; // 203.0.113.0/24 TEST-NET-3
  if (b0 >= 224) return false; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return true;
}
// IPv6: expand to 8 groups of 16 bits (handles "::" compression and
// an embedded trailing IPv4, e.g. "::ffff:192.0.2.1"). Returns null
// when the host is not a valid IPv6 literal.
function parseIPv6(host: string): number[] | null {
  let s = host;
  let tailV4: number[] | null = null;
  const m = s.match(/^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (m) {
    const n = parseIPv4(m[2]);
    if (n === null) return null;
    tailV4 = [(n >>> 16) & 0xffff, n & 0xffff];
    s = m[1];
  }
  const dc = s.indexOf("::");
  let left: string[] = [];
  let right: string[] = [];
  if (dc >= 0) {
    if (s.indexOf("::", dc + 2) >= 0) return null;
    left = s.slice(0, dc).split(":").filter((x) => x.length > 0);
    right = s.slice(dc + 2).split(":").filter((x) => x.length > 0);
  } else {
    left = s.split(":").filter((x) => x.length > 0);
  }
  const all = [...left, ...right];
  for (const g of all) if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return null;
  const nums = all.map((g) => parseInt(g, 16));
  const v4count = tailV4 ? 2 : 0;
  if (dc >= 0) {
    if (nums.length + v4count >= 8) return null; // "::" must compress at least one group
    const zeros = 8 - nums.length - v4count;
    return [...nums.slice(0, left.length), ...new Array(zeros).fill(0), ...nums.slice(left.length), ...(tailV4 ?? [])];
  }
  if (nums.length + v4count !== 8) return null;
  return [...nums, ...(tailV4 ?? [])];
}
function ipv6IsGlobal(g: number[]): boolean {
  // IPv4-mapped (::ffff:a.b.c.d): the embedded IPv4 decides.
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return ipv4IsGlobal(((g[6] << 16) | g[7]) >>> 0);
  }
  // Global unicast is 2000::/3 only.
  if ((g[0] & 0xe000) !== 0x2000) return false;
  // 2001::/23 — IETF special purpose (Teredo, PCP, benchmarking, ORCHID).
  if (g[0] === 0x2001 && (g[1] & 0xfe00) === 0) return false;
  // 2001:db8::/32 — documentation.
  if (g[0] === 0x2001 && g[1] === 0x0db8) return false;
  // 2002::/16 — 6to4 (embeds an IPv4 address).
  if (g[0] === 0x2002) return false;
  return true;
}
// Returns true when the host is an IP literal and globally routable,
// false when it is an IP literal and NOT globally routable, null when
// it is not an IP literal at all (a hostname — resolve it via DNS).
function ipLiteralIsGlobal(host: string): boolean | null {
  if (host.includes(":")) {
    const g = parseIPv6(host);
    if (g === null) return null;
    return ipv6IsGlobal(g);
  }
  const n = parseIPv4(host);
  if (n === null) return null;
  return ipv4IsGlobal(n);
}
// Webhooks (SSRF hardening): DNS-over-HTTPS resolution + delivery
// validation. The edge runtime has no stable DNS API (Deno.resolveDns
// is unstable and not exposed), so resolution goes through the public
// DoH JSON APIs (Cloudflare first, Google as fallback). Resolution
// happens immediately before the fetch, on every delivery, and is
// re-run for every redirect hop — a hostname that is re-pointed after
// the endpoint is created cannot slip through. If resolution fails
// (either provider), the delivery fails closed: no fetch happens
// without a validated address.
// True TCP-level IP pinning is not possible with Deno fetch (the TLS
// handshake needs the hostname for SNI/certificate verification), so
// the residual risk is a DNS answer changing in the milliseconds
// between our DoH lookup and fetch's own resolution — narrowed by
// validating immediately before the fetch and re-validating every
// redirect hop.
const WEBHOOK_MAX_RESPONSE_BYTES = 1_048_576; // 1 MiB
const WEBHOOK_MAX_REDIRECTS = 3;
const WEBHOOK_DNS_TIMEOUT_MS = 3_000;
const WEBHOOK_DELIVERY_TIMEOUT_MS = 10_000;
type DohAnswer = { Status: number; Answer?: { name: string; type: number; TTL: number; data: string }[] };
async function dohQuery(url: string, signal: AbortSignal): Promise<string[]> {
  const res = await fetch(url, { headers: { Accept: "application/dns-json" }, signal });
  if (!res.ok) throw new Error(`DoH HTTP ${res.status}`);
  const body = (await res.json()) as DohAnswer;
  if (body.Status !== 0 || !Array.isArray(body.Answer)) return [];
  const out: string[] = [];
  for (const a of body.Answer) {
    if ((a.type === 1 || a.type === 28) && typeof a.data === "string") out.push(a.data);
  }
  return out;
}
async function dohResolve(host: string, parentSignal: AbortSignal): Promise<string[]> {
  const providers = [
    (type: string) => `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${type}`,
    (type: string) => `https://dns.google/resolve?name=${encodeURIComponent(host)}&type=${type}`,
  ];
  let lastErr: unknown = null;
  for (const build of providers) {
    if (parentSignal.aborted) throw new DOMException("aborted", "AbortError");
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), WEBHOOK_DNS_TIMEOUT_MS);
    const onParentAbort = () => ctl.abort();
    parentSignal.addEventListener("abort", onParentAbort, { once: true });
    try {
      const [a, aaaa] = await Promise.all([dohQuery(build("A"), ctl.signal), dohQuery(build("AAAA"), ctl.signal)]);
      const ips = [...a, ...aaaa];
      if (ips.length === 0) throw new Error("no DNS answers");
      return ips;
    } catch (e) {
      lastErr = e;
      if (parentSignal.aborted) throw e;
    } finally {
      clearTimeout(timer);
      parentSignal.removeEventListener("abort", onParentAbort);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("DNS resolution failed");
}
// Validate one webhook URL immediately before fetching it: https
// only, no credentials, and the target address must be globally
// routable — a literal IP is checked directly, a hostname is resolved
// via DoH and every returned address is checked. Returns the parsed
// URL on success, else a short error that never includes the resolved
// address (the delivery record is visible to group members).
async function validateDeliveryUrl(rawUrl: string, signal: AbortSignal): Promise<{ ok: true; url: URL } | { ok: false; error: string }> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return { ok: false, error: "webhook URL is not a valid URL" };
  }
  if (u.protocol !== "https:") return { ok: false, error: "webhook URL must use https" };
  if (u.username || u.password) return { ok: false, error: "webhook URL must not contain credentials" };
  const host = normalizeWebhookHost(u);
  if (!host) return { ok: false, error: "webhook URL has no host" };
  const literal = ipLiteralIsGlobal(host);
  if (literal === false) return { ok: false, error: "webhook URL resolves to a non-public address" };
  if (literal === null) {
    let ips: string[];
    try {
      ips = await dohResolve(host, signal);
    } catch {
      return { ok: false, error: "could not resolve webhook host" };
    }
    for (const ip of ips) {
      if (ipLiteralIsGlobal(ip) !== true) return { ok: false, error: "webhook URL resolves to a non-public address" };
    }
  }
  return { ok: true, url: u };
}
// Read a webhook response body with a hard size cap. The old code
// never read the body at all, so an endpoint could make the edge
// function download an unbounded response for free.
async function readCappedBody(res: Response, maxBytes: number): Promise<{ ok: true } | { ok: false; error: string }> {
  const body = res.body;
  if (!body) return { ok: true };
  const reader = body.getReader();
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* ignore */ }
        return { ok: false, error: `response exceeded ${maxBytes} byte cap` };
      }
    }
    return { ok: true };
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") throw e;
    return { ok: false, error: `could not read response: ${e instanceof Error ? e.message : "read error"}` };
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}
function validateWebhookEvents(value: unknown): string | null {
  if (!Array.isArray(value) || value.length === 0) return "events must be a non-empty array of event names";
  for (const e of value) {
    if (typeof e !== "string" || !(WEBHOOK_EVENTS as readonly string[]).includes(e)) return `unknown event "${typeof e === "string" ? e : ""}" — known events: ${WEBHOOK_EVENTS.join(", ")}`;
  }
  return null;
}
function validateApiScopes(value: unknown): string | null {
  if (!Array.isArray(value) || value.length === 0) return "scopes must be a non-empty array of scope names";
  for (const s of value) {
    if (typeof s !== "string" || !(API_TOKEN_SCOPES as readonly string[]).includes(s)) return `unknown scope "${typeof s === "string" ? s : ""}" — known scopes: ${API_TOKEN_SCOPES.join(", ")}`;
  }
  return null;
}
type WebhookEndpointRow = { id: string; group_id: string; url: string; events: string[]; secret: string; active: boolean; created_by: string; created_at: string; updated_at: string; deleted_at: string | null };
type WebhookDeliveryRow = { id: string; endpoint_id: string; group_id: string; event: string; payload: Record<string, unknown>; status: string; attempts: number; last_status: number | null; last_error: string | null; created_at: string; sent_at: string | null };
// Webhooks (V2): one display name, for the single-endpoint responses
// (create/edit/rotate/remove). List handlers fetch names in bulk.
async function profileName(db: ReturnType<typeof createClient>, userId: string): Promise<string> {
  const { data } = await db.from("profiles").select("display_name").eq("id", userId).maybeSingle();
  return (data as { display_name: string | null } | null)?.display_name || userId;
}
// Webhooks (V2): the public shape of an endpoint — everything except
// the secret. The secret is returned only by create-webhook and
// rotate-webhook-secret, at the top level of their responses, never
// inside the endpoint object and never by any read.
function endpointPublic(ep: WebhookEndpointRow, createdByName: string): Record<string, unknown> {
  return { id: ep.id, group_id: ep.group_id, url: ep.url, events: ep.events, active: ep.active, created_by: ep.created_by, created_by_name: createdByName, created_at: ep.created_at, updated_at: ep.updated_at };
}
function deliveryPublic(d: WebhookDeliveryRow): Record<string, unknown> {
  return { id: d.id, endpoint_id: d.endpoint_id, group_id: d.group_id, event: d.event, status: d.status, attempts: d.attempts, last_status: d.last_status, last_error: d.last_error, created_at: d.created_at, sent_at: d.sent_at };
}
// Webhooks (V2): the queue hook. After a successful propose /
// confirm / reject / create-poll / close-poll, insert one pending
// delivery row per active endpoint subscribed to that event. The
// payload is the minimal event data. Best-effort by design: wrapped
// in try/catch at every call site, so a queue failure never fails
// the main action.
async function queueWebhookDeliveries(db: ReturnType<typeof createClient>, groupId: string, event: string, data: Record<string, unknown>): Promise<void> {
  const { data: endpoints } = await db.from("webhook_endpoints").select("id,events").eq("group_id", groupId).eq("active", true).is("deleted_at", null);
  const targets = ((endpoints ?? []) as { id: string; events: string[] }[]).filter((e) => (e.events ?? []).includes(event));
  if (targets.length === 0) return;
  const payload = { event, group_id: groupId, occurred_at: new Date().toISOString(), data };
  const rows = targets.map((e) => ({ endpoint_id: e.id, group_id: groupId, event, payload }));
  await db.from("webhook_deliveries").insert(rows);
}
// Webhooks (V2): send one pending delivery. POSTs the stored payload
// with the HMAC signature headers, 10s timeout for the whole attempt
// (DNS + fetch + body read). Any 2xx = sent; anything else (non-2xx,
// network error, timeout, SSRF rejection, oversize body) = failed.
// One attempt per call — a failed delivery is marked 'failed', not
// left pending, so dispatch never retries it forever. Returns the
// outcome the caller reports.
//
// SSRF hardening (2026-11-08): the URL is validated immediately
// before the fetch on every delivery (see validateDeliveryUrl), and
// redirects are followed manually (max 3) with the target re-validated
// the same way — the old code let fetch follow redirects to any
// address, including a private one. The response body is read with a
// 1 MiB cap; the old code never read it.
async function sendWebhookDelivery(db: ReturnType<typeof createClient>, delivery: WebhookDeliveryRow): Promise<{ delivered: boolean; status: number | null }> {
  const { data: ep } = await db.from("webhook_endpoints").select("id,url,secret").eq("id", delivery.endpoint_id).maybeSingle();
  if (!ep) {
    await db.from("webhook_deliveries").update({ status: "failed", attempts: delivery.attempts + 1, last_status: null, last_error: "endpoint not found" }).eq("id", delivery.id);
    return { delivered: false, status: null };
  }
  const endpoint = ep as { id: string; url: string; secret: string };
  const body = JSON.stringify(delivery.payload);
  const signature = await hmacSha256Hex(endpoint.secret, body);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), WEBHOOK_DELIVERY_TIMEOUT_MS);
  const fail = async (detail: string): Promise<{ delivered: boolean; status: number | null }> => {
    await db.from("webhook_deliveries").update({ status: "failed", attempts: delivery.attempts + 1, last_status: null, last_error: detail.slice(0, 500) }).eq("id", delivery.id);
    return { delivered: false, status: null };
  };
  try {
    let currentUrl = endpoint.url;
    let res: Response | null = null;
    for (let hop = 0; hop <= WEBHOOK_MAX_REDIRECTS; hop++) {
      const v = await validateDeliveryUrl(currentUrl, controller.signal);
      if (!v.ok) return await fail(v.error);
      res = await fetch(v.url.toString(), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "MuseFriends-Webhooks/1.0",
          "X-MuseFriends-Event": delivery.event,
          "X-MuseFriends-Delivery": delivery.id,
          "X-MuseFriends-Signature": `sha256=${signature}`,
        },
        body,
        signal: controller.signal,
        redirect: "manual",
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        try { await res.body?.cancel(); } catch { /* ignore */ }
        if (!loc) return await fail(`endpoint returned HTTP ${res.status} without a redirect target`);
        if (res.status === 303) return await fail("endpoint redirect requires GET (303) — not followed for a webhook POST");
        if (hop === WEBHOOK_MAX_REDIRECTS) return await fail("too many redirects");
        try {
          currentUrl = new URL(loc, v.url.toString()).toString();
        } catch {
          return await fail("endpoint redirect target is not a valid URL");
        }
        continue;
      }
      break;
    }
    if (!res) return await fail("delivery failed: no response");
    const ok = res.status >= 200 && res.status < 300;
    const capped = await readCappedBody(res, WEBHOOK_MAX_RESPONSE_BYTES);
    if (!capped.ok) return await fail(capped.error);
    await db.from("webhook_deliveries").update({
      status: ok ? "sent" : "failed",
      attempts: delivery.attempts + 1,
      last_status: res.status,
      last_error: ok ? null : `endpoint returned HTTP ${res.status}`,
      sent_at: ok ? new Date().toISOString() : null,
    }).eq("id", delivery.id);
    return { delivered: ok, status: res.status };
  } catch (e) {
    const detail = e instanceof Error && e.name === "AbortError" ? "delivery timed out after 10s" : `delivery failed: ${e instanceof Error ? e.message : "network error"}`;
    return await fail(detail);
  } finally {
    clearTimeout(timer);
  }
}
// Telegram bot bridge (§8, V2): the Telegram Bot API client, the
// bot-token encryption (AES-256-GCM — the key lives in the
// TELEGRAM_TOKEN_KEY function secret, so a stolen database row is
// useless without it), the link-code generator, and the public link
// shape. The bot token is never logged and never returned by any
// read — link-telegram returns the link code, never the token.
type TelegramApiResult = { ok: boolean; result?: Record<string, unknown>; error_code?: number; description?: string };
async function telegramApi(token: string, method: string, params: Record<string, unknown>): Promise<TelegramApiResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(params),
      signal: controller.signal,
    });
    const body = await res.json().catch(() => null) as TelegramApiResult | null;
    if (!body || typeof body.ok !== "boolean") return { ok: false, description: "non-json response from Telegram" };
    return body;
  } catch {
    return { ok: false, description: "could not reach Telegram" };
  } finally {
    clearTimeout(timer);
  }
}
function telegramBridgeUrl(): string {
  const url = Deno.env.get("SUPABASE_URL");
  if (!url) throw new Error("server_not_configured");
  return `${url.replace(/\/$/, "")}/functions/v1/telegram-bridge`;
}
// A bot token looks like 123456789:AAE... (digits, a colon, then at
// least 30 base64url-ish characters). The format check runs before
// any network call, so a typo is refused without touching Telegram.
const TELEGRAM_TOKEN_RE = /^\d+:[A-Za-z0-9_-]{30,}$/;
const LINK_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function newLinkCode(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  let code = "";
  for (const b of bytes) code += LINK_CODE_ALPHABET[b % LINK_CODE_ALPHABET.length];
  return code;
}
async function telegramTokenKey(): Promise<CryptoKey> {
  const b64 = Deno.env.get("TELEGRAM_TOKEN_KEY");
  if (!b64) throw new Error("server_not_configured");
  let raw: Uint8Array;
  try {
    raw = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  } catch {
    throw new Error("server_not_configured");
  }
  if (raw.length !== 32) throw new Error("server_not_configured");
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}
async function encryptBotToken(token: string): Promise<string> {
  const key = await telegramTokenKey();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(token));
  const combined = new Uint8Array(12 + ct.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(ct), 12);
  return btoa(String.fromCharCode(...combined));
}
async function decryptBotToken(enc: string): Promise<string> {
  const key = await telegramTokenKey();
  let combined: Uint8Array;
  try {
    combined = Uint8Array.from(atob(enc), (c) => c.charCodeAt(0));
  } catch {
    throw new Error("server_not_configured");
  }
  if (combined.length <= 12) throw new Error("server_not_configured");
  const iv = combined.slice(0, 12);
  const ct = combined.slice(12);
  try {
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct);
    return new TextDecoder().decode(pt);
  } catch {
    throw new Error("server_not_configured");
  }
}
type TelegramLinkRow = { group_id: string; bot_username: string; bot_token_encrypted: string; telegram_chat_id: number | null; link_code: string | null; link_code_expires_at: string | null; link_attempts: number; link_attempts_window_start: string | null; privacy_ok: boolean; last_sent_at: string | null; created_by: string; created_at: string; updated_at: string };
// Telegram bot bridge (§8, V2): the public shape of a link —
// everything except the token. The link code is shown only to the
// Owner, and only while the link is still pending (once bound, the
// code is gone and there is nothing left to show).
function telegramLinkPublic(link: TelegramLinkRow, includeCode: boolean): Record<string, unknown> {
  const pending = link.telegram_chat_id === null;
  return {
    group_id: link.group_id,
    bot_username: link.bot_username,
    linked: !pending,
    telegram_chat_id: link.telegram_chat_id,
    privacy_ok: link.privacy_ok,
    link_code: includeCode && pending ? link.link_code : null,
    link_code_expires_at: includeCode && pending ? link.link_code_expires_at : null,
    created_at: link.created_at,
    updated_at: link.updated_at,
  };
}
// Shared lists (V2): row shapes for the three migration 017 tables.
type SharedListRow = { id: string; group_id: string; created_by: string; title: string; created_at: string; updated_at: string; archived_at: string | null };
type SharedListItemRow = { id: string; list_id: string; created_by: string; title: string; note: string | null; tried_at: string | null; tried_by: string | null; created_at: string; updated_at: string; deleted_at: string | null };
// Shared lists (V2): display names for a set of user ids (profiles
// table; falls back to the id when no profile row exists — same
// pattern as the transcript and RSVP summary).
async function fetchNames(db: ReturnType<typeof createClient>, ids: string[]): Promise<Map<string, string>> {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (uniq.length === 0) return new Map();
  const { data } = await db.from("profiles").select("id,display_name").in("id", uniq);
  return new Map(((data ?? []) as { id: string; display_name: string | null }[]).map((p) => [p.id, p.display_name || p.id]));
}
// Shared lists (V2): shape one item for the wire — vote count, voter
// display names (voters actively voted, so names are group-visible
// like poll tallies), whether the caller voted, tried state + who
// tried it.
function shapeListItem(item: SharedListItemRow, votes: { user_id: string }[], names: Map<string, string>, callerId: string) {
  const voters = votes.map((v) => names.get(v.user_id) || v.user_id).sort();
  return {
    id: item.id, title: item.title, note: item.note,
    created_by: item.created_by, created_by_name: names.get(item.created_by) || item.created_by,
    created_at: item.created_at, updated_at: item.updated_at,
    vote_count: votes.length, voters, voted_by_me: votes.some((v) => v.user_id === callerId),
    tried: item.tried_at !== null, tried_by_name: item.tried_by ? (names.get(item.tried_by) || item.tried_by) : null,
  };
}
// Tasks & checklists (V2): row shapes for the two migration 018 tables.
type TaskListRow = { id: string; group_id: string; created_by: string; title: string; created_at: string; updated_at: string; archived_at: string | null };
type TaskItemRow = { id: string; list_id: string; created_by: string; title: string; note: string | null; assignee_id: string | null; backup_id: string | null; due_at: string | null; completed_at: string | null; completed_by: string | null; created_at: string; updated_at: string; deleted_at: string | null };
// Tasks & checklists (V2): shape one task for the wire — assignee
// display name (an assignee is group-visible coordination data, like
// voter names on lists), due date, completion state + who completed
// it. A null due_at / assignee_id stays null on the wire.
function shapeTaskItem(item: TaskItemRow, names: Map<string, string>) {
  return {
    id: item.id, title: item.title, note: item.note,
    created_by: item.created_by, created_by_name: names.get(item.created_by) || item.created_by,
    created_at: item.created_at, updated_at: item.updated_at,
    assignee_id: item.assignee_id, assignee_name: item.assignee_id ? (names.get(item.assignee_id) || item.assignee_id) : null,
    backup_id: item.backup_id, backup_name: item.backup_id ? (names.get(item.backup_id) || item.backup_id) : null,
    due_at: item.due_at,
    completed: item.completed_at !== null, completed_by_name: item.completed_by ? (names.get(item.completed_by) || item.completed_by) : null,
  };
}
// Tasks & checklists (V2): order tasks for the wire — open first
// (due date asc, no-due last), then completed (most recently
// completed first), created_at asc as the tiebreak. The server
// orders, so the PWA and a Muse always see the same order.
function sortTaskItems(items: TaskItemRow[]): TaskItemRow[] {
  return [...items].sort((a, b) => {
    const aDone = a.completed_at !== null;
    const bDone = b.completed_at !== null;
    if (aDone !== bDone) return aDone ? 1 : -1;
    if (!aDone) {
      if (a.due_at === null && b.due_at !== null) return 1;
      if (a.due_at !== null && b.due_at === null) return -1;
      if (a.due_at !== null && b.due_at !== null && a.due_at !== b.due_at) return a.due_at < b.due_at ? -1 : 1;
    } else {
      if (a.completed_at !== b.completed_at) return (a.completed_at ?? "") > (b.completed_at ?? "") ? -1 : 1;
    }
    return a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0;
  });
}
// Tasks & checklists (V2): is this user an active member of this
// group? Used to validate an assignee — a task can only be assigned
// to someone in the group. NOTE: group_members has NO `id` column
// (its primary key is (group_id, user_id), migration 001), so select
// a real column here — selecting "id" makes PostgREST error, data
// comes back null, and every assignee is wrongly refused (found by
// the Tasks after-run, 7 Nov 2026: all add-task/assign-task calls
// with an assignee failed invalid_assignee).
async function isActiveMember(db: ReturnType<typeof createClient>, groupId: string, userId: string): Promise<boolean> {
  const { data } = await db.from("group_members").select("user_id").eq("group_id", groupId).eq("user_id", userId).eq("status", "active").maybeSingle();
  return data !== null;
}
// --- Trip itineraries (V2, 7 Nov 2026 — board-proxy v35, protocol
// 1.14.0). Row shapes for the two migration 020 tables, plus the
// date-only validator and the stop sorter. Dates are date-only
// YYYY-MM-DD stored in `date` columns — no datetimes, no timezone
// teeth. parseTripDate rejects impossible dates (2027-02-30 rolls
// over in Date.parse, so the round-trip check catches it).
type TripItineraryRow = { id: string; group_id: string; created_by: string; title: string; destination: string | null; starts_on: string | null; ends_on: string | null; note: string | null; created_at: string; updated_at: string; archived_at: string | null };
type TripStopRow = { id: string; itinerary_id: string; created_by: string; date: string | null; title: string; place: string | null; note: string | null; created_at: string; updated_at: string; deleted_at: string | null };
function parseTripDate(v: unknown): string | null {
  if (typeof v !== "string") return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(v + "T00:00:00Z");
  if (isNaN(d.getTime())) return null;
  if (d.toISOString().slice(0, 10) !== v) return null;
  return v;
}
// Trip itineraries (V2): shape one itinerary for the wire (stops are
// attached by list-itineraries, not by the single-row actions).
function shapeItinerary(it: TripItineraryRow, names: Map<string, string>) {
  return {
    id: it.id, group_id: it.group_id, title: it.title, destination: it.destination,
    starts_on: it.starts_on, ends_on: it.ends_on, note: it.note,
    created_by: it.created_by, created_by_name: names.get(it.created_by) || it.created_by,
    created_at: it.created_at, updated_at: it.updated_at,
  };
}
// Trip itineraries (V2): shape one stop for the wire.
function shapeTripStop(stop: TripStopRow, names: Map<string, string>) {
  return {
    id: stop.id, itinerary_id: stop.itinerary_id, date: stop.date, title: stop.title,
    place: stop.place, note: stop.note,
    created_by: stop.created_by, created_by_name: names.get(stop.created_by) || stop.created_by,
    created_at: stop.created_at, updated_at: stop.updated_at,
  };
}
// Trip itineraries (V2): order stops for the wire — date asc, no
// date last, created_at asc as the tiebreak. The server orders, so
// the PWA and a Muse always see the same order.
function sortTripStops(stops: TripStopRow[]): TripStopRow[] {
  return [...stops].sort((a, b) => {
    if (a.date === null && b.date !== null) return 1;
    if (a.date !== null && b.date === null) return -1;
    if (a.date !== null && b.date !== null && a.date !== b.date) return a.date < b.date ? -1 : 1;
    return a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0;
  });
}
// --- Reminders (display) (V2, 7 Nov 2026 — board-proxy v36, protocol
// 1.15.0). Row shape for the migration 021 table, plus the wire
// shape and the sorter. due_date is a date-only YYYY-MM-DD stored
// in a `date` column — no datetimes, no timezone teeth (same
// parseTripDate round-trip validator as Trip itineraries).
type ReminderRow = { id: string; group_id: string; created_by: string; title: string; note: string | null; due_date: string | null; assignee_id: string | null; done_at: string | null; done_by: string | null; created_at: string; updated_at: string; deleted_at: string | null };
// Reminders (V2): shape one reminder for the wire — assignee
// display name (an assignee is group-visible coordination data, like
// voter names on lists), due date, done state + who marked it done.
// A null due_date / assignee_id stays null on the wire.
function shapeReminder(item: ReminderRow, names: Map<string, string>) {
  return {
    id: item.id, group_id: item.group_id, title: item.title, note: item.note,
    created_by: item.created_by, created_by_name: names.get(item.created_by) || item.created_by,
    created_at: item.created_at, updated_at: item.updated_at,
    assignee_id: item.assignee_id, assignee_name: item.assignee_id ? (names.get(item.assignee_id) || item.assignee_id) : null,
    due_date: item.due_date,
    done: item.done_at !== null, done_by: item.done_by, done_by_name: item.done_by ? (names.get(item.done_by) || item.done_by) : null,
  };
}
// Reminders (V2): order reminders for the wire — open first (due
// date asc, no-date last), then done (most recently done first),
// created_at asc as the tiebreak. The server orders, so the PWA and
// a Muse always see the same order.
function sortReminders(items: ReminderRow[]): ReminderRow[] {
  return [...items].sort((a, b) => {
    const aDone = a.done_at !== null;
    const bDone = b.done_at !== null;
    if (aDone !== bDone) return aDone ? 1 : -1;
    if (!aDone) {
      if (a.due_date === null && b.due_date !== null) return 1;
      if (a.due_date !== null && b.due_date === null) return -1;
      if (a.due_date !== null && b.due_date !== null && a.due_date !== b.due_date) return a.due_date < b.due_date ? -1 : 1;
    } else {
      if (a.done_at !== b.done_at) return (a.done_at ?? "") > (b.done_at ?? "") ? -1 : 1;
    }
    return a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0;
  });
}
// --- Private limits, kept private (§11 V2, 7 Nov 2026 —
// board-proxy v41, protocol 1.20.0). Row shape for the migration
// 026 table, plus the wire shape and the validators. budget_max is
// numeric(12,2) — null means no budget limit, 0 means free only.
// food_needs / access_needs are free text, so check-limits can
// never evaluate them (always skipped); the owner's own Muse
// judges them from get-limits. Energy is an ordered scale
// low < medium < high, so a required level fits when the owner's
// level is at least that high.
type PrivateLimitsRow = { group_id: string; user_id: string; budget_max: number | null; budget_currency: string; max_travel_minutes: number | null; food_needs: string | null; access_needs: string | null; energy_level: string | null; created_at: string; updated_at: string };
type WillingnessRow = { group_id: string; user_id: string; may_accept: boolean; created_at: string; updated_at: string };
// Permission per request (V2): one row per (proposal_id, user_id).
// spend_cap is numeric(12,2) in the DB; the wire shape carries it
// as a number (or null when no cap is set).
type PlanPermissionsRow = { proposal_id: string; user_id: string; group_id: string; allow_spend: boolean; spend_cap: number | null; allow_overnight: boolean; created_at: string; updated_at: string };
function shapePlanPermissions(r: PlanPermissionsRow): { post_id: string; group_id: string; allow_spend: boolean; spend_cap: number | null; allow_overnight: boolean } {
  return { post_id: r.proposal_id, group_id: r.group_id, allow_spend: r.allow_spend, spend_cap: r.spend_cap === null ? null : Number(r.spend_cap), allow_overnight: r.allow_overnight };
}
// Short holds while deciding (V2): one row per hold. The wire shape
// for place-hold carries the held person (the creator knows who/why);
// list-holds never uses this shape — it returns opaque windows.
type HoldRow = { id: string; group_id: string; user_id: string; created_by: string; start_at: string; end_at: string; expires_at: string; created_at: string };
function shapeHold(r: HoldRow): { id: string; group_id: string; user_id: string; start_at: string; end_at: string; expires_at: string } {
  return { id: r.id, group_id: r.group_id, user_id: r.user_id, start_at: r.start_at, end_at: r.end_at, expires_at: r.expires_at };
}
// Short-notice openings (V3): one row per opening. The wire shape
// carries the owner's display name — names are visible only
// inside the opted-in set (list-openings returns [] to anyone
// without a live opening of their own).
type OpeningRow = { id: string; group_id: string; user_id: string; starts_at: string; ends_at: string; note: string | null; created_at: string; updated_at: string; deleted_at: string | null };
function shapeOpening(r: OpeningRow, name: string | null, mine: boolean): { id: string; user_id: string; user_name: string | null; starts_at: string; ends_at: string; note: string | null; created_at: string; mine: boolean } {
  return { id: r.id, user_id: r.user_id, user_name: name, starts_at: r.starts_at, ends_at: r.ends_at, note: r.note, created_at: r.created_at, mine };
}
// Shared interests (V3): one row per interest. The wire shape
// carries only the caller's own text — no names ever appear in
// an interests response (counts not names: a match says how
// many others share it, never who).
type InterestRow = { id: string; group_id: string; user_id: string; interest: string; created_at: string; updated_at: string; deleted_at: string | null };
function shapeInterest(r: InterestRow): { id: string; user_id: string; interest: string; created_at: string; mine: boolean } {
  return { id: r.id, user_id: r.user_id, interest: r.interest, created_at: r.created_at, mine: true };
}
// Shared interests (V3): normalise free-text interest labels
// for matching — trim, lowercase, collapse internal whitespace
// runs to one space. "Hiking" == "hiking" == "  hiking  ";
// "hiking" != "hike" != "mountain walking". No taxonomy, no
// stemming, no semantic matching: the platform has no interest
// taxonomy and must not invent one.
function normaliseInterest(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}
// Share the effort fairly (V3): one row per group (the agreed
// rotating roles) and one row per assignment (who took which
// role for which proposal). The wire shape carries holder
// names and the proposal title — who did what is the point
// of the feature, like RSVPs, and the history is group-visible
// by design, never outside the group.
type EffortRuleRow = { group_id: string; roles: string[]; created_at: string; updated_at: string };
type EffortRow = { id: string; group_id: string; proposal_id: string; user_id: string; role: string; created_at: string; updated_at: string; deleted_at: string | null };
function shapeEffortRules(r: EffortRuleRow): { group_id: string; roles: string[]; created_at: string; updated_at: string } {
  return { group_id: r.group_id, roles: r.roles, created_at: r.created_at, updated_at: r.updated_at };
}
function shapeEffort(r: EffortRow, userName: string | null, proposalTitle: string | null): { id: string; proposal_id: string; proposal_title: string | null; role: string; user_id: string; user_name: string | null; created_at: string } {
  return { id: r.id, proposal_id: r.proposal_id, proposal_title: proposalTitle, role: r.role, user_id: r.user_id, user_name: userName, created_at: r.created_at };
}
// Someone has to stay home (V3): household-level limits the
// group agrees to — "one of us must stay home" or "we cannot
// both use the car". One row per rule (migration 036):
// group, name (1-100, unique per group case-insensitively
// while live), kind (stay_home | exclusive), member_ids (the
// people the rule binds), min_at_home (stay_home only:
// how many of the members must stay home, 1..len, default
// 1; exclusive must be NULL — enforced by a DB CHECK), soft
// delete. RLS ON with no policies: board-proxy only. The wire
// shape carries member names — who is in a household rule is
// the point, like RSVPs.
type HouseholdLimitRow = { id: string; group_id: string; name: string; kind: string; member_ids: string[]; min_at_home: number | null; created_by: string | null; created_at: string; updated_at: string; deleted_at: string | null };
type HouseholdEval = { id: string; name: string; kind: string; status: "fits" | "violated"; detail: string };
function shapeHouseholdLimit(r: HouseholdLimitRow, members: { id: string; display_name: string }[]): { id: string; group_id: string; name: string; kind: string; member_ids: string[]; members: { id: string; display_name: string }[]; min_at_home: number | null; created_at: string; updated_at: string } {
  return { id: r.id, group_id: r.group_id, name: r.name, kind: r.kind, member_ids: r.member_ids ?? [], members, min_at_home: r.min_at_home, created_at: r.created_at, updated_at: r.updated_at };
}
async function memberNamesForLimit(db: ReturnType<typeof createClient>, row: HouseholdLimitRow): Promise<{ id: string; display_name: string }[]> {
  const names = await fetchNames(db, row.member_ids ?? []);
  return (row.member_ids ?? []).map((id) => ({ id, display_name: names.get(id) ?? id }));
}
async function allLiveHouseholdLimits(db: ReturnType<typeof createClient>, groupId: string): Promise<HouseholdLimitRow[]> {
  const { data } = await db.from("household_limits").select("id,group_id,name,kind,member_ids,min_at_home,created_by,created_at,updated_at,deleted_at").eq("group_id", groupId).is("deleted_at", null).order("created_at", { ascending: true });
  return ((data ?? []) as HouseholdLimitRow[]);
}
// Linked swaps (V3): one row per swap, linking two task
// items between their holders. The holder ids are
// snapshotted at propose time; the apply re-validates them
// against the live items (see apply_swap, migration 039).
type SwapRow = { id: string; group_id: string; item_a_id: string; item_b_id: string; holder_a_id: string; holder_b_id: string; proposed_by: string | null; status: string; accepted_a_at: string | null; accepted_b_at: string | null; closed_by: string | null; closed_at: string | null; created_at: string; updated_at: string };
type ShapedSwap = { id: string; group_id: string; status: string; item_a: { id: string; title: string | null; holder_id: string; holder_name: string | null }; item_b: { id: string; title: string | null; holder_id: string; holder_name: string | null }; proposed_by: string | null; proposed_by_name: string | null; accepted_a_at: string | null; accepted_b_at: string | null; closed_by: string | null; closed_by_name: string | null; closed_at: string | null; created_at: string; updated_at: string };
async function enrichSwaps(db: ReturnType<typeof createClient>, rows: SwapRow[]): Promise<ShapedSwap[]> {
  const userIds = [...new Set(rows.flatMap((r) => [r.holder_a_id, r.holder_b_id, r.proposed_by, r.closed_by]).filter((x): x is string => typeof x === "string"))];
  const itemIds = [...new Set(rows.flatMap((r) => [r.item_a_id, r.item_b_id]))];
  const names = await fetchNames(db, userIds);
  const titles = new Map<string, string>();
  if (itemIds.length > 0) {
    const { data: items } = await db.from("task_items").select("id,title").in("id", itemIds);
    for (const it of (items ?? []) as { id: string; title: string }[]) titles.set(it.id, it.title);
  }
  return rows.map((r) => ({
    id: r.id, group_id: r.group_id, status: r.status,
    item_a: { id: r.item_a_id, title: titles.get(r.item_a_id) ?? null, holder_id: r.holder_a_id, holder_name: names.get(r.holder_a_id) ?? null },
    item_b: { id: r.item_b_id, title: titles.get(r.item_b_id) ?? null, holder_id: r.holder_b_id, holder_name: names.get(r.holder_b_id) ?? null },
    proposed_by: r.proposed_by, proposed_by_name: r.proposed_by ? (names.get(r.proposed_by) ?? null) : null,
    accepted_a_at: r.accepted_a_at, accepted_b_at: r.accepted_b_at,
    closed_by: r.closed_by, closed_by_name: r.closed_by ? (names.get(r.closed_by) ?? null) : null,
    closed_at: r.closed_at, created_at: r.created_at, updated_at: r.updated_at,
  }));
}
// Try the atomic apply for a swap both sides accepted:
// apply_swap() re-validates both items and swaps the
// assignees in one transaction. On success the swap is
// applied (audited swap_applied) and the fresh row is
// returned. If the RPC says the swap is no longer proposed,
// another accept won the race — re-read: applied means the
// caller's swap did apply, just not through this call.
// Any other failure leaves the swap proposed with both
// accepts recorded (409 swap_apply_failed), so either
// holder can retry by accepting again.
async function tryApplySwap(db: ReturnType<typeof createClient>, tok: TokenRow, swap: SwapRow): Promise<Response> {
  const { data, error } = await db.rpc("apply_swap", { p_swap_id: swap.id });
  const res = ((data ?? {}) as { ok?: boolean; error?: string; side?: string });
  if (!error && res.ok === true) {
    await db.from("audit_log").insert({ group_id: swap.group_id, actor_id: tok.user_id, action: "swap_applied", target_id: swap.id, details: { swap_id: swap.id, item_a_id: swap.item_a_id, item_b_id: swap.item_b_id } });
    const { data: fresh } = await db.from("swaps").select("*").eq("id", swap.id).maybeSingle();
    const [shaped] = await enrichSwaps(db, [(fresh as SwapRow) ?? swap]);
    return json({ swap: shaped, applied: true });
  }
  if (!error && res.error === "swap_not_proposed") {
    const { data: fresh } = await db.from("swaps").select("*").eq("id", swap.id).maybeSingle();
    if (fresh && (fresh as SwapRow).status === "applied") {
      const [shaped] = await enrichSwaps(db, [fresh as SwapRow]);
      return json({ swap: shaped, applied: true });
    }
  }
  const [shaped] = await enrichSwaps(db, [swap]);
  return json({ error: "swap_apply_failed", detail: "the duties changed since the swap was proposed — the swap stays pending with both accepts recorded", swap: shaped, applied: false }, 409);
}
// Handovers with a named backup (V3): one row per handover,
// moving one duty (a task item) to its recorded backup. The
// holder and backup ids are snapshotted at propose time; the
// apply re-validates them against the live item (see
// apply_handover, migration 040).
type HandoverRow = { id: string; group_id: string; item_id: string; holder_id: string; backup_id: string; proposed_by: string | null; status: string; accepted_at: string | null; closed_by: string | null; closed_at: string | null; created_at: string; updated_at: string };
type ShapedHandover = { id: string; group_id: string; status: string; item: { id: string; title: string | null; holder_id: string; holder_name: string | null; backup_id: string; backup_name: string | null }; proposed_by: string | null; proposed_by_name: string | null; accepted_at: string | null; closed_by: string | null; closed_by_name: string | null; closed_at: string | null; created_at: string; updated_at: string };
async function enrichHandovers(db: ReturnType<typeof createClient>, rows: HandoverRow[]): Promise<ShapedHandover[]> {
  const userIds = [...new Set(rows.flatMap((r) => [r.holder_id, r.backup_id, r.proposed_by, r.closed_by]).filter((x): x is string => typeof x === "string"))];
  const itemIds = [...new Set(rows.map((r) => r.item_id))];
  const names = await fetchNames(db, userIds);
  const titles = new Map<string, string>();
  if (itemIds.length > 0) {
    const { data: items } = await db.from("task_items").select("id,title").in("id", itemIds);
    for (const it of (items ?? []) as { id: string; title: string }[]) titles.set(it.id, it.title);
  }
  return rows.map((r) => ({
    id: r.id, group_id: r.group_id, status: r.status,
    item: { id: r.item_id, title: titles.get(r.item_id) ?? null, holder_id: r.holder_id, holder_name: names.get(r.holder_id) ?? null, backup_id: r.backup_id, backup_name: names.get(r.backup_id) ?? null },
    proposed_by: r.proposed_by, proposed_by_name: r.proposed_by ? (names.get(r.proposed_by) ?? null) : null,
    accepted_at: r.accepted_at,
    closed_by: r.closed_by, closed_by_name: r.closed_by ? (names.get(r.closed_by) ?? null) : null,
    closed_at: r.closed_at, created_at: r.created_at, updated_at: r.updated_at,
  }));
}
// Try the atomic apply for a handover the backup accepted:
// apply_handover() re-validates the item and moves the duty
// to the backup in one transaction (the old holder becomes
// the backup when still an active writer, else the backup is
// cleared). On success the handover is transferred (audited
// handover_transferred) and the fresh row is returned. If the
// RPC says the handover is no longer proposed, another accept
// won the race — re-read: transferred means the caller's
// handover did apply, just not through this call. Any other
// failure leaves the handover proposed with the accept
// recorded (409 handover_apply_failed), so the backup can
// retry by accepting again.
async function tryApplyHandover(db: ReturnType<typeof createClient>, tok: TokenRow, ho: HandoverRow): Promise<Response> {
  const { data, error } = await db.rpc("apply_handover", { p_handover_id: ho.id });
  const res = ((data ?? {}) as { ok?: boolean; error?: string });
  if (!error && res.ok === true) {
    await db.from("audit_log").insert({ group_id: ho.group_id, actor_id: tok.user_id, action: "handover_transferred", target_id: ho.id, details: { handover_id: ho.id, item_id: ho.item_id, holder_id: ho.holder_id, backup_id: ho.backup_id } });
    const { data: fresh } = await db.from("handovers").select("*").eq("id", ho.id).maybeSingle();
    const [shaped] = await enrichHandovers(db, [(fresh as HandoverRow) ?? ho]);
    return json({ handover: shaped, applied: true });
  }
  if (!error && res.error === "handover_not_proposed") {
    const { data: fresh } = await db.from("handovers").select("*").eq("id", ho.id).maybeSingle();
    if (fresh && (fresh as HandoverRow).status === "transferred") {
      const [shaped] = await enrichHandovers(db, [fresh as HandoverRow]);
      return json({ handover: shaped, applied: true });
    }
  }
  const [shaped] = await enrichHandovers(db, [ho]);
  return json({ error: "handover_apply_failed", detail: "the duty changed since the handover was proposed — the handover stays pending with the accept recorded", handover: shaped, applied: false }, 409);
}
// The uncovered-duty alert (V3): one entry per live,
// uncompleted duty in a live list whose cover is missing —
// no holder, a holder who left, a backup who cannot accept,
// or a declined handover whose backup is still the duty's
// backup. Priority order per item: no_holder, holder_left,
// backup_unavailable, backup_declined. Computed at read time
// (no table); list-handovers returns it, and the Muse reads
// it on wake (protocol §4ag).
type UncoveredDuty = { item_id: string; list_id: string; list_title: string | null; title: string; reason: string; holder_id: string | null; holder_name: string | null; backup_id: string | null; backup_name: string | null };
async function computeUncovered(db: ReturnType<typeof createClient>, groupId: string): Promise<UncoveredDuty[]> {
  const { data: lists } = await db.from("task_lists").select("id,title").eq("group_id", groupId).is("archived_at", null);
  const listRows = ((lists ?? []) as { id: string; title: string }[]);
  if (listRows.length === 0) return [];
  const listTitles = new Map(listRows.map((l) => [l.id, l.title]));
  const { data: items } = await db.from("task_items").select("id,list_id,title,assignee_id,backup_id,completed_at").in("list_id", listRows.map((l) => l.id)).is("deleted_at", null).is("completed_at", null).order("created_at", { ascending: true });
  const itemRows = ((items ?? []) as { id: string; list_id: string; title: string; assignee_id: string | null; backup_id: string | null; completed_at: string | null }[]);
  if (itemRows.length === 0) return [];
  const { data: members } = await db.from("group_members").select("user_id,role").eq("group_id", groupId).eq("status", "active");
  const memberRows = ((members ?? []) as { user_id: string; role: string }[]);
  const activeRoles = new Map(memberRows.map((r) => [r.user_id, r.role]));
  const { data: allHo } = await db.from("handovers").select("item_id,backup_id,status").eq("group_id", groupId).order("created_at", { ascending: false });
  const latestHo = new Map<string, { backup_id: string; status: string }>();
  for (const h of (allHo ?? []) as { item_id: string; backup_id: string; status: string }[]) if (!latestHo.has(h.item_id)) latestHo.set(h.item_id, { backup_id: h.backup_id, status: h.status });
  const userIds = [...new Set(itemRows.flatMap((r) => [r.assignee_id, r.backup_id]).filter((x): x is string => typeof x === "string"))];
  const names = await fetchNames(db, userIds);
  const out: UncoveredDuty[] = [];
  for (const it of itemRows) {
    let reason: string | null = null;
    if (!it.assignee_id) reason = "no_holder";
    else if (!activeRoles.has(it.assignee_id)) reason = "holder_left";
    else if (it.backup_id !== null && (!activeRoles.has(it.backup_id) || !WRITER_ROLES.has(activeRoles.get(it.backup_id)!))) reason = "backup_unavailable";
    else if (it.backup_id !== null) {
      const latest = latestHo.get(it.id);
      if (latest && latest.status === "declined" && latest.backup_id === it.backup_id) reason = "backup_declined";
    }
    if (reason === null) continue;
    out.push({ item_id: it.id, list_id: it.list_id, list_title: listTitles.get(it.list_id) ?? null, title: it.title, reason, holder_id: it.assignee_id, holder_name: it.assignee_id ? (names.get(it.assignee_id) ?? null) : null, backup_id: it.backup_id, backup_name: it.backup_id ? (names.get(it.backup_id) ?? null) : null });
  }
  return out;
}
// Firm goings, batched: one rsvps read for a set of proposals,
// mapped proposal_id -> the user ids firmly going. A going with
// an unresolved condition is conditional, not going (the
// rsvpRollup rule, repeated here so the household evaluation
// never counts a "maybe if" as away from home).
async function firmGoingsByProposal(db: ReturnType<typeof createClient>, proposalIds: string[]): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (proposalIds.length === 0) return out;
  const { data: rows } = await db.from("rsvps").select("post_id,user_id,status,condition,condition_resolved").in("post_id", proposalIds);
  for (const r of (rows ?? []) as { post_id: string; user_id: string; status: string; condition: string | null; condition_resolved: boolean }[]) {
    if (r.status !== "going") continue;
    if ((r.condition ?? null) !== null && (r.condition ?? "") !== "" && r.condition_resolved !== true) continue;
    if (!out.has(r.post_id)) out.set(r.post_id, new Set());
    out.get(r.post_id)!.add(r.user_id);
  }
  return out;
}
// Evaluate every live household rule against one proposal.
// "Away" is a firm going RSVP to a confirmed proposal in the
// window, or to the proposal under check itself — a conditional
// yes never counts until sorted, and the server never infers
// location or car use: "use the car" is only the proposal's
// author declaring data.household_resource_id. Windows overlap
// when each starts before the other ends. stay_home violates
// when fewer than min_at_home members are at home; exclusive
// violates when a confirmed proposal in the window already
// declared the same resource. The detail is counts only for
// stay_home ("0 of 2 at home (needs 1)") and the other plan's
// title for exclusive — never names of who is away.
function evaluateHouseholdLimits(
  rules: HouseholdLimitRow[],
  firmGoings: Map<string, Set<string>>,
  confirmed: { id: string; title: string | null; data: Record<string, unknown> | null }[],
  proposal: { id: string; data: Record<string, unknown> | null },
): HouseholdEval[] {
  const d = (proposal.data ?? {}) as { starts_at?: string; ends_at?: string; household_resource_id?: string };
  if (!d.starts_at || !d.ends_at) return rules.map((r) => ({ id: r.id, name: r.name, kind: r.kind, status: "fits" as const, detail: "no window to check" }));
  const s = Date.parse(d.starts_at), e = Date.parse(d.ends_at);
  const overlaps = (o: { starts_at?: string; ends_at?: string }) => {
    if (!o.starts_at || !o.ends_at) return false;
    const os = Date.parse(o.starts_at), oe = Date.parse(o.ends_at);
    return os < e && s < oe;
  };
  const out: HouseholdEval[] = [];
  for (const rule of rules) {
    if (rule.kind === "stay_home") {
      const away = new Set<string>();
      for (const c of confirmed) {
        if (overlaps((c.data ?? {}) as { starts_at?: string; ends_at?: string })) {
          for (const u of firmGoings.get(c.id) ?? []) away.add(u);
        }
      }
      for (const u of firmGoings.get(proposal.id) ?? []) away.add(u);
      const atHome = (rule.member_ids ?? []).filter((m) => !away.has(m)).length;
      const need = rule.min_at_home ?? 1;
      out.push({ id: rule.id, name: rule.name, kind: rule.kind, status: atHome < need ? "violated" : "fits", detail: `${atHome} of ${rule.member_ids.length} at home (needs ${need})` });
    } else {
      let bookedBy: string | null = null;
      for (const c of confirmed) {
        const cd = (c.data ?? {}) as { starts_at?: string; ends_at?: string; household_resource_id?: string };
        if (cd.household_resource_id === rule.id && overlaps(cd)) { bookedBy = c.title ?? "(untitled)"; break; }
      }
      out.push({ id: rule.id, name: rule.name, kind: rule.kind, status: bookedBy ? "violated" : "fits", detail: bookedBy ? `already booked by "${bookedBy}"` : "free in this window" });
    }
  }
  return out;
}
// A declared shared resource must be a live exclusive limit in
// the group, and the author must be one of its members — else
// 400 invalid_resource. Validation is data integrity, so it is
// NOT flag-gated at write time (enforcement is gated); a plan
// that declares the car while the flag is off still stores a
// valid declaration.
async function validateResourceId(db: ReturnType<typeof createClient>, groupId: string, authorId: string, resourceId: unknown): Promise<boolean> {
  if (typeof resourceId !== "string" || !UUID_RE.test(resourceId)) return false;
  const { data } = await db.from("household_limits").select("id,kind,member_ids").eq("id", resourceId).eq("group_id", groupId).eq("kind", "exclusive").is("deleted_at", null).maybeSingle();
  if (!data) return false;
  return ((data as { member_ids: string[] }).member_ids ?? []).includes(authorId);
}
// Permission per request (V2): the plan facts for one proposal.
// Cost is data.budget when it parses (parseBudgetLimit — a number
// or numeric string, at most 2 decimals, 0 or more); anything else
// (missing, malformed, negative) means no cost is recorded. Overnight
// is data.overnight === true — declared by the proposer, never
// inferred from the window (see §30).
function planFacts(post: { data: Record<string, unknown> | null }): { cost: number | null; overnight: boolean } {
  const d = post.data ?? {};
  const raw = d.budget;
  const cost = raw === undefined || raw === null ? null : parseBudgetLimit(raw);
  return { cost, overnight: d.overnight === true };
}
// Permission per request (V2): evaluate one plan against one
// caller's permissions row (null row = defaults, ask-first).
// Spend: skipped when no cost is recorded; fits when the cost is 0
// (a free plan) or spending is allowed and within the cap; exceeded
// when spending is not allowed at all or the cost is over the cap.
// Overnight: skipped when the plan is not overnight; fits when
// overnight is allowed; exceeded when it is not.
function evaluatePlanPermissions(
  facts: { cost: number | null; overnight: boolean },
  row: PlanPermissionsRow | null,
): { spend: { status: string; reason: string }; overnight: { status: string; reason: string }; hits: string[] } {
  const allowSpend = row?.allow_spend === true;
  const cap = row?.spend_cap ?? null;
  const allowOvernight = row?.allow_overnight === true;
  const spend = facts.cost === null
    ? { status: "skipped", reason: "no cost recorded on this proposal" }
    : facts.cost === 0
    ? { status: "fits", reason: "free plan — no spending" }
    : !allowSpend
    ? { status: "exceeded", reason: "spending needs your say-so first" }
    : cap !== null && toCents(facts.cost) > toCents(Number(cap))
    ? { status: "exceeded", reason: "cost is over the spend cap" }
    : { status: "fits", reason: "cost is within what your Muse may spend" };
  const overnight = !facts.overnight
    ? { status: "skipped", reason: "not an overnight trip" }
    : allowOvernight
    ? { status: "fits", reason: "overnight trips are allowed" }
    : { status: "exceeded", reason: "overnight trips need your say-so first" };
  const hits: string[] = [];
  if (spend.status === "exceeded") hits.push("spend");
  if (overnight.status === "exceeded") hits.push("overnight");
  return { spend, overnight, hits };
}
// Private limits (V2): shape one limits row for the wire — the
// caller's OWN row only. Every caller of this shape has already
// selected by user_id = tok.user_id, so no other member's row can
// reach it. budget_max comes back from PostgREST as a JSON number.
function shapeLimits(row: PrivateLimitsRow) {
  return {
    group_id: row.group_id, user_id: row.user_id,
    budget_max: row.budget_max, budget_currency: row.budget_currency,
    max_travel_minutes: row.max_travel_minutes,
    food_needs: row.food_needs, access_needs: row.access_needs,
    energy_level: row.energy_level, updated_at: row.updated_at,
  };
}
// Private limits (V2): a budget (or a cost to check) is a raw
// validated string or a finite number, at most 2 decimals, 0 or
// more, at most MAX_EXPENSE_AMOUNT — the expenses money rule, but
// 0 is allowed here (a 0 budget means "free only", a 0 cost means
// a free plan). Anything else is null — the caller answers its own
// 400, never silently rounds or clamps.
function parseBudgetLimit(v: unknown): number | null {
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v < 0 || v > MAX_EXPENSE_AMOUNT) return null;
    if (!/^\d+(\.\d{1,2})?$/.test(String(v))) return null;
    return v;
  }
  if (typeof v === "string") {
    const t = v.trim();
    if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
    const n = Number(t);
    if (!Number.isFinite(n) || n < 0 || n > MAX_EXPENSE_AMOUNT) return null;
    return n;
  }
  return null;
}
// Private limits (V2): a 3-letter currency code, uppercased. The
// caller answers 400 invalid_budget_currency / invalid_currency,
// never silently fixes a 2-letter code.
function parseCurrencyCode(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(t)) return null;
  return t;
}
// Private limits (V2): travel minutes, an integer 0-1440. A string
// is not an integer — the caller answers 400
// invalid_travel_minutes, never coerces.
function parseTravelMinutes(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 1440) return null;
  return v;
}
// Private limits (V2): energy rank, low < medium < high. An
// unknown level is -1 (never a rank — the caller validates first).
function energyRank(level: string | null): number {
  if (level === "low") return 1;
  if (level === "medium") return 2;
  if (level === "high") return 3;
  return -1;
}
// --- Memories/albums (V2, 7 Nov 2026 — board-proxy v38, protocol
// 1.17.0). Row shapes for the migration 023 tables, plus the wire
// shapes and the sorters. event_date / taken_on are date-only
// YYYY-MM-DD stored in `date` columns — no datetimes, no timezone
// teeth (same parseTripDate round-trip validator as Trip
// itineraries). photo_url is an http(s) URL reference, at most 2000
// chars, validated by isValidPhotoUrl (no binary upload in v1).
type MemoryAlbumRow = { id: string; group_id: string; created_by: string; title: string; note: string | null; event_date: string | null; created_at: string; updated_at: string; archived_at: string | null };
type MemoryPhotoRow = { id: string; album_id: string; created_by: string; title: string; caption: string | null; photo_url: string; taken_on: string | null; visibility: string; allow_download: boolean; created_at: string; updated_at: string; deleted_at: string | null };
// Memories/albums (V2): a photo URL is valid only when it parses as
// an http(s) URL and is at most 2000 chars. A scheme-less string,
// an ftp: URL, or a longer one is 400 invalid_photo_url — never
// silently fixed (the URL is the photo; there is nothing to fall
// back to).
function isValidPhotoUrl(v: unknown): v is string {
  if (typeof v !== "string") return false;
  if (v.length === 0 || v.length > 2000) return false;
  try {
    const u = new URL(v);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}
// Memories/albums (V2): a private photo is visible only to its
// uploader + the group Owner/Admin. Everyone else never sees it —
// in list-albums it is filtered out; on a direct edit/remove the
// caller gets 404 photo_not_found, so the photo's existence does
// not leak. `role` is the caller's role in the group.
function isPhotoVisibleTo(photo: MemoryPhotoRow, viewerId: string, role: string): boolean {
  if (photo.visibility !== "private") return true;
  if (photo.created_by === viewerId) return true;
  return role === "Owner" || role === "Admin";
}
// Memories/albums (V2): order photos inside an album for the wire —
// taken_on asc, no date last, created_at asc as the tiebreak. The
// server orders, so the PWA and a Muse always see the same order.
function sortMemoryPhotos(photos: MemoryPhotoRow[]): MemoryPhotoRow[] {
  return [...photos].sort((a, b) => {
    if (a.taken_on === null && b.taken_on !== null) return 1;
    if (a.taken_on !== null && b.taken_on === null) return -1;
    if (a.taken_on !== null && b.taken_on !== null && a.taken_on !== b.taken_on) return a.taken_on < b.taken_on ? -1 : 1;
    return a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0;
  });
}
// Memories/albums (V2): shape one photo for the wire — creator
// display name (a photo's creator is group-visible, like voter
// names on lists), taken date, visibility + download control. A
// null caption / taken_on stays null on the wire.
function shapeMemoryPhoto(photo: MemoryPhotoRow, names: Map<string, string>) {
  return {
    id: photo.id, album_id: photo.album_id, title: photo.title, caption: photo.caption,
    photo_url: photo.photo_url, taken_on: photo.taken_on, visibility: photo.visibility,
    allow_download: photo.allow_download,
    created_by: photo.created_by, created_by_name: names.get(photo.created_by) || photo.created_by,
    created_at: photo.created_at, updated_at: photo.updated_at,
  };
}
// Memories/albums (V2): shape one album for the wire — fields +
// its visible photos embedded (already sorted by sortMemoryPhotos).
// `photos` defaults to [] (a fresh album has none yet).
function shapeMemoryAlbum(album: MemoryAlbumRow, names: Map<string, string>, photos: MemoryPhotoRow[] = []) {
  return {
    id: album.id, group_id: album.group_id, title: album.title, note: album.note,
    event_date: album.event_date,
    created_by: album.created_by, created_by_name: names.get(album.created_by) || album.created_by,
    created_at: album.created_at, updated_at: album.updated_at,
    photos: sortMemoryPhotos(photos).map((p) => shapeMemoryPhoto(p, names)),
  };
}
// --- Shared expenses (V2, 7 Nov 2026 — board-proxy v34, protocol
// 1.13.0). Money helpers + split validation/computation. Money is
// numeric(12,2) + currency text, never float (design.md): amounts
// are validated to at most 2 decimal places and split math is done
// in integer cents, so shares always sum exactly to the total.
type ExpenseRow = { id: string; group_id: string; created_by: string; title: string; note: string | null; payer_id: string; amount: number | string; currency: string; split: unknown; settled: boolean; settled_at: string | null; settled_by: string | null; created_at: string; updated_at: string; deleted_at: string | null; pre_tax_subtotal: number | string | null; service_charge_rate: number | string | null; service_charge_amount: number | string | null; gst_rate: number | string | null; gst_amount: number | string | null };
type SplitDef =
  | { type: "equal"; participants: string[] }
  | { type: "custom"; shares: { user_id: string; amount: number }[] }
  | { type: "by_item"; items: { label: string; amount: number; participants: string[] }[] };
const MAX_EXPENSE_AMOUNT = 9999999999.99;
// parseMoney: a positive amount with at most 2 decimal places, as a
// JSON number or a numeric string. Anything else (zero, negative,
// 3+ decimals, non-numeric, over the numeric(12,2) max) is null —
// the caller answers 400 invalid_amount, never silently rounds.
function parseMoney(v: unknown): number | null {
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v <= 0 || v > MAX_EXPENSE_AMOUNT) return null;
    if (!/^\d+(\.\d{1,2})?$/.test(String(v))) return null;
    return v;
  }
  if (typeof v === "string") {
    const t = v.trim();
    if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
    const n = Number(t);
    if (!Number.isFinite(n) || n <= 0 || n > MAX_EXPENSE_AMOUNT) return null;
    return n;
  }
  return null;
}
// toCents: a validated ≤2dp amount as integer cents. Math.round
// absorbs the float wobble (a 2dp value times 100 is within half a
// cent of the true integer).
function toCents(n: number): number { return Math.round(n * 100); }
// splitUserIds: every user id a split mentions, in first-appearance
// order — used to fetch display names for the wire.
function splitUserIds(split: SplitDef): string[] {
  if (split.type === "equal") return [...split.participants];
  if (split.type === "custom") return split.shares.map((s) => s.user_id);
  const ids: string[] = [];
  for (const it of split.items) for (const p of it.participants) if (!ids.includes(p)) ids.push(p);
  return ids;
}
// validateSplit: checks a split definition against the group (every
// participant / share user must be an active member) and the total
// amount in cents. Returns the normalised split, or an error code —
// "invalid_split" for shape/membership problems, "invalid_split_sum"
// when custom shares or by-item amounts do not add up to the total.
// The remainder rule for equal splits lives in computeSharesCents.
async function validateSplit(db: ReturnType<typeof createClient>, groupId: string, raw: unknown, totalCents: number): Promise<{ split: SplitDef } | { error: string }> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { error: "invalid_split" };
  const type = (raw as { type?: unknown }).type;
  if (type === "equal") {
    const parts = (raw as { participants?: unknown }).participants;
    if (!Array.isArray(parts) || parts.length < 1 || parts.length > 50) return { error: "invalid_split" };
    const seen = new Set<string>();
    for (const p of parts) {
      if (typeof p !== "string" || !UUID_RE.test(p) || seen.has(p)) return { error: "invalid_split" };
      seen.add(p);
      if (!(await isActiveMember(db, groupId, p))) return { error: "invalid_split" };
    }
    return { split: { type: "equal", participants: [...parts] } };
  }
  if (type === "custom") {
    const shares = (raw as { shares?: unknown }).shares;
    if (!Array.isArray(shares) || shares.length < 1 || shares.length > 50) return { error: "invalid_split" };
    const seen = new Set<string>();
    let sum = 0;
    const out: { user_id: string; amount: number }[] = [];
    for (const s of shares) {
      if (typeof s !== "object" || s === null || Array.isArray(s)) return { error: "invalid_split" };
      const uid = (s as { user_id?: unknown }).user_id;
      const amt = parseMoney((s as { amount?: unknown }).amount);
      if (typeof uid !== "string" || !UUID_RE.test(uid) || seen.has(uid) || amt === null) return { error: "invalid_split" };
      seen.add(uid);
      if (!(await isActiveMember(db, groupId, uid))) return { error: "invalid_split" };
      out.push({ user_id: uid, amount: amt });
      sum += toCents(amt);
    }
    if (sum !== totalCents) return { error: "invalid_split_sum" };
    return { split: { type: "custom", shares: out } };
  }
  if (type === "by_item") {
    const items = (raw as { items?: unknown }).items;
    if (!Array.isArray(items) || items.length < 1 || items.length > 50) return { error: "invalid_split" };
    let sum = 0;
    const out: { label: string; amount: number; participants: string[] }[] = [];
    for (const it of items) {
      if (typeof it !== "object" || it === null || Array.isArray(it)) return { error: "invalid_split" };
      const label = typeof (it as { label?: unknown }).label === "string" ? ((it as { label: string }).label.trim()) : "";
      const amt = parseMoney((it as { amount?: unknown }).amount);
      const parts = (it as { participants?: unknown }).participants;
      if (!label || label.length > 200 || amt === null) return { error: "invalid_split" };
      if (!Array.isArray(parts) || parts.length < 1 || parts.length > 50) return { error: "invalid_split" };
      const seen = new Set<string>();
      for (const p of parts) {
        if (typeof p !== "string" || !UUID_RE.test(p) || seen.has(p)) return { error: "invalid_split" };
        seen.add(p);
        if (!(await isActiveMember(db, groupId, p))) return { error: "invalid_split" };
      }
      out.push({ label, amount: amt, participants: [...parts] });
      sum += toCents(amt);
    }
    if (sum !== totalCents) return { error: "invalid_split_sum" };
    return { split: { type: "by_item", items: out } };
  }
  return { error: "invalid_split" };
}
// computeSharesCents: the server-side share math — equal splits
// divide the cents evenly and give the leftover cents, one each, to
// the first participants in the order given; custom shares are taken
// as given (already validated to sum exactly); by-item splits each
// item equally among its participants and accumulates per person.
// Returns [{user_id, amount_cents}] in first-appearance order, so
// shares always sum exactly to the total.
function computeSharesCents(split: SplitDef, totalCents: number): { user_id: string; amount_cents: number }[] {
  const acc = new Map<string, number>();
  const add = (uid: string, cents: number) => acc.set(uid, (acc.get(uid) ?? 0) + cents);
  const splitEvenly = (cents: number, participants: string[]) => {
    const base = Math.floor(cents / participants.length);
    const rem = cents - base * participants.length;
    participants.forEach((p, i) => add(p, base + (i < rem ? 1 : 0)));
  };
  if (split.type === "equal") splitEvenly(totalCents, split.participants);
  else if (split.type === "custom") for (const s of split.shares) add(s.user_id, toCents(s.amount));
  else for (const it of split.items) splitEvenly(toCents(it.amount), it.participants);
  return [...acc.entries()].map(([user_id, amount_cents]) => ({ user_id, amount_cents }));
}
// --- Expenses GST + service charge (7 Nov 2026 — board-proxy v39,
// protocol 1.18.0). Singapore taxes on SGD expenses: an optional
// `tax` object — {subtotal, service_charge_rate?, gst_rate?} — makes
// the server compute the total from the pre-tax subtotal: service
// charge = round(subtotal × sc/100), GST = round((subtotal + SC) ×
// gst/100), each rounded once half-up in integer cents (BigInt exact),
// total = subtotal + SC + GST. Splits run on the computed total.
// parseTaxRate: a rate in 0-100 with at most 2 decimals, as a JSON
// number or a numeric string (raw validated string on the wire, like
// parseMoney). Anything else is null — the caller answers 400
// invalid_tax_rate, never silently rounds. Zero is a valid rate.
function parseTaxRate(v: unknown): number | null {
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v < 0 || v > 100) return null;
    if (!/^\d+(\.\d{1,2})?$/.test(String(v))) return null;
    return v;
  }
  if (typeof v === "string") {
    const t = v.trim();
    if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
    const n = Number(t);
    if (!Number.isFinite(n) || n < 0 || n > 100) return null;
    return n;
  }
  return null;
}
type TaxInput = { subtotal: number; service_charge_rate: number; gst_rate: number };
// computeTaxCents: the computed total for a tax input, in integer
// cents, with the two tax amounts. Each tax is rounded once, half-up:
// SC = round(subtotal × sc/100), GST = round((subtotal + SC) ×
// gst/100). BigInt exact — a rate with at most 2 decimals is an
// integer over 100, so (subtotal_cents × rate_x100) / 10000 rounds
// half-up as (x + 5000) / 10000 (non-negative, so truncation is the
// round). toCents absorbs the float wobble on the subtotal first.
function computeTaxCents(t: TaxInput): { total_cents: number; service_charge_cents: number; gst_cents: number } {
  const subCents = toCents(t.subtotal);
  const scX100 = Math.round(t.service_charge_rate * 100);
  const gstX100 = Math.round(t.gst_rate * 100);
  const scCents = Number((BigInt(subCents) * BigInt(scX100) + 5000n) / 10000n);
  const gstBase = BigInt(subCents + scCents);
  const gstCents = Number((gstBase * BigInt(gstX100) + 5000n) / 10000n);
  return { total_cents: subCents + scCents + gstCents, service_charge_cents: scCents, gst_cents: gstCents };
}
// parseTax: the raw `tax` body field into a TaxInput. `fallback` is
// the stored breakdown on an edit (null on create / when the expense
// is untaxed): each field the caller omits falls back to it — a
// subtotal with no stored value is 400 invalid_tax, a rate with no
// stored value defaults to 10 (service charge) / 9 (GST). On create
// the subtotal is always required. A malformed rate is 400
// invalid_tax_rate; a malformed or missing subtotal, or a tax that is
// not an object, is 400 invalid_tax. Never silently dropped.
function parseTax(v: unknown, fallback: { subtotal: number; service_charge_rate: number; gst_rate: number } | null): { ok: true; tax: TaxInput } | { ok: false; error: string } {
  if (v === null || typeof v !== "object" || Array.isArray(v)) return { ok: false, error: "invalid_tax" };
  const o = v as Record<string, unknown>;
  let subtotal: number;
  if (o.subtotal === undefined) {
    if (fallback) subtotal = fallback.subtotal;
    else return { ok: false, error: "invalid_tax" };
  } else {
    const parsed = parseMoney(o.subtotal);
    if (parsed === null) return { ok: false, error: "invalid_tax" };
    subtotal = parsed;
  }
  let scRate = fallback ? fallback.service_charge_rate : 10;
  if (o.service_charge_rate !== undefined) {
    const r = parseTaxRate(o.service_charge_rate);
    if (r === null) return { ok: false, error: "invalid_tax_rate" };
    scRate = r;
  }
  let gstRate = fallback ? fallback.gst_rate : 9;
  if (o.gst_rate !== undefined) {
    const r = parseTaxRate(o.gst_rate);
    if (r === null) return { ok: false, error: "invalid_tax_rate" };
    gstRate = r;
  }
  return { ok: true, tax: { subtotal, service_charge_rate: scRate, gst_rate: gstRate } };
}
// taxWire: one expense's stored tax breakdown for the wire, or null
// when the expense is untaxed. Amounts are numbers with 2 decimals.
function taxWire(exp: ExpenseRow): { subtotal: number; service_charge_rate: number; service_charge_amount: number; gst_rate: number; gst_amount: number } | null {
  if (exp.pre_tax_subtotal === null || exp.pre_tax_subtotal === undefined) return null;
  return {
    subtotal: Number(exp.pre_tax_subtotal),
    service_charge_rate: Number(exp.service_charge_rate),
    service_charge_amount: Number(exp.service_charge_amount),
    gst_rate: Number(exp.gst_rate),
    gst_amount: Number(exp.gst_amount),
  };
}
// shapeExpense: one expense for the wire — payer display name, the
// split as stored, the server-computed shares with display names,
// and the settled state + who settled it. Amounts are numbers with
// 2 decimals (cents / 100).
function shapeExpense(exp: ExpenseRow, names: Map<string, string>) {
  const totalCents = toCents(Number(exp.amount));
  const split = exp.split as SplitDef;
  const shares = computeSharesCents(split, totalCents).map((s) => ({
    user_id: s.user_id, display_name: names.get(s.user_id) || s.user_id, amount: s.amount_cents / 100,
  }));
  return {
    id: exp.id, group_id: exp.group_id, title: exp.title, note: exp.note,
    created_by: exp.created_by, created_by_name: names.get(exp.created_by) || exp.created_by,
    created_at: exp.created_at, updated_at: exp.updated_at,
    payer_id: exp.payer_id, payer_name: names.get(exp.payer_id) || exp.payer_id,
    amount: totalCents / 100, currency: exp.currency, split: exp.split, shares,
    tax: taxWire(exp),
    settled: exp.settled, settled_at: exp.settled_at,
    settled_by: exp.settled_by, settled_by_name: exp.settled_by ? (names.get(exp.settled_by) || exp.settled_by) : null,
  };
}
// --- Expenses settle-up (7 Nov 2026 — board-proxy v37, protocol
// 1.16.0). The who-pays-whom plan is a read-only derivation over the
// per-currency net balances (paid minus owed, integer cents, unsettled
// expenses only) that list-expenses already computes. Greedy
// largest-debtor-pays-largest-creditor: deterministic (ties by
// user_id), at most debtors+creditors−1 payments, and exact — the
// payments clear every balance to zero. A subset-sum refinement could
// beat greedy in rare exact-cancellation webs; deliberately not v1.
type SettleUpPayment = { from_user_id: string; to_user_id: string; amount_cents: number };
function computeSettleUpPayments(nets: Map<string, number>): SettleUpPayment[] {
  const debtors = [...nets.entries()].filter(([, n]) => n < 0).map(([id, n]) => ({ id, remaining: -n })).sort((a, b) => b.remaining - a.remaining || (a.id < b.id ? -1 : 1));
  const creditors = [...nets.entries()].filter(([, n]) => n > 0).map(([id, n]) => ({ id, remaining: n })).sort((a, b) => b.remaining - a.remaining || (a.id < b.id ? -1 : 1));
  const payments: SettleUpPayment[] = [];
  let di = 0, ci = 0;
  while (di < debtors.length && ci < creditors.length) {
    const d = debtors[di], c = creditors[ci];
    const pay = Math.min(d.remaining, c.remaining);
    payments.push({ from_user_id: d.id, to_user_id: c.id, amount_cents: pay });
    d.remaining -= pay; c.remaining -= pay;
    if (d.remaining === 0) di++;
    if (c.remaining === 0) ci++;
  }
  return payments;
}
// parseRate: a positive exchange rate with at most 8 decimal places,
// as a JSON number or a numeric string (raw validated string on the
// wire, like parseMoney — a rate is a decimal too). Anything else is
// null — the caller answers 400 invalid_rate, never silently rounds.
function parseRate(v: unknown): number | null {
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v <= 0) return null;
    if (!/^\d+(\.\d{1,8})?$/.test(String(v))) return null;
    return v;
  }
  if (typeof v === "string") {
    const t = v.trim();
    if (!/^\d+(\.\d{1,8})?$/.test(t)) return null;
    const n = Number(t);
    if (!Number.isFinite(n) || n <= 0) return null;
    return n;
  }
  return null;
}
// formatRate: a stored numeric(18,8) rate as a display string — up to
// 8 decimals, trailing zeros trimmed ("0.78", not "0.78000000").
function formatRate(n: number): string {
  return Number(n).toFixed(8).replace(/\.?0+$/, "");
}
// rateToScaled: a parsed rate as an exact integer numerator over 1e8,
// so converted nets can accumulate in BigInt without float error.
// A rate has at most 8 decimals, so this is exact.
function rateToScaled(rate: number): bigint {
  const s = formatRate(rate);
  const [ip, fp = ""] = s.split(".");
  return BigInt(ip + fp.padEnd(8, "0"));
}
type ExchangeRateRow = { id: string; group_id: string; rate_date: string; from_currency: string; to_currency: string; rate: number | string; created_by: string; created_at: string; updated_at: string };
// rateFor: the rate converting 1 unit of `from` into `to` on `date`,
// from the group's logged rates. Exact direction first; else the
// inverse of the logged reverse-direction rate (1/rate at 8dp — a
// deterministic derivation of a logged rate, not a guess). Null when
// nothing is logged for that (pair, day) either way — the caller must
// not guess, it reports the pair/day as missing.
function rateFor(rates: ExchangeRateRow[], from: string, to: string, date: string): { rate: number; inverted: boolean } | null {
  const exact = rates.find((r) => r.from_currency === from && r.to_currency === to && r.rate_date === date);
  if (exact) return { rate: Number(exact.rate), inverted: false };
  const rev = rates.find((r) => r.from_currency === to && r.to_currency === from && r.rate_date === date);
  if (rev) return { rate: Number((1 / Number(rev.rate)).toFixed(8)), inverted: true };
  return null;
}
// --- Recurring proposals (V2, 7 Nov 2026 — board-proxy v28, protocol
// 1.8.2). Pure helpers; no DB access. Occurrence starts are derived by
// stepping from anchor_start, in the anchor's UTC offset (wall-clock
// time preserved). There is no mutable cursor. A month with no such
// occurrence (fifth Friday in a four-Friday month; the 31st in
// February) simply has none. DST note: the offset is fixed from the
// anchor, so in a DST zone the wall-clock time may shift by the DST
// delta across a transition; Singapore has no DST, so this is exact
// for the users the platform has today.
type RecurrenceRow = {
  id: string; group_id: string; created_by: string; title: string; body: string | null; venue: string | null;
  cadence: string; weekday: number | null; nth: number | null; day_of_month: number | null;
  anchor_start: string; anchor_end: string; ends_at: string | null; skipped_dates: string[]; status: string;
  created_at: string; updated_at: string;
};
const RECURRENCE_LEAD_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const RECURRENCE_MAX_CREATE_PER_CALL = 4;
// The UTC offset in ms from an ISO string with an explicit offset
// (+08:00 / -05:00 / Z). Null when no offset is present — an anchor
// without one cannot be stepped in wall-clock time, so create
// refuses it (invalid_anchor).
function parseIsoOffsetMs(s: string): number | null {
  const m = s.match(/([+-])(\d{2}):(\d{2})$/);
  if (m) {
    const sign = m[1] === "+" ? 1 : -1;
    return sign * (Number(m[2]) * 60 + Number(m[3])) * 60 * 1000;
  }
  if (s.endsWith("Z")) return 0;
  return null;
}
function localDateOf(msUtc: number, offsetMs: number): string {
  return new Date(msUtc + offsetMs).toISOString().slice(0, 10);
}
function isValidDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  // Guard the NaN check before toISOString(): new Date("2027-13-01")
  // is Invalid, and toISOString() on it throws a RangeError, which
  // the top-level handler turns into a 500 instead of the intended
  // 400 (caught by the Recurring harness F3j, 7 Nov 2026).
  const d = new Date(s + "T00:00:00Z");
  if (isNaN(d.getTime())) return false;
  return d.toISOString().slice(0, 10) === s;
}
// Day-of-month (1-based) of the nth weekday in the given month, or
// null when the month has no such weekday. `month` is 0-based.
function nthWeekdayOfMonth(year: number, month: number, weekday: number, nth: number): number | null {
  const firstWeekday = new Date(Date.UTC(year, month, 1)).getUTCDay();
  const day = 1 + ((weekday - firstWeekday + 7) % 7) + (nth - 1) * 7;
  const daysInMonth = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return day > daysInMonth ? null : day;
}
// One step forward from a local instant (UTC ms + offset). Weekly is
// +7 days. Monthly steps move to the next month and re-derive the
// occurrence there, skipping months with no such occurrence (at most
// 24 months — a month always has 4 of each weekday, so nth <= 4 can
// never skip twice in a row; nth = 5 can skip at most a few months).
// Returns null only when the guard trips (never in practice).
function stepLocalMs(localMs: number, rec: RecurrenceRow): number | null {
  const d = new Date(localMs);
  if (rec.cadence === "weekly") return localMs + 7 * 24 * 60 * 60 * 1000;
  if (rec.cadence === "monthly_nth") {
    let y = d.getUTCFullYear(), m = d.getUTCMonth() + 1;
    for (let guard = 0; guard < 24; guard++) {
      if (m > 11) { m = 0; y++; }
      const day = nthWeekdayOfMonth(y, m, rec.weekday ?? 0, rec.nth ?? 1);
      if (day !== null) return Date.UTC(y, m, day, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());
      m++;
    }
    return null;
  }
  let y = d.getUTCFullYear(), m = d.getUTCMonth() + 1;
  for (let guard = 0; guard < 24; guard++) {
    if (m > 11) { m = 0; y++; }
    const daysInMonth = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    if ((rec.day_of_month ?? 0) <= daysInMonth) return Date.UTC(y, m, rec.day_of_month ?? 1, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());
    m++;
  }
  return null;
}
function anchorMatchesCadence(rec: RecurrenceRow, anchorStartUtc: number, offsetMs: number): boolean {
  const d = new Date(anchorStartUtc + offsetMs);
  if (rec.cadence === "weekly") return d.getUTCDay() === rec.weekday;
  if (rec.cadence === "monthly_nth") return nthWeekdayOfMonth(d.getUTCFullYear(), d.getUTCMonth(), rec.weekday ?? 0, rec.nth ?? 1) === d.getUTCDate();
  return d.getUTCDate() === rec.day_of_month;
}
// Occurrence starts strictly after fromMs and at most untilMs, in
// index order (0 = the anchor). Skipped dates are included with
// skipped: true so the caller can report them instead of silently
// dropping them. Stops at ends_at (the last occurrence is on that
// date, inclusive) and after 520 steps (~10 years of weekly
// occurrences — a hard stop, never loop forever).
function occurrenceStarts(rec: RecurrenceRow, fromMs: number, untilMs: number): { startMs: number; endMs: number; index: number; skipped: boolean }[] {
  const offset = parseIsoOffsetMs(rec.anchor_start) ?? 0;
  const anchorStartUtc = Date.parse(rec.anchor_start);
  const duration = Date.parse(rec.anchor_end) - anchorStartUtc;
  const skipped = new Set(rec.skipped_dates ?? []);
  const out: { startMs: number; endMs: number; index: number; skipped: boolean }[] = [];
  let local = anchorStartUtc + offset;
  for (let index = 0; index <= 520; index++) {
    const startUtc = local - offset;
    if (startUtc > untilMs) break;
    if (rec.ends_at && localDateOf(startUtc, offset) > rec.ends_at) break;
    if (startUtc > fromMs) {
      const date = localDateOf(startUtc, offset);
      out.push({ startMs: startUtc, endMs: startUtc + duration, index, skipped: skipped.has(date) });
    }
    const next = stepLocalMs(local, rec);
    if (next === null) break;
    local = next;
  }
  return out;
}
// The next occurrence start after nowMs (not skipped, on/before
// ends_at), or null when none remains. Used for list-recurrences and
// for the auto-end check in materialise.
function nextOccurrenceStart(rec: RecurrenceRow, nowMs: number): number | null {
  const offset = parseIsoOffsetMs(rec.anchor_start) ?? 0;
  const anchorStartUtc = Date.parse(rec.anchor_start);
  const skipped = new Set(rec.skipped_dates ?? []);
  let local = anchorStartUtc + offset;
  for (let index = 0; index <= 520; index++) {
    const startUtc = local - offset;
    if (rec.ends_at && localDateOf(startUtc, offset) > rec.ends_at) return null;
    if (startUtc > nowMs && !skipped.has(localDateOf(startUtc, offset))) return startUtc;
    const next = stepLocalMs(local, rec);
    if (next === null) return null;
    local = next;
  }
  return null;
}
// The next occurrence start after nowMs that is not skipped, on/before
// ends_at, AND has no live proposal yet — the date the PWA "Skip next"
// button targets. next_occurrence_at alone is the wrong target: once
// the Muse has materialised the next occurrence (which it does on every
// wake, up to 7 days ahead), skipping that date is always refused — a
// proposal already exists, and the user should reject that proposal
// instead. Null when none remains within the 520-step walk (e.g. an
// ended recurrence whose last occurrence was already created).
function nextUncreatedOccurrenceStart(rec: RecurrenceRow, nowMs: number, existingStarts: Set<string>): number | null {
  const offset = parseIsoOffsetMs(rec.anchor_start) ?? 0;
  const anchorStartUtc = Date.parse(rec.anchor_start);
  const skipped = new Set(rec.skipped_dates ?? []);
  let local = anchorStartUtc + offset;
  for (let index = 0; index <= 520; index++) {
    const startUtc = local - offset;
    if (rec.ends_at && localDateOf(startUtc, offset) > rec.ends_at) return null;
    if (startUtc > nowMs && !skipped.has(localDateOf(startUtc, offset)) && !existingStarts.has(new Date(startUtc).toISOString())) return startUtc;
    const next = stepLocalMs(local, rec);
    if (next === null) return null;
    local = next;
  }
  return null;
}
// G8 — auto-confirm rule-set validation (v1 format). Must agree with
// SQL public.valid_auto_confirm_rules: top level exactly
// {version: 1, rules: [...]}, max 10 rules, no extra keys anywhere.
// Returns null when valid, else a detail string naming the problem.
// Never silently drops or fixes a malformed rule.
const AUTO_CONFIRM_DAYS = new Set(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
const AUTO_CONFIRM_RULE_KEYS = new Set(["id", "days", "start_time", "end_time", "requires_free", "max_duration_minutes", "enabled"]);
function validateAutoConfirmRules(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "rules must be an object {version: 1, rules: [...]}";
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== 2 || !("version" in obj) || !("rules" in obj)) return "top level must have exactly version and rules";
  if (obj.version !== 1) return "version must be 1";
  if (!Array.isArray(obj.rules)) return "rules must be an array";
  if (obj.rules.length > 10) return "at most 10 rules";
  const ids = new Set<string>();
  for (let i = 0; i < obj.rules.length; i++) {
    const r = obj.rules[i] as Record<string, unknown>;
    const where = `rule ${i}`;
    if (typeof r !== "object" || r === null || Array.isArray(r)) return `${where}: must be an object`;
    for (const k of Object.keys(r)) if (!AUTO_CONFIRM_RULE_KEYS.has(k)) return `${where}: unknown key ${k}`;
    if (typeof r.id !== "string" || r.id.length < 1 || r.id.length > 40 || !/^[a-z0-9_-]+$/.test(r.id)) return `${where}: id must be 1-40 chars matching ^[a-z0-9_-]+$`;
    if (ids.has(r.id)) return `${where}: duplicate id ${r.id}`;
    ids.add(r.id);
    if ("days" in r) {
      if (!Array.isArray(r.days) || r.days.length < 1 || r.days.length > 7) return `${where}: days must be an array of 1-7 codes`;
      const seen = new Set<string>();
      for (const d of r.days) {
        if (typeof d !== "string" || !AUTO_CONFIRM_DAYS.has(d)) return `${where}: days must be lowercase 3-letter codes mon..sun`;
        if (seen.has(d)) return `${where}: duplicate day ${d}`;
        seen.add(d);
      }
    }
    let start: string | null = null;
    let end: string | null = null;
    if ("start_time" in r) {
      if (typeof r.start_time !== "string" || !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(r.start_time)) return `${where}: start_time must be HH:MM 24h`;
      start = r.start_time;
    }
    if ("end_time" in r) {
      if (typeof r.end_time !== "string" || !/^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(r.end_time)) return `${where}: end_time must be HH:MM 24h`;
      end = r.end_time;
    }
    if (start !== null && end !== null && !(start < end)) return `${where}: start_time must be before end_time`;
    if ("requires_free" in r && typeof r.requires_free !== "boolean") return `${where}: requires_free must be a boolean`;
    if ("max_duration_minutes" in r) {
      if (typeof r.max_duration_minutes !== "number" || !Number.isInteger(r.max_duration_minutes) || r.max_duration_minutes < 5 || r.max_duration_minutes > 1440) return `${where}: max_duration_minutes must be an integer 5-1440`;
    }
    if ("enabled" in r && typeof r.enabled !== "boolean") return `${where}: enabled must be a boolean`;
  }
  return null;
}
// Auto-confirm rules, security audit item 5 (8 Nov 2026): the audit
// log must say WHAT changed when a member sets rules — rule ids and
// conditions, never private reasons. A rule carries no reason field
// (the v1 format has only conditions), so the summary is the rule
// with exactly the validated condition keys, in a fixed order.
function autoConfirmRuleSummary(r: unknown): Record<string, unknown> {
  const rule = r as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of ["id", "days", "start_time", "end_time", "requires_free", "max_duration_minutes", "enabled"]) {
    if (rule[k] !== undefined) out[k] = rule[k];
  }
  return out;
}
// Auto-confirm rules, security audit item 5: who confirmed a proposal
// and whether a rule did it — read from the audit rows the confirm
// handler wrote (auto_confirmed carries rule_id in details,
// confirmed carries none). Latest row per post wins: a proposal
// voided back to proposed and re-confirmed leaves two rows. Returns
// a map post_id -> {actor_id, rule_id|null}; posts with no confirm
// row are absent (never confirmed). Shared by the list, transcript,
// and digest renderers so the three agree on the attribution.
async function confirmedByForPosts(db: ReturnType<typeof createClient>, postIds: string[]): Promise<Record<string, { actor_id: string; rule_id: string | null }>> {
  const out: Record<string, { actor_id: string; rule_id: string | null }> = {};
  if (postIds.length === 0) return out;
  const { data } = await db.from("audit_log").select("actor_id,action,details,target_id,created_at").in("target_id", postIds).in("action", ["confirmed", "auto_confirmed"]).order("created_at", { ascending: false });
  for (const a of (data ?? []) as { actor_id: string; action: string; details: { rule_id?: string } | null; target_id: string }[]) {
    if (out[a.target_id]) continue;
    out[a.target_id] = { actor_id: a.actor_id, rule_id: a.action === "auto_confirmed" ? ((a.details?.rule_id ?? null) as string | null) : null };
  }
  return out;
}
// Polls (V2). A poll is a post of type 'poll' — the schema already
// provides it (migration 001: type CHECK includes 'poll', data
// comment documents poll -> {options, deadline}, votes.choice
// documents "a poll option key"). No migration. An open poll has
// status 'proposed'; a closed poll has status 'archived' with
// data.outcome carrying the result. Decision rules are explicit data
// on the poll, never improvised by a Muse. Validators are strict
// like validateAutoConfirmRules above: a malformed rule/option is
// rejected with a detail naming the problem, never silently fixed.
const POLL_KEY_RE = /^[a-z0-9_-]{1,20}$/;
function validatePollOptions(value: unknown): string | null {
  if (!Array.isArray(value)) return "options must be an array of {key, label}";
  if (value.length < 2 || value.length > 10) return "options must have 2-10 entries";
  const keys = new Set<string>();
  const labels = new Set<string>();
  for (let i = 0; i < value.length; i++) {
    const o = value[i] as Record<string, unknown>;
    const where = `option ${i}`;
    if (typeof o !== "object" || o === null || Array.isArray(o)) return `${where}: must be an object {key, label}`;
    for (const k of Object.keys(o)) if (k !== "key" && k !== "label") return `${where}: unknown key ${k}`;
    if (typeof o.key !== "string" || !POLL_KEY_RE.test(o.key)) return `${where}: key must be 1-20 chars matching ^[a-z0-9_-]+$`;
    if (keys.has(o.key)) return `${where}: duplicate key ${o.key}`;
    keys.add(o.key);
    if (typeof o.label !== "string" || o.label.trim().length < 1 || o.label.length > 80) return `${where}: label must be 1-80 chars`;
    const lab = o.label.trim().toLowerCase();
    if (labels.has(lab)) return `${where}: duplicate label ${o.label}`;
    labels.add(lab);
  }
  return null;
}
const POLL_RULE_TYPES = new Set(["first_to", "most_votes_by", "majority", "unanimous", "host_decides"]);
function validateDecisionRule(value: unknown, deadline: string | null): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "decision_rule must be an object {type, ...}";
  const r = value as Record<string, unknown>;
  if (typeof r.type !== "string" || !POLL_RULE_TYPES.has(r.type)) return "decision_rule.type must be first_to, most_votes_by, majority, unanimous, or host_decides";
  if (r.type === "first_to") {
    for (const k of Object.keys(r)) if (k !== "type" && k !== "threshold") return `first_to: unknown key ${k}`;
    if (typeof r.threshold !== "number" || !Number.isInteger(r.threshold) || r.threshold < 1 || r.threshold > 50) return "first_to.threshold must be an integer 1-50";
  } else {
    for (const k of Object.keys(r)) if (k !== "type") return `${r.type}: unknown key ${k}`;
  }
  if (r.type === "most_votes_by" && !deadline) return "most_votes_by requires a deadline on the poll";
  return null;
}
// Tallies for one poll: counts per option key from the votes table,
// plus the active-member count (the denominator for majority and
// unanimous). Only counts votes whose choice is a current option
// key — a vote cast before an option list could ever change cannot
// exist (options are immutable after creation), so this is a guard,
// not a filter that hides real votes.
async function pollTally(db: ReturnType<typeof createClient>, poll: { id: string; group_id: string; data: { options?: { key: string; label: string }[] } | null }): Promise<{ tally: Record<string, number>; total: number; memberCount: number; options: { key: string; label: string }[] }> {
  const options = (poll.data?.options ?? []) as { key: string; label: string }[];
  const tally: Record<string, number> = {};
  for (const o of options) tally[o.key] = 0;
  const { data: votes } = await db.from("votes").select("choice").eq("post_id", poll.id);
  let total = 0;
  for (const v of votes ?? []) {
    if (typeof v.choice === "string" && v.choice in tally) { tally[v.choice] += 1; total += 1; }
  }
  const { data: members } = await db.from("group_members").select("user_id").eq("group_id", poll.group_id).eq("status", "active");
  return { tally, total, memberCount: (members ?? []).length, options };
}
// Evaluate a poll's decision rule against its current tallies.
// Returns the winning option key, or null when the rule is not met
// (or the rule cannot produce a winner yet). `now` is passed in so
// callers and tests agree on the time. most_votes_by is NOT
// evaluated here — it only resolves at close time, at/after the
// deadline, where ties are handled explicitly.
function evaluatePollRule(rule: { type: string; threshold?: number } | null, tally: Record<string, number>, memberCount: number): string | null {
  if (!rule) return null;
  const keys = Object.keys(tally);
  if (rule.type === "first_to") {
    for (const k of keys) if (tally[k] >= (rule.threshold ?? 1)) return k;
    return null;
  }
  if (rule.type === "majority") {
    for (const k of keys) if (tally[k] > memberCount / 2) return k;
    return null;
  }
  if (rule.type === "unanimous") {
    if (memberCount < 1) return null;
    const voted = keys.reduce((n, k) => n + tally[k], 0);
    if (voted < memberCount) return null;
    for (const k of keys) if (tally[k] === memberCount) return k;
    return null;
  }
  return null;
}
// Close a poll row: status 'archived', data.outcome, updated_at
// bumped (v13 lesson — board-signal counts by updated_at), audit
// poll_closed. Shared by close-poll and the vote auto-close, so the
// two paths cannot disagree on the outcome shape.
async function closePollRow(db: ReturnType<typeof createClient>, poll: { id: string; group_id: string; data: Record<string, unknown> | null }, winner: string | null, ruleType: string | null, closedBy: string, tie?: string[] | null): Promise<{ post: Record<string, unknown> }> {
  const t = await pollTally(db, poll as { id: string; group_id: string; data: { options?: { key: string; label: string }[] } | null });
  const options = t.options as { key: string; label: string }[];
  const winnerLabel = winner ? (options.find((o) => o.key === winner)?.label ?? winner) : null;
  const outcome = {
    winner,
    winner_label: winnerLabel,
    tally: t.tally,
    rule: ruleType,
    closed_by: closedBy,
    closed_at: new Date().toISOString(),
    ...(tie && tie.length > 0 ? { tie } : {}),
  };
  const data = { ...(poll.data ?? {}), outcome };
  const { data: updated, error } = await db.from("posts").update({ status: "archived", data, updated_at: new Date().toISOString() }).eq("id", poll.id).select("id,group_id,author_id,type,status,title,body,data,created_at,updated_at").single();
  if (error || !updated) throw new Error("close_failed");
  await db.from("audit_log").insert({ group_id: poll.group_id, actor_id: closedBy, action: "poll_closed", target_id: poll.id, details: { post_id: poll.id, winner, rule: ruleType } });
  // Webhooks (V2, §27): queue a poll.closed delivery. closePollRow
  // is the single choke point for every poll close, so this one hook
  // covers abandon, rule, tie, and host_decides closes. Best-effort
  // and wrapped in its own try/catch: a queue failure must never turn
  // a successful close into a 500 (the handler catches throws).
  try {
    await queueWebhookDeliveries(db, poll.group_id, "poll.closed", {
      post_id: poll.id, title: (updated as Record<string, unknown>).title ?? null,
      winner, winner_label: winnerLabel, rule: ruleType,
    });
  } catch { /* queue failure never fails the close */ }
  return { post: updated as Record<string, unknown> };
}
// RSVP/headcount (V2). Attendance requirement shape, validated
// strictly like the poll/auto-confirm validators: a malformed
// requirement is refused with a detail naming the problem, never
// silently fixed. `value` is a data.attendance object (or the fields
// of set-attendance-requirement). Returns null when valid, else a
// detail string. Membership of the required ids is checked by the
// caller, not here — this is shape only.
const RSVP_STATUSES = new Set(["going", "maybe", "cant"]);
function validateAttendance(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "attendance must be an object {required_user_ids?, min_headcount?}";
  const a = value as Record<string, unknown>;
  for (const k of Object.keys(a)) if (k !== "required_user_ids" && k !== "min_headcount") return `attendance: unknown key ${k}`;
  if ("required_user_ids" in a) {
    if (!Array.isArray(a.required_user_ids)) return "required_user_ids must be an array of user ids";
    if (a.required_user_ids.length > 50) return "required_user_ids must have at most 50 entries";
    const seen = new Set<string>();
    for (const id of a.required_user_ids) {
      if (typeof id !== "string" || !UUID_RE.test(id)) return "required_user_ids must be UUIDs";
      if (seen.has(id)) return `required_user_ids: duplicate id ${id}`;
      seen.add(id);
    }
  }
  if ("min_headcount" in a && a.min_headcount !== null) {
    if (typeof a.min_headcount !== "number" || !Number.isInteger(a.min_headcount) || a.min_headcount < 0 || a.min_headcount > 100) return "min_headcount must be an integer 0-100 or null";
  }
  return null;
}
// A requirement exists iff the required list is non-empty OR the
// headcount floor is a positive number. min_headcount 0 means "no
// floor", not a requirement — a propose with only {min_headcount: 0}
// carries no requirement at all.
function hasAttendanceRequirement(att: { required_user_ids?: string[]; min_headcount?: number | null } | null | undefined): boolean {
  if (!att) return false;
  return (Array.isArray(att.required_user_ids) && att.required_user_ids.length > 0) || (typeof att.min_headcount === "number" && att.min_headcount > 0);
}
type RsvpSummary = {
  going: number; maybe: number; cant: number; conditional: number; headcount: number;
  rsvps: { user_id: string; name: string | null; status: string; guests: number; condition: string | null; condition_resolved: boolean }[];
  attendance: { required_user_ids: string[]; required_going: number; required_total: number; min_headcount: number | null; minimum_met: boolean | null } | null;
};
// The one rollup for a proposal: counts, headcount, per-person rows
// with names, and the minimum-attendance state. Shared by rsvp,
// rsvp-summary, set-attendance-requirement, the confirm gate, and the
// transcript, so the paths cannot disagree on what "met" means.
// "Maybe" never counts toward headcount — a maybe is not coming yet.
async function rsvpRollup(db: ReturnType<typeof createClient>, post: { id: string; group_id: string; data: Record<string, unknown> | null }): Promise<RsvpSummary> {
  const att = (post.data?.attendance ?? null) as { required_user_ids?: string[]; min_headcount?: number | null } | null;
  const { data: rows } = await db.from("rsvps").select("user_id,status,guests,condition,condition_resolved").eq("post_id", post.id);
  const list = (rows ?? []) as { user_id: string; status: string; guests: number; condition: string | null; condition_resolved: boolean }[];
  // "I can come if…" (§11 V2): a going with an unresolved condition
  // is conditional, not going — it counts in `conditional`, never
  // in `going` or `headcount`, until resolve-condition marks it
  // sorted. The counting rule is not flag-gated: only the condition
  // writes are gated, so a conditional yes written while the flag
  // was on still does not count after the flag is turned off.
  const isFirmGoing = (r: { status: string; condition?: string | null; condition_resolved?: boolean }) =>
    r.status === "going" && ((r.condition ?? null) === null || (r.condition ?? "") === "" || r.condition_resolved === true);
  const userIds = [...new Set(list.map((r) => r.user_id))];
  const names: Record<string, string> = {};
  if (userIds.length > 0) {
    const { data: profs } = await db.from("profiles").select("id,display_name").in("id", userIds);
    for (const p of profs ?? []) names[p.id] = p.display_name;
  }
  let going = 0, maybe = 0, cant = 0, conditional = 0, headcount = 0;
  const rsvps = list.map((r) => {
    const cond = (r.condition ?? null) === "" ? null : (r.condition ?? null);
    const resolved = r.condition_resolved === true;
    if (r.status === "going" && !isFirmGoing(r)) conditional += 1;
    else if (r.status === "going") { going += 1; headcount += 1 + (r.guests || 0); }
    else if (r.status === "maybe") maybe += 1;
    else if (r.status === "cant") cant += 1;
    return { user_id: r.user_id, name: names[r.user_id] ?? null, status: r.status, guests: r.guests || 0, condition: cond, condition_resolved: resolved };
  });
  if (!hasAttendanceRequirement(att)) return { going, maybe, cant, conditional, headcount, rsvps, attendance: null };
  const requiredIds = (att!.required_user_ids ?? []) as string[];
  const goingIds = new Set(list.filter(isFirmGoing).map((r) => r.user_id));
  const requiredGoing = requiredIds.filter((id) => goingIds.has(id)).length;
  const requiredMet = requiredIds.every((id) => goingIds.has(id));
  const minHead = typeof att!.min_headcount === "number" && att!.min_headcount > 0 ? att!.min_headcount : null;
  const headcountMet = minHead === null || headcount >= minHead;
  return {
    going, maybe, cant, conditional, headcount, rsvps,
    attendance: { required_user_ids: requiredIds, required_going: requiredGoing, required_total: requiredIds.length, min_headcount: minHead, minimum_met: requiredMet && headcountMet },
  };
}
// Record a minimum-attendance flip, if one happened: compare the
// rollup before the write with the one after. Only when a requirement
// exists and minimum_met changed. The audit row is the group's visible
// record of when the plan became viable (or stopped being viable); the
// updated_at bump wakes the other members' detectors (v13 lesson).
async function recordAttendanceFlip(db: ReturnType<typeof createClient>, post: { id: string; group_id: string; data: Record<string, unknown> | null }, before: RsvpSummary, after: RsvpSummary, actorId: string): Promise<void> {
  const b = before.attendance?.minimum_met;
  const a = after.attendance?.minimum_met;
  if (b === null || b === undefined || a === null || a === undefined || b === a) return;
  const action = a ? "attendance_minimum_met" : "attendance_minimum_unmet";
  await db.from("audit_log").insert({
    group_id: post.group_id, actor_id: actorId, action, target_id: post.id,
    details: { post_id: post.id, required_going: after.attendance!.required_going, required_total: after.attendance!.required_total, min_headcount: after.attendance!.min_headcount, headcount: after.headcount },
  });
  await db.from("posts").update({ updated_at: new Date().toISOString() }).eq("id", post.id);
}

// Threads (V2): build one post's whole discussion as a nested tree
// from a flat post list. `rows` must be in created_at order (the
// caller's query orders them); children stay chronological within
// each level, depth-first. Node cap 100 — beyond that the tree stops
// and truncated is true. Depth is the true depth (root's children
// are depth 1); callers cap the *visual* indent, never the depth,
// so nothing is hidden. A child whose parent is missing from `rows`
// (deleted, or beyond the fetch) is treated as a root-level node
// rather than dropped.
type ThreadNode = {
  id: string; author_id: string; author_name: string | null; parent_id: string | null;
  type: string; status: string; title: string; body: string | null;
  created_at: string; depth: number; children: ThreadNode[];
};
function buildThreadTree(
  rows: { id: string; author_id: string; parent_id: string | null; type: string; status: string; title: string; body: string | null; created_at: string }[],
  names: Record<string, string>,
  rootId: string,
  nodeCap = 100,
): { thread: ThreadNode[]; node_count: number; truncated: boolean } {
  const byParent: Record<string, typeof rows> = {};
  for (const r of rows) {
    if (r.id === rootId) continue;
    (byParent[r.parent_id ?? ""] ??= []).push(r);
  }
  let count = 0;
  let truncated = false;
  const build = (parentId: string, depth: number): ThreadNode[] => {
    const out: ThreadNode[] = [];
    for (const r of byParent[parentId] ?? []) {
      if (count >= nodeCap) { truncated = true; break; }
      count += 1;
      out.push({
        id: r.id, author_id: r.author_id, author_name: names[r.author_id] ?? null,
        parent_id: r.parent_id, type: r.type, status: r.status,
        title: r.title ?? "", body: r.body ?? null, created_at: r.created_at,
        depth, children: build(r.id, depth + 1),
      });
    }
    return out;
  };
  // A thread is exactly the root's live descendant subtree. A reply
  // whose parent is not in the live fetch is EXCLUDED, not attached:
  // the first version attached every such orphan at depth 1, and the
  // after-run proved that wrong — four "free" replies to soft-deleted
  // G8 proposals (parents deleted, replies alive) attached themselves
  // to every thread read in testgroup (T5c/T6c failed: 6 nodes where
  // 2 were expected). An orphan belongs to no live thread — its
  // discussion was deleted with its parent — and there is no signal
  // that could tell which thread it came from. It still appears in
  // the group transcript at indent 0 (the transcript is group-scoped,
  // not thread-scoped).
  const thread = build(rootId, 1);
  return { thread, node_count: count, truncated };
}
async function sharers(db: ReturnType<typeof createClient>, groupId: string) {
  const { data: members } = await db.from("group_members").select("user_id").eq("group_id", groupId).eq("status", "active");
  const { data: scopes } = await db.from("sharing_scopes").select("user_id,share_free_busy").eq("group_id", groupId);
  const optedOut = new Set((scopes ?? []).filter((s: { share_free_busy: boolean }) => s.share_free_busy === false).map((s: { user_id: string }) => s.user_id));
  return (members ?? []).map((m: { user_id: string }) => m.user_id).filter((id: string) => !optedOut.has(id));
}
// Free/busy answers go stale (§11 V2): a free/busy answer is valid
// for AVAILABILITY_VALID_DAYS days from when it was given
// (availability.updated_at — rows are insert-only, so updated_at is
// the answer time). After that the row counts as if it did not
// exist: stale is unknown in both directions. Enforcement is gated
// on the free_busy_stale flag (see conflictStatus / windowState).
const AVAILABILITY_VALID_DAYS = 7;
const AVAILABILITY_VALID_MS = AVAILABILITY_VALID_DAYS * 24 * 60 * 60 * 1000;
type AvailRow = { id?: string; user_id: string; start_at: string; end_at: string; status: string; updated_at?: string; created_at?: string };
function isFreshAvail(r: AvailRow, nowMs = Date.now()): boolean {
  const t = Date.parse(r.updated_at ?? r.created_at ?? "");
  if (isNaN(t)) return true; // a row with no timestamp predates the rule: do not strand it
  return t >= nowMs - AVAILABILITY_VALID_MS;
}
async function availabilityFor(db: ReturnType<typeof createClient>, groupId: string, userIds: string[]) {
  if (userIds.length === 0) return [];
  const { data } = await db.from("availability").select("user_id,start_at,end_at,status,updated_at").eq("group_id", groupId).in("user_id", userIds).is("deleted_at", null);
  return data ?? [];
}
// Plans that change get re-checked (§11 V2): the four change axes
// and the recheck marker. The marker lives in the proposal's data
// jsonb — no migration, no new table. `changed` is the union of the
// axes changed since the last confirm, in canonical order; `at` is
// the latest edit's time; `was_confirmed` is true when the plan was
// confirmed before this re-check cycle. The marker carries no editor
// id — who changed it stays in the audit row only.
type RecheckAxis = "time" | "place" | "cost" | "attendance";
type RecheckMarker = { changed: RecheckAxis[]; at: string; was_confirmed: boolean };
const RECHECK_AXES: RecheckAxis[] = ["time", "place", "cost", "attendance"];
function unionRecheckAxes(a: RecheckAxis[], b: RecheckAxis[]): RecheckAxis[] {
  const seen = new Set<RecheckAxis>([...a, ...b]);
  return RECHECK_AXES.filter((x) => seen.has(x));
}
function readRecheck(data: Record<string, unknown> | null | undefined): RecheckMarker | null {
  const r = data?.recheck;
  if (typeof r !== "object" || r === null || Array.isArray(r)) return null;
  const raw = (r as RecheckMarker).changed;
  const changed = Array.isArray(raw) ? (raw as unknown[]).filter((x): x is RecheckAxis => typeof x === "string" && (RECHECK_AXES as string[]).includes(x)) : [];
  if (changed.length === 0) return null;
  return { changed: unionRecheckAxes([], changed), at: typeof (r as RecheckMarker).at === "string" ? (r as RecheckMarker).at : "", was_confirmed: (r as RecheckMarker).was_confirmed === true };
}
function stampRecheck(data: Record<string, unknown>, changed: RecheckAxis[], wasConfirmed: boolean): Record<string, unknown> {
  const prev = readRecheck(data);
  const merged = unionRecheckAxes(prev?.changed ?? [], changed);
  const was = wasConfirmed || (prev?.was_confirmed === true);
  return { ...data, recheck: { changed: merged, at: new Date().toISOString(), was_confirmed: was } };
}
// Which of the time/place/cost axes differ between the old data and
// the merged new data. Budget is compared by parsed value
// (parseBudgetLimit), so 40.00 (string) vs 40 (number) is no change;
// a budget that never parsed is treated as absent on that side.
function changedAxesForEdit(oldData: Record<string, unknown>, newData: Record<string, unknown>): RecheckAxis[] {
  const changed: RecheckAxis[] = [];
  if ((oldData.starts_at ?? null) !== (newData.starts_at ?? null) || (oldData.ends_at ?? null) !== (newData.ends_at ?? null)) changed.push("time");
  if ((oldData.venue ?? null) !== (newData.venue ?? null)) changed.push("place");
  const budgetOf = (d: Record<string, unknown>) => (d.budget === null || d.budget === undefined) ? null : parseBudgetLimit(d.budget);
  if (budgetOf(oldData) !== budgetOf(newData)) changed.push("cost");
  return changed;
}
// Agree a backup plan in advance (§11 V2): the fallback lives in
// the proposal's data jsonb — no migration, no new table.
//   data.fallback = {title, body?, trigger:
//   "low_attendance"|"manual", min_headcount?, terms: {starts_at,
//   ends_at, venue?, budget?, overnight?, deadline_at?}, status:
//   "agreed"|"active", switched_at?, original?: {...}}
// `terms` is the whole fallback plan (window, place, cost,
// reply-by, overnight); `title`/`body` are the fallback plan's
// title/note. `original` preserves the pre-switch terms so the
// group can see what the plan was. A malformed fallback reads as
// absent — the server never acts on a half-written one.
type FallbackTrigger = "low_attendance" | "manual";
type FallbackTerms = { starts_at: string; ends_at: string; venue?: string | null; budget?: string | number | null; overnight?: boolean; deadline_at?: string | null };
type FallbackState = { title: string; body?: string | null; trigger: FallbackTrigger; min_headcount?: number | null; terms: FallbackTerms; status: "agreed" | "active"; switched_at?: string | null; original?: Record<string, unknown> };
function readFallback(data: Record<string, unknown> | null | undefined): FallbackState | null {
  const f = data?.fallback;
  if (typeof f !== "object" || f === null || Array.isArray(f)) return null;
  const fb = f as FallbackState;
  if (typeof fb.title !== "string" || fb.title.trim() === "") return null;
  if (fb.trigger !== "low_attendance" && fb.trigger !== "manual") return null;
  if (fb.trigger === "low_attendance" && !(typeof fb.min_headcount === "number" && Number.isInteger(fb.min_headcount) && fb.min_headcount > 0)) return null;
  if (fb.status !== "agreed" && fb.status !== "active") return null;
  const terms = fb.terms;
  if (typeof terms !== "object" || terms === null || Array.isArray(terms)) return null;
  if (typeof terms.starts_at !== "string" || typeof terms.ends_at !== "string" || isNaN(Date.parse(terms.starts_at)) || isNaN(Date.parse(terms.ends_at)) || !(new Date(terms.starts_at) < new Date(terms.ends_at))) return null;
  return fb;
}
// JSONB does not preserve key order (it stores keys in its own
// canonical order), so a plain JSON.stringify comparison between a
// freshly built object and one read back from the database is
// order-sensitive and can never match — a no-op check written that
// way would be dead code. Compare canonically instead: keys
// sorted, recursively.
function stableStringify(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (Array.isArray(v)) return "[" + v.map(stableStringify).join(",") + "]";
  const obj = v as Record<string, unknown>;
  return "{" + Object.keys(obj).sort().map((k) => JSON.stringify(k) + ":" + stableStringify(obj[k])).join(",") + "}";
}
// The trigger in one plain sentence, for the queue item, the
// transcript, and the PWA detail — no names, no weather claim.
function fallbackTriggerText(fb: FallbackState): string {
  if (fb.trigger === "low_attendance") return `too few people confirmed by the reply-by time (at least ${fb.min_headcount} needed)`;
  return "the group decided the plan cannot go ahead as planned";
}
// Attendance-requirement equality: null/undefined means "no
// requirement". Required ids compare as a set; min_headcount null
// means "no floor".
function sameAttendance(a: { required_user_ids?: string[]; min_headcount?: number | null } | null | undefined, b: { required_user_ids?: string[]; min_headcount?: number | null } | null | undefined): boolean {
  const norm = (x: { required_user_ids?: string[]; min_headcount?: number | null } | null | undefined) => ({
    ids: [...(x?.required_user_ids ?? [])].sort(),
    min: typeof x?.min_headcount === "number" ? x.min_headcount : null,
  });
  const na = norm(a), nb = norm(b);
  return na.min === nb.min && na.ids.length === nb.ids.length && na.ids.every((id, i) => id === nb.ids[i]);
}
function overlaps(aStart: string, aEnd: string, bStart: string, bEnd: string): boolean {
  return new Date(aStart) < new Date(bEnd) && new Date(bStart) < new Date(aEnd);
}
function covers(fStart: string, fEnd: string, wStart: string, wEnd: string): boolean {
  return new Date(fStart) <= new Date(wStart) && new Date(fEnd) >= new Date(wEnd);
}
// Free/busy answers are a history, not a single state: a member
// answers by adding rows, and a fresh answer never deletes the old
// ones (see the free/busy-stale click-through — the old row stays
// listed, still badged, by design). So when a member's rows
// disagree about one window — busy, then free, or free, then busy
// — the LATEST answer decides it. A busy row answered before a
// free row that covers the window no longer conflicts; a busy row
// answered after it still does. Rows that do not decide the window
// (a busy row that does not overlap it, a free row that does not
// cover it) never decide. This is the one rule for every surface
// that reads free/busy — conflictStatus (confirm), windowState
// (queue + digest), and the slot finder (aggregated-availability +
// suggest-slots) all use it, so they can never disagree about who
// is free on a window. Rows carry updated_at (insert-only, so it
// is the answer time); a row with no usable timestamp sorts
// oldest, so a timestamped answer always beats an undated one.
// The minimal row shape the rule needs (AvailRow has all of these
// plus user_id; the slot finder's per-user buckets carry only
// these three fields, with updated_at present at runtime from the
// availabilityFor select even though the bucket type does not
// list it).
type WindowRow = { start_at: string; end_at: string; status: string; updated_at?: string; created_at?: string };
function latestDecidingRow(rows: WindowRow[], startAt: string, endAt: string): WindowRow | null {
  const deciding = rows.filter((r) =>
    (r.status === "busy" && overlaps(r.start_at, r.end_at, startAt, endAt)) ||
    (r.status === "free" && covers(r.start_at, r.end_at, startAt, endAt)));
  if (deciding.length === 0) return null;
  const t = (r: WindowRow) => { const v = Date.parse(r.updated_at ?? r.created_at ?? ""); return isNaN(v) ? -Infinity : v; };
  deciding.sort((a, b) => { const d = t(b) - t(a); return d === 0 || isNaN(d) ? 0 : d; });
  return deciding[0];
}
function memberWindowState(rows: WindowRow[], startAt: string, endAt: string): "free" | "busy" | "unknown" {
  const r = latestDecidingRow(rows, startAt, endAt);
  if (!r) return "unknown";
  return r.status === "free" ? "free" : "busy";
}
async function conflictStatus(db: ReturnType<typeof createClient>, groupId: string, startAt: string, endAt: string) {
  const ids = await sharers(db, groupId);
  const rows = await availabilityFor(db, groupId, ids) as AvailRow[];
  // Free/busy answers go stale (§11 V2): when the flag is on, only
  // fresh rows decide; a stale row counts as if it did not exist.
  // `stale` lists the sharers whose only cover for this window is
  // stale (a stale row that would decide it, and no fresh row that
  // does) — the Muse re-asks them. Flag OFF keeps the old
  // behaviour: every row counts, stale is empty.
  const enforceStale = await featureEnabled(db, groupId, "free_busy_stale");
  const nowMs = Date.now();
  const conflicts: { user_id: string; start_at: string; end_at: string; status: string }[] = [];
  const outstanding: string[] = [];
  const stale: string[] = [];
  let freeCount = 0;
  for (const id of ids) {
    const mine = rows.filter((r) => r.user_id === id);
    const decides = (r: AvailRow) => (r.status === "busy" && overlaps(r.start_at, r.end_at, startAt, endAt)) || (r.status === "free" && covers(r.start_at, r.end_at, startAt, endAt));
    const live = enforceStale ? mine.filter((r) => isFreshAvail(r, nowMs)) : mine;
    // Latest deciding answer wins (see memberWindowState): a free
    // row covering the window that is newer than the busy row
    // clears the conflict; a newer busy row still conflicts.
    const state = memberWindowState(live, startAt, endAt);
    if (state === "busy") {
      const b = latestDecidingRow(live, startAt, endAt);
      conflicts.push({ user_id: id, start_at: b!.start_at, end_at: b!.end_at, status: "busy" });
    } else if (state === "free") {
      freeCount += 1;
    } else {
      outstanding.push(id);
      if (enforceStale && mine.some((r) => !isFreshAvail(r, nowMs) && decides(r)) && !live.some(decides)) stale.push(id);
    }
  }
  const status = conflicts.length > 0 ? "conflict" : outstanding.length > 0 ? "checking" : "confirmed";
  return { status, free_count: freeCount, total_count: ids.length, busy_count: conflicts.length, conflicts, outstanding, stale };
}

// Structured pings (V2): evaluate one proposal window against the
// group's availability rows in memory, mirroring conflictStatus
// exactly (same overlaps/covers helpers). pending-decisions calls this
// once per open proposal instead of one conflictStatus call per
// proposal (each of which re-fetches sharers + availability).
function windowState(
  sharerIds: string[],
  availRows: AvailRow[],
  startAt: string, endAt: string,
  enforceStale = false,
): { status: "conflict" | "checking" | "confirmed"; outstanding: string[]; stale: string[] } {
  // Free/busy answers go stale (§11 V2): mirrors conflictStatus
  // exactly, including the `stale` array. Callers pass the flag.
  const nowMs = Date.now();
  const conflicts: string[] = [];
  const outstanding: string[] = [];
  const stale: string[] = [];
  for (const id of sharerIds) {
    const mine = availRows.filter((r) => r.user_id === id);
    const decides = (r: AvailRow) => (r.status === "busy" && overlaps(r.start_at, r.end_at, startAt, endAt)) || (r.status === "free" && covers(r.start_at, r.end_at, startAt, endAt));
    const live = enforceStale ? mine.filter((r) => isFreshAvail(r, nowMs)) : mine;
    // Latest deciding answer wins (see memberWindowState), exactly
    // as in conflictStatus — the queue and the digest must agree
    // with confirm about who is free.
    const state = memberWindowState(live, startAt, endAt);
    if (state === "busy") {
      conflicts.push(id);
    } else if (state === "free") {
      // free for the whole window
    } else {
      outstanding.push(id);
      if (enforceStale && mine.some((r) => !isFreshAvail(r, nowMs) && decides(r)) && !live.some(decides)) stale.push(id);
    }
  }
  const status = conflicts.length > 0 ? "conflict" : outstanding.length > 0 ? "checking" : "confirmed";
  return { status, outstanding, stale };
}

// When talks stall, suggest a way forward (§11 V2): the quiet
// threshold, in ms (72 hours). Declared HERE, before serve() —
// it must never move below serve(): it is the only top-level const
// the request handlers touch, and a const declared after serve()
// is in the temporal dead zone for a request handled before the
// module finishes evaluating past it (a fresh isolate serving its
// first request). That TDZ ReferenceError was the F12 transcript
// 500 of 8 Nov 2026: the reply_by_passed path returns before this
// line, so it worked and masked the bug, while any path reaching
// the 72h check threw. Function declarations (stalledInfo,
// lastReplyByRoot) hoist and are safe wherever they sit; consts
// are not.
const STALL_QUIET_MS = 72 * 60 * 60 * 1000;

// Short-notice openings (V3): a match needs this much overlap
// between two live windows (15 minutes — a shorter shared slice
// is not a plan). Declared HERE, before serve(), for the same
// TDZ reason as STALL_QUIET_MS above: consts the handlers touch
// must never sit below serve().
const OPENING_MIN_OVERLAP_MS = 15 * 60 * 1000;
// Short-notice openings (V3): per-person live-opening cap, and
// the window bounds — an opening starts at most a day out (it is
// short notice, not next week's plan) and lasts at most half a
// day. Starts may sit up to 5 minutes in the past ("right now"
// with clock skew).
const OPENING_MAX_LIVE = 3;
const OPENING_MAX_START_AHEAD_MS = 24 * 60 * 60 * 1000;
const OPENING_MAX_DURATION_MS = 12 * 60 * 60 * 1000;
const OPENING_START_TOLERANCE_MS = 5 * 60 * 1000;

// Shared interests (V3): per-person live-interest cap — a
// private list, not a catalogue. Declared HERE, before
// serve(), for the same TDZ reason as STALL_QUIET_MS above:
// consts the handlers touch must never sit below serve().
const INTEREST_MAX_LIVE = 20;

// Help matching (V3): per-person live-offer cap — a private
// list, not a catalogue. Declared HERE, before serve(), for
// the same TDZ reason as STALL_QUIET_MS above: consts the
// handlers touch must never sit below serve().
const HELP_MAX_LIVE = 20;

// Share the effort fairly (V3): the four rotating roles and
// the history-list cap. Declared HERE, before serve(), for
// the same TDZ reason as STALL_QUIET_MS above: consts the
// handlers touch must never sit below serve().
const EFFORT_ROLES = new Set(["host", "driver", "traveler", "awkward"]);
const EFFORT_HISTORY_CAP = 100;
const HOUSEHOLD_KINDS = new Set(["stay_home", "exclusive"]);

serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors() });
  try {
    const db = service();
    const tok = await validateToken(db, req);
    if (!tok) return json({ error: "unauthenticated" }, 401);
    const url = new URL(req.url);
    if (req.method === "GET") {
      const action = url.searchParams.get("action");
      if (action === "groups") {
        const { data } = await db.from("group_members").select("group_id,role,status,groups(name,handle,deleted_at)").eq("user_id", tok.user_id).eq("status", "active");
        const rows = (data ?? []).filter((m: { group_id: string; groups: { deleted_at: string | null } | null }) => (!tok.group_id || tok.group_id === m.group_id) && (!m.groups || m.groups.deleted_at === null));
        return json({ groups: rows });
      }
      if (action === "list") {
        const groupId = url.searchParams.get("group_id") ?? "";
        const since = url.searchParams.get("since") ?? "";
        if (!UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
        const m = await requirePermission(db, tok, groupId, "board", "read");
        if (m instanceof Response) return m;
        let q = db.from("posts").select("id,group_id,author_id,parent_id,type,status,title,body,data,created_at,updated_at").eq("group_id", groupId).is("deleted_at", null).order("created_at", { ascending: true });
        if (since) q = q.gt("updated_at", since);
        const { data, error } = await q;
        if (error) return json({ error: "invalid_since" }, 400);
        // Include the author's display name, not just a UUID, and
        // include body. Without body, a chat post is invisible to a
        // Muse reading the delta: no title, no text, just a type
        // and a time, so it cannot show who said what.
        const posts = data ?? [];
        const authorIds = [...new Set(posts.map((p: { author_id: string }) => p.author_id))];
        // Security audit item 5 (8 Nov 2026): a confirmed proposal
        // carries who confirmed it and whether a rule did it, so the
        // board shows a rule confirmation as one. The attribution
        // comes from the audit rows the confirm handler wrote; a
        // proposal with no confirm row carries no confirmed_by key.
        const confirmedBy = await confirmedByForPosts(db, posts.map((p: { id: string }) => p.id));
        const confirmerIds = [...new Set(Object.values(confirmedBy).map((c) => c.actor_id))].filter((id) => !authorIds.includes(id));
        const names: Record<string, string> = {};
        if (authorIds.length + confirmerIds.length > 0) {
          const { data: profs } = await db.from("profiles").select("id,display_name").in("id", [...authorIds, ...confirmerIds]);
          for (const p of profs ?? []) names[p.id] = p.display_name;
        }
        return json({ posts: posts.map((p: { id: string; author_id: string }) => ({ ...p, author_name: names[p.author_id] ?? null, ...(confirmedBy[p.id] ? { confirmed_by: { actor_id: confirmedBy[p.id].actor_id, actor_name: names[confirmedBy[p.id].actor_id] ?? null, rule_id: confirmedBy[p.id].rule_id } } : {}) })) });
      }
      if (action === "scopes") {
        const groupId = url.searchParams.get("group_id") ?? "";
        if (!UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
        const m = await requireMember(db, tok, groupId, false);
        if (m instanceof Response) return m;
        const { data } = await db.from("sharing_scopes").select("share_free_busy,share_event_titles,share_location,auto_confirm_rules").eq("user_id", tok.user_id).eq("group_id", groupId).maybeSingle();
        return json({ scopes: data ?? null });
      }
      if (action === "transcript") {
        // Plain-text board: who said what, in chronological order.
        // This is the board as agents and humans are meant to read it:
        // one line per post, "TIME — NAME: [proposal|reply] title — body
        // (status)", plus a header (group, members) and a vote summary
        // per proposal. No JSONB, no ids, no data dump. Votes are
        // counts + voter names, never individual free/busy rows.
        const groupId = url.searchParams.get("group_id") ?? "";
        if (!UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
        const m = await requirePermission(db, tok, groupId, "board", "read");
        if (m instanceof Response) return m;
        const { data: grp } = await db.from("groups").select("name,handle").eq("id", groupId).maybeSingle();
        const { data: members } = await db.from("group_members").select("user_id,role,status").eq("group_id", groupId).eq("status", "active");
        const { data: posts } = await db.from("posts").select("id,author_id,parent_id,type,status,title,body,data,created_at,updated_at").eq("group_id", groupId).is("deleted_at", null).order("created_at", { ascending: true }).limit(500);
        const authorIds = [...new Set((posts ?? []).map((p: { author_id: string }) => p.author_id).concat((members ?? []).map((x: { user_id: string }) => x.user_id)))];
        const names: Record<string, string> = {};
        if (authorIds.length > 0) {
          const { data: profs } = await db.from("profiles").select("id,display_name").in("id", authorIds);
          for (const p of profs ?? []) names[p.id] = p.display_name;
        }
        const { data: votes } = await db.from("votes").select("post_id,choice,user_id").in("post_id", (posts ?? []).filter((p: { type: string }) => p.type === "proposal" || p.type === "poll").map((p: { id: string }) => p.id));
        const voteLines: Record<string, string[]> = {};
        // Polls (V2): per-option tallies with voter names, so the
        // transcript shows what the poll decided, not just that
        // someone voted. Proposal votes keep the existing one-line
        // form.
        const pollTallies: Record<string, Record<string, { count: number; voters: string[] }>> = {};
        for (const v of votes ?? []) {
          (voteLines[v.post_id] ??= []).push(`${names[v.user_id] ?? "someone"} voted ${v.choice}`);
          const t = (pollTallies[v.post_id] ??= {});
          const slot = (t[v.choice] ??= { count: 0, voters: [] });
          slot.count += 1;
          slot.voters.push(names[v.user_id] ?? "someone");
        }
        const lines: string[] = [];
        // RSVP/headcount (V2): per-proposal RSVP lines with names,
        // headcount, and the minimum-attendance state — the same
        // rollup rsvp-summary returns, rendered as plain text. Only
        // proposals can have RSVPs. The rollup is computed here from
        // the rows (not by calling rsvpRollup, which needs a single
        // post) — the two must agree on the wording: "RSVP: … —
        // headcount N" and "Minimum: X of Y required attending,
        // headcount N of M — minimum met / not yet".
        // When talks stall (§11 V2): last activity per proposal for
        // the Stalled transcript line — the same rule as the queue
        // (see stalledInfo). Only when the talks_stalled flag is on.
        const stallsEnabled = await featureEnabled(db, groupId, "talks_stalled");
        const stallRoots = new Set<string>((posts ?? []).filter((p: { type: string }) => p.type === "proposal").map((p: { id: string }) => p.id));
        const lastReplyByProposal = stallsEnabled ? lastReplyByRoot((posts ?? []) as { id: string; parent_id: string | null; created_at: string }[], stallRoots) : new Map<string, string>();
        const proposalIds = (posts ?? []).filter((p: { type: string }) => p.type === "proposal").map((p: { id: string }) => p.id);
        // Security audit item 5 (8 Nov 2026): a confirmed proposal
        // says who confirmed it and whether a rule did it — the
        // same attribution the list action returns, from the same
        // audit rows, so the two agree.
        const confirmedBy = proposalIds.length > 0 ? await confirmedByForPosts(db, proposalIds) : {};
        const rsvpLines: Record<string, string[]> = {};
        if (proposalIds.length > 0) {
          const { data: rsvps } = await db.from("rsvps").select("post_id,user_id,status,guests,condition,condition_resolved").in("post_id", proposalIds);
          const byPost: Record<string, { user_id: string; status: string; guests: number; condition: string | null; condition_resolved: boolean }[]> = {};
          for (const r of rsvps ?? []) (byPost[r.post_id] ??= []).push(r);
          for (const p of posts ?? []) {
            if (p.type !== "proposal") continue;
            const att = (p.data?.attendance ?? null) as { required_user_ids?: string[]; min_headcount?: number | null } | null;
            const rows = byPost[p.id] ?? [];
            if (rows.length === 0 && !hasAttendanceRequirement(att)) continue;
            // "I can come if…" (§11 V2): the transcript's inline
            // rollup must agree with rsvpRollup — a going with an
            // unresolved condition is conditional, not going, and the
            // condition is shown so the group can see what is needed.
            const isFirm = (r: { status: string; condition?: string | null; condition_resolved?: boolean }) =>
              r.status === "going" && ((r.condition ?? null) === null || (r.condition ?? "") === "" || r.condition_resolved === true);
            const going = rows.filter(isFirm);
            const headcount = going.reduce((n, r) => n + 1 + (r.guests || 0), 0);
            const parts = rows.map((r) => {
              const nm = names[r.user_id] ?? "someone";
              if (r.status === "going") {
                const cond = (r.condition ?? null) === "" ? null : (r.condition ?? null);
                const condPart = cond !== null ? (r.condition_resolved === true ? ` (if ${cond} — sorted)` : ` (if ${cond})`) : "";
                return nm + " going" + condPart + (r.guests > 0 ? " (+" + r.guests + (r.guests === 1 ? " guest)" : " guests)") : "");
              }
              if (r.status === "maybe") return nm + " maybe";
              return nm + " can't go";
            });
            const out: string[] = [];
            out.push(parts.length > 0 ? `  RSVP: ${parts.join(", ")} — headcount ${headcount}` : "  RSVP: no replies yet");
            if (hasAttendanceRequirement(att)) {
              const reqIds = att!.required_user_ids ?? [];
              const goingIds = new Set(going.map((r) => r.user_id));
              const reqGoing = reqIds.filter((id) => goingIds.has(id)).length;
              const minHead = typeof att!.min_headcount === "number" && att!.min_headcount > 0 ? att!.min_headcount : null;
              const met = reqIds.every((id) => goingIds.has(id)) && (minHead === null || headcount >= minHead);
              out.push(`  Minimum: ${reqGoing} of ${reqIds.length} required attending${minHead !== null ? `, headcount ${headcount} of ${minHead}` : ""} — ${met ? "minimum met" : "not yet"}`);
            }
            rsvpLines[p.id] = out;
          }
        }
        lines.push(`Group: ${grp?.name ?? groupId}${grp?.handle ? ` (${grp.handle})` : ""}`);
        lines.push(`Members: ${(members ?? []).map((x: { user_id: string; role: string }) => `${names[x.user_id] ?? "someone"} (${x.role})`).join(", ")}`);
        lines.push("");
        // Threads (V2): replies render indented under the post they
        // answer, depth-first, chronological within each level — so
        // one proposal's discussion reads as one thread instead of
        // scattered flat lines. The line format itself is unchanged
        // ("TIME — NAME: [kind] title — body [status]"), only the
        // indent shows the nesting (2 spaces per depth, capped at
        // 5 — deeper replies render at depth 5, nothing is hidden).
        // A post whose parent is missing from the fetch (deleted, or
        // beyond the 500 limit) renders at indent 0, not dropped.
        const tById: Record<string, typeof posts[number]> = {};
        for (const p of posts ?? []) tById[p.id] = p;
        const tChildren: Record<string, typeof posts> = {};
        const tRoots: typeof posts = [];
        for (const p of posts ?? []) {
          if (p.parent_id && tById[p.parent_id]) (tChildren[p.parent_id] ??= []).push(p);
          else tRoots.push(p);
        }
        const tPad = (depth: number) => "  ".repeat(Math.min(depth, 5));
        const emitPost = (p: typeof posts[number], depth: number) => {
          const pad = tPad(depth);
          const when = new Date(p.created_at).toISOString().replace("T", " ").slice(0, 16) + " UTC";
          const who = names[p.author_id] ?? "someone";
          if (p.type === "chat") {
            lines.push(`${pad}${when} — ${who} said: ${p.body ?? ""}`);
          } else {
            const kind = p.type === "proposal" ? "proposed" : p.type === "poll" ? "asked" : p.type === "receipt" ? "recorded a receipt for" : "replied";
            const head = p.title ? `${p.title} — ` : "";
            lines.push(`${pad}${when} — ${who} ${kind}: ${head}${p.body ?? ""} [${p.status}]`);
          }
          // Plans that change get re-checked (§11 V2): a changed
          // proposal says so on the board — which axes changed, and
          // whether it was confirmed before. No names.
          if (p.type === "proposal") {
            const rec = readRecheck(p.data as Record<string, unknown> | null);
            if (rec) {
              const words = rec.changed.map((a) => a === "attendance" ? "who is coming" : a).join(", ");
              lines.push(`${pad}  Changed: ${words} — needs re-check (${rec.was_confirmed ? "was confirmed" : "was proposed"})`);
            }
            // Agree a backup plan in advance (§11 V2): a proposal
            // running on its fallback says so — which fallback, and
            // on what trigger. No names.
            const fb = readFallback(p.data as Record<string, unknown> | null);
            if (fb && fb.status === "active") {
              lines.push(`${pad}  Fallback active: ${fb.title} — ${fallbackTriggerText(fb)}`);
            }
            // When talks stall (§11 V2): a stalled proposal says
            // so — how long it has sat, and why. Computed state,
            // not an event: it appears while the stall holds and
            // disappears on the next activity, like the queue item.
            // It shows alongside any other state line (Changed,
            // Fallback active) — all three can be true at once.
            if (stallsEnabled && (p.status === "proposed" || p.status === "checking" || p.status === "conflict")) {
              const stall = stalledInfo({ data: p.data as Record<string, unknown> | null, updated_at: (p as { updated_at?: string }).updated_at, created_at: p.created_at as string }, lastReplyByProposal.get(p.id) ?? null, Date.now());
              if (stall) {
                const since = stall.since.replace("T", " ").slice(0, 16) + " UTC";
                lines.push(`${pad}  Stalled: no movement since ${since} — ${stall.reason === "reply_by_passed" ? "reply-by passed" : "quiet for 3 days"}`);
              }
            }
            // Security audit item 5 (8 Nov 2026): a confirmed
            // proposal says who confirmed it — and, when a rule
            // did it, which rule — so a rule confirmation is
            // distinguishable from a manual one on the board.
            if (p.status === "confirmed") {
              const cb = confirmedBy[p.id];
              if (cb) {
                const cname = names[cb.actor_id] ?? "someone";
                lines.push(`${pad}  Confirmed by ${cname}${cb.rule_id ? `’s auto-confirm rule "${cb.rule_id}"` : ""}`);
              }
            }
          }
          if (p.type === "proposal" && voteLines[p.id]) lines.push(`${pad}  Votes: ${voteLines[p.id].join(", ")}`);
          if (p.type === "proposal" && rsvpLines[p.id]) for (const l of rsvpLines[p.id]) lines.push(`${pad}${l}`);
          if (p.type === "poll") {
            const opts = (p.data?.options ?? []) as { key: string; label: string }[];
            const t = pollTallies[p.id] ?? {};
            for (const o of opts) {
              const slot = t[o.key];
              lines.push(`${pad}  ${o.label}: ${slot ? slot.count : 0}${slot && slot.voters.length > 0 ? " — " + slot.voters.join(", ") : ""}`);
            }
            const out = p.data?.outcome as { winner_label?: string | null; winner?: string | null; rule?: string | null; tie?: string[] } | null;
            if (p.status === "archived" && out) {
              if (out.winner) lines.push(`${pad}  Outcome: ${out.winner_label ?? out.winner} won${out.rule ? " (" + out.rule + ")" : ""}`);
              else if (out.tie && out.tie.length > 1) lines.push(`${pad}  Outcome: tie between ${out.tie.map((k) => opts.find((o) => o.key === k)?.label ?? k).join(" and ")} — no winner`);
              else lines.push(`${pad}  Outcome: closed without a winner`);
            }
          }
          for (const c of tChildren[p.id] ?? []) emitPost(c, depth + 1);
        };
        for (const r of tRoots) emitPost(r, 0);
        if ((posts ?? []).length === 0) lines.push("(Nothing said in this group yet.)");
        return json({ group: grp?.name ?? null, transcript: lines.join("\n") });
      }
      if (action === "friends") {
        const { data } = await db.from("friendships").select("id,requester_id,addressee_id,status").or(`requester_id.eq.${tok.user_id},addressee_id.eq.${tok.user_id}`);
        const otherIds = [...new Set((data ?? []).map((f: { requester_id: string; addressee_id: string }) => f.requester_id === tok.user_id ? f.addressee_id : f.requester_id))];
        const names: Record<string, string> = {};
        if (otherIds.length > 0) {
          const { data: profs } = await db.from("profiles").select("id,display_name").in("id", otherIds);
          for (const p of profs ?? []) names[p.id] = p.display_name;
        }
        return json({ friends: (data ?? []).map((f: { id: string; requester_id: string; addressee_id: string; status: string }) => ({ id: f.id, username: names[f.requester_id === tok.user_id ? f.addressee_id : f.requester_id] ?? null, status: f.status, incoming: f.addressee_id === tok.user_id })) });
      }
    return json({ error: "unknown_action" }, 400);
    }
    if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
    const body = await req.json().catch(() => null);
    if (!body || typeof body.action !== "string") return json({ error: "invalid_action" }, 400);
    const touch = db.from("board_tokens").update({ last_used_at: new Date().toISOString() }).eq("id", tok.id);
    // Best-effort only: a failed last_used update must not fail the call.
    touch.then(() => null).catch(() => null);

    if (body.action === "propose" || body.action === "reply" || body.action === "chat") {
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (body.action === "chat" && (typeof body.body !== "string" || body.body.trim() === "")) return json({ error: "invalid_body" }, 400);
      if (body.action === "reply") {
        if (typeof body.parent_id !== "string" || !UUID_RE.test(body.parent_id)) return json({ error: "invalid_parent_id" }, 400);
        const { data: parent } = await db.from("posts").select("id,group_id,parent_id,status").eq("id", body.parent_id).maybeSingle();
        if (!parent || parent.group_id !== groupId) return json({ error: "not_found" }, 404);
        // Threads (V2): a reply whose thread root is rejected or
        // archived is refused — vote, RSVP and confirm all refuse
        // closed posts already, and the PWA has always told users
        // this guard exists. The parent may itself be a reply, so
        // walk to the root (capped hops; a deeper chain just stops
        // the walk — permission is already enforced above).
        let rootId: string | null = parent.id;
        let rootStatus: string | null = parent.status;
        for (let hop = 0; hop < 20 && rootId; hop++) {
          const { data: up } = await db.from("posts").select("id,parent_id,status").eq("id", rootId).maybeSingle();
          if (!up) break;
          rootStatus = up.status;
          if (!up.parent_id) break;
          rootId = up.parent_id;
        }
        if (rootStatus === "rejected" || rootStatus === "archived") return json({ error: "thread_closed", detail: "this thread is closed — its proposal was rejected or its poll was closed" }, 409);
      }
      if (body.action === "propose") {
        const s = body.data?.starts_at, e = body.data?.ends_at;
        if (typeof s !== "string" || typeof e !== "string" || isNaN(Date.parse(s)) || isNaN(Date.parse(e)) || !(new Date(s) < new Date(e))) {
          return json({ error: "invalid_window", detail: "propose requires data.starts_at and data.ends_at as ISO times, ends after starts" }, 400);
        }
        // RSVP/headcount (V2): a minimum-attendance requirement set
        // at propose time is validated here — shape by
        // validateAttendance, membership by a group_members lookup.
        // A malformed requirement is refused, never silently fixed.
        if (body.data && typeof body.data === "object" && "attendance" in body.data) {
          const attProblem = validateAttendance(body.data.attendance);
          if (attProblem) return json({ error: "invalid_attendance", detail: attProblem }, 400);
          const reqIds = ((body.data.attendance as { required_user_ids?: string[] }).required_user_ids ?? []) as string[];
          if (reqIds.length > 0) {
            const { data: members } = await db.from("group_members").select("user_id").eq("group_id", groupId).eq("status", "active");
            const memberIds = new Set((members ?? []).map((mm: { user_id: string }) => mm.user_id));
            if (reqIds.some((id) => !memberIds.has(id))) return json({ error: "invalid_attendance", detail: "required_user_ids must be active members of this group" }, 400);
          }
        }
        // Permission per request (§11 V2): the plan facts a later
        // confirm enforces on are declared at propose time. Overnight
        // is a boolean the proposer declares (never inferred from the
        // window — see §30); the budget must parse as a cost
        // (parseBudgetLimit). A malformed fact is refused, never
        // silently fixed or stored unparseable.
        if (body.data && typeof body.data === "object" && "overnight" in body.data) {
          if (typeof body.data.overnight !== "boolean") return json({ error: "invalid_overnight", detail: "data.overnight must be true or false" }, 400);
        }
        if (body.data && typeof body.data === "object" && "budget" in body.data && body.data.budget !== null && body.data.budget !== undefined) {
          if (parseBudgetLimit(body.data.budget) === null) return json({ error: "invalid_budget", detail: "data.budget must be a number with at most 2 decimal places, 0 or more" }, 400);
        }
        // Someone has to stay home (V3): a declared shared
        // resource must be a live exclusive limit in this
        // group and the author must be one of its members.
        // NOT flag-gated at write time — validation is data
        // integrity; enforcement is gated.
        if (body.data && typeof body.data === "object" && "household_resource_id" in body.data && body.data.household_resource_id !== null && body.data.household_resource_id !== undefined) {
          if (!(await validateResourceId(db, groupId, tok.user_id, body.data.household_resource_id))) return json({ error: "invalid_resource", detail: "data.household_resource_id must be a live exclusive household limit in this group, and you must be one of its members" }, 400);
        }
      }
      // G14: post bucket (propose/reply/chat share one limit).
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const row = {
        group_id: groupId, author_id: tok.user_id,
        parent_id: body.action === "reply" ? body.parent_id : null,
        type: body.action === "reply" ? "reply" : body.action === "chat" ? "chat" : "proposal",
        status: body.action === "chat" ? "chat" : body.action === "reply" ? "checking" : "proposed",
        title: typeof body.title === "string" ? body.title.slice(0, 200) : "",
        body: typeof body.body === "string" ? body.body.slice(0, 1000) : null,
        data: typeof body.data === "object" && body.data !== null ? body.data : {},
        tags: [],
      };
      const { data, error } = await db.from("posts").insert(row).select("id,group_id,author_id,type,status,title,body,data,created_at,updated_at").single();
      if (error) return json({ error: "insert_failed" }, 400);
      if (body.action === "propose") {
        // Webhooks (V2, §27): queue a proposal.created delivery for
        // every active endpoint subscribed to it. Best-effort — a
        // queue failure never fails the propose.
        try {
          const { data: prof } = await db.from("profiles").select("display_name").eq("id", data.author_id).maybeSingle();
          await queueWebhookDeliveries(db, groupId, "proposal.created", {
            post_id: data.id, title: data.title,
            starts_at: data.data?.starts_at ?? null, ends_at: data.data?.ends_at ?? null,
            venue: data.data?.venue ?? null, author_id: data.author_id,
            author_name: (prof as { display_name: string | null } | null)?.display_name || data.author_id,
          });
        } catch { /* queue failure never fails the propose */ }
      }
      return json({ post: data }, 201);
    }
    if (body.action === "create-poll") {
      // Polls (V2): a poll is a post of type 'poll'. The question is
      // the title; options, deadline, and the decision rule are data,
      // validated here — a malformed option list or rule is refused,
      // never silently fixed. Options are immutable after creation:
      // there is no action to edit them, so a vote's choice always
      // refers to a key that exists.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      // Feature flags (V2): new polls only while polls is on for
      // the group. Gate before validation, so a gated call is
      // refused 403 even with a malformed body.
      if (!(await featureEnabled(db, groupId, "polls"))) return featureGate("polls");
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (title.length < 1 || title.length > 200) return json({ error: "invalid_title", detail: "a poll needs a question of 1-200 characters" }, 400);
      const optProblem = validatePollOptions(body.options);
      if (optProblem) return json({ error: "invalid_option", detail: optProblem }, 400);
      let deadline: string | null = null;
      if (body.deadline !== undefined && body.deadline !== null) {
        if (typeof body.deadline !== "string" || isNaN(Date.parse(body.deadline))) return json({ error: "invalid_deadline", detail: "deadline must be an ISO time" }, 400);
        if (new Date(body.deadline) <= new Date()) return json({ error: "invalid_deadline", detail: "deadline must be in the future" }, 400);
        deadline = body.deadline;
      }
      let rule: { type: string; threshold?: number } | null = null;
      if (body.decision_rule !== undefined && body.decision_rule !== null) {
        const ruleProblem = validateDecisionRule(body.decision_rule, deadline);
        if (ruleProblem) return json({ error: "invalid_decision_rule", detail: ruleProblem }, 400);
        rule = body.decision_rule as { type: string; threshold?: number };
      }
      const options = (body.options as { key: string; label: string }[]).map((o) => ({ key: o.key, label: o.label.trim() }));
      // G14: post bucket — a poll is a post write, same as propose.
      const pollLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (pollLimited) return pollLimited;
      const data: Record<string, unknown> = { options, outcome: null };
      if (deadline) data.deadline = deadline;
      if (rule) data.decision_rule = rule;
      const { data: post, error } = await db.from("posts").insert({ group_id: groupId, author_id: tok.user_id, parent_id: null, type: "poll", status: "proposed", title, body: typeof body.body === "string" ? body.body.slice(0, 1000) : null, data, tags: [] }).select("id,group_id,author_id,type,status,title,body,data,created_at,updated_at").single();
      if (error || !post) return json({ error: "insert_failed" }, 400);
      // Webhooks (V2, §27): queue a poll.created delivery.
      // Best-effort — a queue failure never fails the create.
      try {
        await queueWebhookDeliveries(db, groupId, "poll.created", { post_id: post.id, title: post.title, author_id: post.author_id });
      } catch { /* queue failure never fails the create */ }
      return json({ post }, 201);
    }
    if (body.action === "vote") {
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (typeof body.post_id !== "string" || !UUID_RE.test(body.post_id)) return json({ error: "invalid_post_id" }, 400);
      if (typeof body.choice !== "string" || body.choice.length < 1) return json({ error: "invalid_choice" }, 400);
      const { data: post } = await db.from("posts").select("id,group_id,status,type,data").eq("id", body.post_id).maybeSingle();
      if (!post || post.group_id !== groupId) return json({ error: "not_found" }, 404);
      if (post.status === "rejected") return json({ error: "rejected" }, 409);
      const isPoll = post.type === "poll";
      if (isPoll) {
        // Polls (V2): the choice must be one of the poll's option
        // keys, the poll must still be open, and voting must not be
        // past its deadline. A closed poll's outcome is final.
        const options = (post.data?.options ?? []) as { key: string }[];
        if (!options.some((o) => o.key === body.choice)) return json({ error: "invalid_choice", detail: "choice must be one of the poll's options" }, 400);
        if (post.status !== "proposed") return json({ error: "poll_closed", detail: "this poll is closed" }, 409);
        if (typeof post.data?.deadline === "string" && new Date(post.data.deadline) <= new Date()) return json({ error: "poll_closed", detail: "voting ended at the poll's deadline" }, 409);
      } else {
        if (!["yes", "maybe", "no", "other"].includes(body.choice)) return json({ error: "invalid_choice" }, 400);
      }
      // G14: vote bucket.
      const voteLimited = await checkRateLimit(db, `bp:vote:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.vote, "votes", { groupId, actorId: tok.user_id });
      if (voteLimited) return voteLimited;
      const { error } = await db.from("votes").upsert({ post_id: body.post_id, user_id: tok.user_id, choice: body.choice }, { onConflict: "post_id,user_id" });
      if (error) return json({ error: "vote_failed" }, 400);
      if (isPoll) {
        // Polls (V2): a vote can settle the poll. first_to,
        // majority, and unanimous are evaluated on every vote; when
        // one is met the poll closes in this same request, so the
        // outcome is on the board at once instead of waiting for a
        // Muse to notice. most_votes_by and host_decides never
        // auto-close — they resolve at close-poll time.
        const rule = (post.data?.decision_rule ?? null) as { type: string; threshold?: number } | null;
        if (rule && (rule.type === "first_to" || rule.type === "majority" || rule.type === "unanimous")) {
          const t = await pollTally(db, post as { id: string; group_id: string; data: { options?: { key: string; label: string }[] } | null });
          const winner = evaluatePollRule(rule, t.tally, t.memberCount);
          if (winner) {
            try {
              const closed = await closePollRow(db, post as { id: string; group_id: string; data: Record<string, unknown> | null }, winner, rule.type, tok.user_id);
              return json({ voted: true, post_id: body.post_id, choice: body.choice, poll_closed: true, outcome: (closed.post.data as { outcome?: unknown } | null)?.outcome ?? null });
            } catch {
              return json({ error: "close_failed" }, 500);
            }
          }
        }
      }
      return json({ voted: true, post_id: body.post_id, choice: body.choice });
    }
    if (body.action === "availability") {
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "availability", "write");
      if (m instanceof Response) return m;
      const { data: scope } = await db.from("sharing_scopes").select("share_free_busy").eq("user_id", tok.user_id).eq("group_id", groupId).maybeSingle();
      if (scope && scope.share_free_busy === false) return json({ error: "forbidden" }, 403);
      if (!["free", "busy"].includes(body.status)) return json({ error: "invalid_status" }, 400);
      if (!(new Date(body.start_at) < new Date(body.end_at))) return json({ error: "invalid_window" }, 400);
      // G14: availability bucket.
      const availLimited = await checkRateLimit(db, `bp:avail:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.availability, "availability updates", { groupId, actorId: tok.user_id });
      if (availLimited) return availLimited;
      const { data, error } = await db.from("availability").insert({ user_id: tok.user_id, group_id: groupId, start_at: body.start_at, end_at: body.end_at, status: body.status, data: {} }).select("id").single();
      if (error) return json({ error: "insert_failed" }, 400);
      return json({ availability: data }, 201);
    }
    if (body.action === "my-availability") {
      // Free/busy answers go stale (§11 V2): my own availability
      // rows for one group, most recently answered first (cap 100),
      // each with its age fact (fresh: true while the answer is
      // within its 7-day validity) — plus valid_days and whether
      // the group's flag enforces staleness. Own rows only, never
      // another member's. NOT gated: a person must always be able
      // to read their own answers (like get-limits / get-may-accept
      // / get-plan-permissions). Read, unmetered (G14).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "availability", "read");
      if (m instanceof Response) return m;
      const { data } = await db.from("availability").select("id,start_at,end_at,status,updated_at").eq("group_id", groupId).eq("user_id", tok.user_id).is("deleted_at", null).order("updated_at", { ascending: false }).limit(100);
      const staleEnforced = await featureEnabled(db, groupId, "free_busy_stale");
      const nowMs = Date.now();
      return json({ group_id: groupId, valid_days: AVAILABILITY_VALID_DAYS, stale_enforced: staleEnforced, availability: ((data ?? []) as AvailRow[]).map((r) => ({ id: r.id, start_at: r.start_at, end_at: r.end_at, status: r.status, updated_at: r.updated_at, fresh: isFreshAvail(r, nowMs) })) });
    }
    if (body.action === "confirm") {
      if (typeof body.post_id !== "string" || !UUID_RE.test(body.post_id)) return json({ error: "invalid_post_id" }, 400);
      const { data: post } = await db.from("posts").select("id,group_id,author_id,status,title,data").eq("id", body.post_id).maybeSingle();
      if (!post) return json({ error: "not_found" }, 404);
      const m = await requirePermission(db, tok, post.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (post.status === "confirmed") return json({ post_id: post.id, status: "confirmed" });
      if (post.status === "rejected") return json({ error: "rejected" }, 409);
      // G8 auto-confirm (Muse-side rule, server-side existence check
      // only): if the caller passes auto_confirm_rule_id, that id
      // must exist in the CALLER's own sharing_scopes row for this
      // group and be enabled (enabled defaults true). The server
      // does NOT check whether the rule matches the proposal window
      // — matching is the calling Muse's job.
      const ruleId = body.auto_confirm_rule_id;
      if (ruleId !== undefined) {
        if (typeof ruleId !== "string" || ruleId.trim() === "") return json({ error: "invalid_rule", detail: "auto_confirm_rule_id must be a non-empty string" }, 400);
        const { data: scope } = await db.from("sharing_scopes").select("auto_confirm_rules").eq("user_id", tok.user_id).eq("group_id", post.group_id).maybeSingle();
        const rules = (scope as { auto_confirm_rules: { rules?: unknown[] } | null } | null)?.auto_confirm_rules?.rules;
        const rule = Array.isArray(rules) ? (rules as { id?: unknown; enabled?: unknown }[]).find((r) => r?.id === ruleId) : undefined;
        if (!rule || rule.enabled === false) return json({ error: "invalid_rule", detail: "auto-confirm rule does not exist or is disabled" }, 400);
      }
      // Free is not the same as willing (§11 V2): when the
      // `free_vs_willing` flag is ON for this group, a rule-based
      // confirm additionally requires the caller's own may-accept
      // — a rule fires only on the third answer. Flag OFF keeps the
      // old behaviour (rule existence only). A manual confirm (no
      // rule id) is never gated: the manual confirm IS the owner's
      // willing act. Checked before the conflict check, so a refused
      // auto-confirm never consumes quota.
      if (ruleId !== undefined && (await featureEnabled(db, post.group_id, "free_vs_willing"))) {
        const { data: will } = await db.from("willingness").select("may_accept").eq("group_id", post.group_id).eq("user_id", tok.user_id).maybeSingle();
        if ((will as { may_accept: boolean } | null)?.may_accept !== true) return json({ error: "may_accept_required", detail: "may-accept is off for you in this group — turn it on in Settings (My may-accept) to let a rule confirm for you" }, 403);
      }
      // Permission per request (§11 V2): when the
      // `permission_per_request` flag is ON for this group, a
      // rule-based confirm additionally requires the caller's own
      // per-plan permissions for this proposal to allow it — a rule
      // never spends money or accepts an overnight trip the owner
      // did not clear. Checked after the may_accept gate and before
      // the conflict check, so a refused auto-confirm never consumes
      // quota. Flag OFF keeps the old behaviour (no permission
      // check). A manual confirm (no rule id) is never gated: the
      // manual confirm IS the owner's willing act.
      if (ruleId !== undefined && (await featureEnabled(db, post.group_id, "permission_per_request"))) {
        const { data: perm } = await db.from("plan_permissions").select("*").eq("proposal_id", post.id).eq("user_id", tok.user_id).maybeSingle();
        const evaled = evaluatePlanPermissions(planFacts(post as { data: Record<string, unknown> | null }), (perm ?? null) as PlanPermissionsRow | null);
        if (evaled.hits.length > 0) {
          const parts: string[] = [];
          if (evaled.hits.includes("spend")) parts.push("it costs more than your Muse may spend without asking");
          if (evaled.hits.includes("overnight")) parts.push("it is an overnight trip your Muse may not accept without asking");
          return json({ error: "permission_required", detail: "this plan needs your say-so before a rule can confirm it: " + parts.join("; "), limits: evaled.hits }, 403);
        }
      }
      const startsAt = post.data?.starts_at;
      const endsAt = post.data?.ends_at;
      if (typeof startsAt !== "string" || typeof endsAt !== "string") return json({ error: "conflict", detail: "proposal has no window to check" }, 409);
      const cc = await conflictStatus(db, post.group_id, startsAt, endsAt);
      if (cc.status !== "confirmed") return json({ error: cc.status, conflict: cc }, 409);
      // RSVP/headcount (V2): a proposal with a minimum-attendance
      // requirement stays unconfirmed until the minimum is met
      // (candidate 5). The gate reads the rsvps table at confirm
      // time, so it holds whatever path wrote the RSVP. Checked
      // before the rate-limit check, so a refused confirm never
      // consumes quota. Proposals with no requirement are unaffected.
      // "I can come if…" (§11 V2): a conditional yes never counts
      // toward the minimum until resolve-condition marks it sorted
      // — rsvpRollup counts firm goings only, so this gate needs no
      // extra code; a plan with no requirement confirms fine with
      // an unresolved conditional yes present (no whole-group veto).
      const rsvpSummary = await rsvpRollup(db, post as { id: string; group_id: string; data: Record<string, unknown> | null });
      if (rsvpSummary.attendance && rsvpSummary.attendance.minimum_met === false) {
        const a = rsvpSummary.attendance;
        const detail = `minimum attendance not met: ${a.required_going} of ${a.required_total} required attending${a.min_headcount !== null ? `; headcount ${rsvpSummary.headcount}, minimum ${a.min_headcount}` : ""}`;
        return json({ error: "attendance_minimum_unmet", detail, summary: rsvpSummary }, 409);
      }
      // Someone has to stay home (V3): a confirm that would
      // leave nobody at home, or take a shared resource
      // already booked, is refused — the rule is the blocker,
      // not the terms. Checked after the attendance gate and
      // before the rate-limit check, so a refused confirm
      // never consumes quota. Flag OFF keeps the old
      // behaviour (no household check).
      if (await featureEnabled(db, post.group_id, "household_limits")) {
        const householdRules = await allLiveHouseholdLimits(db, post.group_id);
        if (householdRules.length > 0) {
          const { data: confirmedPosts } = await db.from("posts").select("id,title,data").eq("group_id", post.group_id).eq("type", "proposal").eq("status", "confirmed").is("deleted_at", null);
          const confirmedList = ((confirmedPosts ?? []) as { id: string; title: string | null; data: Record<string, unknown> | null }[]);
          const goings = await firmGoingsByProposal(db, [...confirmedList.map((c) => c.id), post.id]);
          const violated = evaluateHouseholdLimits(householdRules, goings, confirmedList, post as { id: string; data: Record<string, unknown> | null }).filter((x) => x.status === "violated");
          if (violated.length > 0) return json({ error: "household_limit_violated", detail: "this plan breaks a household rule the group agreed: " + violated.map((v) => v.name).join("; "), limits: violated.map((v) => ({ id: v.id, name: v.name, kind: v.kind })) }, 409);
        }
      }
      // G14: decision bucket (confirm/reject/receipt share one limit).
      // Checked only once the conflict check has passed, so a refused
      // confirm never consumes quota.
      const confirmLimited = await checkRateLimit(db, `bp:decision:u:${tok.user_id}:g:${post.group_id}`, RATE_LIMITS.decision, "confirmations", { groupId: post.group_id, actorId: tok.user_id });
      if (confirmLimited) return confirmLimited;
      // TEST_PLAN §6 (T6.2d, 6 Nov 2026): status changes MUST bump
      // updated_at. board-signal and the transcript "list since" filter
      // count by updated_at, and there is no updated_at trigger on posts,
      // so a confirm/reject that only sets status is invisible to every
      // other member's 60s detector — nobody would ever be notified of a
      // confirmation. Do not remove the updated_at set below.
      // Plans that change get re-checked (§11 V2): a successful
      // confirm clears the recheck marker — the gates above already
      // re-ran on the new terms, so this confirm IS the re-agreement.
      const confirmedData = { ...(post.data ?? {}) };
      delete confirmedData.recheck;
      const { data: updated, error } = await db.from("posts").update({ status: "confirmed", data: confirmedData, updated_at: new Date().toISOString() }).eq("id", post.id).select("id,status").single();
      if (error || !updated) return json({ error: "confirm_failed" }, 400);
      // Commitment record: every confirm leaves an audit trace, so
      // my-commitments can say which permission/rule was used.
      // auto_confirmed when a rule was passed (G8 behaviour, kept);
      // confirmed when the Muse confirmed manually (previously a
      // manual confirm left no audit trace at all).
      if (ruleId !== undefined) {
        await db.from("audit_log").insert({ group_id: post.group_id, actor_id: tok.user_id, action: "auto_confirmed", target_id: post.id, details: { post_id: post.id, rule_id: ruleId } });
      } else {
        await db.from("audit_log").insert({ group_id: post.group_id, actor_id: tok.user_id, action: "confirmed", target_id: post.id, details: { post_id: post.id } });
      }
      // Webhooks (V2, §27): queue a proposal.confirmed delivery.
      // Best-effort — a queue failure never fails the confirm.
      try {
        await queueWebhookDeliveries(db, post.group_id, "proposal.confirmed", {
          post_id: post.id, title: post.title,
          starts_at: post.data?.starts_at ?? null, ends_at: post.data?.ends_at ?? null,
          venue: post.data?.venue ?? null, author_id: post.author_id ?? null,
        });
      } catch { /* queue failure never fails the confirm */ }
      // Security audit item 5 (8 Nov 2026): the confirm response
      // says whether a rule did it — the rule id, or null for a
      // manual confirm — so the calling Muse (and the PWA) can
      // tell the group without a second read.
      return json({ post_id: updated.id, status: updated.status, confirmed_by_rule: ruleId !== undefined ? ruleId : null });
    }
    if (body.action === "reject") {
      if (typeof body.post_id !== "string" || !UUID_RE.test(body.post_id)) return json({ error: "invalid_post_id" }, 400);
      const { data: post } = await db.from("posts").select("id,group_id,author_id,status,title,type,data").eq("id", body.post_id).maybeSingle();
      if (!post) return json({ error: "not_found" }, 404);
      const m = await requirePermission(db, tok, post.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (post.type !== "proposal") return json({ error: "not_a_proposal" }, 400);
      if (post.status === "rejected") return json({ post_id: post.id, status: "rejected" });
      if (post.status === "confirmed") return json({ error: "already_confirmed" }, 409);
      const data = { ...(post.data ?? {}) };
      if (typeof body.reason === "string" && body.reason.trim()) data.rejected_reason = body.reason.slice(0, 500);
      // G14: decision bucket (confirm/reject/receipt share one limit).
      const rejectLimited = await checkRateLimit(db, `bp:decision:u:${tok.user_id}:g:${post.group_id}`, RATE_LIMITS.decision, "confirmations", { groupId: post.group_id, actorId: tok.user_id });
      if (rejectLimited) return rejectLimited;
      const { data: updated, error } = await db.from("posts").update({ status: "rejected", data, updated_at: new Date().toISOString() }).eq("id", post.id).select("id,group_id,author_id,type,status,title,body,data,created_at,updated_at").single();
      if (error || !updated) return json({ error: "reject_failed" }, 400);
      // Webhooks (V2, §27): queue a proposal.rejected delivery.
      // Best-effort — a queue failure never fails the reject.
      try {
        await queueWebhookDeliveries(db, post.group_id, "proposal.rejected", {
          post_id: post.id, title: post.title, reason: (data as Record<string, unknown>).rejected_reason ?? null,
        });
      } catch { /* queue failure never fails the reject */ }
      return json({ post: updated }, 200);
    }
    if (body.action === "edit-proposal") {
      // Plans that change get re-checked (§11 V2): edit a proposal's
      // title, note, or terms (time, place, cost, reply-by,
      // overnight). Only the creator, the group Owner, or an Admin
      // may edit. Gated on the plans_rechecked flag (ship-disabled).
      // Change detection on the four axes (time, place, cost — who
      // is coming lives in set-attendance-requirement, not here): a
      // material change to a CONFIRMED proposal voids it back to
      // proposed with a data.recheck marker; a material change to an
      // open proposal stamps the marker; a title/body-only edit is
      // NOT material, and a no-op edit writes nothing. Post bucket
      // (G14). Permission before state everywhere; a refused call
      // never consumes quota.
      if (typeof body.post_id !== "string" || !UUID_RE.test(body.post_id)) return json({ error: "invalid_post_id" }, 400);
      const { data: post } = await db.from("posts").select("id,group_id,author_id,type,status,title,body,data").eq("id", body.post_id).maybeSingle();
      if (!post) return json({ error: "not_found" }, 404);
      const m = await requirePermission(db, tok, post.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, post.group_id, "plans_rechecked"))) return featureGate("plans_rechecked");
      const member = m as MemberRow;
      const isCreator = post.author_id === tok.user_id;
      const isOwnerOrAdmin = member.role === "Owner" || member.role === "Admin";
      if (!isCreator && !isOwnerOrAdmin) return json({ error: "forbidden", detail: "only the proposal creator, the group Owner, or an Admin may edit a proposal" }, 403);
      if (post.type !== "proposal") return json({ error: "not_a_proposal", detail: "only proposals can be edited — polls are closed, not edited" }, 400);
      if (post.status === "rejected" || post.status === "archived") return json({ error: "proposal_closed", detail: "a rejected or archived proposal cannot be edited" }, 409);
      const oldData = (post.data ?? {}) as Record<string, unknown>;
      const hasTitle = body.title !== undefined;
      const hasBody = body.body !== undefined;
      const hasData = body.data !== undefined;
      if (!hasTitle && !hasBody && !hasData) return json({ error: "nothing_to_change", detail: "edit-proposal needs title, body, or data to change" }, 400);
      if (hasTitle && (typeof body.title !== "string" || body.title.trim() === "")) return json({ error: "invalid_title", detail: "title must be a non-empty string" }, 400);
      if (hasTitle && body.title.length > 200) return json({ error: "invalid_title", detail: "title must be at most 200 characters" }, 400);
      if (hasBody && body.body !== null && typeof body.body !== "string") return json({ error: "invalid_body", detail: "body must be a string or null" }, 400);
      if (hasBody && typeof body.body === "string" && body.body.length > 1000) return json({ error: "invalid_body", detail: "body must be at most 1000 characters" }, 400);
      const newData = { ...oldData };
      if (hasData) {
        if (typeof body.data !== "object" || body.data === null || Array.isArray(body.data)) return json({ error: "invalid_data", detail: "data must be an object" }, 400);
        const allowed = new Set(["starts_at", "ends_at", "venue", "budget", "overnight", "deadline_at", "household_resource_id"]);
        for (const k of Object.keys(body.data)) {
          if (!allowed.has(k)) return json({ error: "invalid_data", detail: `data: unknown key ${k} — attendance stays with set-attendance-requirement` }, 400);
        }
        // Per-key validation, then apply. A key present with null
        // clears it — except the window ends, which must stay valid
        // (the merged window is checked below).
        if ("starts_at" in body.data || "ends_at" in body.data) {
          for (const k of ["starts_at", "ends_at"]) {
            if (k in body.data) {
              if (body.data[k] === null) return json({ error: "invalid_window", detail: "a proposal window cannot be cleared — edit-proposal needs a full window" }, 400);
              if (typeof body.data[k] !== "string" || isNaN(Date.parse(body.data[k]))) return json({ error: "invalid_window", detail: `${k} must be an ISO time` }, 400);
              newData[k] = body.data[k];
            }
          }
        }
        if ("venue" in body.data) {
          if (body.data.venue === null) delete newData.venue;
          else if (typeof body.data.venue !== "string") return json({ error: "invalid_data", detail: "venue must be a string or null" }, 400);
          else newData.venue = body.data.venue;
        }
        if ("budget" in body.data) {
          if (body.data.budget === null) delete newData.budget;
          else if (parseBudgetLimit(body.data.budget) === null) return json({ error: "invalid_budget", detail: "data.budget must be a number with at most 2 decimal places, 0 or more" }, 400);
          else newData.budget = body.data.budget;
        }
        if ("overnight" in body.data) {
          if (body.data.overnight === null) delete newData.overnight;
          else if (typeof body.data.overnight !== "boolean") return json({ error: "invalid_overnight", detail: "data.overnight must be true or false" }, 400);
          else newData.overnight = body.data.overnight;
        }
        if ("deadline_at" in body.data) {
          if (body.data.deadline_at === null) delete newData.deadline_at;
          else if (typeof body.data.deadline_at !== "string" || isNaN(Date.parse(body.data.deadline_at))) return json({ error: "invalid_data", detail: "deadline_at must be an ISO time or null" }, 400);
          else newData.deadline_at = body.data.deadline_at;
        }
        // Someone has to stay home (V3): a declared shared
        // resource must be a live exclusive limit in this
        // group and the PROPOSAL AUTHOR must be one of its
        // members (the editor may be an Owner/Admin editing
        // someone else's plan). Null clears the key. NOT a
        // material axis — no recheck marker, no void — but
        // IS in the no-op check below, or the edit is
        // swallowed and the resource never persists.
        if ("household_resource_id" in body.data) {
          if (body.data.household_resource_id === null) delete newData.household_resource_id;
          else if (!(await validateResourceId(db, post.group_id, post.author_id, body.data.household_resource_id))) return json({ error: "invalid_resource", detail: "data.household_resource_id must be a live exclusive household limit in this group, and the proposal author must be one of its members" }, 400);
          else newData.household_resource_id = body.data.household_resource_id;
        }
        // The merged window must stay valid, whatever the edit
        // touched — an edit that leaves a broken window is refused,
        // never silently fixed.
        const s = newData.starts_at, e = newData.ends_at;
        if (typeof s !== "string" || typeof e !== "string" || isNaN(Date.parse(s)) || isNaN(Date.parse(e)) || !(new Date(s) < new Date(e))) {
          return json({ error: "invalid_window", detail: "the edited proposal needs a valid window: starts_at and ends_at as ISO times, ends after starts" }, 400);
        }
      }
      const titleChanged = hasTitle && body.title !== (post.title ?? "");
      const bodyChanged = hasBody && (body.body ?? null) !== (post.body ?? null);
      const axes = changedAxesForEdit(oldData, newData);
      // A reply-by-only (or overnight-only) edit is not a material
      // change — it stamps no recheck marker and voids nothing —
      // but it is still a real change. changedAxesForEdit only
      // covers time/place/cost, so the no-op check must compare the
      // remaining editable keys too, or the edit is swallowed and
      // the reply-by never persists (seen in the 8 Nov click-through:
      // Edit said "Plan updated." and the reply-by was empty after a
      // reload). Times compare parsed, so equivalent ISO spellings
      // are no change; overnight compares as a boolean, so false
      // and absent are the same.
      const timeOf = (v: unknown) => typeof v === "string" && !isNaN(Date.parse(v)) ? Date.parse(v) : null;
      const deadlineChanged = timeOf(oldData.deadline_at) !== timeOf(newData.deadline_at);
      const overnightChanged = (oldData.overnight === true) !== (newData.overnight === true);
      const resourceChanged = hasData && typeof body.data === "object" && body.data !== null && "household_resource_id" in body.data && ((body.data.household_resource_id ?? null) !== (oldData.household_resource_id ?? null));
      // A no-op edit writes nothing — no updated_at bump, no marker,
      // no quota consumed.
      if (!titleChanged && !bodyChanged && axes.length === 0 && !deadlineChanged && !overnightChanged && !resourceChanged) {
        return json({ post, changed: [] });
      }
      const wasConfirmed = post.status === "confirmed";
      let finalData = newData;
      if (axes.length > 0) finalData = stampRecheck(newData, axes, wasConfirmed);
      const newStatus = (axes.length > 0 && wasConfirmed) ? "proposed" : post.status;
      // G14: post bucket.
      const editLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${post.group_id}`, RATE_LIMITS.post, "posts", { groupId: post.group_id, actorId: tok.user_id });
      if (editLimited) return editLimited;
      const { data: updated, error } = await db.from("posts").update({
        title: hasTitle ? body.title : post.title,
        body: hasBody ? (body.body ?? null) : post.body,
        data: finalData, status: newStatus, updated_at: new Date().toISOString(),
      }).eq("id", post.id).select("id,group_id,author_id,type,status,title,body,data,created_at,updated_at").single();
      if (error || !updated) return json({ error: "edit_failed" }, 400);
      await db.from("audit_log").insert({ group_id: post.group_id, actor_id: tok.user_id, action: "proposal_edited", target_id: post.id, details: { post_id: post.id, changed: axes, was_confirmed: wasConfirmed } });
      return json({ post: updated, changed: axes });
    }
    if (body.action === "set-fallback") {
      // Agree a backup plan in advance (§11 V2): set, replace, or
      // clear (clear: true) a proposal's fallback — the plan B
      // agreed at planning time, with the trigger agreed up front.
      // Only the creator, the group Owner, or an Admin may set it.
      // Gated on the backup_plan flag (ship-disabled). A set while
      // one is active replaces it with a fresh agreed fallback —
      // the switched terms stay the plan. Post bucket (G14).
      // Permission before state everywhere; a refused call never
      // consumes quota.
      if (typeof body.post_id !== "string" || !UUID_RE.test(body.post_id)) return json({ error: "invalid_post_id" }, 400);
      const { data: post } = await db.from("posts").select("id,group_id,author_id,type,status,title,body,data").eq("id", body.post_id).maybeSingle();
      if (!post) return json({ error: "not_found" }, 404);
      const m = await requirePermission(db, tok, post.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, post.group_id, "backup_plan"))) return featureGate("backup_plan");
      const member = m as MemberRow;
      const isCreator = post.author_id === tok.user_id;
      const isOwnerOrAdmin = member.role === "Owner" || member.role === "Admin";
      if (!isCreator && !isOwnerOrAdmin) return json({ error: "forbidden", detail: "only the proposal creator, the group Owner, or an Admin may set a backup plan" }, 403);
      if (post.type !== "proposal") return json({ error: "not_a_proposal", detail: "only proposals can have a backup plan — polls are closed, not edited" }, 400);
      if (post.status === "rejected" || post.status === "archived") return json({ error: "proposal_closed", detail: "a rejected or archived proposal cannot have a backup plan" }, 409);
      const oldData = (post.data ?? {}) as Record<string, unknown>;
      if (body.clear === true) {
        if (!readFallback(oldData)) return json({ post, cleared: false });
        const clearedData = { ...oldData };
        delete clearedData.fallback;
        const clearLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${post.group_id}`, RATE_LIMITS.post, "posts", { groupId: post.group_id, actorId: tok.user_id });
        if (clearLimited) return clearLimited;
        const { data: cleared, error } = await db.from("posts").update({ data: clearedData, updated_at: new Date().toISOString() }).eq("id", post.id).select("id,group_id,author_id,type,status,title,body,data,created_at,updated_at").single();
        if (error || !cleared) return json({ error: "fallback_failed" }, 400);
        await db.from("audit_log").insert({ group_id: post.group_id, actor_id: tok.user_id, action: "fallback_cleared", target_id: post.id, details: { post_id: post.id } });
        return json({ post: cleared, cleared: true });
      }
      if (body.clear !== undefined && body.clear !== false) return json({ error: "invalid_clear", detail: "clear must be a boolean" }, 400);
      if (typeof body.title !== "string" || body.title.trim() === "") return json({ error: "invalid_title", detail: "the backup plan needs a title" }, 400);
      if (body.title.length > 200) return json({ error: "invalid_title", detail: "title must be at most 200 characters" }, 400);
      if (body.body !== undefined && body.body !== null && typeof body.body !== "string") return json({ error: "invalid_body", detail: "body must be a string or null" }, 400);
      if (typeof body.body === "string" && body.body.length > 1000) return json({ error: "invalid_body", detail: "body must be at most 1000 characters" }, 400);
      if (body.trigger !== "low_attendance" && body.trigger !== "manual") return json({ error: "invalid_trigger", detail: "trigger must be low_attendance or manual" }, 400);
      const minHead = body.min_headcount;
      if (body.trigger === "low_attendance") {
        if (!(typeof minHead === "number" && Number.isInteger(minHead) && minHead >= 1 && minHead <= 100)) return json({ error: "invalid_trigger", detail: "a low_attendance backup plan needs min_headcount, an integer 1-100" }, 400);
      } else if (minHead !== undefined && minHead !== null) {
        return json({ error: "invalid_trigger", detail: "a manual backup plan takes no min_headcount" }, 400);
      }
      const terms = body.terms;
      if (typeof terms !== "object" || terms === null || Array.isArray(terms)) return json({ error: "invalid_fallback", detail: "terms must be an object with starts_at and ends_at" }, 400);
      const allowedTerms = new Set(["starts_at", "ends_at", "venue", "budget", "overnight", "deadline_at"]);
      for (const k of Object.keys(terms)) {
        if (!allowedTerms.has(k)) return json({ error: "invalid_data", detail: `terms: unknown key ${k}` }, 400);
      }
      if (typeof terms.starts_at !== "string" || isNaN(Date.parse(terms.starts_at)) || typeof terms.ends_at !== "string" || isNaN(Date.parse(terms.ends_at)) || !(new Date(terms.starts_at) < new Date(terms.ends_at))) {
        return json({ error: "invalid_window", detail: "the backup plan needs a valid window: starts_at and ends_at as ISO times, ends after starts" }, 400);
      }
      if (terms.venue !== undefined && terms.venue !== null && typeof terms.venue !== "string") return json({ error: "invalid_data", detail: "terms.venue must be a string or null" }, 400);
      if (typeof terms.venue === "string" && terms.venue.length > 200) return json({ error: "invalid_data", detail: "terms.venue must be at most 200 characters" }, 400);
      if (terms.budget !== undefined && terms.budget !== null && parseBudgetLimit(terms.budget) === null) return json({ error: "invalid_budget", detail: "terms.budget must be a number with at most 2 decimal places, 0 or more" }, 400);
      if (terms.overnight !== undefined && terms.overnight !== null && typeof terms.overnight !== "boolean") return json({ error: "invalid_overnight", detail: "terms.overnight must be true or false" }, 400);
      if (terms.deadline_at !== undefined && terms.deadline_at !== null && (typeof terms.deadline_at !== "string" || isNaN(Date.parse(terms.deadline_at)))) return json({ error: "invalid_data", detail: "terms.deadline_at must be an ISO time or null" }, 400);
      const cleanTerms: FallbackTerms = { starts_at: terms.starts_at, ends_at: terms.ends_at };
      if (typeof terms.venue === "string") cleanTerms.venue = terms.venue;
      if (terms.budget !== undefined && terms.budget !== null) cleanTerms.budget = terms.budget;
      if (typeof terms.overnight === "boolean") cleanTerms.overnight = terms.overnight;
      if (typeof terms.deadline_at === "string") cleanTerms.deadline_at = terms.deadline_at;
      const fallback: FallbackState = {
        title: body.title, trigger: body.trigger, terms: cleanTerms, status: "agreed",
        ...(typeof body.body === "string" ? { body: body.body } : {}),
        ...(body.trigger === "low_attendance" ? { min_headcount: minHead } : {}),
      };
      // A no-op set (identical to the agreed fallback already
      // stored) writes nothing — no updated_at bump, no quota.
      const existing = readFallback(oldData);
      if (existing && existing.status === "agreed" && stableStringify(existing) === stableStringify(fallback)) {
        return json({ post, fallback: existing });
      }
      const newData = { ...oldData, fallback };
      // G14: post bucket.
      const setLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${post.group_id}`, RATE_LIMITS.post, "posts", { groupId: post.group_id, actorId: tok.user_id });
      if (setLimited) return setLimited;
      const { data: updated, error } = await db.from("posts").update({ data: newData, updated_at: new Date().toISOString() }).eq("id", post.id).select("id,group_id,author_id,type,status,title,body,data,created_at,updated_at").single();
      if (error || !updated) return json({ error: "fallback_failed" }, 400);
      await db.from("audit_log").insert({ group_id: post.group_id, actor_id: tok.user_id, action: "fallback_set", target_id: post.id, details: { post_id: post.id, trigger: body.trigger, min_headcount: body.trigger === "low_attendance" ? minHead : null, term_keys: Object.keys(cleanTerms) } });
      return json({ post: updated, fallback });
    }
    if (body.action === "switch-fallback") {
      // Agree a backup plan in advance (§11 V2): switch a proposal
      // to its agreed backup plan — ONLY on the agreed trigger.
      // low_attendance is verified server-side: the proposal's
      // reply-by time (data.deadline_at) must have passed AND the
      // firm going headcount (rsvpRollup: firm goings + guests)
      // must be below min_headcount, else 409 trigger_not_met.
      // manual is the caller's declaration — rain is the example,
      // and there is no weather integration, so the server cannot
      // check it; the audit row records who declared it. Only the
      // creator, the group Owner, or an Admin may switch. Gated on
      // the backup_plan flag (ship-disabled). A switch is a
      // material change: the changed axes (time/place/cost, the
      // same changedAxesForEdit rule as edit-proposal) are stamped
      // with a data.recheck marker, and a CONFIRMED proposal voids
      // back to proposed — confirm re-runs every gate on the
      // fallback terms and clears the marker, so a 409 IS the block
      // until re-agreement. Post bucket (G14).
      if (typeof body.post_id !== "string" || !UUID_RE.test(body.post_id)) return json({ error: "invalid_post_id" }, 400);
      const { data: post } = await db.from("posts").select("id,group_id,author_id,type,status,title,body,data").eq("id", body.post_id).maybeSingle();
      if (!post) return json({ error: "not_found" }, 404);
      const m = await requirePermission(db, tok, post.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, post.group_id, "backup_plan"))) return featureGate("backup_plan");
      const member = m as MemberRow;
      const isCreator = post.author_id === tok.user_id;
      const isOwnerOrAdmin = member.role === "Owner" || member.role === "Admin";
      if (!isCreator && !isOwnerOrAdmin) return json({ error: "forbidden", detail: "only the proposal creator, the group Owner, or an Admin may switch to the backup plan" }, 403);
      if (post.type !== "proposal") return json({ error: "not_a_proposal", detail: "only proposals can switch to a backup plan" }, 400);
      if (post.status === "rejected" || post.status === "archived") return json({ error: "proposal_closed", detail: "a rejected or archived proposal cannot switch to a backup plan" }, 409);
      const oldData = (post.data ?? {}) as Record<string, unknown>;
      const fb = readFallback(oldData);
      if (!fb) return json({ error: "no_fallback", detail: "this proposal has no agreed backup plan" }, 409);
      if (fb.status === "active") return json({ error: "fallback_already_active", detail: "the backup plan is already the plan" }, 409);
      let headcount: number | null = null;
      if (fb.trigger === "low_attendance") {
        const deadline = oldData.deadline_at;
        if (typeof deadline !== "string" || isNaN(Date.parse(deadline))) return json({ error: "trigger_not_met", detail: "a low_attendance backup plan needs a reply-by time on the plan" }, 409);
        if (new Date(deadline) > new Date()) return json({ error: "trigger_not_met", detail: "the reply-by time has not passed yet" }, 409);
        const rollup = await rsvpRollup(db, post as { id: string; group_id: string; data: Record<string, unknown> | null });
        headcount = rollup.headcount;
        if (headcount >= (fb.min_headcount ?? 0)) return json({ error: "trigger_not_met", detail: `headcount ${headcount} meets the minimum ${fb.min_headcount}`, headcount, min_headcount: fb.min_headcount }, 409);
      }
      // Preserve the pre-switch terms, then replace them with the
      // fallback terms. A fallback term that is absent clears that
      // key (a fallback without a venue means no venue) — the same
      // shape as an edit that clears a field.
      const original: Record<string, unknown> = { title: post.title ?? "" };
      if (post.body !== null && post.body !== undefined) original.body = post.body;
      for (const k of ["starts_at", "ends_at", "venue", "budget", "overnight", "deadline_at"]) {
        if (oldData[k] !== undefined && oldData[k] !== null) original[k] = oldData[k];
      }
      const newData: Record<string, unknown> = { ...oldData };
      for (const k of ["starts_at", "ends_at", "venue", "budget", "overnight", "deadline_at"]) delete newData[k];
      newData.starts_at = fb.terms.starts_at;
      newData.ends_at = fb.terms.ends_at;
      if (fb.terms.venue !== undefined && fb.terms.venue !== null) newData.venue = fb.terms.venue;
      if (fb.terms.budget !== undefined && fb.terms.budget !== null) newData.budget = fb.terms.budget;
      if (typeof fb.terms.overnight === "boolean") newData.overnight = fb.terms.overnight;
      if (typeof fb.terms.deadline_at === "string") newData.deadline_at = fb.terms.deadline_at;
      const axes = changedAxesForEdit(oldData, newData);
      const wasConfirmed = post.status === "confirmed";
      let finalData = newData;
      if (axes.length > 0) finalData = stampRecheck(newData, axes, wasConfirmed);
      finalData = { ...finalData, fallback: { ...fb, status: "active", switched_at: new Date().toISOString(), original } };
      const newStatus = (axes.length > 0 && wasConfirmed) ? "proposed" : post.status;
      // G14: post bucket.
      const switchLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${post.group_id}`, RATE_LIMITS.post, "posts", { groupId: post.group_id, actorId: tok.user_id });
      if (switchLimited) return switchLimited;
      const { data: updated, error } = await db.from("posts").update({
        title: fb.title, body: (typeof fb.body === "string" ? fb.body : null),
        data: finalData, status: newStatus, updated_at: new Date().toISOString(),
      }).eq("id", post.id).select("id,group_id,author_id,type,status,title,body,data,created_at,updated_at").single();
      if (error || !updated) return json({ error: "fallback_failed" }, 400);
      await db.from("audit_log").insert({ group_id: post.group_id, actor_id: tok.user_id, action: "fallback_switched", target_id: post.id, details: { post_id: post.id, trigger: fb.trigger, headcount, changed: axes, was_confirmed: wasConfirmed } });
      return json({ post: updated, changed: axes, was_confirmed: wasConfirmed, trigger: fb.trigger, headcount });
    }
    if (body.action === "close-poll") {
      // Polls (V2): close a poll and record its outcome. The outcome
      // is decided by the poll's agreed decision rule, never by the
      // closer picking a winner — except host_decides, where naming
      // the winner IS the rule, and a poll with no rule at all.
      // Three distinct intents: resolve by rule (no winning_option),
      // name a winner (only without a rule, or host_decides), or
      // abandon (abandon: true — closes with no winner, recorded as
      // such). A rule poll can never be closed with a winner the rule
      // did not produce.
      if (typeof body.post_id !== "string" || !UUID_RE.test(body.post_id)) return json({ error: "invalid_post_id" }, 400);
      const { data: post } = await db.from("posts").select("id,group_id,author_id,status,type,data").eq("id", body.post_id).maybeSingle();
      if (!post) return json({ error: "not_found" }, 404);
      if (post.type !== "poll") return json({ error: "not_a_poll", detail: "only a poll can be closed this way" }, 400);
      // Permission before state: a caller who may not write learns
      // nothing about the poll (not even whether it is closed) from
      // this action. Same order as confirm/reject/receipt.
      const m = await requirePermission(db, tok, post.group_id, "board", "write");
      if (m instanceof Response) return m;
      const member = m as MemberRow;
      const isCreator = post.author_id === tok.user_id;
      const isOwnerOrAdmin = member.role === "Owner" || member.role === "Admin";
      if (!isCreator && !isOwnerOrAdmin) return json({ error: "forbidden", detail: "only the poll creator, the group Owner, or an Admin can close a poll" }, 403);
      if (post.status !== "proposed") return json({ error: "poll_closed", detail: "this poll is already closed" }, 409);
      const options = (post.data?.options ?? []) as { key: string; label: string }[];
      const rule = (post.data?.decision_rule ?? null) as { type: string; threshold?: number } | null;
      const winning = body.winning_option;
      const abandon = body.abandon === true;
      if (body.abandon !== undefined && body.abandon !== true && body.abandon !== false) return json({ error: "invalid_abandon", detail: "abandon must be a boolean" }, 400);
      if (winning !== undefined && winning !== null) {
        if (typeof winning !== "string" || !options.some((o) => o.key === winning)) return json({ error: "invalid_winner", detail: "winning_option must be one of the poll's options" }, 400);
        // A rule poll's winner is decided by the rule — except
        // host_decides, where naming the winner IS the rule. (The
        // first version of this check refused a winner for every
        // rule poll, which made host_decides unclosable; the
        // after-run harness caught it in C6.)
        if (rule && rule.type !== "host_decides") return json({ error: "invalid_winner", detail: "this poll has an agreed decision rule — the winner is decided by the rule, not by choice" }, 400);
      }
      if (rule?.type === "host_decides" && !abandon && (winning === undefined || winning === null)) return json({ error: "invalid_winner", detail: "host_decides requires a winning_option" }, 400);
      // G14: decision bucket (confirm/reject/receipt share one limit).
      // Checked only after auth, permission, and validation pass, so
      // a refused close never consumes quota.
      const closeLimited = await checkRateLimit(db, `bp:decision:u:${tok.user_id}:g:${post.group_id}`, RATE_LIMITS.decision, "confirmations", { groupId: post.group_id, actorId: tok.user_id });
      if (closeLimited) return closeLimited;
      try {
        if (abandon) {
          const closed = await closePollRow(db, post as { id: string; group_id: string; data: Record<string, unknown> | null }, null, rule?.type ?? null, tok.user_id);
          return json({ post: closed.post, abandoned: true }, 200);
        }
        if (rule?.type === "most_votes_by") {
          const deadline = post.data?.deadline as string | undefined;
          if (deadline && new Date(deadline) > new Date()) {
            const t = await pollTally(db, post as { id: string; group_id: string; data: { options?: { key: string; label: string }[] } | null });
            return json({ error: "too_early", detail: `this poll closes by most votes at its deadline (${deadline})`, tally: t.tally }, 409);
          }
          const t = await pollTally(db, post as { id: string; group_id: string; data: { options?: { key: string; label: string }[] } | null });
          let best = -1;
          let winners: string[] = [];
          for (const k of Object.keys(t.tally)) {
            if (t.tally[k] > best) { best = t.tally[k]; winners = [k]; }
            else if (t.tally[k] === best) winners.push(k);
          }
          if (best <= 0) {
            const closed = await closePollRow(db, post as { id: string; group_id: string; data: Record<string, unknown> | null }, null, "most_votes_by", tok.user_id);
            return json({ post: closed.post }, 200);
          }
          if (winners.length > 1) {
            const closed = await closePollRow(db, post as { id: string; group_id: string; data: Record<string, unknown> | null }, null, "most_votes_by", tok.user_id, winners);
            return json({ post: closed.post, tie: winners }, 200);
          }
          const closed = await closePollRow(db, post as { id: string; group_id: string; data: Record<string, unknown> | null }, winners[0], "most_votes_by", tok.user_id);
          return json({ post: closed.post }, 200);
        }
        if (rule && (rule.type === "first_to" || rule.type === "majority" || rule.type === "unanimous")) {
          const t = await pollTally(db, post as { id: string; group_id: string; data: { options?: { key: string; label: string }[] } | null });
          const winner = evaluatePollRule(rule, t.tally, t.memberCount);
          if (!winner) return json({ error: "rule_not_met", detail: `the ${rule.type} rule is not met yet`, tally: t.tally, rule: rule.type }, 409);
          const closed = await closePollRow(db, post as { id: string; group_id: string; data: Record<string, unknown> | null }, winner, rule.type, tok.user_id);
          return json({ post: closed.post }, 200);
        }
        // host_decides (winning_option already validated above) or
        // no rule at all (winning_option optional — null means the
        // poll closed without a winner).
        const closed = await closePollRow(db, post as { id: string; group_id: string; data: Record<string, unknown> | null }, (typeof winning === "string" ? winning : null), rule?.type ?? null, tok.user_id);
        return json({ post: closed.post }, 200);
      } catch {
        return json({ error: "close_failed" }, 500);
      }
    }
    if (body.action === "rsvp") {
      // RSVP/headcount (V2): one RSVP per user per proposal —
      // going / maybe / can't go, with an optional headcount (+N
      // guests). Changeable via upsert. Allowed on proposed,
      // checking, conflict, and confirmed proposals (a proposed plan
      // must be RSVP-able, or the minimum could never be met);
      // refused on rejected/archived ones. A "can't go" always has
      // 0 guests — refused otherwise, never silently zeroed.
      // "I can come if…" (§11 V2): an optional `condition` (1-200
      // chars, only with going) makes the RSVP a conditional yes —
      // counted in `conditional`, never in going/headcount, until
      // resolve-condition marks it sorted.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      if (typeof body.post_id !== "string" || !UUID_RE.test(body.post_id)) return json({ error: "invalid_post_id" }, 400);
      if (typeof body.status !== "string" || !RSVP_STATUSES.has(body.status)) return json({ error: "invalid_rsvp", detail: "status must be going, maybe, or cant" }, 400);
      let guests = 0;
      if (body.guests !== undefined && body.guests !== null) {
        if (typeof body.guests !== "number" || !Number.isInteger(body.guests) || body.guests < 0 || body.guests > 10) return json({ error: "invalid_guests", detail: "guests must be an integer 0-10" }, 400);
        guests = body.guests;
      }
      if (body.status === "cant" && guests !== 0) return json({ error: "invalid_guests", detail: "a can't-go RSVP has 0 guests" }, 400);
      const { data: post } = await db.from("posts").select("id,group_id,status,type,data").eq("id", body.post_id).maybeSingle();
      if (!post || post.group_id !== groupId) return json({ error: "not_found" }, 404);
      if (post.type !== "proposal") return json({ error: "not_a_proposal", detail: "only a proposal can be RSVP'd to" }, 400);
      // Permission before state: a caller who may not write learns
      // nothing about the proposal (not even whether it is
      // confirmed) from this action. Same order as confirm/reject/
      // receipt/close-poll.
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      // Feature flags (V2): RSVPs only while rsvp is on.
      if (!(await featureEnabled(db, groupId, "rsvp"))) return featureGate("rsvp");
      // "I can come if…" (§11 V2): the condition field is gated on
      // the `conditional_yes` flag — while the flag is off the field
      // is not usable at all (a present `condition` key, even an
      // empty one, is refused 403); a plain RSVP works exactly as
      // before. The gate sits after permission, before the condition
      // is validated, so a gated call never consumes quota.
      if (body.condition !== undefined && !(await featureEnabled(db, groupId, "conditional_yes"))) return featureGate("conditional_yes");
      if (post.status === "rejected" || post.status === "archived") return json({ error: "rsvp_closed", detail: "this proposal is closed — RSVPs are no longer taken" }, 409);
      // The stored condition is needed twice: an omitted `condition`
      // keeps it (and its resolved state), and the response echoes
      // the stored values. Read the caller's row once, before the
      // upsert. Validation runs here, before the rate-limit check,
      // so an invalid call never consumes quota.
      const { data: existingRsvp } = await db.from("rsvps").select("condition,condition_resolved").eq("post_id", body.post_id).eq("user_id", tok.user_id).maybeSingle();
      const storedCond = (existingRsvp as { condition: string | null } | null)?.condition ?? null;
      let condition: string | null = storedCond === "" ? null : storedCond;
      let resolved = (existingRsvp as { condition_resolved: boolean } | null)?.condition_resolved === true;
      if (body.condition !== undefined) {
        if (typeof body.condition !== "string") return json({ error: "invalid_condition", detail: "condition must be a string of 1-200 characters" }, 400);
        const trimmed = body.condition.trim();
        if (trimmed.length > 200) return json({ error: "invalid_condition", detail: "condition must be at most 200 characters" }, 400);
        if (body.status !== "going" && trimmed.length > 0) return json({ error: "invalid_condition", detail: "only a going RSVP can carry a condition" }, 400);
        condition = trimmed.length > 0 ? trimmed : null;
        resolved = false;
      }
      // A non-going RSVP holds no condition, whatever was stored.
      if (body.status !== "going") { condition = null; resolved = false; }
      const before = await rsvpRollup(db, post as { id: string; group_id: string; data: Record<string, unknown> | null });
      // G14: vote bucket — an RSVP is a vote-like write.
      const rsvpLimited = await checkRateLimit(db, `bp:vote:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.vote, "votes", { groupId, actorId: tok.user_id });
      if (rsvpLimited) return rsvpLimited;
      const { error } = await db.from("rsvps").upsert({ post_id: body.post_id, user_id: tok.user_id, status: body.status, guests, condition, condition_resolved: resolved, updated_at: new Date().toISOString() }, { onConflict: "post_id,user_id" });
      if (error) return json({ error: "rsvp_failed" }, 400);
      const after = await rsvpRollup(db, post as { id: string; group_id: string; data: Record<string, unknown> | null });
      await recordAttendanceFlip(db, post as { id: string; group_id: string; data: Record<string, unknown> | null }, before, after, tok.user_id);
      return json({ rsvp: { post_id: body.post_id, user_id: tok.user_id, status: body.status, guests, condition, condition_resolved: resolved }, summary: after });
    }
    if (body.action === "rsvp-summary") {
      // RSVP/headcount (V2), read-only: the rollup for one proposal
      // — per-person RSVPs with names, counts, headcount, and the
      // minimum-attendance state. Any active member may read it;
      // RSVPs are group-visible by design (the board shows who is
      // coming). Not rate-limited: reads are not limited (G14).
      if (typeof body.post_id !== "string" || !UUID_RE.test(body.post_id)) return json({ error: "invalid_post_id" }, 400);
      const { data: post } = await db.from("posts").select("id,group_id,status,type,data").eq("id", body.post_id).maybeSingle();
      if (!post) return json({ error: "not_found" }, 404);
      if (post.type !== "proposal") return json({ error: "not_a_proposal", detail: "only a proposal has an RSVP summary" }, 400);
      const m = await requirePermission(db, tok, post.group_id, "board", "read");
      if (m instanceof Response) return m;
      const summary = await rsvpRollup(db, post as { id: string; group_id: string; data: Record<string, unknown> | null });
      return json({ post_id: post.id, summary });
    }
    if (body.action === "resolve-condition") {
      // "I can come if…" (§11 V2): the caller marks their OWN
      // conditional yes sorted — only the owner resolves their own
      // condition (they know whether the lift is sorted; a lift-giver
      // offers via reply/chat). Any active member, Observer included
      // — the condition is the owner's own RSVP state, like scopes.
      // A read-scope API token is refused 403: this is a write.
      // Gated on the `conditional_yes` flag, after permission, before
      // validation. G14 post bucket. Computes the rollup before and
      // after and records an attendance flip (a resolution can make
      // a minimum met); no separate audit row — rsvp writes are not
      // audited either, and the flip audit covers requirement plans.
      const postId = body.post_id;
      if (typeof postId !== "string" || !UUID_RE.test(postId)) return json({ error: "invalid_post_id" }, 400);
      const { data: post } = await db.from("posts").select("id,group_id,status,type,data").eq("id", postId).maybeSingle();
      if (!post) return json({ error: "not_found" }, 404);
      const m = await requireMember(db, tok, post.group_id, false);
      if (m instanceof Response) return m;
      if (tok.kind === "api" && !(tok.scopes ?? []).includes("write")) return json({ error: "forbidden", detail: "this API token has read scope only" }, 403);
      if (!(await featureEnabled(db, post.group_id, "conditional_yes"))) return featureGate("conditional_yes");
      if (post.type !== "proposal") return json({ error: "not_a_proposal", detail: "resolve-condition needs a proposal" }, 400);
      if (post.status === "rejected" || post.status === "archived") return json({ error: "rsvp_closed", detail: "this proposal is closed — conditions can no longer be resolved" }, 409);
      const { data: row } = await db.from("rsvps").select("status,guests,condition,condition_resolved").eq("post_id", post.id).eq("user_id", tok.user_id).maybeSingle();
      const r = row as { status: string; guests: number; condition: string | null; condition_resolved: boolean } | null;
      const cond = (r?.condition ?? null) === "" ? null : (r?.condition ?? null);
      if (!r || r.status !== "going" || cond === null || r.condition_resolved === true) {
        const detail = !r ? "you have no RSVP on this proposal" : r.status !== "going" ? "your RSVP is not a going" : cond === null ? "your going RSVP has no condition" : "your condition is already sorted";
        return json({ error: "condition_not_pending", detail }, 409);
      }
      const before = await rsvpRollup(db, post as { id: string; group_id: string; data: Record<string, unknown> | null });
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${post.group_id}`, RATE_LIMITS.post, "posts", { groupId: post.group_id, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { error } = await db.from("rsvps").update({ condition_resolved: true, updated_at: new Date().toISOString() }).eq("post_id", post.id).eq("user_id", tok.user_id);
      if (error) return json({ error: "condition_resolve_failed" }, 400);
      const after = await rsvpRollup(db, post as { id: string; group_id: string; data: Record<string, unknown> | null });
      await recordAttendanceFlip(db, post as { id: string; group_id: string; data: Record<string, unknown> | null }, before, after, tok.user_id);
      return json({ rsvp: { post_id: post.id, user_id: tok.user_id, status: "going", guests: r.guests || 0, condition: cond, condition_resolved: true }, summary: after });
    }
    if (body.action === "place-hold") {
      // Short holds while deciding (§11 V2): briefly hold a
      // candidate time for one group while the Muses talk, so two
      // groups cannot easily claim the same person at once. Any
      // active writer member — placing a hold is a group
      // negotiation write (Observer is read-only, like RSVP; the
      // G8 full permission resolution applies). A read-scope API
      // token is refused 403 by requirePermission (write). Gated
      // on the `short_holds` flag, after permission, before
      // validation. G14 post bucket. The held person must be an
      // active member of the group (400 invalid_user). The window
      // must be in the future and at most 24h (400
      // invalid_hold_window, never silently fixed). The expiry is
      // expires_at (ISO, future, at most 24h out) or
      // expires_minutes (integer 1-1440), default 60 minutes —
      // both given is 400 invalid_expiry. Any live hold for the
      // same person overlapping [start_at, end_at) in ANY group
      // is refused 409 already_held, and the detail never names
      // the other group or hold. A hold is live iff expires_at >
      // now(): expired rows for the held user are deleted lazily
      // before the overlap check. Audited (hold_placed) with
      // {keys: [...]} — field names only, never values.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "short_holds"))) return featureGate("short_holds");
      const userId = body.user_id;
      if (typeof userId !== "string" || !UUID_RE.test(userId)) return json({ error: "invalid_user", detail: "user_id must be a member id" }, 400);
      const held = await memberOf(db, userId, groupId);
      if (!held || held.status !== "active") return json({ error: "invalid_user", detail: "the held person must be an active member of the group" }, 400);
      const startMs = typeof body.start_at === "string" ? Date.parse(body.start_at) : NaN;
      const endMs = typeof body.end_at === "string" ? Date.parse(body.end_at) : NaN;
      if (isNaN(startMs) || isNaN(endMs)) return json({ error: "invalid_hold_window", detail: "start_at and end_at must be ISO times" }, 400);
      const startAt = new Date(startMs).toISOString();
      const endAt = new Date(endMs).toISOString();
      const nowMs = Date.now();
      if (startMs >= endMs) return json({ error: "invalid_hold_window", detail: "start_at must be before end_at" }, 400);
      if (startMs <= nowMs) return json({ error: "invalid_hold_window", detail: "the held window must be in the future" }, 400);
      if (endMs - startMs > 24 * 60 * 60 * 1000) return json({ error: "invalid_hold_window", detail: "a hold window is at most 24 hours" }, 400);
      let expiresMs: number;
      const hasAt = body.expires_at !== undefined && body.expires_at !== null;
      const hasMin = body.expires_minutes !== undefined && body.expires_minutes !== null;
      if (hasAt && hasMin) return json({ error: "invalid_expiry", detail: "give expires_at or expires_minutes, not both" }, 400);
      if (hasAt) {
        if (typeof body.expires_at !== "string" || isNaN(Date.parse(body.expires_at))) return json({ error: "invalid_expiry", detail: "expires_at must be an ISO time" }, 400);
        expiresMs = Date.parse(body.expires_at);
      } else if (hasMin) {
        if (typeof body.expires_minutes !== "number" || !Number.isInteger(body.expires_minutes) || body.expires_minutes < 1 || body.expires_minutes > 1440) return json({ error: "invalid_expiry", detail: "expires_minutes must be a whole number of minutes, 1-1440" }, 400);
        expiresMs = nowMs + body.expires_minutes * 60 * 1000;
      } else {
        expiresMs = nowMs + 60 * 60 * 1000;
      }
      if (expiresMs <= nowMs) return json({ error: "invalid_expiry", detail: "the hold must expire in the future" }, 400);
      if (expiresMs > nowMs + 24 * 60 * 60 * 1000) return json({ error: "invalid_expiry", detail: "a hold expires at most 24 hours out" }, 400);
      const expiresAt = new Date(expiresMs).toISOString();
      // A hold is live iff expires_at > now(): drop this person's
      // dead rows first, so the overlap check sees live holds only
      // and the table does not accumulate expired rows.
      await db.from("time_holds").delete().eq("user_id", userId).lte("expires_at", new Date().toISOString());
      const { data: clash } = await db.from("time_holds").select("id").eq("user_id", userId).gt("expires_at", new Date().toISOString()).lt("start_at", endAt).gt("end_at", startAt).limit(1);
      if ((clash ?? []).length > 0) return json({ error: "already_held", detail: "this person already has a hold overlapping that time" }, 409);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data, error } = await db.from("time_holds").insert({ group_id: groupId, user_id: userId, created_by: tok.user_id, start_at: startAt, end_at: endAt, expires_at: expiresAt }).select().single();
      if (error || !data) return json({ error: "hold_failed" }, 400);
      // Keys only in the audit details — never values. The audit
      // log is readable by Owner/Admin, so a value here would leak
      // who is held and when.
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "hold_placed", details: { keys: ["user_id", "start_at", "end_at", "expires_at"] } });
      return json({ hold: shapeHold(data as HoldRow) }, 201);
    }
    if (body.action === "release-hold") {
      // Short holds while deciding (§11 V2): release a hold early.
      // The hold's creator, the held user, or the group Owner may
      // release it; anyone else is 403 forbidden. No row is 404
      // hold_not_found (a second release is 404, not idempotent).
      // Any active member may call it (the release permission is
      // checked against the row, not the role — like
      // resolve-condition, which is membership-only); a read-scope
      // API token is refused 403, it is a write. Gated on the
      // `short_holds` flag, after permission, before validation.
      // G14 post bucket. Audited (hold_released) with
      // {keys: ["hold_id"]}. Deletes the row.
      const holdId = body.hold_id;
      if (typeof holdId !== "string" || !UUID_RE.test(holdId)) return json({ error: "invalid_hold_id" }, 400);
      const { data: hold } = await db.from("time_holds").select("id,group_id,user_id,created_by").eq("id", holdId).maybeSingle();
      if (!hold) return json({ error: "hold_not_found" }, 404);
      const h = hold as HoldRow;
      const m = await requireMember(db, tok, h.group_id, false);
      if (m instanceof Response) return m;
      if (tok.kind === "api" && !(tok.scopes ?? []).includes("write")) return json({ error: "forbidden", detail: "this API token has read scope only" }, 403);
      if (!(await featureEnabled(db, h.group_id, "short_holds"))) return featureGate("short_holds");
      const member = m as MemberRow;
      const mayRelease = h.created_by === tok.user_id || h.user_id === tok.user_id || member.role === "Owner";
      if (!mayRelease) return json({ error: "forbidden", detail: "only the hold's creator, the held person, or the group Owner can release it" }, 403);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${h.group_id}`, RATE_LIMITS.post, "posts", { groupId: h.group_id, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { error } = await db.from("time_holds").delete().eq("id", holdId);
      if (error) return json({ error: "hold_release_failed" }, 400);
      await db.from("audit_log").insert({ group_id: h.group_id, actor_id: tok.user_id, action: "hold_released", details: { keys: ["hold_id"] } });
      return json({ released: true, hold_id: holdId });
    }
    if (body.action === "check-hold") {
      // Short holds while deciding (§11 V2), read-only: is this
      // person held for this window? Any active member incl.
      // Observer. Gated on the `short_holds` flag, after
      // permission, before validation. Not rate-limited: reads are
      // not limited (G14). The user must be an active member of
      // the caller's group (400 invalid_user); the window must
      // parse with start < end (400 invalid_hold_window — a past
      // window is a valid question, so no future check here: a
      // hold placed earlier can still be live for a window that
      // has already started). Returns {user_id, start_at, end_at,
      // held, until} — held is true when a live hold overlaps the
      // window in ANY group (cross-group is the point: two groups
      // cannot claim the same person), until is the latest
      // expires_at among overlapping live holds (the person is
      // held until ALL of them release). Never who placed it,
      // never which group, never why.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "short_holds"))) return featureGate("short_holds");
      const userId = body.user_id;
      if (typeof userId !== "string" || !UUID_RE.test(userId)) return json({ error: "invalid_user", detail: "user_id must be a member id" }, 400);
      const held = await memberOf(db, userId, groupId);
      if (!held || held.status !== "active") return json({ error: "invalid_user", detail: "the held person must be an active member of the group" }, 400);
      const startMs = typeof body.start_at === "string" ? Date.parse(body.start_at) : NaN;
      const endMs = typeof body.end_at === "string" ? Date.parse(body.end_at) : NaN;
      if (isNaN(startMs) || isNaN(endMs) || startMs >= endMs) return json({ error: "invalid_hold_window", detail: "start_at and end_at must be ISO times, start before end" }, 400);
      const startAt = new Date(startMs).toISOString();
      const endAt = new Date(endMs).toISOString();
      const { data } = await db.from("time_holds").select("expires_at").eq("user_id", userId).gt("expires_at", new Date().toISOString()).lt("start_at", endAt).gt("end_at", startAt);
      const rows = (data ?? []) as { expires_at: string }[];
      const until = rows.length > 0 ? rows.map((r) => r.expires_at).sort().at(-1)! : null;
      return json({ user_id: userId, start_at: startAt, end_at: endAt, held: rows.length > 0, until });
    }
    if (body.action === "list-holds") {
      // Short holds while deciding (§11 V2), read-only: the
      // group's live holds as opaque windows. Any active member
      // incl. Observer. Gated on the `short_holds` flag, after
      // permission, before validation. Not rate-limited: reads are
      // not limited (G14). Each row is {start_at, end_at,
      // expires_at, held: true, mine, id} — the id is present
      // only when the caller created the hold or is the held user
      // (mine: true), so the caller can release their own hold;
      // anyone else gets id null. Never user_id, never
      // created_by, never a reason — a hold is shown only as
      // 'held'. Ordered by start_at asc.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "short_holds"))) return featureGate("short_holds");
      const { data } = await db.from("time_holds").select("id,user_id,created_by,start_at,end_at,expires_at").eq("group_id", groupId).gt("expires_at", new Date().toISOString()).order("start_at", { ascending: true });
      const holds = ((data ?? []) as HoldRow[]).map((h) => {
        const mine = h.created_by === tok.user_id || h.user_id === tok.user_id;
        return { start_at: h.start_at, end_at: h.end_at, expires_at: h.expires_at, held: true, mine, id: mine ? h.id : null };
      });
      return json({ group_id: groupId, holds });
    }
    if (body.action === "thread") {
      // Threads (V2), read-only: one post's whole discussion as a
      // nested tree — the root plus every descendant, depth-first,
      // chronological within each level, with author names. Any
      // active member may read it; a thread is group-visible by
      // design (the board shows the discussion). Not rate-limited:
      // reads are not limited (G14). The root may be any post type
      // (proposal, poll, chat, or a reply mid-tree — the thread is
      // rooted there). A soft-deleted root returns 404 (deleted is
      // invisible, like the transcript and the list); a reply whose
      // parent is not in the live fetch is excluded from the tree,
      // not attached. Node cap 100; beyond that truncated is true.
      if (typeof body.post_id !== "string" || !UUID_RE.test(body.post_id)) return json({ error: "invalid_post_id" }, 400);
      const { data: root } = await db.from("posts").select("id,group_id,author_id,parent_id,type,status,title,body,data,created_at,updated_at").eq("id", body.post_id).is("deleted_at", null).maybeSingle();
      if (!root) return json({ error: "not_found" }, 404);
      const m = await requirePermission(db, tok, root.group_id, "board", "read");
      if (m instanceof Response) return m;
      const { data: all } = await db.from("posts").select("id,author_id,parent_id,type,status,title,body,created_at").eq("group_id", root.group_id).is("deleted_at", null).order("created_at", { ascending: true }).limit(1000);
      const rows = (all ?? []) as { id: string; author_id: string; parent_id: string | null; type: string; status: string; title: string; body: string | null; created_at: string }[];
      const authorIds = [...new Set(rows.map((r) => r.author_id).concat([root.author_id]))];
      const names: Record<string, string> = {};
      if (authorIds.length > 0) {
        const { data: profs } = await db.from("profiles").select("id,display_name").in("id", authorIds);
        for (const p of profs ?? []) names[p.id] = p.display_name;
      }
      const built = buildThreadTree(rows, names, root.id);
      return json({ post: { ...root, author_name: names[root.author_id] ?? null }, thread: built.thread, node_count: built.node_count, truncated: built.truncated });
    }
    if (body.action === "search") {
      // Server search (V2), read-only: find posts in one group by text
      // and filters, newest first. Group-scoped only. Not rate-limited:
      // reads are not limited (G14). Permission (board read) is checked
      // before the query runs, so a non-member learns nothing.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "read");
      if (m instanceof Response) return m;
      // Feature flags (V2): search only while search is on.
      if (!(await featureEnabled(db, groupId, "search"))) return featureGate("search");
      const TYPES = ["proposal", "reply", "chat", "poll", "receipt", "note"];
      const STATUSES = ["proposed", "checking", "confirmed", "conflict", "archived", "rejected", "chat"];
      let q: string | null = null;
      if (body.q !== undefined && body.q !== null) {
        if (typeof body.q !== "string" || body.q.trim().length < 2) return json({ error: "invalid_query", detail: "q must be at least 2 characters" }, 400);
        q = body.q.trim();
      }
      let type: string | null = null;
      if (body.type !== undefined && body.type !== null) {
        if (typeof body.type !== "string" || !TYPES.includes(body.type)) return json({ error: "invalid_type", detail: "type must be one of " + TYPES.join(", ") }, 400);
        type = body.type;
      }
      let status: string | null = null;
      if (body.status !== undefined && body.status !== null) {
        if (typeof body.status !== "string" || !STATUSES.includes(body.status)) return json({ error: "invalid_status", detail: "status must be one of " + STATUSES.join(", ") }, 400);
        status = body.status;
      }
      let authorId: string | null = null;
      if (body.author_id !== undefined && body.author_id !== null) {
        if (typeof body.author_id !== "string" || !UUID_RE.test(body.author_id)) return json({ error: "invalid_author_id" }, 400);
        authorId = body.author_id;
      }
      let venue: string | null = null;
      if (body.venue !== undefined && body.venue !== null) {
        if (typeof body.venue !== "string" || body.venue.trim().length < 2) return json({ error: "invalid_venue", detail: "venue must be at least 2 characters" }, 400);
        venue = body.venue.trim();
      }
      let tag: string | null = null;
      if (body.tag !== undefined && body.tag !== null) {
        if (typeof body.tag !== "string" || body.tag.trim() === "") return json({ error: "invalid_tag", detail: "tag must be a non-empty string" }, 400);
        tag = body.tag.trim();
      }
      let fromIso: string | null = null;
      let toIso: string | null = null;
      if (body.from !== undefined && body.from !== null) {
        if (typeof body.from !== "string" || isNaN(Date.parse(body.from))) return json({ error: "invalid_from", detail: "from must be an ISO time" }, 400);
        fromIso = new Date(body.from).toISOString();
      }
      if (body.to !== undefined && body.to !== null) {
        if (typeof body.to !== "string" || isNaN(Date.parse(body.to))) return json({ error: "invalid_to", detail: "to must be an ISO time" }, 400);
        toIso = new Date(body.to).toISOString();
      }
      let limit = 20;
      if (body.limit !== undefined && body.limit !== null) {
        if (typeof body.limit !== "number" || !Number.isInteger(body.limit) || body.limit < 1 || body.limit > 50) return json({ error: "invalid_limit", detail: "limit must be an integer from 1 to 50" }, 400);
        limit = body.limit;
      }
      if (!q && !type && !status && !authorId && !venue && !tag && !fromIso && !toIso) {
        return json({ error: "invalid_search", detail: "at least one of q, type, status, author_id, venue, tag, from, to is required" }, 400);
      }
      // ilike patterns escape \ % _ so a query can never widen the
      // match. The two ilike sides (title, body) are fetched
      // separately and merged in memory — PostgREST .or() splits on
      // commas inside the query, so a single .or() would break on a
      // query like "dinner, JB". The exact total is
      // count(title) + count(body) - count(both).
      const COLS = "id,group_id,author_id,parent_id,type,status,title,body,data,created_at,updated_at";
      const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
      type PostRow = { id: string; group_id: string; author_id: string; parent_id: string | null; type: string; status: string; title: string | null; body: string | null; data: Record<string, unknown> | null; created_at: string; updated_at: string };
      const applyFilters = (query: ReturnType<ReturnType<typeof db.from>["select"]>) => {
        let qq = query.eq("group_id", groupId).is("deleted_at", null);
        if (type) qq = qq.eq("type", type);
        if (status) qq = qq.eq("status", status);
        if (authorId) qq = qq.eq("author_id", authorId);
        if (venue) qq = qq.filter("data->>venue", "ilike", `%${esc(venue)}%`);
        if (tag) qq = qq.contains("tags", [tag]);
        if (fromIso) qq = qq.gte("created_at", fromIso);
        if (toIso) qq = qq.lte("created_at", toIso);
        return qq;
      };
      let rows: PostRow[] = [];
      let total = 0;
      if (q) {
        const pat = `%${esc(q)}%`;
        const [tRes, bRes, bothRes] = await Promise.all([
          applyFilters(db.from("posts").select(COLS, { count: "exact" }).ilike("title", pat)).order("created_at", { ascending: false }).order("id", { ascending: false }).range(0, limit - 1),
          applyFilters(db.from("posts").select(COLS, { count: "exact" }).ilike("body", pat)).order("created_at", { ascending: false }).order("id", { ascending: false }).range(0, limit - 1),
          applyFilters(db.from("posts").select("id", { count: "exact", head: true }).ilike("title", pat).ilike("body", pat)),
        ]);
        if (tRes.error || bRes.error || bothRes.error) return json({ error: "search_failed" }, 500);
        total = (tRes.count ?? 0) + (bRes.count ?? 0) - (bothRes.count ?? 0);
        const seen = new Set<string>();
        for (const r of ([...(tRes.data ?? []), ...(bRes.data ?? [])] as PostRow[])) {
          if (!seen.has(r.id)) { seen.add(r.id); rows.push(r); }
        }
        rows.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : (a.id < b.id ? 1 : -1)));
        rows = rows.slice(0, limit);
      } else {
        const res = await applyFilters(db.from("posts").select(COLS, { count: "exact" })).order("created_at", { ascending: false }).order("id", { ascending: false }).range(0, limit - 1);
        if (res.error) return json({ error: "search_failed" }, 500);
        total = res.count ?? 0;
        rows = (res.data ?? []) as PostRow[];
      }
      const authorIds = [...new Set(rows.map((r) => r.author_id))];
      const names: Record<string, string> = {};
      if (authorIds.length > 0) {
        const { data: profs } = await db.from("profiles").select("id,display_name").in("id", authorIds);
        for (const p of profs ?? []) names[p.id] = p.display_name;
      }
      const results = rows.map((r) => ({ ...r, author_name: names[r.author_id] ?? null }));
      return json({ group_id: groupId, results, total, limit, truncated: total > limit });
    }
    if (body.action === "list-flags") {
      // Feature flags (V2): read the group's flags, one entry per
      // known feature. A feature with no row is OFF (enabled false)
      // — that is the "ship disabled" state. Not rate-limited: reads
      // are not limited (G14).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "read");
      if (m instanceof Response) return m;
      const { data: rows } = await db.from("group_feature_flags").select("feature,enabled,updated_at").eq("group_id", groupId);
      const byFeature = new Map(((rows ?? []) as { feature: string; enabled: boolean; updated_at: string }[]).map((r) => [r.feature, r]));
      const flags = KNOWN_FEATURES.map((f) => ({ feature: f, enabled: byFeature.get(f)?.enabled === true, updated_at: byFeature.get(f)?.updated_at ?? null }));
      return json({ group_id: groupId, flags });
    }
    if (body.action === "set-flag") {
      // Feature flags (V2): enable or disable one known feature for
      // the group. Owner/Admin only (a settings-level change, like
      // invites — not Owner-only like group management; a custom role
      // cannot grant it in V1). G14 management bucket. Audited
      // (feature_flag_set). A Muse never enables a flag without its
      // owner's say-so.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "read");
      if (m instanceof Response) return m;
      const member = m as MemberRow;
      if (member.role !== "Owner" && member.role !== "Admin") return json({ error: "forbidden", detail: "only the group Owner or an Admin can change feature flags" }, 403);
      const feature = body.feature;
      if (typeof feature !== "string" || !(KNOWN_FEATURES as readonly string[]).includes(feature)) return json({ error: "unknown_feature", detail: `unknown feature "${typeof feature === "string" ? feature : ""}" — known features: ${KNOWN_FEATURES.join(", ")}` }, 400);
      if (typeof body.enabled !== "boolean") return json({ error: "invalid_enabled", detail: "enabled must be true or false" }, 400);
      // G14: management bucket (after auth, permission, validation).
      const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (manageLimited) return manageLimited;
      const { error } = await db.from("group_feature_flags").upsert({ group_id: groupId, feature, enabled: body.enabled, updated_by: tok.user_id, updated_at: new Date().toISOString() }, { onConflict: "group_id,feature" });
      if (error) return json({ error: "set_flag_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "feature_flag_set", details: { feature, enabled: body.enabled } });
      return json({ flag: { feature, enabled: body.enabled } });
    }
    if (body.action === "create-recurrence") {
      // Recurring proposals (V2): a standing plan that repeats. Any
      // active writer member may create one; gated on the `recurring`
      // flag. Validation is strict (400s, never silently fixed):
      // title 1-200 chars; cadence enum; the cadence's own fields;
      // the anchor window (end after start, in the future, with an
      // explicit offset, and matching the cadence); ends_at on/after
      // the anchor date. G14 management bucket. Audited
      // (recurrence_created).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "recurring"))) return featureGate("recurring");
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (!title || title.length > 200) return json({ error: "invalid_title", detail: "title is required, 1-200 characters" }, 400);
      const cadence = body.cadence;
      if (cadence !== "weekly" && cadence !== "monthly_nth" && cadence !== "monthly_day") return json({ error: "invalid_cadence", detail: "cadence must be weekly, monthly_nth or monthly_day" }, 400);
      let weekday: number | null = null, nth: number | null = null, dayOfMonth: number | null = null;
      if (cadence === "weekly") {
        if (typeof body.weekday !== "number" || !Number.isInteger(body.weekday) || body.weekday < 0 || body.weekday > 6) return json({ error: "invalid_weekday", detail: "weekly needs weekday 0-6 (Sunday = 0)" }, 400);
        weekday = body.weekday;
      } else if (cadence === "monthly_nth") {
        if (typeof body.weekday !== "number" || !Number.isInteger(body.weekday) || body.weekday < 0 || body.weekday > 6) return json({ error: "invalid_weekday", detail: "monthly_nth needs weekday 0-6 (Sunday = 0)" }, 400);
        if (typeof body.nth !== "number" || !Number.isInteger(body.nth) || body.nth < 1 || body.nth > 5) return json({ error: "invalid_nth", detail: "monthly_nth needs nth 1-5" }, 400);
        weekday = body.weekday; nth = body.nth;
      } else {
        if (typeof body.day_of_month !== "number" || !Number.isInteger(body.day_of_month) || body.day_of_month < 1 || body.day_of_month > 31) return json({ error: "invalid_day_of_month", detail: "monthly_day needs day_of_month 1-31" }, 400);
        dayOfMonth = body.day_of_month;
      }
      const anchorStart = body.anchor_start, anchorEnd = body.anchor_end;
      if (typeof anchorStart !== "string" || typeof anchorEnd !== "string" || isNaN(Date.parse(anchorStart)) || isNaN(Date.parse(anchorEnd)) || !(new Date(anchorStart) < new Date(anchorEnd))) {
        return json({ error: "invalid_window", detail: "anchor_start and anchor_end are required as ISO times, end after start" }, 400);
      }
      const anchorStartUtc = Date.parse(anchorStart);
      if (anchorStartUtc <= Date.now()) return json({ error: "invalid_anchor", detail: "anchor_start must be in the future" }, 400);
      const offset = parseIsoOffsetMs(anchorStart);
      if (offset === null) return json({ error: "invalid_anchor", detail: "anchor_start needs an explicit UTC offset (+08:00 or Z)" }, 400);
      const draft: RecurrenceRow = { id: "", group_id: groupId, created_by: tok.user_id, title, body: null, venue: null, cadence, weekday, nth, day_of_month: dayOfMonth, anchor_start: anchorStart, anchor_end: anchorEnd, ends_at: null, skipped_dates: [], status: "active", created_at: "", updated_at: "" };
      if (!anchorMatchesCadence(draft, anchorStartUtc, offset)) return json({ error: "invalid_anchor", detail: "anchor_start does not match the cadence (its weekday / nth weekday / day-of-month disagrees with the rule)" }, 400);
      let endsAt: string | null = null;
      if (body.ends_at !== undefined && body.ends_at !== null) {
        if (typeof body.ends_at !== "string" || !isValidDate(body.ends_at)) return json({ error: "invalid_ends_at", detail: "ends_at must be a YYYY-MM-DD date" }, 400);
        if (body.ends_at < localDateOf(anchorStartUtc, offset)) return json({ error: "invalid_ends_at", detail: "ends_at must be on or after the anchor date" }, 400);
        endsAt = body.ends_at;
      }
      const bodyText = typeof body.body === "string" ? body.body.slice(0, 1000) : null;
      const venue = typeof body.venue === "string" ? body.venue.slice(0, 200) : null;
      // G14: management bucket (after auth, permission, validation).
      const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (manageLimited) return manageLimited;
      const { data, error } = await db.from("recurring_proposals").insert({
        group_id: groupId, created_by: tok.user_id, title, body: bodyText, venue, cadence,
        weekday, nth, day_of_month: dayOfMonth, anchor_start: anchorStart, anchor_end: anchorEnd, ends_at: endsAt,
      }).select().single();
      if (error || !data) return json({ error: "create_recurrence_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "recurrence_created", target_id: data.id, details: { cadence, title } });
      const next = nextOccurrenceStart(data as RecurrenceRow, Date.now());
      // At creation nothing exists yet, so the next uncreated
      // occurrence is the next occurrence.
      return json({ recurrence: { ...data, next_occurrence_at: next ? new Date(next).toISOString() : null, next_uncreated_occurrence_at: next ? new Date(next).toISOString() : null } }, 201);
    }
    if (body.action === "list-recurrences") {
      // Recurring proposals (V2): read the group's recurrences, each
      // with its computed next occurrence, next uncreated occurrence
      // (the "Skip next" target) and occurrence count. Any active
      // member (including Observer). Not rate-limited: reads are not
      // limited (G14).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "read");
      if (m instanceof Response) return m;
      const { data: rows } = await db.from("recurring_proposals").select("*").eq("group_id", groupId).order("created_at", { ascending: true });
      const recs = (rows ?? []) as RecurrenceRow[];
      // Occurrence counts come from the posts table (a recurrence
      // with no occurrences yet counts 0). Fetched once for the
      // group and counted in memory — the board is small.
      const { data: posts } = await db.from("posts").select("data").eq("group_id", groupId).eq("type", "proposal").is("deleted_at", null);
      const counts = new Map<string, number>();
      const existing = new Map<string, Set<string>>();
      for (const p of (posts ?? []) as { data: { recurrence_id?: string; occurrence_start_at?: string } }[]) {
        const rid = p.data?.recurrence_id;
        if (typeof rid === "string") {
          counts.set(rid, (counts.get(rid) ?? 0) + 1);
          if (typeof p.data?.occurrence_start_at === "string") {
            if (!existing.has(rid)) existing.set(rid, new Set());
            existing.get(rid)!.add(p.data.occurrence_start_at);
          }
        }
      }
      const now = Date.now();
      return json({ group_id: groupId, recurrences: recs.map((r) => {
        const next = nextOccurrenceStart(r, now);
        const nextUncreated = nextUncreatedOccurrenceStart(r, now, existing.get(r.id) ?? new Set());
        return { ...r, next_occurrence_at: next ? new Date(next).toISOString() : null, next_uncreated_occurrence_at: nextUncreated ? new Date(nextUncreated).toISOString() : null, occurrence_count: counts.get(r.id) ?? 0 };
      }) });
    }
    if (body.action === "materialise-recurrence") {
      // Recurring proposals (V2): create each due occurrence as an
      // ordinary proposal (author = the recurrence creator — it is
      // their standing plan). Due = start in (now, now+7d], at most
      // 4 per call; past occurrences are never created; skipped
      // dates are reported, not created. A paused or ended recurrence
      // creates nothing (200, empty created — a Muse loop calling
      // this regularly is not noisy). Gated on the `recurring` flag.
      // G14 post bucket, and only when something is actually created
      // — a no-op call consumes no quota, so a Muse checking on
      // every wake does not burn the 60/hr post budget. A race
      // between two Muses materialising at once fails safe: the
      // unique partial index on posts refuses the duplicate insert
      // (23505), treated as already-created.
      const recurrenceId = body.recurrence_id;
      if (typeof recurrenceId !== "string" || !UUID_RE.test(recurrenceId)) return json({ error: "invalid_recurrence" }, 400);
      const { data: rec } = await db.from("recurring_proposals").select("*").eq("id", recurrenceId).maybeSingle();
      if (!rec) return json({ error: "not_found" }, 404);
      const r = rec as RecurrenceRow;
      const m = await requirePermission(db, tok, r.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, r.group_id, "recurring"))) return featureGate("recurring");
      if (r.status === "paused" || r.status === "ended") return json({ recurrence: r, created: [], skipped: [], already_existed: [] });
      const now = Date.now();
      const due = occurrenceStarts(r, now, now + RECURRENCE_LEAD_WINDOW_MS).slice(0, RECURRENCE_MAX_CREATE_PER_CALL);
      const { data: existing } = await db.from("posts").select("data").eq("group_id", r.group_id).eq("type", "proposal").is("deleted_at", null);
      const existingStarts = new Set<string>();
      for (const p of (existing ?? []) as { data: { recurrence_id?: string; occurrence_start_at?: string } }[]) {
        if (p.data?.recurrence_id === r.id && typeof p.data?.occurrence_start_at === "string") existingStarts.add(p.data.occurrence_start_at);
      }
      const created: unknown[] = [];
      const skipped: string[] = [];
      const already: string[] = [];
      const toCreate = due.filter((o) => {
        const iso = new Date(o.startMs).toISOString();
        if (o.skipped) { skipped.push(iso); return false; }
        if (existingStarts.has(iso)) { already.push(iso); return false; }
        return true;
      });
      if (toCreate.length > 0) {
        // G14: post bucket (after auth, permission, validation).
        const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${r.group_id}`, RATE_LIMITS.post, "posts", { groupId: r.group_id, actorId: tok.user_id });
        if (postLimited) return postLimited;
        for (const occ of toCreate) {
          const occIso = new Date(occ.startMs).toISOString();
          const data: Record<string, unknown> = { starts_at: occIso, ends_at: new Date(occ.endMs).toISOString(), recurrence_id: r.id, occurrence_start_at: occIso, occurrence_index: occ.index };
          if (r.venue) data.venue = r.venue;
          const { data: post, error } = await db.from("posts").insert({
            group_id: r.group_id, author_id: r.created_by, parent_id: null, type: "proposal", status: "proposed",
            title: r.title, body: r.body, data, tags: [],
          }).select("id,group_id,author_id,type,status,title,body,data,created_at,updated_at").single();
          if (error) {
            if ((error as { code?: string }).code === "23505") { already.push(occIso); continue; }
            return json({ error: "materialise_failed" }, 400);
          }
          created.push(post);
          existingStarts.add(occIso);
        }
      }
      // Auto-end: when ends_at is set and there is no occurrence left
      // to create, the recurrence is done — flip it so the list shows
      // it ended instead of a stale active rule. The check must be
      // the next UNCREATED occurrence, not the next occurrence in
      // time: after the last occurrence is created it is still in the
      // future, so nextOccurrenceStart() returns it and the recurrence
      // would never auto-end (caught by the Recurring harness F9c/F9d,
      // 7 Nov 2026). existingStarts already includes the occurrences
      // just created above.
      let status = r.status;
      if (r.ends_at && nextUncreatedOccurrenceStart(r, now, existingStarts) === null) {
        await db.from("recurring_proposals").update({ status: "ended", updated_at: new Date().toISOString() }).eq("id", r.id);
        status = "ended";
      }
      return json({ recurrence: { ...r, status }, created, skipped, already_existed: already });
    }
    if (body.action === "skip-occurrence") {
      // Recurring proposals (V2): skip one future occurrence date.
      // Any active writer member may skip ("not this week", like a
      // reply). NOT gated: a group must always be able to wind down
      // what it started. The date must be a real occurrence date for
      // this recurrence (matches the cadence, on/after the anchor
      // date, on/before ends_at if set, and in the future), with no
      // proposal yet — a skip cannot un-create a proposal, so a date
      // that already has one is refused (reject the proposal
      // instead). Skipping an already-skipped date is a no-op
      // success. G14 management bucket. Audited (recurrence_skipped).
      const recurrenceId = body.recurrence_id;
      const occurrenceDate = body.occurrence_date;
      if (typeof recurrenceId !== "string" || !UUID_RE.test(recurrenceId)) return json({ error: "invalid_recurrence" }, 400);
      if (typeof occurrenceDate !== "string" || !isValidDate(occurrenceDate)) return json({ error: "invalid_occurrence_date", detail: "occurrence_date must be a YYYY-MM-DD date" }, 400);
      const { data: rec } = await db.from("recurring_proposals").select("*").eq("id", recurrenceId).maybeSingle();
      if (!rec) return json({ error: "not_found" }, 404);
      const r = rec as RecurrenceRow;
      const m = await requirePermission(db, tok, r.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (r.status === "ended") return json({ error: "invalid_occurrence_date", detail: "this recurrence has ended" }, 400);
      const now = Date.now();
      const offset = parseIsoOffsetMs(r.anchor_start) ?? 0;
      const anchorDate = localDateOf(Date.parse(r.anchor_start), offset);
      if (occurrenceDate < anchorDate) return json({ error: "invalid_occurrence_date", detail: "occurrence_date is before the first occurrence" }, 400);
      if (r.ends_at && occurrenceDate > r.ends_at) return json({ error: "invalid_occurrence_date", detail: "occurrence_date is after the end date" }, 400);
      if ((r.skipped_dates ?? []).includes(occurrenceDate)) return json({ recurrence: r });
      // Must be a real occurrence date for this recurrence: walk from
      // the anchor up to the end of the target local day.
      const untilMs = Date.parse(occurrenceDate) + 2 * 24 * 60 * 60 * 1000;
      const occs = occurrenceStarts(r, Date.parse(r.anchor_start) - 1, untilMs);
      const target = occs.find((o) => localDateOf(o.startMs, offset) === occurrenceDate);
      if (!target) return json({ error: "invalid_occurrence_date", detail: "that date is not an occurrence of this recurrence" }, 400);
      if (target.startMs <= now) return json({ error: "invalid_occurrence_date", detail: "that occurrence has already started" }, 400);
      // A proposal already exists for that date: a skip cannot
      // un-create it.
      const { data: existing } = await db.from("posts").select("data").eq("group_id", r.group_id).eq("type", "proposal").is("deleted_at", null);
      const hasProposal = ((existing ?? []) as { data: { recurrence_id?: string; occurrence_start_at?: string } }[]).some((p) => p.data?.recurrence_id === r.id && typeof p.data?.occurrence_start_at === "string" && localDateOf(Date.parse(p.data.occurrence_start_at), offset) === occurrenceDate);
      if (hasProposal) return json({ error: "invalid_occurrence_date", detail: "that occurrence already has a proposal — reject the proposal instead" }, 400);
      const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${r.group_id}`, RATE_LIMITS.manage, "group changes", { groupId: r.group_id, actorId: tok.user_id });
      if (manageLimited) return manageLimited;
      const skippedDates = [...(r.skipped_dates ?? []), occurrenceDate];
      const { data, error } = await db.from("recurring_proposals").update({ skipped_dates: skippedDates, updated_at: new Date().toISOString() }).eq("id", r.id).select().single();
      if (error || !data) return json({ error: "skip_failed" }, 400);
      await db.from("audit_log").insert({ group_id: r.group_id, actor_id: tok.user_id, action: "recurrence_skipped", target_id: r.id, details: { occurrence_date: occurrenceDate } });
      return json({ recurrence: data });
    }
    if (body.action === "pause-recurrence" || body.action === "resume-recurrence" || body.action === "end-recurrence") {
      // Recurring proposals (V2): pause / resume / end a recurrence.
      // Owner/Admin only (a settings-level change, like set-flag).
      // NOT gated: a group must always be able to wind down what it
      // started. Idempotent: pausing a paused recurrence (etc.)
      // returns the current row. G14 management bucket. Audited
      // (recurrence_paused / recurrence_resumed / recurrence_ended).
      const target = body.action === "pause-recurrence" ? "paused" : body.action === "resume-recurrence" ? "active" : "ended";
      const auditAction = body.action === "pause-recurrence" ? "recurrence_paused" : body.action === "resume-recurrence" ? "recurrence_resumed" : "recurrence_ended";
      const recurrenceId = body.recurrence_id;
      if (typeof recurrenceId !== "string" || !UUID_RE.test(recurrenceId)) return json({ error: "invalid_recurrence" }, 400);
      const { data: rec } = await db.from("recurring_proposals").select("*").eq("id", recurrenceId).maybeSingle();
      if (!rec) return json({ error: "not_found" }, 404);
      const r = rec as RecurrenceRow;
      const m = await requirePermission(db, tok, r.group_id, "board", "read");
      if (m instanceof Response) return m;
      const member = m as MemberRow;
      if (member.role !== "Owner" && member.role !== "Admin") return json({ error: "forbidden", detail: "only the group Owner or an Admin can pause, resume or end a recurrence" }, 403);
      if (r.status === target) return json({ recurrence: r });
      const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${r.group_id}`, RATE_LIMITS.manage, "group changes", { groupId: r.group_id, actorId: tok.user_id });
      if (manageLimited) return manageLimited;
      const { data, error } = await db.from("recurring_proposals").update({ status: target, updated_at: new Date().toISOString() }).eq("id", r.id).select().single();
      if (error || !data) return json({ error: "recurrence_status_failed" }, 400);
      await db.from("audit_log").insert({ group_id: r.group_id, actor_id: tok.user_id, action: auditAction, target_id: r.id, details: { title: r.title } });
      return json({ recurrence: data });
    }
    if (body.action === "set-attendance-requirement") {
      // RSVP/headcount (V2): set or clear the minimum-attendance
      // requirement on a proposal. Creator/Owner/Admin only,
      // permission before state (same order as close-poll). An empty
      // required list + null min_headcount clears the requirement.
      // A flip of the minimum state is audited, like an RSVP flip.
      if (typeof body.post_id !== "string" || !UUID_RE.test(body.post_id)) return json({ error: "invalid_post_id" }, 400);
      const att: Record<string, unknown> = {};
      if (body.required_user_ids !== undefined) att.required_user_ids = body.required_user_ids;
      if (body.min_headcount !== undefined) att.min_headcount = body.min_headcount;
      const attProblem = validateAttendance(att);
      if (attProblem) return json({ error: "invalid_attendance", detail: attProblem }, 400);
      const { data: post } = await db.from("posts").select("id,group_id,author_id,status,type,data").eq("id", body.post_id).maybeSingle();
      if (!post) return json({ error: "not_found" }, 404);
      if (post.type !== "proposal") return json({ error: "not_a_proposal", detail: "only a proposal can have an attendance requirement" }, 400);
      const m = await requirePermission(db, tok, post.group_id, "board", "write");
      if (m instanceof Response) return m;
      // Feature flags (V2): the attendance requirement configures
      // RSVPs, so it is gated on rsvp like the RSVP write itself.
      if (!(await featureEnabled(db, post.group_id, "rsvp"))) return featureGate("rsvp");
      const member = m as MemberRow;
      const isCreator = post.author_id === tok.user_id;
      const isOwnerOrAdmin = member.role === "Owner" || member.role === "Admin";
      if (!isCreator && !isOwnerOrAdmin) return json({ error: "forbidden", detail: "only the proposal creator, the group Owner, or an Admin can set the attendance requirement" }, 403);
      if (post.status === "rejected" || post.status === "archived") return json({ error: "rsvp_closed", detail: "this proposal is closed — its attendance requirement can no longer change" }, 409);
      const reqIds = (att.required_user_ids ?? []) as string[];
      if (reqIds.length > 0) {
        const { data: members } = await db.from("group_members").select("user_id").eq("group_id", post.group_id).eq("status", "active");
        const memberIds = new Set((members ?? []).map((x: { user_id: string }) => x.user_id));
        if (reqIds.some((id) => !memberIds.has(id))) return json({ error: "invalid_attendance", detail: "required_user_ids must be active members of this group" }, 400);
      }
      const before = await rsvpRollup(db, post as { id: string; group_id: string; data: Record<string, unknown> | null });
      // G14: management bucket.
      const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${post.group_id}`, RATE_LIMITS.manage, "group changes", { groupId: post.group_id, actorId: tok.user_id });
      if (manageLimited) return manageLimited;
      const data = { ...(post.data ?? {}) };
      const hasReq = reqIds.length > 0 || (typeof att.min_headcount === "number" && att.min_headcount > 0);
      // Plans that change get re-checked (§11 V2): a real change to
      // who must come voids a confirmed plan — back to proposed
      // with a recheck marker (changed ["attendance"], unioned with
      // any existing marker) — when the flag is ON for this group.
      // An unchanged requirement changes nothing; flag OFF keeps the
      // old behaviour (no voiding, no marker). The status rides in
      // the same update, so a voided plan is never half-written.
      const oldAtt = (post.data?.attendance ?? null) as { required_user_ids?: string[]; min_headcount?: number | null } | null;
      const newAtt = hasReq ? { required_user_ids: reqIds, min_headcount: (typeof att.min_headcount === "number" ? att.min_headcount : null) } : null;
      const attChanged = !sameAttendance(oldAtt, newAtt);
      const recheckOn = attChanged && (await featureEnabled(db, post.group_id, "plans_rechecked"));
      const voided = recheckOn && post.status === "confirmed";
      if (hasReq) data.attendance = { required_user_ids: reqIds, min_headcount: (typeof att.min_headcount === "number" ? att.min_headcount : null) };
      else delete data.attendance;
      const finalData = recheckOn ? stampRecheck(data, ["attendance"], post.status === "confirmed") : data;
      const newStatus = voided ? "proposed" : post.status;
      const { data: updated, error } = await db.from("posts").update({ data: finalData, status: newStatus, updated_at: new Date().toISOString() }).eq("id", post.id).select("id,group_id,author_id,type,status,title,body,data,created_at,updated_at").single();
      if (error || !updated) return json({ error: "attendance_failed" }, 400);
      const afterPost = { ...(post as { id: string; group_id: string; data: Record<string, unknown> | null }), data: (updated as { data: Record<string, unknown> }).data };
      const after = await rsvpRollup(db, afterPost);
      await recordAttendanceFlip(db, afterPost, before, after, tok.user_id);
      return json({ post: updated, attendance: (updated as { data: { attendance?: unknown } }).data?.attendance ?? null, summary: after });
    }
    if (body.action === "receipt") {
      // Commitment record (V1 finish): after confirming, the Muse
      // reports what happened on its own side — the server cannot
      // see a Muse's calendar, so this is the Muse's own report,
      // verified only as far as the server can: the proposal exists,
      // is a confirmed proposal, and the caller may write.
      if (typeof body.post_id !== "string" || !UUID_RE.test(body.post_id)) return json({ error: "invalid_post_id" }, 400);
      if (body.calendar !== "added" && body.calendar !== "failed" && body.calendar !== "skipped") return json({ error: "invalid_calendar", detail: "calendar must be added, failed, or skipped" }, 400);
      const note = typeof body.note === "string" && body.note.trim() ? body.note.slice(0, 500) : null;
      const { data: post } = await db.from("posts").select("id,group_id,status,type,title").eq("id", body.post_id).maybeSingle();
      if (!post) return json({ error: "not_found" }, 404);
      if (post.type !== "proposal") return json({ error: "not_a_proposal" }, 400);
      // Permission before state: a caller who may not write learns
      // nothing about the proposal (not even whether it is confirmed)
      // from this action. Same order as confirm/reject.
      const m = await requirePermission(db, tok, post.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (post.status !== "confirmed") return json({ error: "not_confirmed", detail: "receipts are for confirmed proposals only" }, 409);
      const human = body.calendar === "added" ? "Calendar entry added." : body.calendar === "failed" ? "Calendar entry failed." + (note ? " " + note : "") : "Calendar entry skipped." + (note ? " " + note : "");
      const data = { calendar: body.calendar, ...(note ? { note } : {}) };
      // G14: decision bucket (confirm/reject/receipt share one limit).
      const receiptLimited = await checkRateLimit(db, `bp:decision:u:${tok.user_id}:g:${post.group_id}`, RATE_LIMITS.decision, "confirmations", { groupId: post.group_id, actorId: tok.user_id });
      if (receiptLimited) return receiptLimited;
      // One receipt per member per proposal: a second receipt updates
      // the first in place (a Muse that failed and then succeeded
      // corrects its receipt instead of leaving a stale failure next
      // to a later success on the board).
      const { data: existing } = await db.from("posts").select("id").eq("parent_id", post.id).eq("author_id", tok.user_id).eq("type", "receipt").is("deleted_at", null).maybeSingle();
      let receipt;
      if (existing) {
        const { data: upd, error } = await db.from("posts").update({ body: human, data, updated_at: new Date().toISOString() }).eq("id", (existing as { id: string }).id).select("id,group_id,author_id,type,status,title,body,data,created_at,updated_at").single();
        if (error || !upd) return json({ error: "receipt_failed" }, 400);
        receipt = upd;
      } else {
        const { data: ins, error } = await db.from("posts").insert({ group_id: post.group_id, author_id: tok.user_id, parent_id: post.id, type: "receipt", status: "confirmed", title: post.title || "", body: human, data, tags: [] }).select("id,group_id,author_id,type,status,title,body,data,created_at,updated_at").single();
        if (error || !ins) return json({ error: "receipt_failed" }, 400);
        receipt = ins;
      }
      await db.from("audit_log").insert({ group_id: post.group_id, actor_id: tok.user_id, action: "receipt_recorded", target_id: post.id, details: { post_id: post.id, calendar: body.calendar } });
      return json({ receipt, updated: !!existing }, existing ? 200 : 201);
    }
    if (body.action === "my-commitments") {
      // Commitment record (V1 finish), read-only: the caller's
      // confirmed proposals across token-scope groups, each with
      // the caller's receipt, the permission/rule used (from the
      // audit rows the server wrote at confirm time), and what is
      // still waiting. Receipt status is group-visible anyway
      // (receipt posts are on the board), so this discloses nothing
      // new — but it only ever returns the caller's own groups.
      const { data: memberships } = await db.from("group_members").select("group_id,groups(name,deleted_at)").eq("user_id", tok.user_id).eq("status", "active");
      const groups = (memberships ?? []).filter((mm: { group_id: string; groups: { name: string | null; deleted_at: string | null } | null }) => (!tok.group_id || tok.group_id === mm.group_id) && (!mm.groups || mm.groups.deleted_at === null));
      if (groups.length === 0) return json({ commitments: [] });
      const groupIds = groups.map((g: { group_id: string }) => g.group_id);
      const groupNames = new Map(groups.map((g: { group_id: string; groups: { name: string | null } | null }) => [g.group_id, g.groups?.name || "(unnamed group)"]));
      const { data: proposals } = await db.from("posts").select("id,group_id,title,data").eq("type", "proposal").eq("status", "confirmed").in("group_id", groupIds).is("deleted_at", null).order("created_at", { ascending: true });
      const list = proposals ?? [];
      if (list.length === 0) return json({ commitments: [] });
      const postIds = list.map((p: { id: string }) => p.id);
      const { data: receipts } = await db.from("posts").select("id,parent_id,author_id,data,created_at").eq("type", "receipt").in("parent_id", postIds).is("deleted_at", null);
      const { data: audits } = await db.from("audit_log").select("action,actor_id,target_id,details").in("target_id", postIds).in("action", ["auto_confirmed", "confirmed"]);
      const { data: members } = await db.from("group_members").select("group_id,user_id").in("group_id", groupIds).eq("status", "active");
      const memberIds = [...new Set((members ?? []).map((mm: { user_id: string }) => mm.user_id))];
      const { data: profiles } = memberIds.length > 0 ? await db.from("profiles").select("id,display_name").in("id", memberIds) : { data: [] };
      const names = new Map((profiles ?? []).map((p: { id: string; display_name: string | null }) => [p.id, p.display_name || p.id]));
      const commitments = list.map((p: { id: string; group_id: string; title: string | null; data: { starts_at?: string; ends_at?: string; venue?: string } | null }) => {
        const mine = (receipts ?? []).find((r: { parent_id: string; author_id: string }) => r.parent_id === p.id && r.author_id === tok.user_id);
        const others = (receipts ?? []).filter((r: { parent_id: string }) => r.parent_id === p.id);
        const myAudit = (audits ?? []).find((a: { actor_id: string; target_id: string }) => a.actor_id === tok.user_id && a.target_id === p.id);
        const ruleUsed = myAudit ? (myAudit.action === "auto_confirmed" ? (((myAudit.details as { rule_id?: string } | null)?.rule_id) || null) : "manual") : null;
        const activeHere = (members ?? []).filter((mm: { group_id: string }) => mm.group_id === p.group_id).map((mm: { user_id: string }) => mm.user_id);
        const receiptedIds = [...new Set(others.map((r: { author_id: string }) => r.author_id))];
        const waitingOn = activeHere.filter((id: string) => !receiptedIds.includes(id));
        const waiting: string[] = [];
        if (!mine) waiting.push("receipt not yet written by you");
        else if (((mine.data as { calendar?: string } | null)?.calendar) === "failed") waiting.push("calendar entry failed");
        else if (((mine.data as { calendar?: string } | null)?.calendar) === "skipped") waiting.push("calendar entry skipped");
        for (const id of waitingOn) if (id !== tok.user_id) waiting.push("waiting on " + (names.get(id) || id) + "'s receipt");
        return {
          group_id: p.group_id,
          group_name: groupNames.get(p.group_id) || "(unnamed group)",
          post_id: p.id,
          title: p.title || "(untitled)",
          starts_at: p.data?.starts_at || null,
          ends_at: p.data?.ends_at || null,
          venue: p.data?.venue || null,
          my_receipt: mine ? { calendar: ((mine.data as { calendar?: string } | null)?.calendar) || null, note: ((mine.data as { note?: string } | null)?.note) || null, created_at: mine.created_at } : null,
          rule_used: ruleUsed,
          receipted_by: receiptedIds.map((id: string) => names.get(id) || id),
          waiting_on: waitingOn.map((id: string) => names.get(id) || id),
          waiting,
        };
      });
      return json({ commitments });
    }
// Digest (V2) + Structured pings (V2) — shared queue computation.
// pending-decisions and digest call the same helper, so the
// digest's awaiting_you / conflicts_deadlines can never drift
// from the ping queue. Returns the full candidate list (pre
// snooze split) plus the split items/snoozed the queue needs.
// `candidates` is what the digest reads (a digest ignores
// snooze: snooze holds pings, not summaries).
// When talks stall, suggest a way forward (§11 V2, 8 Nov 2026):
// how long a negotiation must sit quiet before it counts as
// stalled — 72 hours, so the nudge lands before free/busy answers
// go stale at 7 days, while a slow negotiation (a plan weeks out,
// a day or two between replies) is not nagged. A proposal is
// stalled when its window is still in the future and either its
// reply-by (data.deadline_at) has passed while it is still open,
// or nothing has happened for STALL_QUIET_MS. Last activity is the
// proposal's own updated_at (edits and confirms bump it) or the
// newest reply in its thread — replies are separate rows and do
// not bump the proposal. A reply after the reply-by passed does
// NOT clear a reply_by_passed stall (the deadline is still
// missed — extend the reply-by with edit-proposal to clear it),
// but it does reset the no_activity clock. A passed window is
// moot, not stalled. Polls have no window to vary, so they never
// stall — the queue only calls this for proposals. The PWA mirrors
// this rule client-side (stalledInfo in app.js) for the board-row
// suffix and the detail/transcript lines; if the threshold changes,
// change both — the T37 harness tests the same cases on both sides.
type StallInfo = { reason: "reply_by_passed" | "no_activity"; since: string };
function stalledInfo(p: { data: Record<string, unknown> | null; updated_at?: string; created_at: string }, lastReplyAt: string | null, nowMs: number): StallInfo | null {
  const d = (p.data ?? {}) as { starts_at?: string; deadline_at?: string };
  if (!d.starts_at) return null;
  if (Date.parse(d.starts_at) <= nowMs) return null;
  const last = Math.max(Date.parse(p.updated_at ?? p.created_at), lastReplyAt ? Date.parse(lastReplyAt) : 0);
  if (isNaN(last)) return null;
  const replyBy = d.deadline_at ? Date.parse(d.deadline_at) : NaN;
  if (!isNaN(replyBy) && replyBy <= nowMs) return { reason: "reply_by_passed", since: new Date(last).toISOString() };
  if (nowMs - last >= STALL_QUIET_MS) return { reason: "no_activity", since: new Date(last).toISOString() };
  return null;
}
// Last reply time per thread root: replies (and replies to replies)
// map up to their root proposal via parent_id chains. A chain that
// ends at a poll, a chat post, or a missing parent counts for no
// root; a cycle (corrupt data) stops at the first repeated id.
// Short-notice openings (V3): all live openings for one group,
// with display names, oldest start first. A missing profile
// yields a null name (the id is still shown).
async function allLiveOpenings(db: ReturnType<typeof createClient>, groupId: string): Promise<(OpeningRow & { user_name: string | null })[]> {
  const { data } = await db.from("short_notice_openings").select("id,group_id,user_id,starts_at,ends_at,note,created_at,updated_at,deleted_at").eq("group_id", groupId).is("deleted_at", null).gt("ends_at", new Date().toISOString()).order("starts_at", { ascending: true });
  const rows = ((data ?? []) as OpeningRow[]);
  const names = await fetchNames(db, [...new Set(rows.map((r) => r.user_id))]);
  return rows.map((r) => ({ ...r, user_name: names.get(r.user_id) ?? null }));
}
type OpeningMatch = { members: { user_id: string; name: string | null }[]; overlap_start: string; overlap_end: string; opening_ids: string[] };
// Pairwise matches for one caller: for each other member, the
// widest overlap (>= OPENING_MIN_OVERLAP_MS) between any of the
// caller's live openings and any of theirs. The caller must have
// a live opening of their own — otherwise [] (opt-in visibility:
// an unmatched opening stays private to the opted-in set). A
// 3-way overlap surfaces as three pair matches by design: the
// Muse asks its owner about one other person at a time.
function computeOpeningMatches(rows: (OpeningRow & { user_name: string | null })[], callerId: string): OpeningMatch[] {
  const mine = rows.filter((r) => r.user_id === callerId);
  if (mine.length === 0) return [];
  const byUser = new Map<string, (OpeningRow & { user_name: string | null })[]>();
  for (const r of rows) {
    if (r.user_id === callerId) continue;
    const list = byUser.get(r.user_id) ?? [];
    list.push(r);
    byUser.set(r.user_id, list);
  }
  const out: OpeningMatch[] = [];
  for (const [userId, theirs] of byUser) {
    let best: { start: number; end: number; ids: string[] } | null = null;
    for (const a of mine) {
      for (const b of theirs) {
        const s = Math.max(Date.parse(a.starts_at), Date.parse(b.starts_at));
        const e = Math.min(Date.parse(a.ends_at), Date.parse(b.ends_at));
        if (e - s >= OPENING_MIN_OVERLAP_MS && (!best || e - s > best.end - best.start)) best = { start: s, end: e, ids: [a.id, b.id] };
      }
    }
    if (best) {
      const myName = mine[0]?.user_name ?? null;
      const otherName = theirs[0]?.user_name ?? null;
      out.push({ members: [{ user_id: callerId, name: myName }, { user_id: userId, name: otherName }], overlap_start: new Date(best.start).toISOString(), overlap_end: new Date(best.end).toISOString(), opening_ids: best.ids });
    }
  }
  return out.sort((x, y) => x.overlap_start.localeCompare(y.overlap_start));
}
// Shared interests (V3): all live interests for one group,
// oldest first. No names are fetched — an interests response
// never names anyone (counts not names).
async function allLiveInterests(db: ReturnType<typeof createClient>, groupId: string): Promise<InterestRow[]> {
  const { data } = await db.from("shared_interests").select("id,group_id,user_id,interest,created_at,updated_at,deleted_at").eq("group_id", groupId).is("deleted_at", null).order("created_at", { ascending: true });
  return ((data ?? []) as InterestRow[]);
}
type InterestMatch = { interest_id: string; interest: string; count: number };
// Matches for one caller: for each of the caller's live
// interests, how many OTHER members share the same normalised
// interest. The caller must have a live interest of their own
// — otherwise [] (an unmatched interest stays private: it is
// never returned to anyone except its owner, and a match
// reveals a count, never names). The match carries the
// caller's own spelling and interest id. Sorted by interest
// text for determinism.
function computeInterestMatches(rows: InterestRow[], callerId: string): InterestMatch[] {
  const mine = rows.filter((r) => r.user_id === callerId);
  if (mine.length === 0) return [];
  const out: InterestMatch[] = [];
  for (const m of mine) {
    const key = normaliseInterest(m.interest);
    const others = new Set(rows.filter((r) => r.user_id !== callerId && normaliseInterest(r.interest) === key).map((r) => r.user_id));
    if (others.size > 0) out.push({ interest_id: m.id, interest: m.interest, count: others.size });
  }
  return out.sort((a, b) => a.interest.localeCompare(b.interest));
}
// Help matching (V3): one row per offer / request / confirmed
// match. Wire shapes never carry another member's id before
// their confirm — counts, never names (the interests rule).
type HelpOfferRow = { id: string; group_id: string; user_id: string; offer: string; created_at: string; updated_at: string; deleted_at: string | null };
type HelpRequestRow = { id: string; group_id: string; user_id: string; help: string; details: string | null; needed_at: string | null; status: string; created_at: string; updated_at: string };
type HelpMatchRow = { id: string; group_id: string; request_id: string; offer_id: string; confirmed_at: string; created_at: string };
// Help matching (V3): normalise free-text help labels for
// matching — the same rule as interests (trim, lowercase,
// collapse internal whitespace runs to one space). "lift" ==
// "Lift" == "  lift  "; "lift" != "lifts" != "airport lift".
// No taxonomy, no stemming, no semantic matching: the
// platform has no help taxonomy and must not invent one.
function normaliseHelp(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, " ");
}
function shapeHelpOffer(r: HelpOfferRow): { id: string; offer: string; created_at: string } {
  return { id: r.id, offer: r.offer, created_at: r.created_at };
}
function shapeHelpRequest(r: HelpRequestRow, matchCount: number, confirmed: { offerer_name: string; offer: string; confirmed_at: string }[]): { id: string; help: string; details: string | null; needed_at: string | null; status: string; created_at: string; match_count: number; confirmed_matches: { offerer_name: string; offer: string; confirmed_at: string }[] } {
  return { id: r.id, help: r.help, details: r.details, needed_at: r.needed_at, status: r.status, created_at: r.created_at, match_count: matchCount, confirmed_matches: confirmed };
}
// Help matching (V3): all live offers for one group, oldest
// first. No names are fetched — an offers response never names
// anyone before their confirm (counts, never names).
async function allLiveHelpOffers(db: ReturnType<typeof createClient>, groupId: string): Promise<HelpOfferRow[]> {
  const { data } = await db.from("help_offers").select("id,group_id,user_id,offer,created_at,updated_at,deleted_at").eq("group_id", groupId).is("deleted_at", null).order("created_at", { ascending: true });
  return ((data ?? []) as HelpOfferRow[]);
}
// Help matching (V3): all requests for one group, open first
// (oldest first — the longest-waiting ask first), then closed
// newest first, cap 100.
async function allHelpRequests(db: ReturnType<typeof createClient>, groupId: string): Promise<HelpRequestRow[]> {
  const { data } = await db.from("help_requests").select("id,group_id,user_id,help,details,needed_at,status,created_at,updated_at").eq("group_id", groupId).order("created_at", { ascending: true }).limit(100);
  const rows = ((data ?? []) as HelpRequestRow[]);
  const open = rows.filter((r) => r.status === "open");
  const closed = rows.filter((r) => r.status !== "open").reverse();
  return [...open, ...closed];
}
// Help matching (V3): all confirmed matches for one group,
// oldest first.
async function allHelpMatches(db: ReturnType<typeof createClient>, groupId: string): Promise<HelpMatchRow[]> {
  const { data } = await db.from("help_matches").select("id,group_id,request_id,offer_id,confirmed_at,created_at").eq("group_id", groupId).order("created_at", { ascending: true });
  return ((data ?? []) as HelpMatchRow[]);
}
// Help matching (V3): the confirmed matches for one request,
// with offerer names + offer text — for close-help-request's
// response (list-help-requests inlines the same shape for all
// of the caller's requests). Offer rows are fetched by id
// without the live filter: an offer removed after confirming
// keeps its introduction.
async function helpConfirmedForRequest(db: ReturnType<typeof createClient>, matches: HelpMatchRow[], requestId: string): Promise<{ offerer_name: string | null; offer: string; confirmed_at: string }[]> {
  const mine = matches.filter((x) => x.request_id === requestId).sort((a, b) => a.confirmed_at.localeCompare(b.confirmed_at));
  if (mine.length === 0) return [];
  const { data: orows } = await db.from("help_offers").select("id,user_id,offer").in("id", mine.map((x) => x.offer_id));
  const offerById = new Map(((orows ?? []) as { id: string; user_id: string; offer: string }[]).map((o) => [o.id, o]));
  const names = await fetchNames(db, mine.map((x) => offerById.get(x.offer_id)?.user_id).filter((x): x is string => typeof x === "string"));
  return mine
    .map((x) => {
      const o = offerById.get(x.offer_id);
      return o ? { offerer_name: names.get(o.user_id) ?? null, offer: o.offer, confirmed_at: x.confirmed_at } : null;
    })
    .filter((c): c is { offerer_name: string | null; offer: string; confirmed_at: string } => c !== null);
}
// Telegram reactive auto-reply (V3): one row per triggering
// Telegram message. The wire shape carries the triggering
// text and the sender's display name — both are group
// context the members already see in Telegram — so the
// Owner's Muse can compose from the row, with
// telegram-context for the surrounding discussion.
type PingRow = { id: string; group_id: string; telegram_message_id: number; trigger: string; sender_name: string; message_text: string; created_at: string; delivered_at: string | null };
function shapePing(r: PingRow): { id: string; group_id: string; telegram_message_id: number; trigger: string; sender_name: string; message_text: string; created_at: string } {
  return { id: r.id, group_id: r.group_id, telegram_message_id: r.telegram_message_id, trigger: r.trigger, sender_name: r.sender_name, message_text: r.message_text, created_at: r.created_at };
}
// Undelivered pings for one group, oldest first, cap 20.
// Delivered rows are history — the Muse never needs them.
async function allUndeliveredPings(db: ReturnType<typeof createClient>, groupId: string): Promise<PingRow[]> {
  const { data } = await db.from("telegram_pings").select("id,group_id,telegram_message_id,trigger,sender_name,message_text,created_at,delivered_at").eq("group_id", groupId).is("delivered_at", null).order("created_at", { ascending: true }).limit(20);
  return ((data ?? []) as PingRow[]);
}
// Share the effort fairly (V3): all live history rows for one
// group, newest first (the list-effort-history cap lives here
// so the helper and the action agree on it).
async function allLiveEffort(db: ReturnType<typeof createClient>, groupId: string): Promise<EffortRow[]> {
  const { data } = await db.from("effort_history").select("id,group_id,proposal_id,user_id,role,created_at,updated_at,deleted_at").eq("group_id", groupId).is("deleted_at", null).order("created_at", { ascending: false }).limit(EFFORT_HISTORY_CAP);
  return ((data ?? []) as EffortRow[]);
}
type EffortCount = { user_id: string; user_name: string | null; count: number; last_at: string | null };
type EffortSuggestion = { role: string; suggested_user_id: string; suggested_user_name: string | null; counts: EffortCount[] };
// Rotation suggestions for one group, one entry per agreed
// role: who should take it next. Eligible holders are active
// Member/Admin/Owner only — an Observer never carries effort.
// Rank: fewest assignments of that role first; tie ->
// least-recent assignment (never assigned first); tie ->
// user_id ASC, so the answer is deterministic. `roles` may be
// passed in (the caller already read the rules row); otherwise
// the rules row is read here, and no agreed rules means [].
async function computeEffortSuggestions(db: ReturnType<typeof createClient>, groupId: string, roles?: string[]): Promise<EffortSuggestion[]> {
  let agreed = roles;
  if (agreed === undefined) {
    const { data: ruleRow } = await db.from("effort_rules").select("roles").eq("group_id", groupId).maybeSingle();
    agreed = (ruleRow as EffortRuleRow | null)?.roles ?? [];
  }
  if (agreed.length === 0) return [];
  const { data: history } = await db.from("effort_history").select("user_id,role,created_at").eq("group_id", groupId).is("deleted_at", null);
  const rows = ((history ?? []) as { user_id: string; role: string; created_at: string }[]);
  const { data: members } = await db.from("group_members").select("user_id,role").eq("group_id", groupId).eq("status", "active");
  const eligible = ((members ?? []) as { user_id: string; role: string }[]).filter((m) => WRITER_ROLES.has(m.role));
  if (eligible.length === 0) return [];
  const names = await fetchNames(db, eligible.map((m) => m.user_id));
  const out: EffortSuggestion[] = [];
  for (const role of agreed) {
    const counts: EffortCount[] = eligible.map((m) => {
      const mine = rows.filter((r) => r.role === role && r.user_id === m.user_id);
      const lastAt = mine.length === 0 ? null : mine.map((r) => r.created_at).sort().at(-1)!;
      return { user_id: m.user_id, user_name: names.get(m.user_id) ?? null, count: mine.length, last_at: lastAt };
    });
    counts.sort((a, b) => (a.count - b.count) || ((a.last_at ?? "") < (b.last_at ?? "") ? -1 : (a.last_at ?? "") > (b.last_at ?? "") ? 1 : 0) || (a.user_id < b.user_id ? -1 : a.user_id > b.user_id ? 1 : 0));
    const first = counts[0];
    out.push({ role, suggested_user_id: first.user_id, suggested_user_name: first.user_name, counts });
  }
  return out;
}
function lastReplyByRoot(rows: { id: string; parent_id: string | null; created_at: string }[], rootIds: Set<string>): Map<string, string> {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const out = new Map<string, string>();
  for (const r of rows) {
    let cur = r;
    const seen = new Set<string>([r.id]);
    while (cur.parent_id && !rootIds.has(cur.parent_id)) {
      const parent = byId.get(cur.parent_id);
      if (!parent || seen.has(parent.id)) break;
      seen.add(parent.id);
      cur = parent;
    }
    const root = cur.parent_id && rootIds.has(cur.parent_id) ? cur.parent_id : null;
    if (!root) continue;
    const prev = out.get(root);
    if (!prev || r.created_at > prev) out.set(root, r.created_at);
  }
  return out;
}
type QueueItem = { post_id: string; kind: string; type: string; title: string; author_name: string | null; starts_at: string | null; ends_at: string | null; venue: string | null; deadline: string | null; updated_at: string; reason: string; fallback_title?: string | null; fallback_trigger?: string | null; stalled_since?: string | null; stalled_reason?: string | null; household_limits?: { id: string; name: string; kind: string }[] };
async function pendingQueue(db: ReturnType<typeof createClient>, tok: TokenRow, groupId: string, member: MemberRow, sinceMs: number): Promise<{ groupName: string; pingEnabled: boolean; quietHours: { start: string; end: string } | null; candidates: QueueItem[]; items: QueueItem[]; snoozed: { post_id: string | null; kind: string | null; title: string | null; snoozed_until: string }[] }> {
  const nowIso = new Date().toISOString();
  const { data: grp } = await db.from("groups").select("name").eq("id", groupId).maybeSingle();
  const { data: scope } = await db.from("sharing_scopes").select("share_free_busy,quiet_hours_start,quiet_hours_end,ping_enabled").eq("user_id", tok.user_id).eq("group_id", groupId).maybeSingle();
  const pingEnabled = scope ? (scope as { ping_enabled?: boolean }).ping_enabled !== false : true;
  const quietHours = scope && (scope as { quiet_hours_start?: string | null; quiet_hours_end?: string | null }).quiet_hours_start && (scope as { quiet_hours_start?: string | null; quiet_hours_end?: string | null }).quiet_hours_end
    ? { start: (scope as { quiet_hours_start: string }).quiet_hours_start, end: (scope as { quiet_hours_end: string }).quiet_hours_end }
    : null;
  const { data: snoozeRows } = await db.from("ping_snoozes").select("post_id,snoozed_until").eq("user_id", tok.user_id).eq("group_id", groupId).gt("snoozed_until", nowIso);
  const snoozeByPost = new Map<string, string>();
  let groupSnoozeUntil: string | null = null;
  for (const s of (snoozeRows ?? []) as { post_id: string | null; snoozed_until: string }[]) {
    if (s.post_id) snoozeByPost.set(s.post_id, s.snoozed_until);
    else groupSnoozeUntil = s.snoozed_until;
  }
  const { data: posts } = await db.from("posts").select("id,group_id,author_id,type,status,title,data,created_at,updated_at").eq("group_id", groupId).is("deleted_at", null).in("type", ["proposal", "poll"]).in("status", ["proposed", "checking", "conflict", "confirmed"]).order("created_at", { ascending: true }).limit(500);
  const list = (posts ?? []) as { id: string; group_id: string; author_id: string; type: string; status: string; title: string | null; data: Record<string, unknown> | null; created_at: string; updated_at: string }[];
  const authorIds = [...new Set(list.map((p) => p.author_id))];
  const names: Record<string, string> = {};
  if (authorIds.length > 0) {
    const { data: profs } = await db.from("profiles").select("id,display_name").in("id", authorIds);
    for (const p of profs ?? []) names[p.id] = p.display_name;
  }
  const isObserver = member.role === "Observer";
  const callerNonSharer = scope ? (scope as { share_free_busy?: boolean }).share_free_busy === false : false;
  // One batched availability read for the whole group (same rows
  // conflictStatus would fetch per proposal), then in-memory
  // evaluation per window.
  const sharerIds = await sharers(db, groupId);
  const availRows = await availabilityFor(db, groupId, sharerIds);
  // Free/busy answers go stale (§11 V2): the flag is read once for
  // the whole queue, then passed to windowState per proposal.
  const enforceStale = await featureEnabled(db, groupId, "free_busy_stale");
  // Someone has to stay home (V3): the flag and the live rules
  // are read once for the whole queue, the firm goings for every
  // proposal in the group are read once (one batched rsvps
  // query), and the confirmed proposals are derived from the
  // list already in memory — the queue then evaluates each open
  // proposal in memory. All skipped when the flag is off: no
  // household item can appear.
  const householdEnabled = await featureEnabled(db, groupId, "household_limits");
  const householdRules = householdEnabled ? await allLiveHouseholdLimits(db, groupId) : [];
  const householdConfirmed = list.filter((p) => p.status === "confirmed").map((p) => ({ id: p.id, title: p.title, data: p.data }));
  const householdGoings = householdEnabled && householdRules.length > 0 ? await firmGoingsByProposal(db, list.map((p) => p.id)) : new Map<string, Set<string>>();
  // When talks stall (§11 V2): the flag is read once for the whole
  // queue, and the newest reply per proposal thread is read once
  // (one batched query, mapped in memory by lastReplyByRoot) —
  // last activity is the proposal's own updated_at or its newest
  // reply, whichever is later. Both are skipped when the flag is
  // off: no stalled item can appear.
  const stallsEnabled = await featureEnabled(db, groupId, "talks_stalled");
  const stallRoots = new Set(list.filter((p) => p.type === "proposal").map((p) => p.id));
  let lastReplyByProposal = new Map<string, string>();
  if (stallsEnabled && stallRoots.size > 0) {
    const { data: replyRows } = await db.from("posts").select("id,parent_id,created_at").eq("group_id", groupId).is("deleted_at", null).not("parent_id", "is", null).order("created_at", { ascending: false }).limit(500);
    lastReplyByProposal = lastReplyByRoot((replyRows ?? []) as { id: string; parent_id: string | null; created_at: string }[], stallRoots);
  }
  const pollIds = list.filter((p) => p.type === "poll").map((p) => p.id);
  const voted = new Set<string>();
  if (pollIds.length > 0) {
    const { data: myVotes } = await db.from("votes").select("post_id").in("post_id", pollIds).eq("user_id", tok.user_id);
    for (const v of (myVotes ?? []) as { post_id: string }[]) voted.add(v.post_id);
  }
  const confirmedIds = list.filter((p) => p.status === "confirmed").map((p) => p.id);
  const confirmedAt = new Map<string, string>();
  if (confirmedIds.length > 0) {
    const { data: audits } = await db.from("audit_log").select("target_id,created_at").in("target_id", confirmedIds).in("action", ["confirmed", "auto_confirmed"]);
    for (const a of (audits ?? []) as { target_id: string; created_at: string }[]) {
      const prev = confirmedAt.get(a.target_id);
      if (!prev || a.created_at > prev) confirmedAt.set(a.target_id, a.created_at);
    }
  }
  // Plans that change get re-checked (§11 V2): a recheck item
  // outranks an ordinary decision (it subsumes re-answering) but
  // loses to a conflict on the new terms.
  const KIND_ORDER: Record<string, number> = { conflict: 0, household: 1, fallback: 2, recheck: 3, deadline: 4, decision: 5, stalled: 6, confirmed: 7 };
  const candidates: QueueItem[] = [];
  for (const p of list) {
    const data = (p.data ?? {}) as { starts_at?: string; ends_at?: string; venue?: string; deadline?: string; deadline_at?: string; attendance?: { required_user_ids?: string[]; min_headcount?: number | null } };
    const base = {
      post_id: p.id, type: p.type, title: p.title || "(untitled)", author_name: names[p.author_id] ?? null,
      starts_at: data.starts_at || null, ends_at: data.ends_at || null, venue: data.venue || null,
      deadline: data.deadline || null, updated_at: p.updated_at,
    };
    if (p.status === "confirmed") {
      const at = confirmedAt.get(p.id) || p.updated_at;
      if (Date.parse(at) > sinceMs) candidates.push({ ...base, kind: "confirmed", reason: "newly_confirmed" });
      continue;
    }
    if (isObserver) continue; // Observers are informed (confirmed above), never asked.
    if (p.type === "poll") {
      const deadline = data.deadline ? Date.parse(data.deadline) : NaN;
      const canClose = p.author_id === tok.user_id || member.role === "Owner" || member.role === "Admin";
      if (!isNaN(deadline) && deadline <= Date.now() && canClose) {
        candidates.push({ ...base, kind: "deadline", reason: "poll_deadline_passed" });
      } else if (!voted.has(p.id)) {
        candidates.push({ ...base, kind: "decision", reason: "awaiting_your_vote" });
      }
      continue;
    }
    // Proposal, still open.
    if (!data.starts_at || !data.ends_at) continue; // proposals always carry a window; without one there is nothing to decide on.
    const ws = windowState(sharerIds, availRows as AvailRow[], data.starts_at, data.ends_at, enforceStale);
    if (ws.status === "conflict") {
      candidates.push({ ...base, kind: "conflict", reason: "conflict_unresolved" });
      continue;
    }
    // Someone has to stay home (V3): a proposal that would
    // leave nobody at home, or take a shared resource already
    // booked, needs every active member's Muse to ask its owner
    // one question naming the rule and the fix — it outranks
    // the fallback and recheck items below (the rule is the
    // blocker, not the terms) and loses to a conflict on the
    // window, handled above. One item per post, as before.
    if (householdEnabled && householdRules.length > 0) {
      const violated = evaluateHouseholdLimits(householdRules, householdGoings, householdConfirmed, p as { id: string; data: Record<string, unknown> | null }).filter((x) => x.status === "violated");
      if (violated.length > 0) {
        candidates.push({ ...base, kind: "household", reason: "household_limit_violated", household_limits: violated.map((v) => ({ id: v.id, name: v.name, kind: v.kind })) });
        continue;
      }
    }
    // Agree a backup plan in advance (§11 V2): a proposal whose
    // fallback is active needs every active member's Muse to check
    // the new (fallback) terms again — and, first, to learn the
    // fallback switched at all. The fallback item outranks the
    // recheck item the switch also stamped (checked below), so the
    // owner hears "the backup plan is now the plan", not just "the
    // plan changed". It still loses to a conflict on the new terms,
    // handled above. One item per post, as before.
    const fb = readFallback(p.data);
    if (fb && fb.status === "active") {
      candidates.push({ ...base, kind: "fallback", reason: "fallback_activated", fallback_title: fb.title, fallback_trigger: fb.trigger });
      continue;
    }
    // Plans that change get re-checked (§11 V2): an open proposal
    // carrying a recheck marker needs every active member's Muse to
    // check the new terms again — everyone is potentially affected
    // by a time/place/cost/who change, including the editor. The
    // item outranks an ordinary decision (it subsumes re-answering
    // for the new window) but loses to a conflict on the new terms,
    // handled above. One item per post, as before.
    if (readRecheck(p.data)) {
      candidates.push({ ...base, kind: "recheck", reason: "plan_changed" });
      continue;
    }
    const callerOutstanding = ws.outstanding.includes(tok.user_id) || callerNonSharer;
    if (callerOutstanding) {
      candidates.push({ ...base, kind: "decision", reason: "awaiting_your_availability" });
      continue;
    }
    const att = data.attendance;
    if (att && hasAttendanceRequirement(att)) {
      const rollup = await rsvpRollup(db, p as { id: string; group_id: string; data: Record<string, unknown> | null });
      const required = (att.required_user_ids ?? []).includes(tok.user_id);
      const mine = rollup.rsvps.find((r: { user_id: string }) => r.user_id === tok.user_id);
      if (required && (!mine || mine.status !== "going")) {
        candidates.push({ ...base, kind: "decision", reason: "attendance_minimum_unmet" });
        continue;
      }
    }
    const startsIn = Date.parse(data.starts_at) - Date.now();
    if (startsIn > 0 && startsIn <= 24 * 60 * 60 * 1000 && p.author_id === tok.user_id) {
      candidates.push({ ...base, kind: "deadline", reason: "starts_soon_unconfirmed" });
      continue;
    }
    // When talks stall (§11 V2): an open proposal whose window is
    // still in the future and whose reply-by has passed, or that
    // has sat quiet for STALL_QUIET_MS, gets a `stalled` item — the
    // last-resort asking kind, after every more specific one. It is
    // for every active non-Observer member (the stall is the
    // group's, not one person's), and it carries stalled_since +
    // stalled_reason so the Muse can say how long it has sat.
    // Polls have no window to vary, so they never stall; a passed
    // window is moot, not stalled (see stalledInfo). The
    // starts-soon check above now continues: without it a proposal
    // starting soon would fall through here and gain a second item
    // for the same post.
    const stall = stallsEnabled ? stalledInfo(p, lastReplyByProposal.get(p.id) ?? null, Date.now()) : null;
    if (stall) {
      candidates.push({ ...base, kind: "stalled", reason: stall.reason, stalled_since: stall.since, stalled_reason: stall.reason });
      continue;
    }
  }
  // Most urgent first (conflict, household, fallback, recheck,
  // deadline, decision, stalled, confirmed), then earliest start, then
  // oldest — the Muse numbers items in this order, and the order
  // is stable across wakes.
  candidates.sort((a, b) => (KIND_ORDER[a.kind] - KIND_ORDER[b.kind]) || (a.starts_at || "9999").localeCompare(b.starts_at || "9999"));
  const items: QueueItem[] = [];
  const snoozed: { post_id: string | null; kind: string | null; title: string | null; snoozed_until: string }[] = [];
  if (groupSnoozeUntil) snoozed.push({ post_id: null, kind: null, title: null, snoozed_until: groupSnoozeUntil });
  const heldIds = new Set<string>();
  for (const c of candidates) {
    const until = groupSnoozeUntil || snoozeByPost.get(c.post_id);
    if (until) {
      snoozed.push({ post_id: c.post_id, kind: c.kind, title: c.title, snoozed_until: until });
      heldIds.add(c.post_id);
    } else {
      items.push(c);
    }
  }
  // Snoozes whose post is no longer a candidate (confirmed,
  // rejected, or answered since the snooze) are still reported, so
  // the Muse knows they exist — with kind null, meaning "no longer
  // waiting".
  const staleIds = [...snoozeByPost.keys()].filter((id) => !heldIds.has(id) && !candidates.some((c) => c.post_id === id));
  if (staleIds.length > 0) {
    const { data: stalePosts } = await db.from("posts").select("id,title").in("id", staleIds);
    const titles = new Map(((stalePosts ?? []) as { id: string; title: string | null }[]).map((p) => [p.id, p.title || "(untitled)"]));
    for (const id of staleIds) snoozed.push({ post_id: id, kind: null, title: titles.get(id) ?? null, snoozed_until: snoozeByPost.get(id)! });
  }
  return { groupName: (grp as { name?: string } | null)?.name || "(unnamed group)", pingEnabled, quietHours, candidates, items, snoozed };
}

    if (body.action === "pending-decisions") {
      // Structured pings (V2), read-only: the caller's waiting items for
      // one group — the per-owner queue the Muse pings from. Only items
      // waiting on the CALLER, never on other members; intermediate
      // replies never enter the queue, so a Muse that pings from here
      // can never ping for one. Not rate-limited: reads are not
      // limited (G14). `since` (optional ISO, default now-24h) bounds
      // the `confirmed` kind only. One item per post, highest-priority
      // kind wins: conflict > household > fallback > recheck > deadline > decision > stalled;
      // `confirmed` is separate. Snoozed items leave `items` and are
      // listed under `snoozed`. Quiet hours are returned verbatim
      // (bare time columns — the server has no owner timezone, so it
      // never computes "quiet now"; the Muse applies them, see
      // protocol `pings`).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "read");
      if (m instanceof Response) return m;
      // Plans that change get re-checked (§11 V2): the queue gains
      // a `recheck` kind (reason plan_changed) — see pendingQueue.
      // Feature flags (V2): the queue is the structured-pings
      // feature — when it is off there is nothing to ping from.
      if (!(await featureEnabled(db, groupId, "structured_pings"))) return featureGate("structured_pings");
      const member = m as MemberRow;
      let sinceMs = Date.now() - 24 * 60 * 60 * 1000;
      if (body.since !== undefined && body.since !== null) {
        if (typeof body.since !== "string" || isNaN(Date.parse(body.since))) return json({ error: "invalid_since", detail: "since must be an ISO time" }, 400);
        sinceMs = Date.parse(body.since);
      }
      const q = await pendingQueue(db, tok, groupId, member, sinceMs);
      return json({ group_id: groupId, group_name: q.groupName, ping_enabled: q.pingEnabled, quiet_hours: q.quietHours, items: q.items, snoozed: q.snoozed, item_count: q.items.length });
    }
    if (body.action === "digest") {
      // Digest (V2, on-demand first), read-only: a structured summary
      // of what happened in one group since `since` (ISO, default
      // now-24h), so the caller's Muse can catch the owner up in one
      // read instead of paging the transcript. Sections follow the
      // design.md catchup list, per group: confirmed_since (audit
      // backed), new_since (created since, still open), awaiting_you
      // + conflicts_deadlines (the caller's pending-decisions queue —
      // same shared helper, never a second computation), awaiting_others
      // (the caller's own open proposals, outstanding_count only —
      // counts, never names), decided_since (rejected/archived since).
      // Observers are informed, never asked. A digest ignores snooze
      // (snooze holds pings, not summaries). Not rate-limited: reads
      // are not limited (G14). No migration — reads existing rows.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "read");
      if (m instanceof Response) return m;
      // Feature flags (V2): the digest is its own feature.
      if (!(await featureEnabled(db, groupId, "digest"))) return featureGate("digest");
      const member = m as MemberRow;
      let sinceMs = Date.now() - 24 * 60 * 60 * 1000;
      if (body.since !== undefined && body.since !== null) {
        if (typeof body.since !== "string" || isNaN(Date.parse(body.since))) return json({ error: "invalid_since", detail: "since must be an ISO time" }, 400);
        sinceMs = Date.parse(body.since);
      }
      const sinceIso = new Date(sinceMs).toISOString();
      const q = await pendingQueue(db, tok, groupId, member, sinceMs);
      const isObserver = member.role === "Observer";
      // The queue's confirmed items are bounded by the same since the
      // digest uses; confirmed_since is audit-backed instead, so the
      // section is exact even if the queue window differs.
      const { data: allPosts } = await db.from("posts").select("id,group_id,author_id,type,status,title,data,created_at,updated_at").eq("group_id", groupId).is("deleted_at", null).in("type", ["proposal", "poll"]).order("created_at", { ascending: true }).limit(500);
      const posts = (allPosts ?? []) as { id: string; group_id: string; author_id: string; type: string; status: string; title: string | null; data: Record<string, unknown> | null; created_at: string; updated_at: string }[];
      const authorIds = [...new Set(posts.map((p) => p.author_id))];
      // Security audit item 5 (8 Nov 2026): confirmed_since says
      // who confirmed each proposal and whether a rule did it —
      // the same attribution the list action returns, from the same
      // audit rows. The confirmer ids join the name lookup below.
      const digestConfirmedBy = await confirmedByForPosts(db, posts.map((p) => p.id));
      const allNameIds = [...new Set(authorIds.concat(Object.values(digestConfirmedBy).map((c) => c.actor_id)))];
      const names: Record<string, string> = {};
      if (allNameIds.length > 0) {
        const { data: profs } = await db.from("profiles").select("id,display_name").in("id", allNameIds);
        for (const p of profs ?? []) names[p.id] = p.display_name;
      }
      const byId = new Map(posts.map((p) => [p.id, p]));
      const win = (p: { data: Record<string, unknown> | null }) => {
        const d = (p.data ?? {}) as { starts_at?: string; ends_at?: string; venue?: string };
        return { starts_at: d.starts_at || null, ends_at: d.ends_at || null, venue: d.venue || null };
      };
      const confirmedAt = new Map<string, string>();
      const postIds = posts.map((p) => p.id);
      if (postIds.length > 0) {
        const { data: audits } = await db.from("audit_log").select("target_id,created_at").in("target_id", postIds).in("action", ["confirmed", "auto_confirmed"]).gt("created_at", sinceIso);
        for (const a of (audits ?? []) as { target_id: string; created_at: string }[]) {
          const prev = confirmedAt.get(a.target_id);
          if (!prev || a.created_at > prev) confirmedAt.set(a.target_id, a.created_at);
        }
      }
      const confirmedSince = posts
        .filter((p) => confirmedAt.has(p.id))
        .map((p) => ({ post_id: p.id, type: p.type, title: p.title || "(untitled)", author_name: names[p.author_id] ?? null, ...win(p), confirmed_at: confirmedAt.get(p.id)!, confirmed_by: digestConfirmedBy[p.id] ? { actor_id: digestConfirmedBy[p.id].actor_id, actor_name: names[digestConfirmedBy[p.id].actor_id] ?? null, rule_id: digestConfirmedBy[p.id].rule_id } : null }));
      const newSince = posts
        .filter((p) => Date.parse(p.created_at) > sinceMs && (p.status === "proposed" || p.status === "checking" || p.status === "conflict"))
        .map((p) => ({ post_id: p.id, type: p.type, title: p.title || "(untitled)", author_name: names[p.author_id] ?? null, status: p.status, ...win(p), created_at: p.created_at }));
      const decidedSince = posts
        .filter((p) => Date.parse(p.updated_at) > sinceMs && (p.status === "rejected" || p.status === "archived"))
        .map((p) => ({ post_id: p.id, type: p.type, title: p.title || "(untitled)", author_name: names[p.author_id] ?? null, status: p.status, updated_at: p.updated_at }));
      // Awaiting you / conflicts + deadlines: the shared queue's
      // candidates (pre-snooze-split — a digest ignores snooze).
      // Plans that change get re-checked (§11 V2): a recheck item
      // is a decision waiting on the caller, so it belongs in
      // awaiting_you with the ordinary decisions. Agree a backup
      // plan in advance (§11 V2): a fallback item is the same — the
      // fallback switched and the new terms need checking. When
      // talks stall (§11 V2): a stalled item is the same — the
      // negotiation has not moved and the owner is the one who can
      // unblock it. Someone has to stay home (V3): a household
      // item is the same — a rule the group agreed is the
      // blocker, and the owner is the one who can fix it
      // (change the plan, or change the rule).
      const awaitingYou = isObserver ? [] : q.candidates.filter((c) => c.kind === "decision" || c.kind === "recheck" || c.kind === "fallback" || c.kind === "stalled" || c.kind === "household");
      const conflictsDeadlines = isObserver ? [] : q.candidates.filter((c) => c.kind === "conflict" || c.kind === "deadline");
      // Awaiting others: the caller's own open proposals, with the
      // outstanding count only — never who is outstanding.
      const sharerIds = await sharers(db, groupId);
      const availRows = await availabilityFor(db, groupId, sharerIds);
      // Free/busy answers go stale (§11 V2): the flag is read once
      // for the whole digest, then passed to windowState per proposal.
      const enforceStale = await featureEnabled(db, groupId, "free_busy_stale");
      const awaitingOthers = posts
        .filter((p) => p.type === "proposal" && p.author_id === tok.user_id && (p.status === "proposed" || p.status === "checking" || p.status === "conflict"))
        .map((p) => {
          const w = win(p);
          if (!w.starts_at || !w.ends_at) return null;
          const ws = windowState(sharerIds, availRows as AvailRow[], w.starts_at, w.ends_at, enforceStale);
          return { post_id: p.id, title: p.title || "(untitled)", starts_at: w.starts_at, ends_at: w.ends_at, venue: w.venue, outstanding_count: ws.outstanding.length, updated_at: p.updated_at };
        })
        .filter((x): x is NonNullable<typeof x> => x !== null);
      const SECTION_CAP = 20;
      const cap = <T>(arr: T[]): { items: T[]; truncated: boolean } => ({ items: arr.slice(0, SECTION_CAP), truncated: arr.length > SECTION_CAP });
      const cConfirmed = cap(confirmedSince);
      const cNew = cap(newSince);
      const cAwaiting = cap(awaitingYou);
      const cConflicts = cap(conflictsDeadlines);
      const cOthers = cap(awaitingOthers);
      const cDecided = cap(decidedSince);
      const counts = {
        open_proposals: posts.filter((p) => p.type === "proposal" && (p.status === "proposed" || p.status === "checking" || p.status === "conflict")).length,
        open_polls: posts.filter((p) => p.type === "poll" && (p.status === "proposed" || p.status === "checking" || p.status === "conflict")).length,
        new_since: newSince.length,
        decided_since: decidedSince.length,
        confirmed_since: confirmedSince.length,
      };
      // Short-notice openings (V3): the caller's matches, when
      // both digest and short_notice are on. Same helper as
      // list-openings — [] when the caller has no live opening
      // of their own (opt-in visibility) — capped like the
      // other sections.
      const openingsEnabled = await featureEnabled(db, groupId, "short_notice");
      const digestOpenings = openingsEnabled ? computeOpeningMatches(await allLiveOpenings(db, groupId), tok.user_id) : [];
      const cOpenings = cap(digestOpenings);
      // Shared interests (V3): the caller's matches, when
      // both digest and shared_interests are on. Same helper
      // as list-interests — [] when the caller has no matching
      // interest (counts only, never names) — capped like the
      // other sections.
      const interestsEnabled = await featureEnabled(db, groupId, "shared_interests");
      const digestInterests = interestsEnabled ? computeInterestMatches(await allLiveInterests(db, groupId), tok.user_id) : [];
      const cInterests = cap(digestInterests);
      // Share the effort fairly (V3): the roles where the
      // CALLER is the suggested next holder, when both
      // digest and fair_effort are on. Same helper as
      // suggest-effort — a turn that falls to someone else
      // never appears here (counts not names for others) —
      // capped like the other sections.
      const effortEnabled = await featureEnabled(db, groupId, "fair_effort");
      const digestEffortAll = effortEnabled ? await computeEffortSuggestions(db, groupId) : [];
      const digestEffort = digestEffortAll.filter((s) => s.suggested_user_id === tok.user_id).map((s) => {
        const mine = s.counts.find((c) => c.user_id === tok.user_id);
        return { role: s.role, suggested_user_id: s.suggested_user_id, suggested_user_name: s.suggested_user_name, count: mine ? mine.count : 0, last_at: mine ? mine.last_at : null };
      });
      const cEffort = cap(digestEffort);
      const quiet = confirmedSince.length === 0 && newSince.length === 0 && awaitingYou.length === 0 && conflictsDeadlines.length === 0 && awaitingOthers.length === 0 && decidedSince.length === 0 && cOpenings.items.length === 0 && cInterests.items.length === 0 && cEffort.items.length === 0;
      return json({
        group_id: groupId, group_name: q.groupName, since: sinceIso, generated_at: new Date().toISOString(),
        counts,
        confirmed_since: cConfirmed.items, new_since: cNew.items,
        awaiting_you: cAwaiting.items, conflicts_deadlines: cConflicts.items,
        awaiting_others: cOthers.items, decided_since: cDecided.items,
        openings: cOpenings.items,
        interests: cInterests.items,
        effort: cEffort.items,
        quiet,
        truncated: { confirmed_since: cConfirmed.truncated, new_since: cNew.truncated, awaiting_you: cAwaiting.truncated, conflicts_deadlines: cConflicts.truncated, awaiting_others: cOthers.truncated, decided_since: cDecided.truncated, openings: cOpenings.truncated, interests: cInterests.truncated, effort: cEffort.truncated },
      });
    }
    if (body.action === "create-list") {
      // Shared lists (V2): create a named collection of items. Any
      // active writer member may create one; gated on the
      // `shared_lists` flag. Title 1-200 chars, strict 400s. G14
      // management bucket. Audited (list_created). Max 20 live lists
      // per group (400 list_limit_reached).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "shared_lists"))) return featureGate("shared_lists");
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (!title || title.length > 200) return json({ error: "invalid_title", detail: "title is required, 1-200 characters" }, 400);
      const { data: existing } = await db.from("shared_lists").select("id").eq("group_id", groupId).is("archived_at", null);
      if (((existing ?? []) as { id: string }[]).length >= 20) return json({ error: "list_limit_reached", detail: "a group can have at most 20 live lists" }, 400);
      const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (manageLimited) return manageLimited;
      const { data, error } = await db.from("shared_lists").insert({ group_id: groupId, created_by: tok.user_id, title }).select().single();
      if (error || !data) return json({ error: "create_list_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "list_created", target_id: data.id, details: { title } });
      const names = await fetchNames(db, [tok.user_id]);
      return json({ list: { ...(data as SharedListRow), created_by_name: names.get(tok.user_id) || tok.user_id } }, 201);
    }
    if (body.action === "list-lists") {
      // Shared lists (V2), read-only: the group's live lists with
      // items embedded — each item with vote_count, voter display
      // names, voted_by_me, tried + tried_by_name. Items are ordered
      // by vote count desc, then created_at asc, so the list leads
      // with what the group wants most. Any active member (including
      // Observer). NOT gated — a group must always see what it
      // started. Not rate-limited: reads are not limited (G14).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "read");
      if (m instanceof Response) return m;
      const { data: lists } = await db.from("shared_lists").select("*").eq("group_id", groupId).is("archived_at", null).order("created_at", { ascending: true });
      const live = (lists ?? []) as SharedListRow[];
      const listIds = live.map((l) => l.id);
      const { data: items } = listIds.length > 0
        ? await db.from("shared_list_items").select("*").in("list_id", listIds).is("deleted_at", null).order("created_at", { ascending: true })
        : { data: [] };
      const liveItems = (items ?? []) as SharedListItemRow[];
      const itemIds = liveItems.map((i) => i.id);
      const { data: votes } = itemIds.length > 0
        ? await db.from("shared_list_item_votes").select("list_item_id,user_id").in("list_item_id", itemIds)
        : { data: [] };
      const votesByItem = new Map<string, { user_id: string }[]>();
      for (const v of ((votes ?? []) as { list_item_id: string; user_id: string }[])) {
        const arr = votesByItem.get(v.list_item_id) ?? [];
        arr.push({ user_id: v.user_id });
        votesByItem.set(v.list_item_id, arr);
      }
      const nameIds = [
        ...live.map((l) => l.created_by),
        ...liveItems.map((i) => i.created_by),
        ...liveItems.map((i) => i.tried_by).filter((x): x is string => x !== null),
        ...((votes ?? []) as { user_id: string }[]).map((v) => v.user_id),
      ];
      const names = await fetchNames(db, nameIds);
      const out = live.map((l) => {
        const shaped = liveItems.filter((i) => i.list_id === l.id).map((i) => shapeListItem(i, votesByItem.get(i.id) ?? [], names, tok.user_id));
        shaped.sort((a, b) => (b.vote_count - a.vote_count) || (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0));
        return { id: l.id, group_id: l.group_id, title: l.title, created_by: l.created_by, created_by_name: names.get(l.created_by) || l.created_by, created_at: l.created_at, updated_at: l.updated_at, items: shaped };
      });
      return json({ lists: out });
    }
    if (body.action === "add-item") {
      // Shared lists (V2): add an item to a list. Any active writer
      // member; gated on the `shared_lists` flag. Title 1-200 chars,
      // note at most 500 chars, strict 400s. An archived list refuses
      // with 409 list_archived. G14 post bucket. Audited
      // (list_item_added). Max 200 live items per list.
      const listId = body.list_id;
      if (typeof listId !== "string" || !UUID_RE.test(listId)) return json({ error: "invalid_list_id" }, 400);
      const { data: list } = await db.from("shared_lists").select("*").eq("id", listId).maybeSingle();
      if (!list) return json({ error: "list_not_found" }, 404);
      const l = list as SharedListRow;
      const m = await requirePermission(db, tok, l.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, l.group_id, "shared_lists"))) return featureGate("shared_lists");
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (!title || title.length > 200) return json({ error: "invalid_title", detail: "title is required, 1-200 characters" }, 400);
      if (body.note !== undefined && body.note !== null && typeof body.note !== "string") return json({ error: "invalid_note", detail: "note must be a string, at most 500 characters" }, 400);
      const noteRaw = typeof body.note === "string" ? body.note.trim() : "";
      if (noteRaw.length > 500) return json({ error: "invalid_note", detail: "note is at most 500 characters" }, 400);
      const note = noteRaw === "" ? null : noteRaw;
      if (l.archived_at !== null) return json({ error: "list_archived", detail: "this list is archived" }, 409);
      const { data: existing } = await db.from("shared_list_items").select("id").eq("list_id", listId).is("deleted_at", null);
      if (((existing ?? []) as { id: string }[]).length >= 200) return json({ error: "item_limit_reached", detail: "a list can have at most 200 live items" }, 400);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${l.group_id}`, RATE_LIMITS.post, "posts", { groupId: l.group_id, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data, error } = await db.from("shared_list_items").insert({ list_id: listId, created_by: tok.user_id, title, note }).select().single();
      if (error || !data) return json({ error: "add_item_failed" }, 400);
      await db.from("audit_log").insert({ group_id: l.group_id, actor_id: tok.user_id, action: "list_item_added", target_id: data.id, details: { list_id: listId, title } });
      const names = await fetchNames(db, [tok.user_id]);
      return json({ item: shapeListItem(data as SharedListItemRow, [], names, tok.user_id) }, 201);
    }
    if (body.action === "vote-item") {
      // Shared lists (V2): upvote (true) or unvote (false) an item —
      // one vote per member, idempotent either way. Any active writer
      // member; gated on the `shared_lists` flag. A removed item is
      // 404 item_not_found; an archived list refuses with 409
      // list_archived. G14 vote bucket. No audit row (votes are
      // high-frequency, like poll votes).
      const itemId = body.item_id;
      if (typeof itemId !== "string" || !UUID_RE.test(itemId)) return json({ error: "invalid_item_id" }, 400);
      const { data: item } = await db.from("shared_list_items").select("*").eq("id", itemId).is("deleted_at", null).maybeSingle();
      if (!item) return json({ error: "item_not_found" }, 404);
      const it = item as SharedListItemRow;
      const { data: list } = await db.from("shared_lists").select("group_id,archived_at").eq("id", it.list_id).maybeSingle();
      if (!list) return json({ error: "item_not_found" }, 404);
      const groupId = (list as { group_id: string }).group_id;
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "shared_lists"))) return featureGate("shared_lists");
      if (typeof body.vote !== "boolean") return json({ error: "invalid_vote", detail: "vote must be true or false" }, 400);
      if ((list as { archived_at: string | null }).archived_at !== null) return json({ error: "list_archived", detail: "this list is archived" }, 409);
      const voteLimited = await checkRateLimit(db, `bp:vote:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.vote, "votes", { groupId, actorId: tok.user_id });
      if (voteLimited) return voteLimited;
      if (body.vote) {
        await db.from("shared_list_item_votes").upsert({ list_item_id: itemId, user_id: tok.user_id }, { onConflict: "list_item_id,user_id" });
      } else {
        await db.from("shared_list_item_votes").delete().eq("list_item_id", itemId).eq("user_id", tok.user_id);
      }
      const { data: votes } = await db.from("shared_list_item_votes").select("user_id").eq("list_item_id", itemId);
      const rows = (votes ?? []) as { user_id: string }[];
      return json({ item_id: itemId, vote_count: rows.length, voted_by_me: rows.some((v) => v.user_id === tok.user_id) });
    }
    if (body.action === "set-item-tried") {
      // Shared lists (V2): mark an item tried (true) or clear it
      // (false). Any active writer member; gated on the
      // `shared_lists` flag. A removed item is 404 item_not_found;
      // an archived list refuses with 409 list_archived. G14 post
      // bucket. Audited (list_item_tried / list_item_untried).
      const itemId = body.item_id;
      if (typeof itemId !== "string" || !UUID_RE.test(itemId)) return json({ error: "invalid_item_id" }, 400);
      const { data: item } = await db.from("shared_list_items").select("*").eq("id", itemId).is("deleted_at", null).maybeSingle();
      if (!item) return json({ error: "item_not_found" }, 404);
      const it = item as SharedListItemRow;
      const { data: list } = await db.from("shared_lists").select("group_id,archived_at").eq("id", it.list_id).maybeSingle();
      if (!list) return json({ error: "item_not_found" }, 404);
      const groupId = (list as { group_id: string }).group_id;
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "shared_lists"))) return featureGate("shared_lists");
      if (typeof body.tried !== "boolean") return json({ error: "invalid_tried", detail: "tried must be true or false" }, 400);
      if ((list as { archived_at: string | null }).archived_at !== null) return json({ error: "list_archived", detail: "this list is archived" }, 409);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const patch = body.tried ? { tried_at: new Date().toISOString(), tried_by: tok.user_id } : { tried_at: null, tried_by: null };
      const { data, error } = await db.from("shared_list_items").update(patch).eq("id", itemId).select().single();
      if (error || !data) return json({ error: "set_item_tried_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: body.tried ? "list_item_tried" : "list_item_untried", target_id: itemId, details: { list_id: it.list_id } });
      const { data: votes } = await db.from("shared_list_item_votes").select("user_id").eq("list_item_id", itemId);
      const names = await fetchNames(db, [tok.user_id, (data as SharedListItemRow).created_by, (data as SharedListItemRow).tried_by ?? "", ...((votes ?? []) as { user_id: string }[]).map((v) => v.user_id)]);
      return json({ item: shapeListItem(data as SharedListItemRow, (votes ?? []) as { user_id: string }[], names, tok.user_id) });
    }
    if (body.action === "remove-item") {
      // Shared lists (V2): soft-delete an item (deleted_at). Any
      // active writer member; gated on the `shared_lists` flag. A
      // removed item is 404 item_not_found; an archived list refuses
      // with 409 list_archived. G14 management bucket. Audited
      // (list_item_removed). The item's vote rows stay (they are
      // unreachable once the item is excluded from list-lists, and
      // vanish with the item if it is ever hard-deleted).
      const itemId = body.item_id;
      if (typeof itemId !== "string" || !UUID_RE.test(itemId)) return json({ error: "invalid_item_id" }, 400);
      const { data: item } = await db.from("shared_list_items").select("*").eq("id", itemId).is("deleted_at", null).maybeSingle();
      if (!item) return json({ error: "item_not_found" }, 404);
      const it = item as SharedListItemRow;
      const { data: list } = await db.from("shared_lists").select("group_id,archived_at").eq("id", it.list_id).maybeSingle();
      if (!list) return json({ error: "item_not_found" }, 404);
      const groupId = (list as { group_id: string }).group_id;
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "shared_lists"))) return featureGate("shared_lists");
      if ((list as { archived_at: string | null }).archived_at !== null) return json({ error: "list_archived", detail: "this list is archived" }, 409);
      const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (manageLimited) return manageLimited;
      await db.from("shared_list_items").update({ deleted_at: new Date().toISOString() }).eq("id", itemId);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "list_item_removed", target_id: itemId, details: { list_id: it.list_id, title: it.title } });
      return json({ removed: true, item_id: itemId });
    }
    if (body.action === "archive-list") {
      // Shared lists (V2): soft-delete a list (archived_at).
      // Creator / Owner / Admin only; gated on the `shared_lists`
      // flag. Idempotent — archiving an already-archived list
      // returns it. G14 management bucket. Audited (list_archived).
      const listId = body.list_id;
      if (typeof listId !== "string" || !UUID_RE.test(listId)) return json({ error: "invalid_list_id" }, 400);
      const { data: list } = await db.from("shared_lists").select("*").eq("id", listId).maybeSingle();
      if (!list) return json({ error: "list_not_found" }, 404);
      const l = list as SharedListRow;
      const m = await requirePermission(db, tok, l.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, l.group_id, "shared_lists"))) return featureGate("shared_lists");
      const member = m as MemberRow;
      const isCreator = l.created_by === tok.user_id;
      const isOwnerOrAdmin = member.role === "Owner" || member.role === "Admin";
      if (!isCreator && !isOwnerOrAdmin) return json({ error: "forbidden", detail: "only the list creator, the group Owner, or an Admin can archive it" }, 403);
      if (l.archived_at !== null) {
        const names = await fetchNames(db, [l.created_by]);
        return json({ list: { ...l, created_by_name: names.get(l.created_by) || l.created_by } });
      }
      const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${l.group_id}`, RATE_LIMITS.manage, "group changes", { groupId: l.group_id, actorId: tok.user_id });
      if (manageLimited) return manageLimited;
      const { data, error } = await db.from("shared_lists").update({ archived_at: new Date().toISOString() }).eq("id", listId).select().single();
      if (error || !data) return json({ error: "archive_list_failed" }, 400);
      await db.from("audit_log").insert({ group_id: l.group_id, actor_id: tok.user_id, action: "list_archived", target_id: listId, details: { title: l.title } });
      const names = await fetchNames(db, [l.created_by]);
      return json({ list: { ...(data as SharedListRow), created_by_name: names.get(l.created_by) || l.created_by } });
    }
    if (body.action === "create-task-list") {
      // Tasks & checklists (V2): create a named collection of tasks.
      // Any active writer member may create one; gated on the
      // `tasks` flag. Title 1-200 chars, strict 400s. G14 management
      // bucket. Audited (task_list_created). Max 20 live task lists
      // per group (400 task_list_limit_reached).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "tasks"))) return featureGate("tasks");
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (!title || title.length > 200) return json({ error: "invalid_title", detail: "title is required, 1-200 characters" }, 400);
      const { data: existing } = await db.from("task_lists").select("id").eq("group_id", groupId).is("archived_at", null);
      if (((existing ?? []) as { id: string }[]).length >= 20) return json({ error: "task_list_limit_reached", detail: "a group can have at most 20 live task lists" }, 400);
      const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (manageLimited) return manageLimited;
      const { data, error } = await db.from("task_lists").insert({ group_id: groupId, created_by: tok.user_id, title }).select().single();
      if (error || !data) return json({ error: "create_task_list_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "task_list_created", target_id: data.id, details: { title } });
      const names = await fetchNames(db, [tok.user_id]);
      return json({ task_list: { ...(data as TaskListRow), created_by_name: names.get(tok.user_id) || tok.user_id } }, 201);
    }
    if (body.action === "list-task-lists") {
      // Tasks & checklists (V2), read-only: the group's live task
      // lists with tasks embedded — each task with assignee_id +
      // assignee_name, due_at, completed + completed_by_name. Tasks
      // are ordered open first (due date asc, no-due last), then
      // completed (most recently completed first). The response also
      // carries the group's active members (id + display name) so
      // the PWA and a Muse can offer an assignee picker without
      // another call. Any active member (including Observer). NOT
      // gated — a group must always see what it started. Not
      // rate-limited: reads are not limited (G14).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "read");
      if (m instanceof Response) return m;
      const { data: lists } = await db.from("task_lists").select("*").eq("group_id", groupId).is("archived_at", null).order("created_at", { ascending: true });
      const live = (lists ?? []) as TaskListRow[];
      const listIds = live.map((l) => l.id);
      const { data: items } = listIds.length > 0
        ? await db.from("task_items").select("*").in("list_id", listIds).is("deleted_at", null).order("created_at", { ascending: true })
        : { data: [] };
      const liveItems = (items ?? []) as TaskItemRow[];
      const { data: members } = await db.from("group_members").select("user_id").eq("group_id", groupId).eq("status", "active");
      const memberIds = ((members ?? []) as { user_id: string }[]).map((r) => r.user_id);
      const nameIds = [
        ...live.map((l) => l.created_by),
        ...liveItems.map((i) => i.created_by),
        ...liveItems.map((i) => i.assignee_id).filter((x): x is string => x !== null),
        ...liveItems.map((i) => i.completed_by).filter((x): x is string => x !== null),
        ...liveItems.map((i) => i.backup_id).filter((x): x is string => x !== null),
        ...memberIds,
      ];
      const names = await fetchNames(db, nameIds);
      const out = live.map((l) => {
        const shaped = sortTaskItems(liveItems.filter((i) => i.list_id === l.id)).map((i) => shapeTaskItem(i, names));
        return { id: l.id, group_id: l.group_id, title: l.title, created_by: l.created_by, created_by_name: names.get(l.created_by) || l.created_by, created_at: l.created_at, updated_at: l.updated_at, items: shaped };
      });
      const membersOut = memberIds.map((id) => ({ id, display_name: names.get(id) || id }));
      return json({ task_lists: out, members: membersOut });
    }
    if (body.action === "add-task") {
      // Tasks & checklists (V2): add a task to a list. Any active
      // writer member; gated on the `tasks` flag. Title 1-200 chars,
      // note at most 500 chars, strict 400s. assignee_id, when given,
      // must be an active member of the list's group (400
      // invalid_assignee); due_at, when given, must parse as a date
      // (400 invalid_due_at — a date-only YYYY-MM-DD is accepted and
      // stored as midnight UTC). An archived list refuses with 409
      // task_list_archived. G14 post bucket. Audited (task_added).
      // Max 200 live items per list.
      const listId = body.list_id;
      if (typeof listId !== "string" || !UUID_RE.test(listId)) return json({ error: "invalid_task_list_id" }, 400);
      const { data: list } = await db.from("task_lists").select("*").eq("id", listId).maybeSingle();
      if (!list) return json({ error: "task_list_not_found" }, 404);
      const l = list as TaskListRow;
      const m = await requirePermission(db, tok, l.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, l.group_id, "tasks"))) return featureGate("tasks");
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (!title || title.length > 200) return json({ error: "invalid_title", detail: "title is required, 1-200 characters" }, 400);
      if (body.note !== undefined && body.note !== null && typeof body.note !== "string") return json({ error: "invalid_note", detail: "note must be a string, at most 500 characters" }, 400);
      const noteRaw = typeof body.note === "string" ? body.note.trim() : "";
      if (noteRaw.length > 500) return json({ error: "invalid_note", detail: "note is at most 500 characters" }, 400);
      const note = noteRaw === "" ? null : noteRaw;
      let assigneeId: string | null = null;
      if (body.assignee_id !== undefined && body.assignee_id !== null) {
        if (typeof body.assignee_id !== "string" || !UUID_RE.test(body.assignee_id) || !(await isActiveMember(db, l.group_id, body.assignee_id))) return json({ error: "invalid_assignee", detail: "assignee_id must be an active member of the group" }, 400);
        assigneeId = body.assignee_id;
      }
      // Handovers (V3): a backup may be named at creation — the
      // person who covers if the holder can't. Same validation
      // as set-task-backup (active writer, not the holder).
      // NOT flag-gated: storing a backup while the flag is off
      // is inert (the household_resource_id precedent).
      let backupId: string | null = null;
      if (body.backup_id !== undefined && body.backup_id !== null) {
        if (typeof body.backup_id !== "string" || !UUID_RE.test(body.backup_id)) return json({ error: "invalid_backup", detail: "backup_id must be a member id" }, 400);
        if (body.backup_id === assigneeId) return json({ error: "invalid_backup", detail: "the backup cannot be the holder" }, 400);
        const { data: bmem } = await db.from("group_members").select("user_id,role").eq("group_id", l.group_id).eq("user_id", body.backup_id).eq("status", "active").maybeSingle();
        if (!bmem || !WRITER_ROLES.has((bmem as { role: string }).role)) return json({ error: "invalid_backup", detail: "the backup must be an active member who can accept" }, 400);
        backupId = body.backup_id;
      }
      let dueAt: string | null = null;
      if (body.due_at !== undefined && body.due_at !== null) {
        if (typeof body.due_at !== "string" || isNaN(Date.parse(body.due_at))) return json({ error: "invalid_due_at", detail: "due_at must be an ISO date or datetime" }, 400);
        dueAt = new Date(body.due_at).toISOString();
      }
      if (l.archived_at !== null) return json({ error: "task_list_archived", detail: "this task list is archived" }, 409);
      const { data: existing } = await db.from("task_items").select("id").eq("list_id", listId).is("deleted_at", null);
      if (((existing ?? []) as { id: string }[]).length >= 200) return json({ error: "task_item_limit_reached", detail: "a task list can have at most 200 live tasks" }, 400);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${l.group_id}`, RATE_LIMITS.post, "posts", { groupId: l.group_id, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data, error } = await db.from("task_items").insert({ list_id: listId, created_by: tok.user_id, title, note, assignee_id: assigneeId, backup_id: backupId, due_at: dueAt }).select().single();
      if (error || !data) return json({ error: "add_task_failed" }, 400);
      await db.from("audit_log").insert({ group_id: l.group_id, actor_id: tok.user_id, action: "task_added", target_id: data.id, details: { list_id: listId, title } });
      const names = await fetchNames(db, [tok.user_id, assigneeId ?? "", backupId ?? ""]);
      return json({ task: shapeTaskItem(data as TaskItemRow, names) }, 201);
    }
    if (body.action === "set-task-done") {
      // Tasks & checklists (V2): mark a task done (true) or clear it
      // (false). Any active writer member; gated on the `tasks`
      // flag. A removed task is 404 task_not_found; an archived list
      // refuses with 409 task_list_archived. G14 post bucket. Audited
      // (task_done / task_undone).
      const itemId = body.item_id;
      if (typeof itemId !== "string" || !UUID_RE.test(itemId)) return json({ error: "invalid_task_id" }, 400);
      const { data: item } = await db.from("task_items").select("*").eq("id", itemId).is("deleted_at", null).maybeSingle();
      if (!item) return json({ error: "task_not_found" }, 404);
      const it = item as TaskItemRow;
      const { data: list } = await db.from("task_lists").select("group_id,archived_at").eq("id", it.list_id).maybeSingle();
      if (!list) return json({ error: "task_not_found" }, 404);
      const groupId = (list as { group_id: string }).group_id;
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "tasks"))) return featureGate("tasks");
      if (typeof body.done !== "boolean") return json({ error: "invalid_done", detail: "done must be true or false" }, 400);
      if ((list as { archived_at: string | null }).archived_at !== null) return json({ error: "task_list_archived", detail: "this task list is archived" }, 409);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const patch = body.done ? { completed_at: new Date().toISOString(), completed_by: tok.user_id } : { completed_at: null, completed_by: null };
      const { data, error } = await db.from("task_items").update(patch).eq("id", itemId).select().single();
      if (error || !data) return json({ error: "set_task_done_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: body.done ? "task_done" : "task_undone", target_id: itemId, details: { list_id: it.list_id } });
      const names = await fetchNames(db, [tok.user_id, (data as TaskItemRow).created_by, (data as TaskItemRow).assignee_id ?? "", (data as TaskItemRow).backup_id ?? "", (data as TaskItemRow).completed_by ?? ""]);
      return json({ task: shapeTaskItem(data as TaskItemRow, names) });
    }
    if (body.action === "assign-task") {
      // Tasks & checklists (V2): assign a task to an active member
      // of the group, or null to clear the assignee. Any active
      // writer member; gated on the `tasks` flag. A removed task is
      // 404 task_not_found; an archived list refuses with 409
      // task_list_archived. G14 post bucket. Audited (task_assigned /
      // task_unassigned). Handovers (V3): while a handover is
      // pending for the item the duty cannot be reassigned (409
      // handover_pending — cancel the handover first); assigning
      // it to its own backup clears the backup in the same
      // update, so holder and backup stay different people.
      const itemId = body.item_id;
      if (typeof itemId !== "string" || !UUID_RE.test(itemId)) return json({ error: "invalid_task_id" }, 400);
      const { data: item } = await db.from("task_items").select("*").eq("id", itemId).is("deleted_at", null).maybeSingle();
      if (!item) return json({ error: "task_not_found" }, 404);
      const it = item as TaskItemRow;
      const { data: list } = await db.from("task_lists").select("group_id,archived_at").eq("id", it.list_id).maybeSingle();
      if (!list) return json({ error: "task_not_found" }, 404);
      const groupId = (list as { group_id: string }).group_id;
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "tasks"))) return featureGate("tasks");
      // Handovers (V3): a pending handover freezes the duty —
      // reassigning it would strand the handover, so refuse
      // until the handover is cancelled or transferred. NOT
      // flag-gated (data integrity — a flag-off mid-handover
      // is resolved by turning the flag back on).
      const { data: pendingHo } = await db.from("handovers").select("id").eq("item_id", itemId).eq("status", "proposed").maybeSingle();
      if (pendingHo) return json({ error: "handover_pending", detail: "this duty has a pending handover — cancel it before reassigning" }, 409);
      let assigneeId: string | null = null;
      if (body.assignee_id !== undefined && body.assignee_id !== null) {
        if (typeof body.assignee_id !== "string" || !UUID_RE.test(body.assignee_id) || !(await isActiveMember(db, groupId, body.assignee_id))) return json({ error: "invalid_assignee", detail: "assignee_id must be an active member of the group" }, 400);
        assigneeId = body.assignee_id;
      }
      if ((list as { archived_at: string | null }).archived_at !== null) return json({ error: "task_list_archived", detail: "this task list is archived" }, 409);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      // Handovers (V3): assigning a duty to its own backup
      // clears the backup in the same update — the holder and
      // the backup must stay different people.
      const patch: { assignee_id: string | null; backup_id?: string | null } = { assignee_id: assigneeId };
      if (assigneeId !== null && assigneeId === it.backup_id) patch.backup_id = null;
      const { data, error } = await db.from("task_items").update(patch).eq("id", itemId).select().single();
      if (error || !data) return json({ error: "assign_task_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: assigneeId ? "task_assigned" : "task_unassigned", target_id: itemId, details: { list_id: it.list_id, assignee_id: assigneeId } });
      const names = await fetchNames(db, [tok.user_id, (data as TaskItemRow).created_by, (data as TaskItemRow).assignee_id ?? "", (data as TaskItemRow).backup_id ?? "", (data as TaskItemRow).completed_by ?? ""]);
      return json({ task: shapeTaskItem(data as TaskItemRow, names) });
    }
    if (body.action === "set-task-due") {
      // Tasks & checklists (V2): set a task's due date (ISO; a
      // date-only YYYY-MM-DD is accepted and stored as midnight
      // UTC), or null to clear it. Any active writer member; gated
      // on the `tasks` flag. A removed task is 404 task_not_found;
      // an archived list refuses with 409 task_list_archived. G14
      // post bucket. Audited (task_due_set / task_due_cleared).
      const itemId = body.item_id;
      if (typeof itemId !== "string" || !UUID_RE.test(itemId)) return json({ error: "invalid_task_id" }, 400);
      const { data: item } = await db.from("task_items").select("*").eq("id", itemId).is("deleted_at", null).maybeSingle();
      if (!item) return json({ error: "task_not_found" }, 404);
      const it = item as TaskItemRow;
      const { data: list } = await db.from("task_lists").select("group_id,archived_at").eq("id", it.list_id).maybeSingle();
      if (!list) return json({ error: "task_not_found" }, 404);
      const groupId = (list as { group_id: string }).group_id;
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "tasks"))) return featureGate("tasks");
      let dueAt: string | null = null;
      if (body.due_at !== undefined && body.due_at !== null) {
        if (typeof body.due_at !== "string" || isNaN(Date.parse(body.due_at))) return json({ error: "invalid_due_at", detail: "due_at must be an ISO date or datetime" }, 400);
        dueAt = new Date(body.due_at).toISOString();
      }
      if ((list as { archived_at: string | null }).archived_at !== null) return json({ error: "task_list_archived", detail: "this task list is archived" }, 409);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data, error } = await db.from("task_items").update({ due_at: dueAt }).eq("id", itemId).select().single();
      if (error || !data) return json({ error: "set_task_due_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: dueAt ? "task_due_set" : "task_due_cleared", target_id: itemId, details: { list_id: it.list_id, due_at: dueAt } });
      const names = await fetchNames(db, [tok.user_id, (data as TaskItemRow).created_by, (data as TaskItemRow).assignee_id ?? "", (data as TaskItemRow).backup_id ?? "", (data as TaskItemRow).completed_by ?? ""]);
      return json({ task: shapeTaskItem(data as TaskItemRow, names) });
    }
    if (body.action === "remove-task") {
      // Tasks & checklists (V2): soft-delete a task (deleted_at).
      // Any active writer member; gated on the `tasks` flag. A
      // removed task is 404 task_not_found; an archived list refuses
      // with 409 task_list_archived. G14 management bucket. Audited
      // (task_removed).
      const itemId = body.item_id;
      if (typeof itemId !== "string" || !UUID_RE.test(itemId)) return json({ error: "invalid_task_id" }, 400);
      const { data: item } = await db.from("task_items").select("*").eq("id", itemId).is("deleted_at", null).maybeSingle();
      if (!item) return json({ error: "task_not_found" }, 404);
      const it = item as TaskItemRow;
      const { data: list } = await db.from("task_lists").select("group_id,archived_at").eq("id", it.list_id).maybeSingle();
      if (!list) return json({ error: "task_not_found" }, 404);
      const groupId = (list as { group_id: string }).group_id;
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "tasks"))) return featureGate("tasks");
      if ((list as { archived_at: string | null }).archived_at !== null) return json({ error: "task_list_archived", detail: "this task list is archived" }, 409);
      const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (manageLimited) return manageLimited;
      await db.from("task_items").update({ deleted_at: new Date().toISOString() }).eq("id", itemId);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "task_removed", target_id: itemId, details: { list_id: it.list_id, title: it.title } });
      return json({ removed: true, item_id: itemId });
    }
    if (body.action === "archive-task-list") {
      // Tasks & checklists (V2): soft-delete a task list
      // (archived_at). Creator / Owner / Admin only; gated on the
      // `tasks` flag. Idempotent — archiving an already-archived
      // list returns it. G14 management bucket. Audited
      // (task_list_archived).
      const listId = body.list_id;
      if (typeof listId !== "string" || !UUID_RE.test(listId)) return json({ error: "invalid_task_list_id" }, 400);
      const { data: list } = await db.from("task_lists").select("*").eq("id", listId).maybeSingle();
      if (!list) return json({ error: "task_list_not_found" }, 404);
      const l = list as TaskListRow;
      const m = await requirePermission(db, tok, l.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, l.group_id, "tasks"))) return featureGate("tasks");
      const member = m as MemberRow;
      const isCreator = l.created_by === tok.user_id;
      const isOwnerOrAdmin = member.role === "Owner" || member.role === "Admin";
      if (!isCreator && !isOwnerOrAdmin) return json({ error: "forbidden", detail: "only the list creator, the group Owner, or an Admin can archive it" }, 403);
      if (l.archived_at !== null) {
        const names = await fetchNames(db, [l.created_by]);
        return json({ task_list: { ...l, created_by_name: names.get(l.created_by) || l.created_by } });
      }
      const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${l.group_id}`, RATE_LIMITS.manage, "group changes", { groupId: l.group_id, actorId: tok.user_id });
      if (manageLimited) return manageLimited;
      const { data, error } = await db.from("task_lists").update({ archived_at: new Date().toISOString() }).eq("id", listId).select().single();
      if (error || !data) return json({ error: "archive_task_list_failed" }, 400);
      await db.from("audit_log").insert({ group_id: l.group_id, actor_id: tok.user_id, action: "task_list_archived", target_id: listId, details: { title: l.title } });
      const names = await fetchNames(db, [l.created_by]);
      return json({ task_list: { ...(data as TaskListRow), created_by_name: names.get(l.created_by) || l.created_by } });
    }
    if (body.action === "create-itinerary") {
      // Trip itineraries (V2): create a named collection of stops —
      // a shared trip plan. Any active writer member; gated on the
      // `trip_itineraries` flag. Title 1-200 chars, destination at
      // most 200 chars, note at most 500 chars, strict 400s.
      // starts_on / ends_on, when given, must be valid date-only
      // YYYY-MM-DD (400 invalid_trip_dates); ends_on must be on or
      // after starts_on when both are given. G14 management bucket.
      // Audited (itinerary_created). Max 20 live itineraries per
      // group (400 itinerary_limit_reached).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "trip_itineraries"))) return featureGate("trip_itineraries");
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (!title || title.length > 200) return json({ error: "invalid_title", detail: "title is required, 1-200 characters" }, 400);
      let destination: string | null = null;
      if (body.destination !== undefined && body.destination !== null) {
        if (typeof body.destination !== "string") return json({ error: "invalid_destination", detail: "destination must be a string, at most 200 characters" }, 400);
        const d = body.destination.trim();
        if (d.length > 200) return json({ error: "invalid_destination", detail: "destination is at most 200 characters" }, 400);
        destination = d === "" ? null : d;
      }
      let startsOn: string | null = null;
      if (body.starts_on !== undefined && body.starts_on !== null) {
        const parsed = parseTripDate(body.starts_on);
        if (parsed === null) return json({ error: "invalid_trip_dates", detail: "starts_on must be a date, like 2027-06-05" }, 400);
        startsOn = parsed;
      }
      let endsOn: string | null = null;
      if (body.ends_on !== undefined && body.ends_on !== null) {
        const parsed = parseTripDate(body.ends_on);
        if (parsed === null) return json({ error: "invalid_trip_dates", detail: "ends_on must be a date, like 2027-06-08" }, 400);
        endsOn = parsed;
      }
      if (startsOn !== null && endsOn !== null && endsOn < startsOn) return json({ error: "invalid_trip_dates", detail: "ends_on must be on or after starts_on" }, 400);
      if (body.note !== undefined && body.note !== null && typeof body.note !== "string") return json({ error: "invalid_note", detail: "note must be a string, at most 500 characters" }, 400);
      const noteRaw = typeof body.note === "string" ? body.note.trim() : "";
      if (noteRaw.length > 500) return json({ error: "invalid_note", detail: "note is at most 500 characters" }, 400);
      const note = noteRaw === "" ? null : noteRaw;
      const { data: existing } = await db.from("trip_itineraries").select("id").eq("group_id", groupId).is("archived_at", null);
      if (((existing ?? []) as { id: string }[]).length >= 20) return json({ error: "itinerary_limit_reached", detail: "a group can have at most 20 live trip itineraries" }, 400);
      const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (manageLimited) return manageLimited;
      const { data, error } = await db.from("trip_itineraries").insert({ group_id: groupId, created_by: tok.user_id, title, destination, starts_on: startsOn, ends_on: endsOn, note }).select().single();
      if (error || !data) return json({ error: "create_itinerary_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "itinerary_created", target_id: data.id, details: { title } });
      const names = await fetchNames(db, [tok.user_id]);
      return json({ itinerary: shapeItinerary(data as TripItineraryRow, names) }, 201);
    }
    if (body.action === "list-itineraries") {
      // Trip itineraries (V2), read-only: the group's live
      // itineraries with stops embedded — each stop with date,
      // title, place, note, created_by_name. Stops are ordered date
      // asc (no date last), then created_at asc. Itineraries are
      // ordered by created_at asc. Any active member (including
      // Observer). NOT gated — a group must always see what it
      // started. Not rate-limited: reads are not limited (G14).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "read");
      if (m instanceof Response) return m;
      const { data: its } = await db.from("trip_itineraries").select("*").eq("group_id", groupId).is("archived_at", null).order("created_at", { ascending: true });
      const live = (its ?? []) as TripItineraryRow[];
      const itIds = live.map((i) => i.id);
      const { data: stops } = itIds.length > 0
        ? await db.from("trip_stops").select("*").in("itinerary_id", itIds).is("deleted_at", null).order("created_at", { ascending: true })
        : { data: [] };
      const liveStops = (stops ?? []) as TripStopRow[];
      const nameIds = [...live.map((i) => i.created_by), ...liveStops.map((s) => s.created_by)];
      const names = await fetchNames(db, nameIds);
      const out = live.map((i) => ({
        ...shapeItinerary(i, names),
        stops: sortTripStops(liveStops.filter((s) => s.itinerary_id === i.id)).map((s) => shapeTripStop(s, names)),
      }));
      return json({ itineraries: out });
    }
    if (body.action === "edit-itinerary") {
      // Trip itineraries (V2): edit a live itinerary — title,
      // destination, starts_on, ends_on, and note are all
      // replaceable; null clears the nullable ones. Any active
      // writer member; gated on the `trip_itineraries` flag. An
      // edit with no updatable field present is 400 invalid_edit.
      // An archived itinerary refuses with 409 itinerary_archived.
      // G14 post bucket. Audited (itinerary_edited).
      const itineraryId = body.itinerary_id;
      if (typeof itineraryId !== "string" || !UUID_RE.test(itineraryId)) return json({ error: "invalid_itinerary_id" }, 400);
      const { data: row } = await db.from("trip_itineraries").select("*").eq("id", itineraryId).maybeSingle();
      if (!row) return json({ error: "itinerary_not_found" }, 404);
      const it = row as TripItineraryRow;
      const m = await requirePermission(db, tok, it.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, it.group_id, "trip_itineraries"))) return featureGate("trip_itineraries");
      const patch: Record<string, unknown> = {};
      if (body.title !== undefined) {
        const title = typeof body.title === "string" ? body.title.trim() : "";
        if (!title || title.length > 200) return json({ error: "invalid_title", detail: "title is required, 1-200 characters" }, 400);
        patch.title = title;
      }
      if (body.destination !== undefined) {
        if (body.destination !== null && typeof body.destination !== "string") return json({ error: "invalid_destination", detail: "destination must be a string, at most 200 characters" }, 400);
        const d = typeof body.destination === "string" ? body.destination.trim() : "";
        if (d.length > 200) return json({ error: "invalid_destination", detail: "destination is at most 200 characters" }, 400);
        patch.destination = d === "" ? null : d;
      }
      if (body.starts_on !== undefined) {
        if (body.starts_on !== null) {
          const parsed = parseTripDate(body.starts_on);
          if (parsed === null) return json({ error: "invalid_trip_dates", detail: "starts_on must be a date, like 2027-06-05" }, 400);
          patch.starts_on = parsed;
        } else {
          patch.starts_on = null;
        }
      }
      if (body.ends_on !== undefined) {
        if (body.ends_on !== null) {
          const parsed = parseTripDate(body.ends_on);
          if (parsed === null) return json({ error: "invalid_trip_dates", detail: "ends_on must be a date, like 2027-06-08" }, 400);
          patch.ends_on = parsed;
        } else {
          patch.ends_on = null;
        }
      }
      if (body.note !== undefined) {
        if (body.note !== null && typeof body.note !== "string") return json({ error: "invalid_note", detail: "note must be a string, at most 500 characters" }, 400);
        const noteRaw = typeof body.note === "string" ? body.note.trim() : "";
        if (noteRaw.length > 500) return json({ error: "invalid_note", detail: "note is at most 500 characters" }, 400);
        patch.note = noteRaw === "" ? null : noteRaw;
      }
      if (Object.keys(patch).length === 0) return json({ error: "invalid_edit", detail: "edit at least one field: title, destination, starts_on, ends_on, or note" }, 400);
      const mergedStarts = ("starts_on" in patch ? (patch.starts_on as string | null) : it.starts_on);
      const mergedEnds = ("ends_on" in patch ? (patch.ends_on as string | null) : it.ends_on);
      if (mergedStarts !== null && mergedEnds !== null && mergedEnds < mergedStarts) return json({ error: "invalid_trip_dates", detail: "ends_on must be on or after starts_on" }, 400);
      if (it.archived_at !== null) return json({ error: "itinerary_archived", detail: "this itinerary is archived" }, 409);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${it.group_id}`, RATE_LIMITS.post, "posts", { groupId: it.group_id, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data, error } = await db.from("trip_itineraries").update(patch).eq("id", itineraryId).select().single();
      if (error || !data) return json({ error: "edit_itinerary_failed" }, 400);
      await db.from("audit_log").insert({ group_id: it.group_id, actor_id: tok.user_id, action: "itinerary_edited", target_id: itineraryId, details: { fields: Object.keys(patch) } });
      const names = await fetchNames(db, [tok.user_id, (data as TripItineraryRow).created_by]);
      return json({ itinerary: shapeItinerary(data as TripItineraryRow, names) });
    }
    if (body.action === "add-stop") {
      // Trip itineraries (V2): add a stop to an itinerary. Any
      // active writer member; gated on the `trip_itineraries` flag.
      // Title 1-200 chars, place at most 200 chars, note at most
      // 500 chars, strict 400s. date, when given, must be a valid
      // date-only YYYY-MM-DD (400 invalid_stop_date). A stop's date
      // is NOT range-checked against the trip's dates. An archived
      // itinerary refuses with 409 itinerary_archived. G14 post
      // bucket. Audited (stop_added). Max 200 live stops per
      // itinerary.
      const itineraryId = body.itinerary_id;
      if (typeof itineraryId !== "string" || !UUID_RE.test(itineraryId)) return json({ error: "invalid_itinerary_id" }, 400);
      const { data: itRow } = await db.from("trip_itineraries").select("*").eq("id", itineraryId).maybeSingle();
      if (!itRow) return json({ error: "itinerary_not_found" }, 404);
      const it = itRow as TripItineraryRow;
      const m = await requirePermission(db, tok, it.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, it.group_id, "trip_itineraries"))) return featureGate("trip_itineraries");
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (!title || title.length > 200) return json({ error: "invalid_title", detail: "title is required, 1-200 characters" }, 400);
      let stopDate: string | null = null;
      if (body.date !== undefined && body.date !== null) {
        const parsed = parseTripDate(body.date);
        if (parsed === null) return json({ error: "invalid_stop_date", detail: "date must be a date, like 2027-06-05" }, 400);
        stopDate = parsed;
      }
      let place: string | null = null;
      if (body.place !== undefined && body.place !== null) {
        if (typeof body.place !== "string") return json({ error: "invalid_place", detail: "place must be a string, at most 200 characters" }, 400);
        const p = body.place.trim();
        if (p.length > 200) return json({ error: "invalid_place", detail: "place is at most 200 characters" }, 400);
        place = p === "" ? null : p;
      }
      if (body.note !== undefined && body.note !== null && typeof body.note !== "string") return json({ error: "invalid_note", detail: "note must be a string, at most 500 characters" }, 400);
      const noteRaw = typeof body.note === "string" ? body.note.trim() : "";
      if (noteRaw.length > 500) return json({ error: "invalid_note", detail: "note is at most 500 characters" }, 400);
      const note = noteRaw === "" ? null : noteRaw;
      if (it.archived_at !== null) return json({ error: "itinerary_archived", detail: "this itinerary is archived" }, 409);
      const { data: existing } = await db.from("trip_stops").select("id").eq("itinerary_id", itineraryId).is("deleted_at", null);
      if (((existing ?? []) as { id: string }[]).length >= 200) return json({ error: "stop_limit_reached", detail: "an itinerary can have at most 200 live stops" }, 400);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${it.group_id}`, RATE_LIMITS.post, "posts", { groupId: it.group_id, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data, error } = await db.from("trip_stops").insert({ itinerary_id: itineraryId, created_by: tok.user_id, date: stopDate, title, place, note }).select().single();
      if (error || !data) return json({ error: "add_stop_failed" }, 400);
      await db.from("audit_log").insert({ group_id: it.group_id, actor_id: tok.user_id, action: "stop_added", target_id: data.id, details: { itinerary_id: itineraryId, title } });
      const names = await fetchNames(db, [tok.user_id]);
      return json({ stop: shapeTripStop(data as TripStopRow, names) }, 201);
    }
    if (body.action === "edit-stop") {
      // Trip itineraries (V2): edit a live stop — title, date,
      // place, and note are all replaceable; null clears the
      // nullable ones. Any active writer member; gated on the
      // `trip_itineraries` flag. An edit with no updatable field
      // present is 400 invalid_edit. A removed stop is 404
      // stop_not_found; an archived itinerary refuses with 409
      // itinerary_archived. G14 post bucket. Audited (stop_edited).
      const stopId = body.stop_id;
      if (typeof stopId !== "string" || !UUID_RE.test(stopId)) return json({ error: "invalid_stop_id" }, 400);
      const { data: stopRow } = await db.from("trip_stops").select("*").eq("id", stopId).is("deleted_at", null).maybeSingle();
      if (!stopRow) return json({ error: "stop_not_found" }, 404);
      const stop = stopRow as TripStopRow;
      const { data: itRow } = await db.from("trip_itineraries").select("group_id,archived_at").eq("id", stop.itinerary_id).maybeSingle();
      if (!itRow) return json({ error: "stop_not_found" }, 404);
      const groupId = (itRow as { group_id: string }).group_id;
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "trip_itineraries"))) return featureGate("trip_itineraries");
      const patch: Record<string, unknown> = {};
      if (body.title !== undefined) {
        const title = typeof body.title === "string" ? body.title.trim() : "";
        if (!title || title.length > 200) return json({ error: "invalid_title", detail: "title is required, 1-200 characters" }, 400);
        patch.title = title;
      }
      if (body.date !== undefined) {
        if (body.date !== null) {
          const parsed = parseTripDate(body.date);
          if (parsed === null) return json({ error: "invalid_stop_date", detail: "date must be a date, like 2027-06-05" }, 400);
          patch.date = parsed;
        } else {
          patch.date = null;
        }
      }
      if (body.place !== undefined) {
        if (body.place !== null && typeof body.place !== "string") return json({ error: "invalid_place", detail: "place must be a string, at most 200 characters" }, 400);
        const p = typeof body.place === "string" ? body.place.trim() : "";
        if (p.length > 200) return json({ error: "invalid_place", detail: "place is at most 200 characters" }, 400);
        patch.place = p === "" ? null : p;
      }
      if (body.note !== undefined) {
        if (body.note !== null && typeof body.note !== "string") return json({ error: "invalid_note", detail: "note must be a string, at most 500 characters" }, 400);
        const noteRaw = typeof body.note === "string" ? body.note.trim() : "";
        if (noteRaw.length > 500) return json({ error: "invalid_note", detail: "note is at most 500 characters" }, 400);
        patch.note = noteRaw === "" ? null : noteRaw;
      }
      if (Object.keys(patch).length === 0) return json({ error: "invalid_edit", detail: "edit at least one field: title, date, place, or note" }, 400);
      if ((itRow as { archived_at: string | null }).archived_at !== null) return json({ error: "itinerary_archived", detail: "this itinerary is archived" }, 409);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data, error } = await db.from("trip_stops").update(patch).eq("id", stopId).select().single();
      if (error || !data) return json({ error: "edit_stop_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "stop_edited", target_id: stopId, details: { itinerary_id: stop.itinerary_id, fields: Object.keys(patch) } });
      const names = await fetchNames(db, [tok.user_id, (data as TripStopRow).created_by]);
      return json({ stop: shapeTripStop(data as TripStopRow, names) });
    }
    if (body.action === "remove-stop") {
      // Trip itineraries (V2): soft-delete a stop (deleted_at).
      // Any active writer member; gated on the `trip_itineraries`
      // flag. A removed stop is 404 stop_not_found; an archived
      // itinerary refuses with 409 itinerary_archived. G14
      // management bucket. Audited (stop_removed).
      const stopId = body.stop_id;
      if (typeof stopId !== "string" || !UUID_RE.test(stopId)) return json({ error: "invalid_stop_id" }, 400);
      const { data: stopRow } = await db.from("trip_stops").select("*").eq("id", stopId).is("deleted_at", null).maybeSingle();
      if (!stopRow) return json({ error: "stop_not_found" }, 404);
      const stop = stopRow as TripStopRow;
      const { data: itRow } = await db.from("trip_itineraries").select("group_id,archived_at").eq("id", stop.itinerary_id).maybeSingle();
      if (!itRow) return json({ error: "stop_not_found" }, 404);
      const groupId = (itRow as { group_id: string }).group_id;
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "trip_itineraries"))) return featureGate("trip_itineraries");
      if ((itRow as { archived_at: string | null }).archived_at !== null) return json({ error: "itinerary_archived", detail: "this itinerary is archived" }, 409);
      const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (manageLimited) return manageLimited;
      await db.from("trip_stops").update({ deleted_at: new Date().toISOString() }).eq("id", stopId);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "stop_removed", target_id: stopId, details: { itinerary_id: stop.itinerary_id, title: stop.title } });
      return json({ removed: true, stop_id: stopId });
    }
    if (body.action === "archive-itinerary") {
      // Trip itineraries (V2): soft-delete an itinerary
      // (archived_at). Creator / Owner / Admin only; gated on the
      // `trip_itineraries` flag. Idempotent — archiving an
      // already-archived itinerary returns it. G14 management
      // bucket. Audited (itinerary_archived).
      const itineraryId = body.itinerary_id;
      if (typeof itineraryId !== "string" || !UUID_RE.test(itineraryId)) return json({ error: "invalid_itinerary_id" }, 400);
      const { data: row } = await db.from("trip_itineraries").select("*").eq("id", itineraryId).maybeSingle();
      if (!row) return json({ error: "itinerary_not_found" }, 404);
      const it = row as TripItineraryRow;
      const m = await requirePermission(db, tok, it.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, it.group_id, "trip_itineraries"))) return featureGate("trip_itineraries");
      const member = m as MemberRow;
      const isCreator = it.created_by === tok.user_id;
      const isOwnerOrAdmin = member.role === "Owner" || member.role === "Admin";
      if (!isCreator && !isOwnerOrAdmin) return json({ error: "forbidden", detail: "only the itinerary creator, the group Owner, or an Admin can archive it" }, 403);
      if (it.archived_at !== null) {
        const names = await fetchNames(db, [it.created_by]);
        return json({ itinerary: shapeItinerary(it, names) });
      }
      const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${it.group_id}`, RATE_LIMITS.manage, "group changes", { groupId: it.group_id, actorId: tok.user_id });
      if (manageLimited) return manageLimited;
      const { data, error } = await db.from("trip_itineraries").update({ archived_at: new Date().toISOString() }).eq("id", itineraryId).select().single();
      if (error || !data) return json({ error: "archive_itinerary_failed" }, 400);
      await db.from("audit_log").insert({ group_id: it.group_id, actor_id: tok.user_id, action: "itinerary_archived", target_id: itineraryId, details: { title: it.title } });
      const names = await fetchNames(db, [it.created_by]);
      return json({ itinerary: shapeItinerary(data as TripItineraryRow, names) });
    }
    if (body.action === "create-reminder") {
      // Reminders (display) (V2): create a dated (or undated) nudge
      // a group keeps together — birthdays, bookings, deadlines.
      // Any active writer member; gated on the `reminders` flag.
      // Title 1-200 chars, note at most 500 chars, strict 400s.
      // due_date, when given, must be a valid date-only YYYY-MM-DD
      // (400 invalid_due_date); assignee_id, when given, must be an
      // active member of the group (400 invalid_assignee). G14 post
      // bucket. Audited (reminder_created). Max 200 live reminders
      // per group (400 reminder_limit_reached).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "reminders"))) return featureGate("reminders");
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (!title || title.length > 200) return json({ error: "invalid_title", detail: "title is required, 1-200 characters" }, 400);
      if (body.note !== undefined && body.note !== null && typeof body.note !== "string") return json({ error: "invalid_note", detail: "note must be a string, at most 500 characters" }, 400);
      const noteRaw = typeof body.note === "string" ? body.note.trim() : "";
      if (noteRaw.length > 500) return json({ error: "invalid_note", detail: "note is at most 500 characters" }, 400);
      const note = noteRaw === "" ? null : noteRaw;
      let dueDate: string | null = null;
      if (body.due_date !== undefined && body.due_date !== null) {
        const parsed = parseTripDate(body.due_date);
        if (parsed === null) return json({ error: "invalid_due_date", detail: "due_date must be a date, like 2027-05-20" }, 400);
        dueDate = parsed;
      }
      let assigneeId: string | null = null;
      if (body.assignee_id !== undefined && body.assignee_id !== null) {
        if (typeof body.assignee_id !== "string" || !UUID_RE.test(body.assignee_id) || !(await isActiveMember(db, groupId, body.assignee_id))) return json({ error: "invalid_assignee", detail: "assignee_id must be an active member of the group" }, 400);
        assigneeId = body.assignee_id as string;
      }
      const { data: existing } = await db.from("reminders").select("id").eq("group_id", groupId).is("deleted_at", null);
      if (((existing ?? []) as { id: string }[]).length >= 200) return json({ error: "reminder_limit_reached", detail: "a group can have at most 200 live reminders" }, 400);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data, error } = await db.from("reminders").insert({ group_id: groupId, created_by: tok.user_id, title, note, due_date: dueDate, assignee_id: assigneeId }).select().single();
      if (error || !data) return json({ error: "create_reminder_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "reminder_created", target_id: data.id, details: { title } });
      const names = await fetchNames(db, [tok.user_id, assigneeId ?? ""]);
      return json({ reminder: shapeReminder(data as ReminderRow, names) }, 201);
    }
    if (body.action === "list-reminders") {
      // Reminders (display) (V2), read-only: the group's live
      // reminders — open first by due_date asc (no date last), then
      // done by done_at desc — each with assignee_id +
      // assignee_name, due_date, done + done_by_name. The response
      // also carries the group's active members (id + display name)
      // so the PWA and a Muse can offer an assignee picker without
      // another call. Any active member (including Observer). NOT
      // gated — a group must always see what it started. Not
      // rate-limited: reads are not limited (G14).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "read");
      if (m instanceof Response) return m;
      const { data: rows } = await db.from("reminders").select("*").eq("group_id", groupId).is("deleted_at", null).order("created_at", { ascending: true });
      const live = (rows ?? []) as ReminderRow[];
      const { data: members } = await db.from("group_members").select("user_id").eq("group_id", groupId).eq("status", "active");
      const memberIds = ((members ?? []) as { user_id: string }[]).map((r) => r.user_id);
      const nameIds = [
        ...live.map((r) => r.created_by),
        ...live.map((r) => r.assignee_id).filter((x): x is string => x !== null),
        ...live.map((r) => r.done_by).filter((x): x is string => x !== null),
        ...memberIds,
      ];
      const names = await fetchNames(db, nameIds);
      const out = sortReminders(live).map((r) => shapeReminder(r, names));
      const membersOut = memberIds.map((id) => ({ id, display_name: names.get(id) || id }));
      return json({ reminders: out, members: membersOut });
    }
    if (body.action === "edit-reminder") {
      // Reminders (display) (V2): edit a live reminder — title,
      // note, due_date, and assignee_id are all replaceable; null
      // clears the nullable ones. Any active writer member; gated
      // on the `reminders` flag. An edit with no updatable field
      // present is 400 invalid_edit. A removed reminder is 404
      // reminder_not_found. G14 post bucket. Audited
      // (reminder_edited).
      const reminderId = body.reminder_id;
      if (typeof reminderId !== "string" || !UUID_RE.test(reminderId)) return json({ error: "invalid_reminder_id" }, 400);
      const { data: row } = await db.from("reminders").select("*").eq("id", reminderId).is("deleted_at", null).maybeSingle();
      if (!row) return json({ error: "reminder_not_found" }, 404);
      const rem = row as ReminderRow;
      const m = await requirePermission(db, tok, rem.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, rem.group_id, "reminders"))) return featureGate("reminders");
      const patch: Record<string, unknown> = {};
      if (body.title !== undefined) {
        const title = typeof body.title === "string" ? body.title.trim() : "";
        if (!title || title.length > 200) return json({ error: "invalid_title", detail: "title is required, 1-200 characters" }, 400);
        patch.title = title;
      }
      if (body.note !== undefined) {
        if (body.note !== null && typeof body.note !== "string") return json({ error: "invalid_note", detail: "note must be a string, at most 500 characters" }, 400);
        const noteRaw = typeof body.note === "string" ? body.note.trim() : "";
        if (noteRaw.length > 500) return json({ error: "invalid_note", detail: "note is at most 500 characters" }, 400);
        patch.note = noteRaw === "" ? null : noteRaw;
      }
      if (body.due_date !== undefined) {
        if (body.due_date !== null) {
          const parsed = parseTripDate(body.due_date);
          if (parsed === null) return json({ error: "invalid_due_date", detail: "due_date must be a date, like 2027-05-20" }, 400);
          patch.due_date = parsed;
        } else {
          patch.due_date = null;
        }
      }
      if (body.assignee_id !== undefined) {
        if (body.assignee_id !== null) {
          if (typeof body.assignee_id !== "string" || !UUID_RE.test(body.assignee_id) || !(await isActiveMember(db, rem.group_id, body.assignee_id))) return json({ error: "invalid_assignee", detail: "assignee_id must be an active member of the group" }, 400);
          patch.assignee_id = body.assignee_id as string;
        } else {
          patch.assignee_id = null;
        }
      }
      if (Object.keys(patch).length === 0) return json({ error: "invalid_edit", detail: "edit at least one field: title, note, due_date, or assignee_id" }, 400);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${rem.group_id}`, RATE_LIMITS.post, "posts", { groupId: rem.group_id, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data, error } = await db.from("reminders").update(patch).eq("id", reminderId).select().single();
      if (error || !data) return json({ error: "edit_reminder_failed" }, 400);
      await db.from("audit_log").insert({ group_id: rem.group_id, actor_id: tok.user_id, action: "reminder_edited", target_id: reminderId, details: { fields: Object.keys(patch) } });
      const names = await fetchNames(db, [tok.user_id, (data as ReminderRow).created_by, (data as ReminderRow).assignee_id ?? "", (data as ReminderRow).done_by ?? ""]);
      return json({ reminder: shapeReminder(data as ReminderRow, names) });
    }
    if (body.action === "set-reminder-done") {
      // Reminders (display) (V2): mark a reminder done (true) or
      // clear it (false). Any active writer member; gated on the
      // `reminders` flag. A removed reminder is 404
      // reminder_not_found. G14 post bucket. Audited (reminder_done
      // / reminder_undone).
      const reminderId = body.reminder_id;
      if (typeof reminderId !== "string" || !UUID_RE.test(reminderId)) return json({ error: "invalid_reminder_id" }, 400);
      const { data: row } = await db.from("reminders").select("*").eq("id", reminderId).is("deleted_at", null).maybeSingle();
      if (!row) return json({ error: "reminder_not_found" }, 404);
      const rem = row as ReminderRow;
      const m = await requirePermission(db, tok, rem.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, rem.group_id, "reminders"))) return featureGate("reminders");
      if (typeof body.done !== "boolean") return json({ error: "invalid_done", detail: "done must be true or false" }, 400);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${rem.group_id}`, RATE_LIMITS.post, "posts", { groupId: rem.group_id, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const patch = body.done ? { done_at: new Date().toISOString(), done_by: tok.user_id } : { done_at: null, done_by: null };
      const { data, error } = await db.from("reminders").update(patch).eq("id", reminderId).select().single();
      if (error || !data) return json({ error: "set_reminder_done_failed" }, 400);
      await db.from("audit_log").insert({ group_id: rem.group_id, actor_id: tok.user_id, action: body.done ? "reminder_done" : "reminder_undone", target_id: reminderId, details: {} });
      const names = await fetchNames(db, [tok.user_id, (data as ReminderRow).created_by, (data as ReminderRow).assignee_id ?? "", (data as ReminderRow).done_by ?? ""]);
      return json({ reminder: shapeReminder(data as ReminderRow, names) });
    }
    if (body.action === "remove-reminder") {
      // Reminders (display) (V2): soft-delete a reminder
      // (deleted_at). Any active writer member; gated on the
      // `reminders` flag. A removed reminder is 404
      // reminder_not_found. G14 management bucket. Audited
      // (reminder_removed).
      const reminderId = body.reminder_id;
      if (typeof reminderId !== "string" || !UUID_RE.test(reminderId)) return json({ error: "invalid_reminder_id" }, 400);
      const { data: row } = await db.from("reminders").select("*").eq("id", reminderId).is("deleted_at", null).maybeSingle();
      if (!row) return json({ error: "reminder_not_found" }, 404);
      const rem = row as ReminderRow;
      const m = await requirePermission(db, tok, rem.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, rem.group_id, "reminders"))) return featureGate("reminders");
      const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${rem.group_id}`, RATE_LIMITS.manage, "group changes", { groupId: rem.group_id, actorId: tok.user_id });
      if (manageLimited) return manageLimited;
      await db.from("reminders").update({ deleted_at: new Date().toISOString() }).eq("id", reminderId);
      await db.from("audit_log").insert({ group_id: rem.group_id, actor_id: tok.user_id, action: "reminder_removed", target_id: reminderId, details: { title: rem.title } });
      return json({ removed: true, reminder_id: reminderId });
    }
    if (body.action === "create-album") {
      // Memories/albums (V2): create a shared photo album for a
      // group/event. Any writer; gated on the `memories` flag.
      // Management bucket (G14). Audited (album_created). Max 20
      // live albums per group (400 album_limit_reached).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "memories"))) return featureGate("memories");
      if (typeof body.title !== "string" || body.title.trim().length === 0 || body.title.trim().length > 200) return json({ error: "invalid_title", detail: "title must be 1-200 characters" }, 400);
      const title = body.title.trim();
      let note: string | null = null;
      if (body.note !== undefined) {
        if (body.note !== null && typeof body.note !== "string") return json({ error: "invalid_note", detail: "note must be a string, at most 500 characters" }, 400);
        const noteRaw = typeof body.note === "string" ? body.note.trim() : "";
        if (noteRaw.length > 500) return json({ error: "invalid_note", detail: "note is at most 500 characters" }, 400);
        note = noteRaw === "" ? null : noteRaw;
      }
      let eventDate: string | null = null;
      if (body.event_date !== undefined && body.event_date !== null) {
        const parsed = parseTripDate(body.event_date);
        if (parsed === null) return json({ error: "invalid_event_date", detail: "event_date must be a date, like 2026-11-01" }, 400);
        eventDate = parsed;
      }
      const { data: existing } = await db.from("memory_albums").select("id").eq("group_id", groupId).is("archived_at", null);
      if (((existing ?? []) as { id: string }[]).length >= 20) return json({ error: "album_limit_reached", detail: "a group can have at most 20 live albums" }, 400);
      const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (manageLimited) return manageLimited;
      const { data, error } = await db.from("memory_albums").insert({ group_id: groupId, created_by: tok.user_id, title, note, event_date: eventDate }).select().single();
      if (error || !data) return json({ error: "create_album_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "album_created", target_id: (data as MemoryAlbumRow).id, details: { title } });
      const names = await fetchNames(db, [tok.user_id]);
      return json({ album: shapeMemoryAlbum(data as MemoryAlbumRow, names) }, 201);
    }
    if (body.action === "list-albums") {
      // Memories/albums (V2), read-only: the group's live albums
      // newest first, each with its photos embedded (photos by
      // taken_on asc, no date last, then created_at asc). A private
      // photo is shown only to its uploader + Owner/Admin — anyone
      // else never sees it in the list. Any active member (including
      // Observer). NOT gated — a group must always see what it
      // started. Not rate-limited: reads are not limited (G14).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "read");
      if (m instanceof Response) return m;
      const member = m as MemberRow;
      const { data: albums } = await db.from("memory_albums").select("*").eq("group_id", groupId).is("archived_at", null).order("created_at", { ascending: false });
      const live = (albums ?? []) as MemoryAlbumRow[];
      let photos: MemoryPhotoRow[] = [];
      if (live.length > 0) {
        const { data } = await db.from("memory_photos").select("*").in("album_id", live.map((a) => a.id)).is("deleted_at", null);
        photos = (data ?? []) as MemoryPhotoRow[];
      }
      const visible = photos.filter((p) => isPhotoVisibleTo(p, tok.user_id, member.role));
      const byAlbum = new Map<string, MemoryPhotoRow[]>();
      for (const p of visible) {
        const list = byAlbum.get(p.album_id) ?? [];
        list.push(p);
        byAlbum.set(p.album_id, list);
      }
      const ids = new Set<string>();
      for (const a of live) ids.add(a.created_by);
      for (const p of visible) ids.add(p.created_by);
      const names = await fetchNames(db, [...ids]);
      return json({ albums: live.map((a) => shapeMemoryAlbum(a, names, byAlbum.get(a.id) ?? [])) });
    }
    if (body.action === "edit-album") {
      // Memories/albums (V2): edit a live album — title, note,
      // event_date all replaceable, null clears the nullable ones.
      // An edit with no field is 400 invalid_edit. Validation runs
      // before the archived check, so a bad field on an archived
      // album is still 400. Gated on the `memories` flag. Post
      // bucket (G14). Audited (album_edited).
      const albumId = body.album_id;
      if (typeof albumId !== "string" || !UUID_RE.test(albumId)) return json({ error: "invalid_album_id" }, 400);
      const { data: row } = await db.from("memory_albums").select("*").eq("id", albumId).maybeSingle();
      if (!row) return json({ error: "album_not_found" }, 404);
      const album = row as MemoryAlbumRow;
      const m = await requirePermission(db, tok, album.group_id, "board", "write");
      if (m instanceof Response) return m;
      const member = m as MemberRow;
      if (!(await featureEnabled(db, album.group_id, "memories"))) return featureGate("memories");
      const patch: Record<string, string | null> = {};
      if (body.title !== undefined) {
        if (typeof body.title !== "string" || body.title.trim().length === 0 || body.title.trim().length > 200) return json({ error: "invalid_title", detail: "title must be 1-200 characters" }, 400);
        patch.title = body.title.trim();
      }
      if (body.note !== undefined) {
        if (body.note !== null && typeof body.note !== "string") return json({ error: "invalid_note", detail: "note must be a string, at most 500 characters" }, 400);
        const noteRaw = typeof body.note === "string" ? body.note.trim() : "";
        if (noteRaw.length > 500) return json({ error: "invalid_note", detail: "note is at most 500 characters" }, 400);
        patch.note = noteRaw === "" ? null : noteRaw;
      }
      if (body.event_date !== undefined) {
        if (body.event_date !== null) {
          const parsed = parseTripDate(body.event_date);
          if (parsed === null) return json({ error: "invalid_event_date", detail: "event_date must be a date, like 2026-11-01" }, 400);
          patch.event_date = parsed;
        } else {
          patch.event_date = null;
        }
      }
      if (Object.keys(patch).length === 0) return json({ error: "invalid_edit", detail: "edit at least one field: title, note, or event_date" }, 400);
      if (album.archived_at !== null) return json({ error: "album_archived", detail: "this album is archived" }, 409);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${album.group_id}`, RATE_LIMITS.post, "posts", { groupId: album.group_id, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data, error } = await db.from("memory_albums").update(patch).eq("id", albumId).select().single();
      if (error || !data) return json({ error: "edit_album_failed" }, 400);
      await db.from("audit_log").insert({ group_id: album.group_id, actor_id: tok.user_id, action: "album_edited", target_id: albumId, details: { fields: Object.keys(patch) } });
      const { data: photos } = await db.from("memory_photos").select("*").eq("album_id", albumId).is("deleted_at", null);
      const visible = ((photos ?? []) as MemoryPhotoRow[]).filter((p) => isPhotoVisibleTo(p, tok.user_id, member.role));
      const ids = new Set<string>([(data as MemoryAlbumRow).created_by]);
      for (const p of visible) ids.add(p.created_by);
      const names = await fetchNames(db, [...ids]);
      return json({ album: shapeMemoryAlbum(data as MemoryAlbumRow, names, visible) });
    }
    if (body.action === "add-photo") {
      // Memories/albums (V2): add a photo URL reference to an
      // album. Any writer; gated on the `memories` flag. Post
      // bucket (G14). Audited (photo_added). Max 200 live photos
      // per album (400 photo_limit_reached). The URL must parse as
      // an http(s) URL, at most 2000 chars.
      const albumId = body.album_id;
      if (typeof albumId !== "string" || !UUID_RE.test(albumId)) return json({ error: "invalid_album_id" }, 400);
      const { data: row } = await db.from("memory_albums").select("*").eq("id", albumId).maybeSingle();
      if (!row) return json({ error: "album_not_found" }, 404);
      const album = row as MemoryAlbumRow;
      const m = await requirePermission(db, tok, album.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, album.group_id, "memories"))) return featureGate("memories");
      if (typeof body.title !== "string" || body.title.trim().length === 0 || body.title.trim().length > 200) return json({ error: "invalid_title", detail: "title must be 1-200 characters" }, 400);
      const title = body.title.trim();
      if (!isValidPhotoUrl(body.photo_url)) return json({ error: "invalid_photo_url", detail: "photo_url must be an http(s) URL, at most 2000 characters" }, 400);
      let caption: string | null = null;
      if (body.caption !== undefined) {
        if (body.caption !== null && typeof body.caption !== "string") return json({ error: "invalid_caption", detail: "caption must be a string, at most 500 characters" }, 400);
        const captionRaw = typeof body.caption === "string" ? body.caption.trim() : "";
        if (captionRaw.length > 500) return json({ error: "invalid_caption", detail: "caption is at most 500 characters" }, 400);
        caption = captionRaw === "" ? null : captionRaw;
      }
      let takenOn: string | null = null;
      if (body.taken_on !== undefined && body.taken_on !== null) {
        const parsed = parseTripDate(body.taken_on);
        if (parsed === null) return json({ error: "invalid_taken_on", detail: "taken_on must be a date, like 2026-11-01" }, 400);
        takenOn = parsed;
      }
      let visibility = "group";
      if (body.visibility !== undefined) {
        if (body.visibility !== "group" && body.visibility !== "private") return json({ error: "invalid_visibility", detail: "visibility must be 'group' or 'private'" }, 400);
        visibility = body.visibility;
      }
      let allowDownload = true;
      if (body.allow_download !== undefined) {
        if (typeof body.allow_download !== "boolean") return json({ error: "invalid_allow_download", detail: "allow_download must be a boolean" }, 400);
        allowDownload = body.allow_download;
      }
      if (album.archived_at !== null) return json({ error: "album_archived", detail: "this album is archived" }, 409);
      const { data: existing } = await db.from("memory_photos").select("id").eq("album_id", albumId).is("deleted_at", null);
      if (((existing ?? []) as { id: string }[]).length >= 200) return json({ error: "photo_limit_reached", detail: "an album can have at most 200 live photos" }, 400);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${album.group_id}`, RATE_LIMITS.post, "posts", { groupId: album.group_id, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data, error } = await db.from("memory_photos").insert({ album_id: albumId, created_by: tok.user_id, title, caption, photo_url: body.photo_url, taken_on: takenOn, visibility, allow_download: allowDownload }).select().single();
      if (error || !data) return json({ error: "add_photo_failed" }, 400);
      await db.from("audit_log").insert({ group_id: album.group_id, actor_id: tok.user_id, action: "photo_added", target_id: (data as MemoryPhotoRow).id, details: { title, album_id: albumId } });
      const names = await fetchNames(db, [tok.user_id]);
      return json({ photo: shapeMemoryPhoto(data as MemoryPhotoRow, names) }, 201);
    }
    if (body.action === "edit-photo") {
      // Memories/albums (V2): edit a live photo — title, caption,
      // photo_url, taken_on, visibility, allow_download all
      // replaceable, null clears the nullable ones (photo_url is
      // required, so null is 400 invalid_photo_url). An edit with
      // no field is 400 invalid_edit. A private photo edited by
      // anyone but its uploader / Owner / Admin is 404
      // photo_not_found (existence does not leak). Validation runs
      // before the archived check. Gated on the `memories` flag.
      // Post bucket (G14). Audited (photo_edited).
      const photoId = body.photo_id;
      if (typeof photoId !== "string" || !UUID_RE.test(photoId)) return json({ error: "invalid_photo_id" }, 400);
      const { data: row } = await db.from("memory_photos").select("*").eq("id", photoId).is("deleted_at", null).maybeSingle();
      if (!row) return json({ error: "photo_not_found" }, 404);
      const photo = row as MemoryPhotoRow;
      const { data: albumRow } = await db.from("memory_albums").select("*").eq("id", photo.album_id).maybeSingle();
      if (!albumRow) return json({ error: "album_not_found" }, 404);
      const album = albumRow as MemoryAlbumRow;
      const m = await requirePermission(db, tok, album.group_id, "board", "write");
      if (m instanceof Response) return m;
      const member = m as MemberRow;
      if (!(await featureEnabled(db, album.group_id, "memories"))) return featureGate("memories");
      if (!isPhotoVisibleTo(photo, tok.user_id, member.role)) return json({ error: "photo_not_found" }, 404);
      const patch: Record<string, string | boolean | null> = {};
      if (body.title !== undefined) {
        if (typeof body.title !== "string" || body.title.trim().length === 0 || body.title.trim().length > 200) return json({ error: "invalid_title", detail: "title must be 1-200 characters" }, 400);
        patch.title = body.title.trim();
      }
      if (body.caption !== undefined) {
        if (body.caption !== null && typeof body.caption !== "string") return json({ error: "invalid_caption", detail: "caption must be a string, at most 500 characters" }, 400);
        const captionRaw = typeof body.caption === "string" ? body.caption.trim() : "";
        if (captionRaw.length > 500) return json({ error: "invalid_caption", detail: "caption is at most 500 characters" }, 400);
        patch.caption = captionRaw === "" ? null : captionRaw;
      }
      if (body.photo_url !== undefined) {
        if (!isValidPhotoUrl(body.photo_url)) return json({ error: "invalid_photo_url", detail: "photo_url must be an http(s) URL, at most 2000 characters" }, 400);
        patch.photo_url = body.photo_url;
      }
      if (body.taken_on !== undefined) {
        if (body.taken_on !== null) {
          const parsed = parseTripDate(body.taken_on);
          if (parsed === null) return json({ error: "invalid_taken_on", detail: "taken_on must be a date, like 2026-11-01" }, 400);
          patch.taken_on = parsed;
        } else {
          patch.taken_on = null;
        }
      }
      if (body.visibility !== undefined) {
        if (body.visibility !== "group" && body.visibility !== "private") return json({ error: "invalid_visibility", detail: "visibility must be 'group' or 'private'" }, 400);
        patch.visibility = body.visibility;
      }
      if (body.allow_download !== undefined) {
        if (typeof body.allow_download !== "boolean") return json({ error: "invalid_allow_download", detail: "allow_download must be a boolean" }, 400);
        patch.allow_download = body.allow_download;
      }
      if (Object.keys(patch).length === 0) return json({ error: "invalid_edit", detail: "edit at least one field: title, caption, photo_url, taken_on, visibility, or allow_download" }, 400);
      if (album.archived_at !== null) return json({ error: "album_archived", detail: "this album is archived" }, 409);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${album.group_id}`, RATE_LIMITS.post, "posts", { groupId: album.group_id, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data, error } = await db.from("memory_photos").update(patch).eq("id", photoId).select().single();
      if (error || !data) return json({ error: "edit_photo_failed" }, 400);
      await db.from("audit_log").insert({ group_id: album.group_id, actor_id: tok.user_id, action: "photo_edited", target_id: photoId, details: { fields: Object.keys(patch) } });
      const names = await fetchNames(db, [(data as MemoryPhotoRow).created_by]);
      return json({ photo: shapeMemoryPhoto(data as MemoryPhotoRow, names) });
    }
    if (body.action === "remove-photo") {
      // Memories/albums (V2): soft-delete a photo (deleted_at).
      // Any writer may remove any visible photo; a private photo
      // removed by anyone but its uploader / Owner / Admin is 404
      // photo_not_found (existence does not leak). An archived
      // album's photos cannot be removed (409 album_archived).
      // Gated on the `memories` flag. Management bucket (G14).
      // Audited (photo_removed).
      const photoId = body.photo_id;
      if (typeof photoId !== "string" || !UUID_RE.test(photoId)) return json({ error: "invalid_photo_id" }, 400);
      const { data: row } = await db.from("memory_photos").select("*").eq("id", photoId).is("deleted_at", null).maybeSingle();
      if (!row) return json({ error: "photo_not_found" }, 404);
      const photo = row as MemoryPhotoRow;
      const { data: albumRow } = await db.from("memory_albums").select("*").eq("id", photo.album_id).maybeSingle();
      if (!albumRow) return json({ error: "album_not_found" }, 404);
      const album = albumRow as MemoryAlbumRow;
      const m = await requirePermission(db, tok, album.group_id, "board", "write");
      if (m instanceof Response) return m;
      const member = m as MemberRow;
      if (!(await featureEnabled(db, album.group_id, "memories"))) return featureGate("memories");
      if (!isPhotoVisibleTo(photo, tok.user_id, member.role)) return json({ error: "photo_not_found" }, 404);
      if (album.archived_at !== null) return json({ error: "album_archived", detail: "this album is archived" }, 409);
      const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${album.group_id}`, RATE_LIMITS.manage, "group changes", { groupId: album.group_id, actorId: tok.user_id });
      if (manageLimited) return manageLimited;
      await db.from("memory_photos").update({ deleted_at: new Date().toISOString() }).eq("id", photoId);
      await db.from("audit_log").insert({ group_id: album.group_id, actor_id: tok.user_id, action: "photo_removed", target_id: photoId, details: { title: photo.title } });
      return json({ removed: true, photo_id: photoId });
    }
    if (body.action === "archive-album") {
      // Memories/albums (V2): soft-delete an album (archived_at).
      // Creator / Owner / Admin only; gated on the `memories`
      // flag. Idempotent — archiving an already-archived album
      // returns it. G14 management bucket. Audited
      // (album_archived).
      const albumId = body.album_id;
      if (typeof albumId !== "string" || !UUID_RE.test(albumId)) return json({ error: "invalid_album_id" }, 400);
      const { data: row } = await db.from("memory_albums").select("*").eq("id", albumId).maybeSingle();
      if (!row) return json({ error: "album_not_found" }, 404);
      const album = row as MemoryAlbumRow;
      const m = await requirePermission(db, tok, album.group_id, "board", "write");
      if (m instanceof Response) return m;
      const member = m as MemberRow;
      if (!(await featureEnabled(db, album.group_id, "memories"))) return featureGate("memories");
      const isCreator = album.created_by === tok.user_id;
      const isOwnerOrAdmin = member.role === "Owner" || member.role === "Admin";
      if (!isCreator && !isOwnerOrAdmin) return json({ error: "forbidden", detail: "only the album creator, the group Owner, or an Admin can archive it" }, 403);
      const { data: photos } = await db.from("memory_photos").select("*").eq("album_id", albumId).is("deleted_at", null);
      const visible = ((photos ?? []) as MemoryPhotoRow[]).filter((p) => isPhotoVisibleTo(p, tok.user_id, member.role));
      const ids = new Set<string>([album.created_by]);
      for (const p of visible) ids.add(p.created_by);
      const names = await fetchNames(db, [...ids]);
      if (album.archived_at !== null) {
        return json({ album: shapeMemoryAlbum(album, names, visible) });
      }
      const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${album.group_id}`, RATE_LIMITS.manage, "group changes", { groupId: album.group_id, actorId: tok.user_id });
      if (manageLimited) return manageLimited;
      const { data, error } = await db.from("memory_albums").update({ archived_at: new Date().toISOString() }).eq("id", albumId).select().single();
      if (error || !data) return json({ error: "archive_album_failed" }, 400);
      await db.from("audit_log").insert({ group_id: album.group_id, actor_id: tok.user_id, action: "album_archived", target_id: albumId, details: { title: album.title } });
      return json({ album: shapeMemoryAlbum(data as MemoryAlbumRow, names, visible) });
    }
    if (body.action === "create-expense") {
      // Shared expenses (V2): record an expense a group tracks
      // together — who paid, how it splits, whether it is settled.
      // Any active writer member; gated on the `expenses` flag.
      // Title 1-200 chars, note at most 500, strict 400s. payer_id
      // must be an active member (400 invalid_payer); amount must be
      // a positive number with at most 2 decimals (400
      // invalid_amount — never silently rounded); currency is a
      // 3-letter ISO code, uppercased, default SGD (400
      // invalid_currency); the split is validated server-side in
      // integer cents (400 invalid_split / invalid_split_sum). An
      // optional `tax` object — {subtotal, service_charge_rate?,
      // gst_rate?} — makes the server compute the total from the
      // pre-tax subtotal instead (SGD only, 400
      // invalid_tax_currency; rates 0-100 with at most 2 decimals,
      // 400 invalid_tax_rate; subtotal positive with at most 2
      // decimals, 400 invalid_tax; an amount given with tax must
      // equal the computed total, 400 invalid_amount). G14 post
      // bucket. Audited (expense_created). Max 200 live expenses
      // per group (400 expense_limit_reached).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "expenses"))) return featureGate("expenses");
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (!title || title.length > 200) return json({ error: "invalid_title", detail: "title is required, 1-200 characters" }, 400);
      if (body.note !== undefined && body.note !== null && typeof body.note !== "string") return json({ error: "invalid_note", detail: "note must be a string, at most 500 characters" }, 400);
      const noteRaw = typeof body.note === "string" ? body.note.trim() : "";
      if (noteRaw.length > 500) return json({ error: "invalid_note", detail: "note is at most 500 characters" }, 400);
      const note = noteRaw === "" ? null : noteRaw;
      if (typeof body.payer_id !== "string" || !UUID_RE.test(body.payer_id) || !(await isActiveMember(db, groupId, body.payer_id))) return json({ error: "invalid_payer", detail: "payer_id must be an active member of the group" }, 400);
      const payerId = body.payer_id as string;
      let currency = "SGD";
      if (body.currency !== undefined && body.currency !== null) {
        if (typeof body.currency !== "string") return json({ error: "invalid_currency", detail: "currency must be a 3-letter code, like SGD" }, 400);
        const c = body.currency.trim().toUpperCase();
        if (!/^[A-Z]{3}$/.test(c)) return json({ error: "invalid_currency", detail: "currency must be a 3-letter code, like SGD" }, 400);
        currency = c;
      }
      // GST + service charge (v39): an optional `tax` object —
      // {subtotal, service_charge_rate?, gst_rate?} — makes the
      // server compute the total from the pre-tax subtotal (service
      // charge then GST, each rounded once half-up in integer cents)
      // instead of taking a client-supplied amount. Tax is SGD-only;
      // an amount given with tax must equal the computed total.
      let tax: TaxInput | null = null;
      let computed: { total_cents: number; service_charge_cents: number; gst_cents: number } | null = null;
      if (body.tax !== undefined && body.tax !== null) {
        if (currency !== "SGD") return json({ error: "invalid_tax_currency", detail: "tax is only available on SGD expenses" }, 400);
        const parsed = parseTax(body.tax, null);
        if (parsed.ok === false) return json({ error: parsed.error, detail: parsed.error === "invalid_tax_rate" ? "tax rates are decimals in 0-100 with at most 2 decimal places" : "tax needs a positive subtotal with at most 2 decimal places" }, 400);
        tax = parsed.tax;
        computed = computeTaxCents(tax);
      }
      let amount: number;
      if (tax && computed) {
        amount = computed.total_cents / 100;
        if (body.amount !== undefined && body.amount !== null) {
          const given = parseMoney(body.amount);
          if (given === null || toCents(given) !== computed.total_cents) return json({ error: "invalid_amount", detail: "when tax is given, amount must equal the computed total" }, 400);
        }
      } else {
        const parsed = parseMoney(body.amount);
        if (parsed === null) return json({ error: "invalid_amount", detail: "amount must be a positive number with at most 2 decimal places" }, 400);
        amount = parsed;
      }
      const splitRes = await validateSplit(db, groupId, body.split, toCents(amount));
      if ("error" in splitRes) return json({ error: splitRes.error, detail: splitRes.error === "invalid_split_sum" ? "the split must add up to the expense amount" : "split must be an equal, custom, or by-item split over active members of the group" }, 400);
      const { data: existing } = await db.from("expenses").select("id").eq("group_id", groupId).is("deleted_at", null);
      if (((existing ?? []) as { id: string }[]).length >= 200) return json({ error: "expense_limit_reached", detail: "a group can have at most 200 live expenses" }, 400);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data, error } = await db.from("expenses").insert({ group_id: groupId, created_by: tok.user_id, title, note, payer_id: payerId, amount, currency, split: splitRes.split, pre_tax_subtotal: tax ? tax.subtotal : null, service_charge_rate: tax ? tax.service_charge_rate : null, service_charge_amount: tax && computed ? computed.service_charge_cents / 100 : null, gst_rate: tax ? tax.gst_rate : null, gst_amount: tax && computed ? computed.gst_cents / 100 : null }).select().single();
      if (error || !data) return json({ error: "create_expense_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "expense_created", target_id: data.id, details: { title, amount, currency } });
      const names = await fetchNames(db, [tok.user_id, payerId, ...splitUserIds(splitRes.split)]);
      return json({ expense: shapeExpense(data as ExpenseRow, names) }, 201);
    }
    if (body.action === "list-expenses") {
      // Shared expenses (V2), read-only: the group's live expenses,
      // newest first, each with payer_name, the split as stored, and
      // the server-computed shares with display names — plus
      // per-currency balances over UNSETTLED expenses only (net =
      // paid minus owed; a settled expense no longer counts toward
      // who owes what), and the active-member list for the
      // payer/participant picker. Settle-up enhancement (v37): the
      // response also carries `settle_up` — one who-pays-whom plan
      // per currency (greedy largest-debtor-pays-largest-creditor in
      // integer cents), `multi_currency` + the sorted `currencies`
      // list, the `exchange_rate_logging` setting, the logged
      // `exchange_rates` (newest first, cap 50), and the converted
      // view (`converted_settle_up` / `conversion_missing`) when rate
      // logging is ON and expenses span currencies. Any active member
      // (including Observer). NOT gated — a group must always see
      // what it started. Not rate-limited: reads are not limited
      // (G14).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "read");
      if (m instanceof Response) return m;
      // convert_to (optional): the target currency for the converted
      // settle-up view. A malformed code is 400 here; a well-formed
      // code that is not one of the currencies with unsettled
      // expenses is 400 only when conversion actually runs (logging
      // ON, multi-currency) — otherwise the parameter is ignored.
      let convertTo: string | null = null;
      if (body.convert_to !== undefined && body.convert_to !== null) {
        if (typeof body.convert_to !== "string") return json({ error: "invalid_convert_to", detail: "convert_to must be a 3-letter currency code" }, 400);
        const c = body.convert_to.trim().toUpperCase();
        if (!/^[A-Z]{3}$/.test(c)) return json({ error: "invalid_convert_to", detail: "convert_to must be a 3-letter currency code" }, 400);
        convertTo = c;
      }
      const { data: rows } = await db.from("expenses").select("*").eq("group_id", groupId).is("deleted_at", null).order("created_at", { ascending: false });
      const live = (rows ?? []) as ExpenseRow[];
      const { data: members } = await db.from("group_members").select("user_id").eq("group_id", groupId).eq("status", "active");
      const memberIds = ((members ?? []) as { user_id: string }[]).map((r) => r.user_id);
      const nameIds = new Set<string>([...live.map((e) => e.created_by), ...live.map((e) => e.payer_id), ...live.map((e) => e.settled_by).filter((x): x is string => x !== null), ...memberIds]);
      const byCurrency = new Map<string, Map<string, number>>();
      for (const e of live) {
        const split = e.split as SplitDef;
        for (const uid of splitUserIds(split)) nameIds.add(uid);
        if (e.settled) continue;
        const totalCents = toCents(Number(e.amount));
        const cur = byCurrency.get(e.currency) ?? new Map<string, number>();
        byCurrency.set(e.currency, cur);
        cur.set(e.payer_id, (cur.get(e.payer_id) ?? 0) + totalCents);
        for (const s of computeSharesCents(split, totalCents)) {
          cur.set(s.user_id, (cur.get(s.user_id) ?? 0) - s.amount_cents);
        }
      }
      const { data: grp } = await db.from("groups").select("exchange_rate_logging").eq("id", groupId).maybeSingle();
      const rateLogging = (grp as { exchange_rate_logging?: boolean } | null)?.exchange_rate_logging === true;
      const { data: rateRows } = await db.from("exchange_rates").select("*").eq("group_id", groupId).order("rate_date", { ascending: false }).order("created_at", { ascending: false }).limit(50);
      const rates = (rateRows ?? []) as ExchangeRateRow[];
      for (const r of rates) nameIds.add(r.created_by);
      const names = await fetchNames(db, [...nameIds]);
      const shaped = live.map((e) => shapeExpense(e, names));
      const balances = [...byCurrency.entries()].map(([currency, map]) => ({
        currency,
        balances: [...map.entries()]
          .map(([user_id, netCents]) => ({ user_id, display_name: names.get(user_id) || user_id, net: netCents / 100 }))
          .sort((a, b) => a.display_name.localeCompare(b.display_name)),
      }));
      const membersOut = memberIds.map((id) => ({ id, display_name: names.get(id) || id }));
      // Settle-up: one who-pays-whom plan per currency — greedy
      // largest-debtor-pays-largest-creditor in integer cents, so the
      // payments clear every balance and never mix currencies.
      const currencies = [...byCurrency.keys()].sort();
      const wirePayments = (payments: SettleUpPayment[]) => payments.map((p) => ({
        from_user_id: p.from_user_id, from_name: names.get(p.from_user_id) || p.from_user_id,
        to_user_id: p.to_user_id, to_name: names.get(p.to_user_id) || p.to_user_id,
        amount_cents: p.amount_cents, amount: p.amount_cents / 100,
      }));
      const plans = [...byCurrency.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, map]) => ({
        currency,
        payments: wirePayments(computeSettleUpPayments(map)),
      }));
      const settleUp = { multi_currency: currencies.length > 1, currencies, plans };
      const ratesOut = rates.map((r) => ({ id: r.id, rate_date: r.rate_date, from_currency: r.from_currency, to_currency: r.to_currency, rate: formatRate(Number(r.rate)), created_by_name: names.get(r.created_by) || r.created_by }));
      // Converted settle-up view: only when rate logging is ON and
      // unsettled expenses span currencies. Each expense converts at
      // the rate logged for that expense's day (UTC date of
      // created_at). A missing (pair, day) means no guessing:
      // converted_settle_up is null and conversion_missing names it.
      type ConvertedPlan = { currency: string; payments: ReturnType<typeof wirePayments>; rates_used: { from_currency: string; to_currency: string; rate_date: string; rate: string; inverted: boolean }[] };
      let convertedSettleUp: ConvertedPlan | null = null;
      let conversionMissing: { from_currency: string; to_currency: string; rate_date: string }[] | null = null;
      if (rateLogging && currencies.length > 1) {
        if (convertTo !== null && !currencies.includes(convertTo)) return json({ error: "invalid_convert_to", detail: "convert_to must be one of the currencies with unsettled expenses" }, 400);
        // Default target: the currency with the most unsettled
        // expenses; ties broken alphabetically.
        let target = convertTo;
        if (target === null) {
          const counts = new Map<string, number>();
          for (const e of live) if (!e.settled) counts.set(e.currency, (counts.get(e.currency) ?? 0) + 1);
          target = [...counts.entries()].sort(([a, ca], [b, cb]) => cb - ca || (a < b ? -1 : 1))[0][0];
        }
        const missing = new Map<string, { from_currency: string; to_currency: string; rate_date: string }>();
        const used = new Map<string, { from_currency: string; to_currency: string; rate_date: string; rate: string; inverted: boolean }>();
        // Per-person nets in the target currency, accumulated in
        // BigInt scaled by 1e8 (exact — no float error), then rounded
        // once per person to integer cents (half-up).
        const acc = new Map<string, bigint>();
        const addScaled = (uid: string, cents: number, scaled: bigint) => acc.set(uid, (acc.get(uid) ?? 0n) + BigInt(cents) * scaled);
        let blocked = false;
        for (const e of live) {
          if (e.settled) continue;
          const totalCents = toCents(Number(e.amount));
          const split = e.split as SplitDef;
          if (e.currency === target) {
            addScaled(e.payer_id, totalCents, 100000000n);
            for (const s of computeSharesCents(split, totalCents)) addScaled(s.user_id, -s.amount_cents, 100000000n);
            continue;
          }
          const day = e.created_at.slice(0, 10);
          const found = rateFor(rates, e.currency, target, day);
          if (!found) {
            missing.set(`${e.currency}|${target}|${day}`, { from_currency: e.currency, to_currency: target, rate_date: day });
            blocked = true;
            continue;
          }
          const scaled = rateToScaled(found.rate);
          used.set(`${e.currency}|${target}|${day}`, { from_currency: e.currency, to_currency: target, rate_date: day, rate: formatRate(found.rate), inverted: found.inverted });
          addScaled(e.payer_id, totalCents, scaled);
          for (const s of computeSharesCents(split, totalCents)) addScaled(s.user_id, -s.amount_cents, scaled);
        }
        if (blocked) {
          conversionMissing = [...missing.values()].sort((a, b) => a.rate_date.localeCompare(b.rate_date) || a.from_currency.localeCompare(b.from_currency) || a.to_currency.localeCompare(b.to_currency));
        } else {
          const nets = new Map<string, number>();
          for (const [uid, v] of acc) {
            const sign = v < 0n ? -1n : 1n;
            const abs = v < 0n ? -v : v;
            nets.set(uid, Number(sign * ((abs + 50000000n) / 100000000n)));
          }
          // Rounding residue (at most a cent or two): fold it into
          // the largest absolute net so the converted nets still sum
          // exactly to zero before the greedy pass.
          const residue = [...nets.values()].reduce((a, b) => a + b, 0);
          if (residue !== 0) {
            let biggest: string | null = null;
            let biggestAbs = -1;
            for (const [uid, n] of nets) {
              if (Math.abs(n) > biggestAbs) { biggestAbs = Math.abs(n); biggest = uid; }
            }
            if (biggest !== null) {
              const cur = nets.get(biggest) ?? 0;
              nets.set(biggest, cur - residue);
            }
          }
          convertedSettleUp = {
            currency: target,
            payments: wirePayments(computeSettleUpPayments(nets)),
            rates_used: [...used.values()].sort((a, b) => a.rate_date.localeCompare(b.rate_date) || a.from_currency.localeCompare(b.from_currency)),
          };
        }
      }
      return json({ expenses: shaped, balances, members: membersOut, settle_up: settleUp, exchange_rate_logging: rateLogging, exchange_rates: ratesOut, converted_settle_up: convertedSettleUp, conversion_missing: conversionMissing });
    }
    if (body.action === "edit-expense") {
      // Shared expenses (V2): edit a live expense — title, note,
      // payer, amount, currency, split, and tax are all replaceable.
      // Any active writer member; gated on the `expenses` flag. A
      // removed expense is 404 expense_not_found; a settled expense
      // refuses with 409 expense_settled (un-settle it first, then
      // edit, then re-settle). The split is re-validated against the
      // (possibly new) amount. A `tax` object recomputes the amount
      // from a pre-tax subtotal (each field falls back to the stored
      // breakdown); `tax: null` clears the breakdown (amount
      // unchanged); editing the amount directly clears the breakdown
      // (the amount is the source of truth); tax is SGD-only, so
      // changing the currency away from SGD on a taxed expense is
      // 400 invalid_tax_currency unless the tax is cleared in the
      // same edit. G14 post bucket. Audited (expense_edited).
      const expenseId = body.expense_id;
      if (typeof expenseId !== "string" || !UUID_RE.test(expenseId)) return json({ error: "invalid_expense_id" }, 400);
      const { data: row } = await db.from("expenses").select("*").eq("id", expenseId).is("deleted_at", null).maybeSingle();
      if (!row) return json({ error: "expense_not_found" }, 404);
      const exp = row as ExpenseRow;
      const m = await requirePermission(db, tok, exp.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, exp.group_id, "expenses"))) return featureGate("expenses");
      const patch: Record<string, unknown> = {};
      if (body.title !== undefined) {
        const title = typeof body.title === "string" ? body.title.trim() : "";
        if (!title || title.length > 200) return json({ error: "invalid_title", detail: "title is required, 1-200 characters" }, 400);
        patch.title = title;
      }
      if (body.note !== undefined) {
        if (body.note !== null && typeof body.note !== "string") return json({ error: "invalid_note", detail: "note must be a string, at most 500 characters" }, 400);
        const noteRaw = typeof body.note === "string" ? body.note.trim() : "";
        if (noteRaw.length > 500) return json({ error: "invalid_note", detail: "note is at most 500 characters" }, 400);
        patch.note = noteRaw === "" ? null : noteRaw;
      }
      let amount = Number(exp.amount);
      if (body.amount !== undefined) {
        const parsed = parseMoney(body.amount);
        if (parsed === null) return json({ error: "invalid_amount", detail: "amount must be a positive number with at most 2 decimal places" }, 400);
        amount = parsed;
        patch.amount = parsed;
      }
      if (body.currency !== undefined) {
        if (typeof body.currency !== "string") return json({ error: "invalid_currency", detail: "currency must be a 3-letter code, like SGD" }, 400);
        const c = body.currency.trim().toUpperCase();
        if (!/^[A-Z]{3}$/.test(c)) return json({ error: "invalid_currency", detail: "currency must be a 3-letter code, like SGD" }, 400);
        patch.currency = c;
      }
      // GST + service charge (v39): a `tax` object recomputes the
      // amount from a pre-tax subtotal (partial tax falls back to
      // the stored subtotal/rates); `tax: null` clears the breakdown
      // (amount unchanged); editing the amount directly clears the
      // breakdown (the amount is the source of truth). Tax is
      // SGD-only: changing the currency away from SGD on a taxed
      // expense is 400 invalid_tax_currency unless the tax is cleared
      // in the same edit (by tax:null or by a direct amount edit).
      const newCurrency = (patch.currency as string | undefined) ?? exp.currency;
      const storedTax = taxWire(exp);
      const clearTaxPatch = () => {
        patch.pre_tax_subtotal = null;
        patch.service_charge_rate = null;
        patch.service_charge_amount = null;
        patch.gst_rate = null;
        patch.gst_amount = null;
      };
      if (body.tax !== undefined) {
        if (body.tax === null) {
          clearTaxPatch();
        } else {
          const parsed = parseTax(body.tax, storedTax ? { subtotal: storedTax.subtotal, service_charge_rate: storedTax.service_charge_rate, gst_rate: storedTax.gst_rate } : null);
          if (parsed.ok === false) return json({ error: parsed.error, detail: parsed.error === "invalid_tax_rate" ? "tax rates are decimals in 0-100 with at most 2 decimal places" : "tax needs a positive subtotal with at most 2 decimal places" }, 400);
          if (body.amount !== undefined) {
            // The amount is the source of truth: a direct amount
            // edit in the same call wins and clears the breakdown
            // instead of recomputing it.
            clearTaxPatch();
          } else {
            if (newCurrency !== "SGD") return json({ error: "invalid_tax_currency", detail: "tax is only available on SGD expenses" }, 400);
            const c = computeTaxCents(parsed.tax);
            amount = c.total_cents / 100;
            patch.amount = amount;
            patch.pre_tax_subtotal = parsed.tax.subtotal;
            patch.service_charge_rate = parsed.tax.service_charge_rate;
            patch.service_charge_amount = c.service_charge_cents / 100;
            patch.gst_rate = parsed.tax.gst_rate;
            patch.gst_amount = c.gst_cents / 100;
          }
        }
      } else if (body.amount !== undefined && storedTax) {
        // A direct amount edit clears the breakdown — so the
        // currency is free too, even when it changes in this edit.
        clearTaxPatch();
      } else if (storedTax && newCurrency !== "SGD") {
        return json({ error: "invalid_tax_currency", detail: "tax is only available on SGD expenses — clear the tax to change the currency" }, 400);
      }
      if (body.payer_id !== undefined) {
        if (typeof body.payer_id !== "string" || !UUID_RE.test(body.payer_id) || !(await isActiveMember(db, exp.group_id, body.payer_id))) return json({ error: "invalid_payer", detail: "payer_id must be an active member of the group" }, 400);
        patch.payer_id = body.payer_id;
      }
      if (body.split !== undefined) {
        const splitRes = await validateSplit(db, exp.group_id, body.split, toCents(amount));
        if ("error" in splitRes) return json({ error: splitRes.error, detail: splitRes.error === "invalid_split_sum" ? "the split must add up to the expense amount" : "split must be an equal, custom, or by-item split over active members of the group" }, 400);
        patch.split = splitRes.split;
      }
      if (exp.settled) return json({ error: "expense_settled", detail: "this expense is settled — un-settle it before editing" }, 409);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${exp.group_id}`, RATE_LIMITS.post, "posts", { groupId: exp.group_id, actorId: tok.user_id });
      if (postLimited) return postLimited;
      patch.updated_at = new Date().toISOString();
      const { data, error } = await db.from("expenses").update(patch).eq("id", expenseId).select().single();
      if (error || !data) return json({ error: "edit_expense_failed" }, 400);
      await db.from("audit_log").insert({ group_id: exp.group_id, actor_id: tok.user_id, action: "expense_edited", target_id: expenseId, details: { title: (data as ExpenseRow).title } });
      const names = await fetchNames(db, [tok.user_id, (data as ExpenseRow).created_by, (data as ExpenseRow).payer_id, (data as ExpenseRow).settled_by ?? "", ...splitUserIds((data as ExpenseRow).split as SplitDef)]);
      return json({ expense: shapeExpense(data as ExpenseRow, names) });
    }
    if (body.action === "set-expense-settled") {
      // Shared expenses (V2): mark an expense settled (true) or
      // re-open it (false). Any active writer member; gated on the
      // `expenses` flag. A removed expense is 404
      // expense_not_found. Settling is what takes an expense out of
      // the balances — the money itself moves outside the app. G14
      // post bucket. Audited (expense_settled / expense_unsettled).
      const expenseId = body.expense_id;
      if (typeof expenseId !== "string" || !UUID_RE.test(expenseId)) return json({ error: "invalid_expense_id" }, 400);
      const { data: row } = await db.from("expenses").select("*").eq("id", expenseId).is("deleted_at", null).maybeSingle();
      if (!row) return json({ error: "expense_not_found" }, 404);
      const exp = row as ExpenseRow;
      const m = await requirePermission(db, tok, exp.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, exp.group_id, "expenses"))) return featureGate("expenses");
      if (typeof body.settled !== "boolean") return json({ error: "invalid_settled", detail: "settled must be true or false" }, 400);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${exp.group_id}`, RATE_LIMITS.post, "posts", { groupId: exp.group_id, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const nowIso = new Date().toISOString();
      const patch = body.settled
        ? { settled: true, settled_at: nowIso, settled_by: tok.user_id, updated_at: nowIso }
        : { settled: false, settled_at: null, settled_by: null, updated_at: nowIso };
      const { data, error } = await db.from("expenses").update(patch).eq("id", expenseId).select().single();
      if (error || !data) return json({ error: "set_expense_settled_failed" }, 400);
      await db.from("audit_log").insert({ group_id: exp.group_id, actor_id: tok.user_id, action: body.settled ? "expense_settled" : "expense_unsettled", target_id: expenseId, details: { title: exp.title } });
      const names = await fetchNames(db, [tok.user_id, (data as ExpenseRow).created_by, (data as ExpenseRow).payer_id, (data as ExpenseRow).settled_by ?? "", ...splitUserIds((data as ExpenseRow).split as SplitDef)]);
      return json({ expense: shapeExpense(data as ExpenseRow, names) });
    }
    if (body.action === "remove-expense") {
      // Shared expenses (V2): soft-delete an expense (deleted_at).
      // Any active writer member; gated on the `expenses` flag. A
      // removed expense is 404 expense_not_found. Removing a settled
      // expense is allowed — the audit row keeps the record. G14
      // management bucket. Audited (expense_removed).
      const expenseId = body.expense_id;
      if (typeof expenseId !== "string" || !UUID_RE.test(expenseId)) return json({ error: "invalid_expense_id" }, 400);
      const { data: row } = await db.from("expenses").select("*").eq("id", expenseId).is("deleted_at", null).maybeSingle();
      if (!row) return json({ error: "expense_not_found" }, 404);
      const exp = row as ExpenseRow;
      const m = await requirePermission(db, tok, exp.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, exp.group_id, "expenses"))) return featureGate("expenses");
      const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${exp.group_id}`, RATE_LIMITS.manage, "group changes", { groupId: exp.group_id, actorId: tok.user_id });
      if (manageLimited) return manageLimited;
      await db.from("expenses").update({ deleted_at: new Date().toISOString() }).eq("id", expenseId);
      await db.from("audit_log").insert({ group_id: exp.group_id, actor_id: tok.user_id, action: "expense_removed", target_id: expenseId, details: { title: exp.title } });
      return json({ removed: true, expense_id: expenseId });
    }
    if (body.action === "set-exchange-rate-logging") {
      // Expenses settle-up (v37): turn logging the day's exchange
      // rate on or off for the group. Owner/Admin only (a
      // settings-level change, like set-flag). Gated on the
      // `expenses` flag. The setting lives on the groups row
      // (exchange_rate_logging, default false). G14 management
      // bucket. Audited (exchange_rate_logging_set).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "read");
      if (m instanceof Response) return m;
      const member = m as MemberRow;
      if (member.role !== "Owner" && member.role !== "Admin") return json({ error: "forbidden", detail: "only the group Owner or an Admin can turn exchange-rate logging on or off" }, 403);
      if (!(await featureEnabled(db, groupId, "expenses"))) return featureGate("expenses");
      if (typeof body.enabled !== "boolean") return json({ error: "invalid_enabled", detail: "enabled must be true or false" }, 400);
      const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (manageLimited) return manageLimited;
      const { error } = await db.from("groups").update({ exchange_rate_logging: body.enabled }).eq("id", groupId);
      if (error) return json({ error: "set_exchange_rate_logging_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "exchange_rate_logging_set", details: { enabled: body.enabled } });
      return json({ exchange_rate_logging: body.enabled });
    }
    if (body.action === "log-exchange-rate") {
      // Expenses settle-up (v37): log the day's exchange rate for one
      // currency pair — manual entry only, no live FX API in v1.
      // Upsert on (group, date, pair): logging the same day+pair
      // again replaces the rate. Any active writer member; gated on
      // the `expenses` flag; refused 403 rate_logging_disabled while
      // the setting is OFF. Validation is strict (400s, never
      // silently fixed): rate_date a valid YYYY-MM-DD, from/to
      // 3-letter ISO codes that differ, rate a positive decimal with
      // at most 8 decimal places (sent as a raw validated string).
      // G14 post bucket. Audited (exchange_rate_logged). Max 200
      // logged rates per group.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "expenses"))) return featureGate("expenses");
      const { data: grp } = await db.from("groups").select("exchange_rate_logging").eq("id", groupId).maybeSingle();
      if (!grp || (grp as { exchange_rate_logging?: boolean }).exchange_rate_logging !== true) return json({ error: "rate_logging_disabled", detail: "exchange-rate logging is off for this group — an Owner or Admin can turn it on" }, 403);
      if (typeof body.rate_date !== "string" || !isValidDate(body.rate_date)) return json({ error: "invalid_rate_date", detail: "rate_date must be a valid YYYY-MM-DD date" }, 400);
      if (typeof body.from_currency !== "string" || typeof body.to_currency !== "string") return json({ error: "invalid_currency", detail: "from_currency and to_currency must be 3-letter codes, like SGD" }, 400);
      const from = body.from_currency.trim().toUpperCase();
      const to = body.to_currency.trim().toUpperCase();
      if (!/^[A-Z]{3}$/.test(from) || !/^[A-Z]{3}$/.test(to)) return json({ error: "invalid_currency", detail: "from_currency and to_currency must be 3-letter codes, like SGD" }, 400);
      if (from === to) return json({ error: "invalid_currency_pair", detail: "from_currency and to_currency must be different currencies" }, 400);
      const rate = parseRate(body.rate);
      if (rate === null) return json({ error: "invalid_rate", detail: "rate must be a positive number with at most 8 decimal places" }, 400);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data: existing } = await db.from("exchange_rates").select("id").eq("group_id", groupId);
      if (((existing ?? []) as { id: string }[]).length >= 200) return json({ error: "exchange_rate_limit_reached", detail: "a group can have at most 200 logged rates" }, 400);
      const { data, error } = await db.from("exchange_rates").upsert({ group_id: groupId, rate_date: body.rate_date, from_currency: from, to_currency: to, rate, created_by: tok.user_id, updated_at: new Date().toISOString() }, { onConflict: "group_id,rate_date,from_currency,to_currency" }).select().single();
      if (error || !data) return json({ error: "log_exchange_rate_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "exchange_rate_logged", target_id: data.id, details: { rate_date: body.rate_date, from_currency: from, to_currency: to, rate } });
      const names = await fetchNames(db, [tok.user_id, (data as ExchangeRateRow).created_by]);
      const row = data as ExchangeRateRow;
      return json({ exchange_rate: { id: row.id, group_id: row.group_id, rate_date: row.rate_date, from_currency: row.from_currency, to_currency: row.to_currency, rate: formatRate(Number(row.rate)), created_by: row.created_by, created_by_name: names.get(row.created_by) || row.created_by, created_at: row.created_at } }, 201);
    }
    if (body.action === "snooze" || body.action === "unsnooze") {
      // Structured pings (V2): hold / lift a ping snooze. Personal
      // state, caller-only — the proxy only ever touches the caller's
      // own ping_snoozes rows. Management bucket (G14), like
      // set-auto-confirm-rules; the check runs after auth, permission,
      // and validation, so a 400/403 never consumes quota.
      const isSnooze = body.action === "snooze";
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      let untilIso: string | null = null;
      if (isSnooze) {
        const raw = body.snoozed_until;
        if (typeof raw !== "string" || isNaN(Date.parse(raw))) return json({ error: "invalid_snooze_until", detail: "snoozed_until must be an ISO time" }, 400);
        const until = new Date(raw);
        const now = new Date();
        if (until <= now) return json({ error: "invalid_snooze_until", detail: "snoozed_until must be in the future" }, 400);
        if (until.getTime() - now.getTime() > 7 * 24 * 60 * 60 * 1000) return json({ error: "invalid_snooze_until", detail: "a snooze lasts at most 7 days" }, 400);
        untilIso = until.toISOString();
      }
      let postId: string | null = null;
      if (body.post_id !== undefined && body.post_id !== null) {
        if (typeof body.post_id !== "string" || !UUID_RE.test(body.post_id)) return json({ error: "invalid_post_id" }, 400);
        postId = body.post_id;
      }
      // Permission before state (Polls close-poll lesson): membership
      // first. Any active member may snooze their own pings, including
      // an Observer (snooze is personal state, not a board write).
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      // Feature flags (V2): snoozes belong to structured pings.
      if (!(await featureEnabled(db, groupId, "structured_pings"))) return featureGate("structured_pings");
      if (postId) {
        const { data: post } = await db.from("posts").select("id,group_id,type").eq("id", postId).is("deleted_at", null).maybeSingle();
        if (!post) return json({ error: "not_found" }, 404);
        if (post.group_id !== groupId) return json({ error: "not_found", detail: "that post is not in this group" }, 404);
        if (post.type !== "proposal" && post.type !== "poll") return json({ error: "not_snoozable", detail: "only a proposal or a poll can be snoozed" }, 400);
      }
      const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (manageLimited) return manageLimited;
      if (isSnooze) {
        // Upsert by hand (select-then-write): the two partial unique
        // indexes (one per post, one per group) cannot be named as an
        // onConflict target.
        const existing = postId
          ? await db.from("ping_snoozes").select("id").eq("user_id", tok.user_id).eq("group_id", groupId).eq("post_id", postId).maybeSingle()
          : await db.from("ping_snoozes").select("id").eq("user_id", tok.user_id).eq("group_id", groupId).is("post_id", null).maybeSingle();
        const nowIso = new Date().toISOString();
        if (existing.data) {
          const { error } = await db.from("ping_snoozes").update({ snoozed_until: untilIso, updated_at: nowIso }).eq("id", (existing.data as { id: string }).id);
          if (error) return json({ error: "snooze_failed" }, 400);
        } else {
          const { error } = await db.from("ping_snoozes").insert({ user_id: tok.user_id, group_id: groupId, post_id: postId, snoozed_until: untilIso });
          if (error) return json({ error: "snooze_failed" }, 400);
        }
        return json({ snoozed: [{ post_id: postId, snoozed_until: untilIso }] });
      }
      // unsnooze: deleting nothing is a success (idempotent).
      let q = db.from("ping_snoozes").delete().eq("user_id", tok.user_id).eq("group_id", groupId);
      q = postId ? q.eq("post_id", postId) : q.is("post_id", null);
      const { data: deleted } = await q.select("post_id");
      return json({ unsnoozed: ((deleted ?? []) as { post_id: string | null }[]).map((d) => ({ post_id: d.post_id })) });
    }
    if (body.action === "conflict-check") {
      let groupId = body.group_id, startAt = body.start_at, endAt = body.end_at, postId: string | null = null;
      if (typeof body.post_id === "string" && UUID_RE.test(body.post_id)) {
        const { data: post } = await db.from("posts").select("id,group_id,data").eq("id", body.post_id).maybeSingle();
        if (!post) return json({ error: "not_found" }, 404);
        groupId = post.group_id; startAt = post.data?.starts_at; endAt = post.data?.ends_at; postId = post.id;
      }
      if (typeof groupId !== "string" || !UUID_RE.test(groupId) || typeof startAt !== "string" || typeof endAt !== "string") return json({ error: "invalid_window" }, 400);
      const m = await requirePermission(db, tok, groupId, "availability", "read");
      if (m instanceof Response) return m;
      const cc = await conflictStatus(db, groupId, startAt, endAt);
      return json({ post_id: postId, group_id: groupId, start_at: startAt, end_at: endAt, ...cc });
    }
    if (body.action === "aggregated-availability") {
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "availability", "read");
      if (m instanceof Response) return m;
      const slotMinutes = body.slot_minutes ?? 60;
      if (!Number.isInteger(slotMinutes) || slotMinutes < 5 || slotMinutes > 1440) return json({ error: "invalid_slot_minutes" }, 400);
      const start = new Date(body.start_at), end = new Date(body.end_at);
      if (!(start < end) || end.getTime() - start.getTime() > 31 * 24 * 60 * 60 * 1000) return json({ error: "invalid_window" }, 400);
      const ids = await sharers(db, groupId);
      const rows = await availabilityFor(db, groupId, ids) as AvailRow[];
      // Free/busy answers go stale (§11 V2): when the flag is on,
      // stale rows do not count toward any slot's free_count.
      const liveRows = (await featureEnabled(db, groupId, "free_busy_stale")) ? rows.filter((r) => isFreshAvail(r)) : rows;
      const slots: { start_at: string; end_at: string; free_count: number }[] = [];
      for (let t = start.getTime(); t < end.getTime(); t += slotMinutes * 60 * 1000) {
        const s = new Date(t).toISOString(), e = new Date(Math.min(t + slotMinutes * 60 * 1000, end.getTime())).toISOString();
        let freeCount = 0;
        for (const id of ids) {
          const mine = liveRows.filter((r) => r.user_id === id);
          // Latest deciding answer wins (see memberWindowState).
          if (memberWindowState(mine, s, e) === "free") freeCount += 1;
        }
        slots.push({ start_at: s, end_at: e, free_count: freeCount });
        if (slots.length >= 1000) break;
      }
      return json({ group_id: groupId, start_at: start.toISOString(), end_at: end.toISOString(), slot_minutes: slotMinutes, total_count: ids.length, slots });
    }
    if (body.action === "suggest-slots") {
      // Smart slot finder (V2), read-only: the top 3-5 slots in a
      // date range, ranked by how many people are free. Reuses the
      // aggregated-availability machinery (sharers, availabilityFor,
      // overlaps, covers) and the same privacy rule: counts only,
      // never user ids or names. Ranking: free_count desc, then
      // unknown_count asc, then start_at asc. Travel time and past
      // preferences are NOT ranking inputs in v1 — no data source
      // exists for either (see the header §18 note and the test
      // log). Permission (availability read) is checked before the
      // gate and before validation, so a non-member learns nothing;
      // the gate (smart_slots flag) is checked after permission and
      // before validation, so a gated call never consumes quota
      // (there is no quota for reads, but the order is the same as
      // search). Not rate-limited: reads are not limited (G14).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "availability", "read");
      if (m instanceof Response) return m;
      // Feature flags (V2): suggest-slots only while smart_slots is on.
      if (!(await featureEnabled(db, groupId, "smart_slots"))) return featureGate("smart_slots");
      // `from`/`to` must carry an explicit offset (Z or ±hh:mm); a
      // naive time is refused, never silently assumed to be UTC or
      // the server's zone. The offset of `from` is the day-window
      // zone: a candidate's local hour is its UTC hour plus that
      // offset, so the window means the same wall-clock hours the
      // caller asked in.
      const offsetRe = /([+-])(\d{2}):(\d{2})$/;
      const parseOffsetMinutes = (s: string): number | null => {
        if (typeof s !== "string") return null;
        if (s.endsWith("Z")) return 0;
        const mm = s.match(offsetRe);
        if (!mm) return null;
        const sign = mm[1] === "-" ? -1 : 1;
        return sign * (parseInt(mm[2], 10) * 60 + parseInt(mm[3], 10));
      };
      const fromRaw = body.from, toRaw = body.to;
      if (typeof fromRaw !== "string" || isNaN(Date.parse(fromRaw)) || parseOffsetMinutes(fromRaw) === null) {
        return json({ error: "invalid_from", detail: "from must be an ISO time with an explicit offset (Z or ±hh:mm)" }, 400);
      }
      if (typeof toRaw !== "string" || isNaN(Date.parse(toRaw)) || parseOffsetMinutes(toRaw) === null) {
        return json({ error: "invalid_to", detail: "to must be an ISO time with an explicit offset (Z or ±hh:mm)" }, 400);
      }
      const from = new Date(fromRaw), to = new Date(toRaw);
      if (!(from < to) || to.getTime() - from.getTime() > 31 * 24 * 60 * 60 * 1000) {
        return json({ error: "invalid_window", detail: "from must be before to and the window at most 31 days" }, 400);
      }
      let duration = 60;
      if (body.duration_minutes !== undefined && body.duration_minutes !== null) {
        if (typeof body.duration_minutes !== "number" || !Number.isInteger(body.duration_minutes) || body.duration_minutes < 15 || body.duration_minutes > 480) {
          return json({ error: "invalid_duration", detail: "duration_minutes must be an integer from 15 to 480" }, 400);
        }
        duration = body.duration_minutes;
      }
      let limit = 5;
      if (body.limit !== undefined && body.limit !== null) {
        if (typeof body.limit !== "number" || !Number.isInteger(body.limit) || body.limit < 1 || body.limit > 5) {
          return json({ error: "invalid_limit", detail: "limit must be an integer from 1 to 5" }, 400);
        }
        limit = body.limit;
      }
      let dayStart = 9, dayEnd = 21;
      if (body.day_start_hour !== undefined && body.day_start_hour !== null) {
        if (typeof body.day_start_hour !== "number" || !Number.isInteger(body.day_start_hour) || body.day_start_hour < 0 || body.day_start_hour > 23) {
          return json({ error: "invalid_day_window", detail: "day_start_hour must be an integer from 0 to 23" }, 400);
        }
        dayStart = body.day_start_hour;
      }
      if (body.day_end_hour !== undefined && body.day_end_hour !== null) {
        if (typeof body.day_end_hour !== "number" || !Number.isInteger(body.day_end_hour) || body.day_end_hour < 0 || body.day_end_hour > 24) {
          return json({ error: "invalid_day_window", detail: "day_end_hour must be an integer from 0 to 24" }, 400);
        }
        dayEnd = body.day_end_hour;
      }
      if (dayStart >= dayEnd) return json({ error: "invalid_day_window", detail: "day_start_hour must be before day_end_hour" }, 400);
      let step = 30;
      if (body.step_minutes !== undefined && body.step_minutes !== null) {
        if (typeof body.step_minutes !== "number" || !Number.isInteger(body.step_minutes) || body.step_minutes < 5 || body.step_minutes > 120) {
          return json({ error: "invalid_step", detail: "step_minutes must be an integer from 5 to 120" }, 400);
        }
        step = body.step_minutes;
      }
      const offsetMin = parseOffsetMinutes(fromRaw)!;
      const nowMs = Date.now();
      const durMs = duration * 60 * 1000, stepMs = step * 60 * 1000;
      // Candidate count before the day-window filter: a 31-day window
      // at a 5-minute step would be ~9000 starts. Refuse beyond the
      // cap instead of silently sampling — the caller narrows the
      // window or increases the step.
      const rawCount = Math.floor((to.getTime() - durMs - from.getTime()) / stepMs) + 1;
      if (rawCount > 2000) return json({ error: "too_many_slots", detail: "too many candidate slots — narrow the window or increase step_minutes" }, 400);
      const ids = await sharers(db, groupId);
      const rows = await availabilityFor(db, groupId, ids) as AvailRow[];
      // Free/busy answers go stale (§11 V2): when the flag is on,
      // stale rows count as neither free nor busy in any candidate.
      const liveRows = (await featureEnabled(db, groupId, "free_busy_stale")) ? rows.filter((r) => isFreshAvail(r)) : rows;
      const byUser = new Map<string, { start_at: string; end_at: string; status: string }[]>();
      for (const r of liveRows) {
        if (!byUser.has(r.user_id)) byUser.set(r.user_id, []);
        byUser.get(r.user_id)!.push(r);
      }
      const scored: { start_at: string; end_at: string; free_count: number; unknown_count: number; busy_count: number }[] = [];
      for (let t = from.getTime(); t + durMs <= to.getTime(); t += stepMs) {
        if (t < nowMs) continue; // a past slot is never suggested
        const s = new Date(t).toISOString(), e = new Date(t + durMs).toISOString();
        const localHour = new Date(t + offsetMin * 60 * 1000).getUTCHours();
        if (localHour < dayStart || localHour >= dayEnd) continue;
        let freeCount = 0, busyCount = 0, unknownCount = 0;
        for (const id of ids) {
          const mine = byUser.get(id) ?? [];
          // Latest deciding answer wins (see memberWindowState).
          const st = memberWindowState(mine, s, e);
          if (st === "busy") busyCount += 1;
          else if (st === "free") freeCount += 1;
          else unknownCount += 1;
        }
        scored.push({ start_at: s, end_at: e, free_count: freeCount, unknown_count: unknownCount, busy_count: busyCount });
      }
      scored.sort((a, b) => (b.free_count - a.free_count) || (a.unknown_count - b.unknown_count) || (a.start_at < b.start_at ? -1 : a.start_at > b.start_at ? 1 : 0));
      return json({
        group_id: groupId,
        from: from.toISOString(), to: to.toISOString(),
        duration_minutes: duration, day_start_hour: dayStart, day_end_hour: dayEnd, step_minutes: step,
        total_count: ids.length, considered: scored.length,
        suggestions: scored.slice(0, limit),
      });
    }
    // --- Friends and groups, via the Muse (agent-first). These are the
    // same actions the PWA Friends screen offers, but a user must never
    // HAVE to open the PWA to do them: they tell their Muse, the Muse
    // calls here with the owner's board token. All validation mirrors
    // the friend-request / group-with-friends functions. A board token
    // scoped to one group CANNOT do friend/group actions (tok.group_id
    // must be null), because friends and new groups are not inside
    // that one group. The PWA screens remain as a read-only window
    // and a fallback, never the only path.
    if (body.action === "friend-request" || body.action === "friend-accept" || body.action === "friend-remove") {
      if (tok.group_id) return json({ error: "forbidden", detail: "group-scoped token cannot manage friends" }, 403);
      if (body.action === "friend-request") {
        const raw = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
        if (!/^[a-z0-9_-]{3,30}$/.test(raw)) return json({ error: "invalid_username" }, 400);
        const { data: profile } = await db.from("profiles").select("id,display_name").eq("display_name", raw).maybeSingle();
        if (!profile) return json({ error: "not_found" }, 404);
        if (profile.id === tok.user_id) return json({ error: "self" }, 400);
        const { data: existing } = await db.from("friendships").select("id,status").or(`and(requester_id.eq.${tok.user_id},addressee_id.eq.${profile.id}),and(requester_id.eq.${profile.id},addressee_id.eq.${tok.user_id})`).maybeSingle();
        if (existing) {
          if (existing.status === "accepted") return json({ error: "already_friends" }, 409);
          if (existing.status === "pending") return json({ error: "already_pending" }, 409);
          return json({ error: "blocked" }, 403);
        }
        // G14: friend bucket (per user; friendships are not group-scoped).
        const frLimited = await checkRateLimit(db, `bp:friend:u:${tok.user_id}`, RATE_LIMITS.friend, "friend requests");
        if (frLimited) return frLimited;
        const { data, error } = await db.from("friendships").insert({ requester_id: tok.user_id, addressee_id: profile.id, status: "pending" }).select("id,requester_id,addressee_id,status").single();
        if (error || !data) return json({ error: "request_failed" }, 500);
        return json({ friendship: data, username: profile.display_name }, 201);
      }
      // accept / remove operate on a friendship row the caller belongs to.
      if (typeof body.friendship_id !== "string" || !UUID_RE.test(body.friendship_id)) return json({ error: "invalid_friendship_id" }, 400);
      const { data: fr } = await db.from("friendships").select("id,requester_id,addressee_id,status").eq("id", body.friendship_id).maybeSingle();
      if (!fr || (fr.requester_id !== tok.user_id && fr.addressee_id !== tok.user_id)) return json({ error: "not_found" }, 404);
      if (body.action === "friend-accept") {
        if (fr.addressee_id !== tok.user_id || fr.status !== "pending") return json({ error: "not_applicable" }, 409);
        // G14: friend bucket.
        const faLimited = await checkRateLimit(db, `bp:friend:u:${tok.user_id}`, RATE_LIMITS.friend, "friend requests");
        if (faLimited) return faLimited;
        const { data, error } = await db.from("friendships").update({ status: "accepted" }).eq("id", fr.id).select("id,status").single();
        if (error || !data) return json({ error: "accept_failed" }, 500);
        return json({ friendship: data });
      }
      // G14: friend bucket.
      const frmLimited = await checkRateLimit(db, `bp:friend:u:${tok.user_id}`, RATE_LIMITS.friend, "friend requests");
      if (frmLimited) return frmLimited;
      const { error } = await db.from("friendships").delete().eq("id", fr.id);
      if (error) return json({ error: "remove_failed" }, 500);
      return json({ removed: true, friendship_id: fr.id });
    }
    if (body.action === "group-with-friends") {
      if (tok.group_id) return json({ error: "forbidden", detail: "group-scoped token cannot create groups" }, 403);
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (name.length < 1 || name.length > 80 || /[\r\n\t]/.test(name)) return json({ error: "invalid_name" }, 400);
      const friendIds = Array.isArray(body.friend_ids) ? body.friend_ids : [];
      if (friendIds.length < 1 || friendIds.length > 20 || !friendIds.every((id: unknown) => typeof id === "string" && UUID_RE.test(id))) return json({ error: "invalid_friend_ids" }, 400);
      const unique = [...new Set(friendIds as string[])];
      if (unique.includes(tok.user_id)) return json({ error: "invalid_friend_ids" }, 400);
      let handle: string | null = null;
      if (body.handle) {
        handle = String(body.handle).trim().toLowerCase();
        if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(handle)) return json({ error: "invalid_handle" }, 400);
        const { data: taken } = await db.from("groups").select("id").eq("handle", handle).is("deleted_at", null).maybeSingle();
        if (taken) return json({ error: "handle_taken" }, 409);
      }
      const { data: friends } = await db.from("friendships").select("requester_id,addressee_id").eq("status", "accepted").or(`requester_id.eq.${tok.user_id},addressee_id.eq.${tok.user_id}`);
      const friendSet = new Set<string>();
      for (const f of friends ?? []) friendSet.add(f.requester_id === tok.user_id ? f.addressee_id : f.requester_id);
      if (!unique.every((id) => friendSet.has(id))) return json({ error: "not_a_friend" }, 403);
      // G14: group-create bucket (per user; no group exists yet, so no audit row).
      const gwfLimited = await checkRateLimit(db, `bp:groupcreate:u:${tok.user_id}`, RATE_LIMITS.groupCreate, "group creations");
      if (gwfLimited) return gwfLimited;
      const { data: group, error: gErr } = await db.from("groups").insert({ name, handle, created_by: tok.user_id }).select("id,name,handle,visibility,created_by,created_at").single();
      if (gErr || !group) return json({ error: "group_failed" }, 500);
      const cleanup = async () => { await db.from("groups").delete().eq("id", group.id); };
      const owner = await db.from("group_members").insert({ group_id: group.id, user_id: tok.user_id, role: "Owner", status: "active" }).select("user_id,role,status").single();
      if (owner.error) { await cleanup(); return json({ error: "group_failed" }, 500); }
      const members = [owner.data];
      await db.from("sharing_scopes").insert({ user_id: tok.user_id, group_id: group.id });
      await db.from("audit_log").insert({ group_id: group.id, actor_id: tok.user_id, action: "group_created" });
      // Feature flags (V2): a new group starts with the current
      // feature set ON — it was not an "old group" when any of these
      // features shipped.
      await seedGroupFeatures(db, group.id, tok.user_id);
      for (const fid of unique) {
        const m = await db.from("group_members").insert({ group_id: group.id, user_id: fid, role: "Member", status: "active" }).select("user_id,role,status").single();
        if (m.error) { await cleanup(); return json({ error: "group_failed" }, 500); }
        members.push(m.data);
        await db.from("sharing_scopes").insert({ user_id: fid, group_id: group.id });
        await db.from("audit_log").insert({ group_id: group.id, actor_id: tok.user_id, action: "member_added" });
      }
      return json({ group, members }, 201);
    }
    if (body.action === "create-group") {
      // Plain group creation via a Muse (agent-first): the caller
      // becomes Owner, alone at first, and can then invite people
      // with a group invite token or add accepted friends later.
      // Group-scoped tokens cannot create groups, for the same reason
      // as group-with-friends: a new group is not inside that scope.
      if (tok.group_id) return json({ error: "forbidden", detail: "group-scoped token cannot create groups" }, 403);
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (name.length < 1 || name.length > 80 || /[\r\n\t]/.test(name)) return json({ error: "invalid_name" }, 400);
      let handle: string | null = null;
      if (body.handle) {
        handle = String(body.handle).trim().toLowerCase();
        if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(handle)) return json({ error: "invalid_handle" }, 400);
        const { data: taken } = await db.from("groups").select("id").eq("handle", handle).is("deleted_at", null).maybeSingle();
        if (taken) return json({ error: "handle_taken" }, 409);
      }
      // G14: group-create bucket (per user; no group exists yet, so no audit row).
      const cgLimited = await checkRateLimit(db, `bp:groupcreate:u:${tok.user_id}`, RATE_LIMITS.groupCreate, "group creations");
      if (cgLimited) return cgLimited;
      const { data: group, error: gErr } = await db.from("groups").insert({ name, handle, created_by: tok.user_id }).select("id,name,handle,visibility,created_by,created_at").single();
      if (gErr || !group) return json({ error: "group_failed" }, 500);
      const owner = await db.from("group_members").insert({ group_id: group.id, user_id: tok.user_id, role: "Owner", status: "active" }).select("user_id,role,status").single();
      if (owner.error) { await db.from("groups").delete().eq("id", group.id); return json({ error: "group_failed" }, 500); }
      await db.from("sharing_scopes").insert({ user_id: tok.user_id, group_id: group.id });
      await db.from("audit_log").insert({ group_id: group.id, actor_id: tok.user_id, action: "group_created" });
      // Feature flags (V2): a new group starts with the current
      // feature set ON — it was not an "old group" when any of these
      // features shipped.
      await seedGroupFeatures(db, group.id, tok.user_id);
      return json({ group, members: [owner.data] }, 201);
    }
    if (body.action === "rename-group") {
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireOwnerManage(db, tok, groupId);
      if (m instanceof Response) return m;
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (name.length < 1 || name.length > 80 || /[\r\n\t]/.test(name)) return json({ error: "invalid_name" }, 400);
      const update: Record<string, unknown> = { name };
      if (body.handle !== undefined) {
        if (body.handle === null || (typeof body.handle === "string" && body.handle.trim() === "")) {
          update.handle = null;
        } else {
          const handle = String(body.handle).trim().toLowerCase();
          if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(handle)) return json({ error: "invalid_handle" }, 400);
          const { data: taken } = await db.from("groups").select("id").eq("handle", handle).is("deleted_at", null).neq("id", groupId).maybeSingle();
          if (taken) return json({ error: "handle_taken" }, 409);
          update.handle = handle;
        }
      }
      // G14: management bucket. Checked after name/handle validation,
      // so a malformed rename never consumes quota.
      const rnLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (rnLimited) return rnLimited;
      const { data, error } = await db.from("groups").update(update).eq("id", groupId).select("id,name,handle").single();
      if (error || !data) return json({ error: "rename_failed" }, 500);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "group_renamed", target_id: groupId, details: { name } });
      return json({ group: data });
    }
    if (body.action === "delete-group") {
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireOwnerManage(db, tok, groupId);
      if (m instanceof Response) return m;
      // G14: management bucket.
      const dgLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (dgLimited) return dgLimited;
      const { data, error } = await db.from("groups").update({ deleted_at: new Date().toISOString() }).eq("id", groupId).select("id").single();
      if (error || !data) return json({ error: "delete_failed" }, 500);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "group_deleted", target_id: groupId });
      return json({ deleted: true, group_id: groupId });
    }
    if (body.action === "create-group-invite") {
      // G13 — the allow_member_invites setting, enforced. Owner/Admin
      // may always invite; an active Member only when the group has
      // allow_member_invites = true. This is the same condition RLS
      // enforces on direct PostgREST inserts (migration 010), so the
      // two write paths cannot disagree. A group-scoped token may
      // create invites for its own group (member-level action, not
      // Owner-only management). The plaintext token is hashed
      // server-side and never stored; max_uses defaults 1, expiry
      // defaults 7 days.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      if (tok.group_id && tok.group_id !== groupId) return json({ error: "forbidden" }, 403);
      const m = await memberOf(db, tok.user_id, groupId);
      if (!m || m.status !== "active") return json({ error: "forbidden" }, 403);
      if (!(await groupNotDeleted(db, groupId))) return json({ error: "forbidden" }, 403);
      const { data: grp } = await db.from("groups").select("allow_member_invites").eq("id", groupId).maybeSingle();
      const canInvite = m.role === "Owner" || m.role === "Admin" || (grp as { allow_member_invites: boolean } | null)?.allow_member_invites === true;
      if (!canInvite) return json({ error: "forbidden", detail: "members cannot invite in this group — the Owner or an Admin can invite, or the group can enable member invites" }, 403);
      const token = typeof body.token === "string" ? body.token.trim() : "";
      if (token.length < 1 || token.length > 256) return json({ error: "invalid_token", detail: "token must be 1-256 chars" }, 400);
      const maxUses = body.max_uses === undefined ? 1 : body.max_uses;
      if (!Number.isInteger(maxUses) || maxUses < 1 || maxUses > 20) return json({ error: "invalid_max_uses", detail: "max_uses must be an integer 1-20" }, 400);
      const expiresDays = body.expires_in_days === undefined ? 7 : body.expires_in_days;
      if (!Number.isInteger(expiresDays) || expiresDays < 1 || expiresDays > 30) return json({ error: "invalid_expiry", detail: "expires_in_days must be an integer 1-30" }, 400);
      // G14: invite bucket.
      const invLimited = await checkRateLimit(db, `bp:invite:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.invite, "group invites", { groupId, actorId: tok.user_id });
      if (invLimited) return invLimited;
      const tokenHash = await sha256Hex(token);
      const expiresAt = new Date(Date.now() + expiresDays * 86400 * 1000).toISOString();
      const { data, error } = await db.from("group_invites").insert({ group_id: groupId, token_hash: tokenHash, created_by: tok.user_id, expires_at: expiresAt, max_uses: maxUses, uses: 0 }).select("id,group_id,expires_at,max_uses,uses,created_at").single();
      if (error || !data) return json({ error: "invite_failed" }, 500);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "invite_created", target_id: data.id, details: { max_uses: maxUses, expires_at: expiresAt } });
      return json({ invite: data }, 201);
    }
    if (body.action === "member-remove" || body.action === "role-change" || body.action === "member-readd" || body.action === "member-block" || body.action === "member-unblock") {
      // G5 — audit + safe removal. Owner-only, all-groups token
      // only, like rename-group/delete-group. Removal is a soft
      // remove (status 'left'), never a hard DELETE, so the
      // membership record survives for the audit trail and the
      // member can be re-added. The Owner's own row is never a
      // valid target, and the Owner role can never be assigned —
      // ownership transfer is blocked in V1 by decision (audit D8).
      // G13 — member-block / member-unblock share this Owner-only
      // gate. Blocking sets status 'blocked': invite-accept refuses
      // it, and member-readd refuses it too, so the only way back
      // is member-unblock — the admin override for a blocked
      // re-join. Blocking never hard-deletes, and the member keeps
      // their previous role through a block/unblock round trip.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireOwnerManage(db, tok, groupId);
      if (m instanceof Response) return m;
      const userId = body.user_id;
      if (typeof userId !== "string" || !UUID_RE.test(userId)) return json({ error: "invalid_user_id" }, 400);
      if (userId === tok.user_id) return json({ error: "invalid_target", detail: "you cannot remove yourself or change your own role this way — use leave-group to leave" }, 400);
      const { data: target } = await db.from("group_members").select("user_id,role,status").eq("group_id", groupId).eq("user_id", userId).maybeSingle();
      if (!target) return json({ error: "not_found" }, 404);
      if (target.role === "Owner") return json({ error: "invalid_target", detail: "the group Owner cannot be removed, re-added, or have their role changed — ownership transfer is not supported in V1" }, 403);
      // G14: management bucket. One check for the whole member-action
      // family, after the common target validation; a malformed
      // per-action request (e.g. an invalid role) still consumes one
      // unit, which is acceptable for an Owner-only action family.
      const memLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (memLimited) return memLimited;
      if (body.action === "member-remove") {
        if (target.status !== "active") return json({ error: "not_applicable", detail: "member is not active in this group" }, 409);
        const { data, error } = await db.from("group_members").update({ status: "left" }).eq("group_id", groupId).eq("user_id", userId).select("user_id,role,status").single();
        if (error || !data) return json({ error: "remove_failed" }, 500);
        await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "member_removed", target_id: userId, details: { role: target.role } });
        return json({ member: data });
      }
      if (body.action === "role-change") {
        const role = body.role;
        if (typeof role !== "string" || !["Admin", "Member", "Observer"].includes(role)) return json({ error: "invalid_role", detail: "role must be Admin, Member or Observer — the Owner role cannot be assigned this way" }, 400);
        if (target.status !== "active") return json({ error: "not_applicable", detail: "member is not active in this group" }, 409);
        if (target.role === role) return json({ member: target });
        const { data, error } = await db.from("group_members").update({ role }).eq("group_id", groupId).eq("user_id", userId).select("user_id,role,status").single();
        if (error || !data) return json({ error: "role_change_failed" }, 500);
        await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "role_changed", target_id: userId, details: { from_role: target.role, to_role: role } });
        return json({ member: data });
      }
      if (body.action === "member-block") {
        if (target.status === "blocked") return json({ error: "already_blocked", detail: "member is already blocked in this group" }, 409);
        const { data, error } = await db.from("group_members").update({ status: "blocked" }).eq("group_id", groupId).eq("user_id", userId).select("user_id,role,status").single();
        if (error || !data) return json({ error: "block_failed" }, 500);
        await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "member_blocked", target_id: userId, details: { role: target.role, previous_status: target.status } });
        return json({ member: data });
      }
      if (body.action === "member-unblock") {
        if (target.status !== "blocked") return json({ error: "not_applicable", detail: "member is not blocked in this group" }, 409);
        const { data, error } = await db.from("group_members").update({ status: "active" }).eq("group_id", groupId).eq("user_id", userId).select("user_id,role,status").single();
        if (error || !data) return json({ error: "unblock_failed" }, 500);
        await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "member_unblocked", target_id: userId, details: { role: target.role } });
        return json({ member: data });
      }
      // member-readd: restores a previously-removed member. Only
      // a row that already exists can be restored — a user who was
      // never in the group cannot be added this way (fresh adds go
      // through group invites), and a blocked member cannot be
      // re-added until unblocked. The member keeps their previous
      // role. Invite-accept refuses 'left' rows by design, so this
      // action is the undo for a removal.
      if (target.status === "active") return json({ member: target, already_member: true });
      if (target.status === "blocked") return json({ error: "not_applicable", detail: "member is blocked in this group" }, 409);
      const { data, error } = await db.from("group_members").update({ status: "active" }).eq("group_id", groupId).eq("user_id", userId).select("user_id,role,status").single();
      if (error || !data) return json({ error: "readd_failed" }, 500);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "member_added", target_id: userId, details: { readded: true, role: target.role } });
      return json({ member: data });
    }
    // --- G8 role + auto-confirm actions. create-role, assign-role
    // and set-override are Owner-only AND all-groups-token only
    // (requireOwnerManage); list-roles is any active member (Owner
    // additionally sees the group's overrides);
    // set-auto-confirm-rules is any active member, own scopes only
    // (a group-scoped token may set rules for its own group).
    if (body.action === "create-role") {
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireOwnerManage(db, tok, groupId);
      if (m instanceof Response) return m;
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (name.length < 1 || name.length > 40 || /[\r\n]/.test(name)) return json({ error: "invalid_name", detail: "name must be 1-40 chars, no newlines" }, 400);
      if (!Array.isArray(body.permissions) || body.permissions.length < 1) return json({ error: "invalid_permissions", detail: "at least 1 permission is required" }, 400);
      const seenPerms = new Set<string>();
      for (const p of body.permissions) {
        if (typeof p !== "object" || p === null) return json({ error: "invalid_permissions", detail: "each permission must be {feature, action, allowed}" }, 400);
        if (p.feature !== "board" && p.feature !== "availability") return json({ error: "invalid_feature", detail: "feature must be board or availability in V1" }, 400);
        if (p.action !== "read" && p.action !== "write") return json({ error: "invalid_action", detail: "action must be read or write in V1" }, 400);
        if (typeof p.allowed !== "boolean") return json({ error: "invalid_permissions", detail: "allowed must be a boolean" }, 400);
        const key = `${p.feature}:${p.action}`;
        if (seenPerms.has(key)) return json({ error: "invalid_permissions", detail: `duplicate permission ${key}` }, 400);
        seenPerms.add(key);
      }
      const { data: existing } = await db.from("group_roles").select("id").eq("group_id", groupId).eq("name", name).maybeSingle();
      if (existing) return json({ error: "role_exists", detail: "a role with this name already exists in the group" }, 409);
      // G14: management bucket.
      const crLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (crLimited) return crLimited;
      const { data: role, error: rErr } = await db.from("group_roles").insert({ group_id: groupId, name, created_by: tok.user_id }).select("id,name").single();
      if (rErr || !role) return json({ error: "role_failed" }, 500);
      const rows = (body.permissions as { feature: string; action: string; allowed: boolean }[]).map((p) => ({ role_id: role.id, feature: p.feature, action: p.action, allowed: p.allowed }));
      const { error: pErr } = await db.from("role_permissions").insert(rows);
      if (pErr) { await db.from("group_roles").delete().eq("id", role.id); return json({ error: "role_failed" }, 500); }
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "role_created", target_id: role.id, details: { role_id: role.id, name } });
      return json({ role: { id: role.id, name, permissions: body.permissions } }, 201);
    }
    if (body.action === "list-roles") {
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      const { data: roles } = await db.from("group_roles").select("id,name,created_by").eq("group_id", groupId).order("created_at", { ascending: true });
      const roleIds = (roles ?? []).map((r: { id: string }) => r.id);
      let perms: { role_id: string; feature: string; action: string; allowed: boolean }[] = [];
      if (roleIds.length > 0) {
        const { data } = await db.from("role_permissions").select("role_id,feature,action,allowed").in("role_id", roleIds);
        perms = (data ?? []) as typeof perms;
      }
      const { data: members } = await db.from("group_members").select("user_id,custom_role_id").eq("group_id", groupId).eq("status", "active");
      const out = (roles ?? []).map((r: { id: string; name: string; created_by: string }) => ({
        id: r.id, name: r.name, created_by: r.created_by,
        permissions: perms.filter((p) => p.role_id === r.id).map((p) => ({ feature: p.feature, action: p.action, allowed: p.allowed })),
        members: (members ?? []).filter((x: { custom_role_id: string | null }) => x.custom_role_id === r.id).map((x: { user_id: string }) => x.user_id),
      }));
      const result: Record<string, unknown> = { roles: out };
      if ((m as MemberRow).role === "Owner") {
        const { data: ovs } = await db.from("member_overrides").select("user_id,feature,action,allowed").eq("group_id", groupId);
        result.overrides = (ovs ?? []).map((o: { user_id: string; feature: string; action: string; allowed: boolean }) => ({ user_id: o.user_id, feature: o.feature, action: o.action, allowed: o.allowed }));
      }
      return json(result);
    }
    if (body.action === "assign-role") {
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireOwnerManage(db, tok, groupId);
      if (m instanceof Response) return m;
      const userId = body.user_id;
      if (typeof userId !== "string" || !UUID_RE.test(userId)) return json({ error: "invalid_user_id" }, 400);
      const customRoleId = body.custom_role_id === undefined ? null : body.custom_role_id;
      if (customRoleId !== null && (typeof customRoleId !== "string" || !UUID_RE.test(customRoleId))) return json({ error: "invalid_role_id" }, 400);
      const { data: target } = await db.from("group_members").select("user_id,role,status,custom_role_id").eq("group_id", groupId).eq("user_id", userId).maybeSingle();
      if (!target) return json({ error: "not_found" }, 404);
      if (target.status !== "active") return json({ error: "not_applicable", detail: "member is not active in this group" }, 409);
      if (target.role === "Owner") return json({ error: "invalid_target", detail: "the group Owner cannot be given a custom role" }, 403);
      if (customRoleId !== null) {
        const { data: role } = await db.from("group_roles").select("id").eq("id", customRoleId).eq("group_id", groupId).maybeSingle();
        if (!role) return json({ error: "not_found", detail: "role does not exist in this group" }, 404);
      }
      // G14: management bucket.
      const arLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (arLimited) return arLimited;
      const { data, error } = await db.from("group_members").update({ custom_role_id: customRoleId }).eq("group_id", groupId).eq("user_id", userId).select("user_id,role,status,custom_role_id").single();
      if (error || !data) return json({ error: "assign_failed" }, 500);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "role_assigned", target_id: userId, details: { user_id: userId, custom_role_id: customRoleId, previous_custom_role_id: target.custom_role_id } });
      return json({ member: data });
    }
    if (body.action === "set-override") {
      // NOTE on the field name: the permission action arrives as
      // body.perm_action ("read"|"write"), NOT body.action — the
      // body's action field already names this endpoint
      // ("set-override"), so it cannot also carry the permission
      // action. The brief's {feature, action, allowed} triple maps
      // to {feature, perm_action, allowed} on the wire.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireOwnerManage(db, tok, groupId);
      if (m instanceof Response) return m;
      const userId = body.user_id;
      if (typeof userId !== "string" || !UUID_RE.test(userId)) return json({ error: "invalid_user_id" }, 400);
      if (userId === tok.user_id) return json({ error: "invalid_target", detail: "you cannot set an override on yourself" }, 400);
      if (body.feature !== "board" && body.feature !== "availability") return json({ error: "invalid_feature", detail: "feature must be board or availability in V1" }, 400);
      if (body.perm_action !== "read" && body.perm_action !== "write") return json({ error: "invalid_action", detail: "perm_action must be read or write in V1" }, 400);
      if (body.allowed !== null && typeof body.allowed !== "boolean") return json({ error: "invalid_override", detail: "allowed must be a boolean or null (null deletes the override)" }, 400);
      const { data: target } = await db.from("group_members").select("user_id,role,status").eq("group_id", groupId).eq("user_id", userId).maybeSingle();
      if (!target) return json({ error: "not_found" }, 404);
      if (target.status !== "active") return json({ error: "not_applicable", detail: "member is not active in this group" }, 409);
      if (target.role === "Owner") return json({ error: "invalid_target", detail: "the group Owner cannot be given an override" }, 403);
      // G14: management bucket.
      const soLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (soLimited) return soLimited;
      if (body.allowed === null) {
        await db.from("member_overrides").delete().eq("group_id", groupId).eq("user_id", userId).eq("feature", body.feature).eq("action", body.perm_action);
        await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "override_removed", target_id: userId, details: { user_id: userId, feature: body.feature, action: body.perm_action } });
        return json({ removed: true });
      }
      const { data, error } = await db.from("member_overrides").upsert({ group_id: groupId, user_id: userId, feature: body.feature, action: body.perm_action, allowed: body.allowed, granted_by: tok.user_id }, { onConflict: "group_id,user_id,feature,action" }).select("user_id,feature,action,allowed").single();
      if (error || !data) return json({ error: "override_failed" }, 500);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "override_set", target_id: userId, details: { user_id: userId, feature: body.feature, action: body.perm_action, allowed: body.allowed } });
      return json({ override: data });
    }
    if (body.action === "set-auto-confirm-rules") {
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      // Any active member, own scopes only. requireMember enforces
      // the token's group scope, so a group-scoped token may set
      // rules for its own group and no other. body.rules is the full
      // rule SET object {version: 1, rules: [...]} (the shape §2
      // validates), stored as-is in sharing_scopes.
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      const problem = validateAutoConfirmRules(body.rules);
      if (problem) return json({ error: "invalid_rule", detail: problem }, 400);
      const value = body.rules as { version: 1; rules: unknown[] };
      // G14: management bucket (rule edits are cheap but bounded like
      // the other Owner/member-management writes).
      const acrLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (acrLimited) return acrLimited;
      // Security audit item 5 (8 Nov 2026): the audit row must say
      // WHAT changed — the change type (created/updated/cleared),
      // the previous count, and a summary of each rule (id +
      // conditions). A rule carries no reason field, so nothing
      // private can leak into the row. The previous set is read
      // before the upsert; an empty previous set with new rules is
      // "created", an empty new set with previous rules is "cleared",
      // anything else is "updated".
      const { data: prevScope } = await db.from("sharing_scopes").select("auto_confirm_rules").eq("user_id", tok.user_id).eq("group_id", groupId).maybeSingle();
      const prevRules = ((prevScope as { auto_confirm_rules: { rules?: unknown[] } | null } | null)?.auto_confirm_rules?.rules ?? []) as unknown[];
      const prevCount = prevRules.length;
      const change = prevCount === 0 && value.rules.length > 0 ? "created" : value.rules.length === 0 && prevCount > 0 ? "cleared" : "updated";
      const { error } = await db.from("sharing_scopes").upsert({ user_id: tok.user_id, group_id: groupId, auto_confirm_rules: value }, { onConflict: "user_id,group_id" });
      if (error) return json({ error: "rules_failed" }, 500);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "auto_confirm_rules_set", details: { change, rule_count: value.rules.length, previous_rule_count: prevCount, rules: value.rules.map(autoConfirmRuleSummary) } });
      return json({ rules: value });
    }
    if (body.action === "list-auto-confirm-rules") {
      // Auto-confirm rules, security audit item 5 (8 Nov 2026):
      // every active member must be able to see the group's active
      // rules — who set them, what they auto-confirm, and when.
      // Any active member incl. Observer; NOT gated — a member must
      // always be able to read what a Muse may do on another
      // member's behalf. Not rate-limited: reads are not limited
      // (G14). Members with no rules have no entry. Rules are
      // group-visible by design (the rule conditions are the
      // group's business — a rule confirms group proposals); a
      // non-member is refused 403 by requireMember, so rules never
      // leak outside the group. A rule carries no reason field, so
      // nothing private is returned.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      const { data: rows } = await db.from("sharing_scopes").select("user_id,auto_confirm_rules,updated_at").eq("group_id", groupId);
      const withRules = ((rows ?? []) as { user_id: string; auto_confirm_rules: { rules?: unknown[] } | null; updated_at: string }[])
        .filter((r) => Array.isArray(r.auto_confirm_rules?.rules) && (r.auto_confirm_rules!.rules as unknown[]).length > 0);
      const names: Record<string, string> = {};
      if (withRules.length > 0) {
        const { data: profs } = await db.from("profiles").select("id,display_name").in("id", withRules.map((r) => r.user_id));
        for (const p of profs ?? []) names[p.id] = p.display_name;
      }
      return json({ group_id: groupId, members: withRules.map((r) => ({ user_id: r.user_id, display_name: names[r.user_id] ?? null, rules: (r.auto_confirm_rules!.rules as unknown[]).map(autoConfirmRuleSummary), updated_at: r.updated_at })) });
    }
    if (body.action === "friend-block" || body.action === "friend-unblock") {
      // Group-scoped tokens cannot manage friends, as with all other
      // friend actions. Caller must be a party to the friendship row.
      if (tok.group_id) return json({ error: "forbidden", detail: "group-scoped token cannot manage friends" }, 403);
      if (typeof body.friendship_id !== "string" || !UUID_RE.test(body.friendship_id)) return json({ error: "invalid_friendship_id" }, 400);
      const { data: fr } = await db.from("friendships").select("id,requester_id,addressee_id,status").eq("id", body.friendship_id).maybeSingle();
      if (!fr || (fr.requester_id !== tok.user_id && fr.addressee_id !== tok.user_id)) return json({ error: "not_found" }, 404);
      if (body.action === "friend-block") {
        if (fr.status === "blocked") return json({ error: "already_blocked" }, 409);
        if (fr.status !== "accepted" && fr.status !== "pending") return json({ error: "not_applicable" }, 409);
        // G14: friend bucket.
        const fbLimited = await checkRateLimit(db, `bp:friend:u:${tok.user_id}`, RATE_LIMITS.friend, "friend requests");
        if (fbLimited) return fbLimited;
        const { data, error } = await db.from("friendships").update({ status: "blocked" }).eq("id", fr.id).select("id,status").single();
        if (error || !data) return json({ error: "block_failed" }, 500);
        return json({ friendship: data });
      }
      // friend-unblock: INTERPRETED RULE — V1 friendships have no
      // blocked_by column, so the proxy cannot prove who blocked.
      // Enforcing "only the blocking party may unblock" would need
      // a migration adding blocked_by. Until then, either party may
      // restore a blocked friendship to accepted. This is documented
      // in SKILL.md as the V1 rule, not as a proof of who blocked.
      if (fr.status !== "blocked") return json({ error: "not_applicable" }, 409);
      // G14: friend bucket.
      const fuLimited = await checkRateLimit(db, `bp:friend:u:${tok.user_id}`, RATE_LIMITS.friend, "friend requests");
      if (fuLimited) return fuLimited;
      const { data, error } = await db.from("friendships").update({ status: "accepted" }).eq("id", fr.id).select("id,status").single();
      if (error || !data) return json({ error: "unblock_failed" }, 500);
      return json({ friendship: data });
    }
    if (body.action === "create-webhook") {
      // Webhooks (V2, §27): an external subscriber for the group's
      // decision events. Owner/Admin only (API tokens never manage).
      // Gated on `webhooks`, after permission, before validation.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireOwnerOrAdmin(db, tok, groupId);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "webhooks"))) return featureGate("webhooks");
      const urlProblem = validateWebhookUrl(body.url);
      if (urlProblem) return json({ error: "invalid_url", detail: urlProblem }, 400);
      const evProblem = validateWebhookEvents(body.events);
      if (evProblem) return json({ error: "invalid_events", detail: evProblem }, 400);
      const events = [...new Set(body.events as string[])];
      const { data: existing } = await db.from("webhook_endpoints").select("id").eq("group_id", groupId).is("deleted_at", null);
      if (((existing ?? []) as { id: string }[]).length >= MAX_LIVE_WEBHOOKS) return json({ error: "limit_reached", detail: `at most ${MAX_LIVE_WEBHOOKS} live webhook endpoints per group` }, 409);
      // G14: management bucket.
      const cwLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (cwLimited) return cwLimited;
      const secret = newWebhookSecret();
      const { data, error } = await db.from("webhook_endpoints").insert({ group_id: groupId, url: body.url, events, secret, created_by: tok.user_id }).select("id,group_id,url,events,active,created_by,created_at,updated_at").single();
      if (error || !data) return json({ error: "webhook_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "webhook_created", target_id: data.id, details: { endpoint_id: data.id, url: body.url, events } });
      // The secret is returned ONCE, at the top level — never inside
      // the endpoint object, never by any read.
      return json({ endpoint: endpointPublic(data as WebhookEndpointRow, await profileName(db, tok.user_id)), secret }, 201);
    }
    if (body.action === "list-webhooks") {
      // Webhooks (V2, §27): the group's live endpoints. Any active
      // member incl. Observer. NOT gated (a group must always see
        // what it started). Never returns a secret.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "read");
      if (m instanceof Response) return m;
      const { data: rows } = await db.from("webhook_endpoints").select("id,group_id,url,events,active,created_by,created_at,updated_at").eq("group_id", groupId).is("deleted_at", null).order("created_at", { ascending: false });
      const endpoints = (rows ?? []) as WebhookEndpointRow[];
      const creatorIds = [...new Set(endpoints.map((e) => e.created_by))];
      const names = new Map<string, string>();
      if (creatorIds.length > 0) {
        const { data: profs } = await db.from("profiles").select("id,display_name").in("id", creatorIds);
        for (const p of (profs ?? []) as { id: string; display_name: string | null }[]) names.set(p.id, p.display_name || p.id);
      }
      return json({ group_id: groupId, endpoints: endpoints.map((e) => endpointPublic(e, names.get(e.created_by) || e.created_by)) });
    }
    if (body.action === "edit-webhook") {
      // Webhooks (V2, §27): edit a live endpoint — url, events,
      // active all replaceable. Owner/Admin only (API tokens never
        // manage). Gated on `webhooks`.
      if (typeof body.webhook_id !== "string" || !UUID_RE.test(body.webhook_id)) return json({ error: "invalid_webhook_id" }, 400);
      const { data: ep } = await db.from("webhook_endpoints").select("id,group_id,url,events,active,created_by,created_at,updated_at,deleted_at").eq("id", body.webhook_id).maybeSingle();
      if (!ep || (ep as WebhookEndpointRow).deleted_at) return json({ error: "webhook_not_found" }, 404);
      const endpoint = ep as WebhookEndpointRow;
      const m = await requireOwnerOrAdmin(db, tok, endpoint.group_id);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, endpoint.group_id, "webhooks"))) return featureGate("webhooks");
      const hasUrl = body.url !== undefined;
      const hasEvents = body.events !== undefined;
      const hasActive = body.active !== undefined;
      if (!hasUrl && !hasEvents && !hasActive) return json({ error: "invalid_edit", detail: "edit needs at least one of url, events, active" }, 400);
      const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (hasUrl) {
        const urlProblem = validateWebhookUrl(body.url);
        if (urlProblem) return json({ error: "invalid_url", detail: urlProblem }, 400);
        patch.url = body.url;
      }
      if (hasEvents) {
        const evProblem = validateWebhookEvents(body.events);
        if (evProblem) return json({ error: "invalid_events", detail: evProblem }, 400);
        patch.events = [...new Set(body.events as string[])];
      }
      if (hasActive) {
        if (typeof body.active !== "boolean") return json({ error: "invalid_active", detail: "active must be a boolean" }, 400);
        patch.active = body.active;
      }
      // G14: post bucket.
      const ewLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${endpoint.group_id}`, RATE_LIMITS.post, "posts", { groupId: endpoint.group_id, actorId: tok.user_id });
      if (ewLimited) return ewLimited;
      const { data: updated, error } = await db.from("webhook_endpoints").update(patch).eq("id", endpoint.id).select("id,group_id,url,events,active,created_by,created_at,updated_at").single();
      if (error || !updated) return json({ error: "webhook_failed" }, 400);
      await db.from("audit_log").insert({ group_id: endpoint.group_id, actor_id: tok.user_id, action: "webhook_edited", target_id: endpoint.id, details: { endpoint_id: endpoint.id, ...(hasUrl ? { url: body.url } : {}), ...(hasEvents ? { events: patch.events } : {}), ...(hasActive ? { active: body.active } : {}) } });
      return json({ endpoint: endpointPublic(updated as WebhookEndpointRow, await profileName(db, (updated as WebhookEndpointRow).created_by)) });
    }
    if (body.action === "remove-webhook") {
      // Webhooks (V2, §27): soft-delete an endpoint. Owner/Admin
      // only (API tokens never manage). Gated on `webhooks`.
      if (typeof body.webhook_id !== "string" || !UUID_RE.test(body.webhook_id)) return json({ error: "invalid_webhook_id" }, 400);
      const { data: ep } = await db.from("webhook_endpoints").select("id,group_id,deleted_at").eq("id", body.webhook_id).maybeSingle();
      if (!ep || (ep as { deleted_at: string | null }).deleted_at) return json({ error: "webhook_not_found" }, 404);
      const endpoint = ep as { id: string; group_id: string; deleted_at: string | null };
      const m = await requireOwnerOrAdmin(db, tok, endpoint.group_id);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, endpoint.group_id, "webhooks"))) return featureGate("webhooks");
      // G14: management bucket.
      const rwLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${endpoint.group_id}`, RATE_LIMITS.manage, "group changes", { groupId: endpoint.group_id, actorId: tok.user_id });
      if (rwLimited) return rwLimited;
      const { error } = await db.from("webhook_endpoints").update({ deleted_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq("id", endpoint.id);
      if (error) return json({ error: "webhook_failed" }, 400);
      await db.from("audit_log").insert({ group_id: endpoint.group_id, actor_id: tok.user_id, action: "webhook_removed", target_id: endpoint.id, details: { endpoint_id: endpoint.id } });
      return json({ removed: true, webhook_id: endpoint.id });
    }
    if (body.action === "rotate-webhook-secret") {
      // Webhooks (V2, §27): issue a new signing secret. Owner/Admin
      // only (API tokens never manage). Gated on `webhooks`. The
      // old secret stops working immediately.
      if (typeof body.webhook_id !== "string" || !UUID_RE.test(body.webhook_id)) return json({ error: "invalid_webhook_id" }, 400);
      const { data: ep } = await db.from("webhook_endpoints").select("id,group_id,url,events,active,created_by,created_at,updated_at,deleted_at").eq("id", body.webhook_id).maybeSingle();
      if (!ep || (ep as WebhookEndpointRow).deleted_at) return json({ error: "webhook_not_found" }, 404);
      const endpoint = ep as WebhookEndpointRow;
      const m = await requireOwnerOrAdmin(db, tok, endpoint.group_id);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, endpoint.group_id, "webhooks"))) return featureGate("webhooks");
      // G14: management bucket.
      const rsLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${endpoint.group_id}`, RATE_LIMITS.manage, "group changes", { groupId: endpoint.group_id, actorId: tok.user_id });
      if (rsLimited) return rsLimited;
      const secret = newWebhookSecret();
      const { data: updated, error } = await db.from("webhook_endpoints").update({ secret, updated_at: new Date().toISOString() }).eq("id", endpoint.id).select("id,group_id,url,events,active,created_by,created_at,updated_at").single();
      if (error || !updated) return json({ error: "webhook_failed" }, 400);
      await db.from("audit_log").insert({ group_id: endpoint.group_id, actor_id: tok.user_id, action: "webhook_secret_rotated", target_id: endpoint.id, details: { endpoint_id: endpoint.id } });
      return json({ endpoint: endpointPublic(updated as WebhookEndpointRow, await profileName(db, (updated as WebhookEndpointRow).created_by)), secret });
    }
    if (body.action === "test-webhook") {
      // Webhooks (V2, §27): send a signed webhook.test event to the
      // endpoint immediately. Owner/Admin only (API tokens never
        // manage). Gated on `webhooks`. Writes a deliveries row like
      // dispatch does, so the attempt is visible in the list.
      if (typeof body.webhook_id !== "string" || !UUID_RE.test(body.webhook_id)) return json({ error: "invalid_webhook_id" }, 400);
      const { data: ep } = await db.from("webhook_endpoints").select("id,group_id,url,events,active,created_by,created_at,updated_at,deleted_at").eq("id", body.webhook_id).maybeSingle();
      if (!ep || (ep as WebhookEndpointRow).deleted_at) return json({ error: "webhook_not_found" }, 404);
      const endpoint = ep as WebhookEndpointRow;
      const m = await requireOwnerOrAdmin(db, tok, endpoint.group_id);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, endpoint.group_id, "webhooks"))) return featureGate("webhooks");
      // G14: post bucket.
      const twLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${endpoint.group_id}`, RATE_LIMITS.post, "posts", { groupId: endpoint.group_id, actorId: tok.user_id });
      if (twLimited) return twLimited;
      const { data: delivery, error } = await db.from("webhook_deliveries").insert({
          endpoint_id: endpoint.id, group_id: endpoint.group_id, event: "webhook.test",
          payload: { event: "webhook.test", group_id: endpoint.group_id, occurred_at: new Date().toISOString(), data: { endpoint_id: endpoint.id, url: endpoint.url } },
        }).select("id,endpoint_id,group_id,event,payload,status,attempts,last_status,last_error,created_at,sent_at").single();
      if (error || !delivery) return json({ error: "webhook_failed" }, 400);
      const outcome = await sendWebhookDelivery(db, delivery as WebhookDeliveryRow);
      await db.from("audit_log").insert({ group_id: endpoint.group_id, actor_id: tok.user_id, action: "webhook_tested", target_id: endpoint.id, details: { endpoint_id: endpoint.id, delivered: outcome.delivered, status: outcome.status } });
      return json({ delivered: outcome.delivered, status: outcome.status, attempts: 1, delivery_id: (delivery as WebhookDeliveryRow).id });
    }
    if (body.action === "list-webhook-deliveries") {
      // Webhooks (V2, §27): the group's deliveries, newest first.
      // Any active member incl. Observer. NOT gated. Optional
      // webhook_id filter, limit 1-50 (default 20).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "read");
      if (m instanceof Response) return m;
      let limit = 20;
      if (body.limit !== undefined) {
        if (typeof body.limit !== "number" || !Number.isInteger(body.limit) || body.limit < 1 || body.limit > 50) return json({ error: "invalid_limit", detail: "limit must be an integer 1-50" }, 400);
        limit = body.limit;
      }
      let q = db.from("webhook_deliveries").select("id,endpoint_id,group_id,event,status,attempts,last_status,last_error,created_at,sent_at").eq("group_id", groupId);
      if (body.webhook_id !== undefined && body.webhook_id !== null) {
        if (typeof body.webhook_id !== "string" || !UUID_RE.test(body.webhook_id)) return json({ error: "invalid_webhook_id" }, 400);
        q = q.eq("endpoint_id", body.webhook_id);
      }
      const { data: rows } = await q.order("created_at", { ascending: false }).order("id", { ascending: false }).limit(limit);
      return json({ group_id: groupId, deliveries: ((rows ?? []) as WebhookDeliveryRow[]).map((d) => deliveryPublic(d)) });
    }
    if (body.action === "dispatch-webhooks") {
      // Webhooks (V2, §27): send up to 20 pending deliveries for the
      // group. Any active writer (a write-scope API token may
        // dispatch — it only sends what is already queued). Gated on
      // `webhooks`. The deliveries table is the record, so dispatch
      // itself writes no audit row.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "webhooks"))) return featureGate("webhooks");
      // G14: post bucket.
      const dwLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (dwLimited) return dwLimited;
      const { data: pending } = await db.from("webhook_deliveries").select("id,endpoint_id,group_id,event,payload,status,attempts,last_status,last_error,created_at,sent_at").eq("group_id", groupId).eq("status", "pending").order("created_at", { ascending: true }).limit(20);
      const results: { delivery_id: string; endpoint_id: string; event: string; status: string; http_status: number | null }[] = [];
      for (const d of ((pending ?? []) as WebhookDeliveryRow[])) {
        const outcome = await sendWebhookDelivery(db, d);
        results.push({ delivery_id: d.id, endpoint_id: d.endpoint_id, event: d.event, status: outcome.delivered ? "sent" : "failed", http_status: outcome.status });
      }
      return json({ group_id: groupId, results });
    }
    if (body.action === "create-api-token") {
      // Webhooks/MCP (V2, §27): a credential for an external client
      // (MCP, scripts). Owner/Admin only — and an API token can
      // never create another token. Gated on `webhooks`.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireOwnerOrAdmin(db, tok, groupId);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "webhooks"))) return featureGate("webhooks");
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (name.length < 1 || name.length > 100) return json({ error: "invalid_name", detail: "name must be 1-100 characters" }, 400);
      const scProblem = validateApiScopes(body.scopes);
      if (scProblem) return json({ error: "invalid_scopes", detail: scProblem }, 400);
      const scopes = [...new Set(body.scopes as string[])];
      const { data: existing } = await db.from("api_tokens").select("id").eq("group_id", groupId).is("revoked_at", null);
      if (((existing ?? []) as { id: string }[]).length >= MAX_LIVE_API_TOKENS) return json({ error: "limit_reached", detail: `at most ${MAX_LIVE_API_TOKENS} live API tokens per group` }, 409);
      // G14: management bucket.
      const ctLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (ctLimited) return ctLimited;
      const token = newApiToken();
      const tokenHash = await sha256Hex(token);
      const { data, error } = await db.from("api_tokens").insert({ group_id: groupId, name, token_hash: tokenHash, scopes, created_by: tok.user_id }).select("id,group_id,name,scopes,created_by,created_at,last_used_at,revoked_at").single();
      if (error || !data) return json({ error: "token_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "api_token_created", target_id: data.id, details: { token_id: data.id, name, scopes } });
      // The raw token is returned ONCE — only the hash is stored.
      const row = data as { id: string; group_id: string; name: string; scopes: string[]; created_by: string; created_at: string; last_used_at: string | null; revoked_at: string | null };
      return json({ api_token: { ...row, created_by_name: await profileName(db, row.created_by) }, token }, 201);
    }
    if (body.action === "list-api-tokens") {
      // Webhooks/MCP (V2, §27): the group's live tokens, metadata
      // only — never the hash or the raw token. Owner/Admin only,
      // and an API token can never list tokens. NOT gated.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireOwnerOrAdmin(db, tok, groupId);
      if (m instanceof Response) return m;
      const { data: rows } = await db.from("api_tokens").select("id,group_id,name,scopes,created_by,created_at,last_used_at,revoked_at").eq("group_id", groupId).is("revoked_at", null).order("created_at", { ascending: false });
      const tokens = (rows ?? []) as { id: string; group_id: string; name: string; scopes: string[]; created_by: string; created_at: string; last_used_at: string | null; revoked_at: string | null }[];
      const creatorIds = [...new Set(tokens.map((t) => t.created_by))];
      const names = new Map<string, string>();
      if (creatorIds.length > 0) {
        const { data: profs } = await db.from("profiles").select("id,display_name").in("id", creatorIds);
        for (const p of (profs ?? []) as { id: string; display_name: string | null }[]) names.set(p.id, p.display_name || p.id);
      }
      return json({ group_id: groupId, api_tokens: tokens.map((t) => ({ ...t, created_by_name: names.get(t.created_by) || t.created_by })) });
    }
    if (body.action === "revoke-api-token") {
      // Webhooks/MCP (V2, §27): revoke a token. Owner/Admin only —
      // an API token can never revoke a token. Idempotent: revoking
      // a revoked token returns it. Gated on `webhooks`.
      if (typeof body.api_token_id !== "string" || !UUID_RE.test(body.api_token_id)) return json({ error: "invalid_token_id" }, 400);
      const { data: tk } = await db.from("api_tokens").select("id,group_id,name,scopes,created_by,created_at,last_used_at,revoked_at").eq("id", body.api_token_id).maybeSingle();
      if (!tk) return json({ error: "token_not_found" }, 404);
      const tokenRow = tk as { id: string; group_id: string; name: string; scopes: string[]; created_by: string; created_at: string; last_used_at: string | null; revoked_at: string | null };
      const m = await requireOwnerOrAdmin(db, tok, tokenRow.group_id);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, tokenRow.group_id, "webhooks"))) return featureGate("webhooks");
      if (tokenRow.revoked_at) return json({ api_token: { ...tokenRow, created_by_name: await profileName(db, tokenRow.created_by) } });
      // G14: management bucket.
      const rtLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${tokenRow.group_id}`, RATE_LIMITS.manage, "group changes", { groupId: tokenRow.group_id, actorId: tok.user_id });
      if (rtLimited) return rtLimited;
      const { data: updated, error } = await db.from("api_tokens").update({ revoked_at: new Date().toISOString() }).eq("id", tokenRow.id).select("id,group_id,name,scopes,created_by,created_at,last_used_at,revoked_at").single();
      if (error || !updated) return json({ error: "token_failed" }, 400);
      await db.from("audit_log").insert({ group_id: tokenRow.group_id, actor_id: tok.user_id, action: "api_token_revoked", target_id: tokenRow.id, details: { token_id: tokenRow.id, name: tokenRow.name } });
      const row = updated as { id: string; group_id: string; name: string; scopes: string[]; created_by: string; created_at: string; last_used_at: string | null; revoked_at: string | null };
      return json({ api_token: { ...row, created_by_name: await profileName(db, row.created_by) } });
    }
    if (body.action === "set-limits") {
      // Private limits, kept private (§11 V2): set (or clear with
      // null) the caller's OWN limits for the group. Any active
      // member, Observer included — limits are the owner's own
      // data, like scopes (set-auto-confirm-rules precedent). A
      // read-scope API token is refused 403: this is a write, and
      // a read-scope token is refused on every write. Gated on the
      // `private_limits` flag, after permission, before validation.
      // G14 post bucket. Audited (limits_set) — details carry the
      // field KEYS only, never values, because the audit log is
      // readable by Owner/Admin. Upsert on (group_id, user_id);
      // fields not present are left as they are, null clears a
      // nullable field. An edit with no field present is 400
      // invalid_edit. Validation is strict (400s, never silently
      // fixed): budget_max a positive-or-zero ≤2dp amount
      // (400 invalid_budget_max), budget_currency a 3-letter code
      // uppercased (400 invalid_budget_currency), max_travel_minutes
      // an integer 0-1440 (400 invalid_travel_minutes), food_needs
      // / access_needs strings at most 500 chars
      // (400 invalid_food_needs / invalid_access_needs),
      // energy_level low/medium/high
      // (400 invalid_energy_level).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      if (tok.kind === "api" && !(tok.scopes ?? []).includes("write")) return json({ error: "forbidden", detail: "this API token has read scope only" }, 403);
      if (!(await featureEnabled(db, groupId, "private_limits"))) return featureGate("private_limits");
      const patch: Record<string, unknown> = {};
      const keys: string[] = [];
      if (body.budget_max !== undefined) {
        keys.push("budget_max");
        if (body.budget_max === null) {
          patch.budget_max = null;
        } else {
          const parsed = parseBudgetLimit(body.budget_max);
          if (parsed === null) return json({ error: "invalid_budget_max", detail: "budget_max must be a number with at most 2 decimal places, 0 or more" }, 400);
          patch.budget_max = parsed;
        }
      }
      if (body.budget_currency !== undefined) {
        keys.push("budget_currency");
        if (body.budget_currency === null) {
          patch.budget_currency = "SGD";
        } else {
          const parsed = parseCurrencyCode(body.budget_currency);
          if (parsed === null) return json({ error: "invalid_budget_currency", detail: "budget_currency must be a 3-letter code, like SGD" }, 400);
          patch.budget_currency = parsed;
        }
      }
      if (body.max_travel_minutes !== undefined) {
        keys.push("max_travel_minutes");
        if (body.max_travel_minutes === null) {
          patch.max_travel_minutes = null;
        } else {
          const parsed = parseTravelMinutes(body.max_travel_minutes);
          if (parsed === null) return json({ error: "invalid_travel_minutes", detail: "max_travel_minutes must be a whole number of minutes, 0 to 1440" }, 400);
          patch.max_travel_minutes = parsed;
        }
      }
      if (body.food_needs !== undefined) {
        keys.push("food_needs");
        if (body.food_needs === null) {
          patch.food_needs = null;
        } else {
          if (typeof body.food_needs !== "string") return json({ error: "invalid_food_needs", detail: "food_needs must be text, at most 500 characters" }, 400);
          const trimmed = body.food_needs.trim();
          if (trimmed.length > 500) return json({ error: "invalid_food_needs", detail: "food_needs is at most 500 characters" }, 400);
          patch.food_needs = trimmed === "" ? null : trimmed;
        }
      }
      if (body.access_needs !== undefined) {
        keys.push("access_needs");
        if (body.access_needs === null) {
          patch.access_needs = null;
        } else {
          if (typeof body.access_needs !== "string") return json({ error: "invalid_access_needs", detail: "access_needs must be text, at most 500 characters" }, 400);
          const trimmed = body.access_needs.trim();
          if (trimmed.length > 500) return json({ error: "invalid_access_needs", detail: "access_needs is at most 500 characters" }, 400);
          patch.access_needs = trimmed === "" ? null : trimmed;
        }
      }
      if (body.energy_level !== undefined) {
        keys.push("energy_level");
        if (body.energy_level === null) {
          patch.energy_level = null;
        } else {
          if (body.energy_level !== "low" && body.energy_level !== "medium" && body.energy_level !== "high") return json({ error: "invalid_energy_level", detail: "energy_level must be low, medium, or high" }, 400);
          patch.energy_level = body.energy_level;
        }
      }
      if (keys.length === 0) return json({ error: "invalid_edit", detail: "set at least one limit field" }, 400);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data, error } = await db.from("private_limits").upsert({ group_id: groupId, user_id: tok.user_id, ...patch, updated_at: new Date().toISOString() }, { onConflict: "group_id,user_id" }).select().single();
      if (error || !data) return json({ error: "limits_failed" }, 400);
      // Keys only in the audit details — never values. The audit
      // log is readable by Owner/Admin, so a value here would leak
      // one member's limits to another member.
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "limits_set", details: { keys } });
      return json({ limits: shapeLimits(data as PrivateLimitsRow) });
    }
    if (body.action === "get-limits") {
      // Private limits, kept private (§11 V2), read-only: the
      // caller's OWN limits row for the group, or null when they
      // have not set any. Any active member (including Observer).
      // NOT gated — a person must always be able to read their own
      // limits. Not rate-limited: reads are not limited (G14).
      // The select filters user_id = tok.user_id, so no other
      // member's row can ever reach this response — and the RLS
      // own-row select policy enforces the same at the database.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      const { data } = await db.from("private_limits").select("*").eq("group_id", groupId).eq("user_id", tok.user_id).maybeSingle();
      if (!data) return json({ limits: null });
      return json({ limits: shapeLimits(data as PrivateLimitsRow) });
    }
    if (body.action === "check-limits") {
      // Private limits, kept private (§11 V2), read-only: check a
      // plan against the caller's OWN limits only. Any active
      // member (including Observer). Gated on the `private_limits`
      // flag, after permission, before validation. Not
      // rate-limited: reads are not limited (G14). The response
      // carries fits/exceeded/skipped per key — never the limit
      // values, never names — so a Muse can answer "does this fit
      // my owner?" without learning, or revealing, anyone else's
      // limits. Budget: skipped when no budget is set, when no
      // cost is given, or when the cost currency differs from the
      // budget currency (never converted, never guessed); fits
      // when cost <= budget_max in integer cents. Travel: skipped
      // when no travel limit is set or no travel is given; fits
      // when travel_minutes <= max_travel_minutes. Energy:
      // skipped when no energy level is set or none is required;
      // fits when the owner's level is at least the required
      // level. Food/access are free text and always skipped — the
      // owner's own Muse judges them from get-limits.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "private_limits"))) return featureGate("private_limits");
      let cost: number | null = null;
      if (body.cost !== undefined && body.cost !== null) {
        cost = parseBudgetLimit(body.cost);
        if (cost === null) return json({ error: "invalid_cost", detail: "cost must be a number with at most 2 decimal places, 0 or more" }, 400);
      }
      let currency: string | null = null;
      if (body.currency !== undefined && body.currency !== null) {
        currency = parseCurrencyCode(body.currency);
        if (currency === null) return json({ error: "invalid_currency", detail: "currency must be a 3-letter code, like SGD" }, 400);
      }
      if (currency === null) currency = "SGD";
      let travelMinutes: number | null = null;
      if (body.travel_minutes !== undefined && body.travel_minutes !== null) {
        travelMinutes = parseTravelMinutes(body.travel_minutes);
        if (travelMinutes === null) return json({ error: "invalid_travel_minutes", detail: "travel_minutes must be a whole number of minutes, 0 to 1440" }, 400);
      }
      let energyRequired: string | null = null;
      if (body.energy_required !== undefined && body.energy_required !== null) {
        if (body.energy_required !== "low" && body.energy_required !== "medium" && body.energy_required !== "high") return json({ error: "invalid_energy_required", detail: "energy_required must be low, medium, or high" }, 400);
        energyRequired = body.energy_required as string;
      }
      const { data } = await db.from("private_limits").select("*").eq("group_id", groupId).eq("user_id", tok.user_id).maybeSingle();
      const row = (data ?? null) as PrivateLimitsRow | null;
      const budgetCheck = row === null || row.budget_max === null
        ? { status: "skipped", reason: "no budget limit set" }
        : cost === null
        ? { status: "skipped", reason: "no cost to check" }
        : currency !== row.budget_currency
        ? { status: "skipped", reason: "cost currency differs from the budget currency — cannot compare" }
        : toCents(cost) <= toCents(Number(row.budget_max))
        ? { status: "fits", reason: "cost is within budget" }
        : { status: "exceeded", reason: "cost is over budget" };
      const travelCheck = row === null || row.max_travel_minutes === null
        ? { status: "skipped", reason: "no travel limit set" }
        : travelMinutes === null
        ? { status: "skipped", reason: "no travel time to check" }
        : travelMinutes <= row.max_travel_minutes
        ? { status: "fits", reason: "travel time is within the limit" }
        : { status: "exceeded", reason: "travel time is over the limit" };
      const energyCheck = row === null || row.energy_level === null
        ? { status: "skipped", reason: "no energy level set" }
        : energyRequired === null
        ? { status: "skipped", reason: "no energy level required" }
        : energyRank(row.energy_level) >= energyRank(energyRequired)
        ? { status: "fits", reason: "energy required is within the level set" }
        : { status: "exceeded", reason: "energy required is above the level set" };
      return json({
        group_id: groupId,
        limits_set: row !== null,
        checks: {
          budget: budgetCheck,
          travel: travelCheck,
          energy: energyCheck,
          food: { status: "skipped", reason: "food needs are free text — read your own limits with get-limits and judge" },
          access: { status: "skipped", reason: "access needs are free text — read your own limits with get-limits and judge" },
        },
      });
    }
    if (body.action === "set-may-accept") {
      // Free is not the same as willing (§11 V2): set the caller's
      // OWN may-accept for the group — "my Muse may accept for me".
      // Any active member, Observer included — may-accept is the
      // owner's own permission, like scopes (set-auto-confirm-rules
      // precedent). A read-scope API token is refused 403: this is
      // a write. Gated on the `free_vs_willing` flag, after
      // permission, before validation. G14 post bucket. Audited
      // (may_accept_set) with EMPTY details — the value IS the
      // answer, and the audit log is readable by Owner/Admin, so a
      // value here would leak one member's answer to another
      // member. Upsert on (group_id, user_id). may_accept is a
      // required boolean (400 invalid_may_accept) — never silently
      // fixed, never defaulted.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      if (tok.kind === "api" && !(tok.scopes ?? []).includes("write")) return json({ error: "forbidden", detail: "this API token has read scope only" }, 403);
      if (!(await featureEnabled(db, groupId, "free_vs_willing"))) return featureGate("free_vs_willing");
      if (typeof body.may_accept !== "boolean") return json({ error: "invalid_may_accept", detail: "may_accept must be true or false" }, 400);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data, error } = await db.from("willingness").upsert({ group_id: groupId, user_id: tok.user_id, may_accept: body.may_accept, updated_at: new Date().toISOString() }, { onConflict: "group_id,user_id" }).select().single();
      if (error || !data) return json({ error: "may_accept_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "may_accept_set", details: {} });
      return json({ group_id: groupId, may_accept: (data as WillingnessRow).may_accept });
    }
    if (body.action === "get-may-accept") {
      // Free is not the same as willing (§11 V2), read-only: the
      // caller's OWN may-accept for the group, or false when they
      // have not set any. Any active member (including Observer).
      // NOT gated — a person must always be able to read their own
      // permission. Not rate-limited: reads are not limited (G14).
      // The select filters user_id = tok.user_id, so no other
      // member's row can ever reach this response — and the RLS
      // own-row select policy enforces the same at the database.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      const { data } = await db.from("willingness").select("may_accept").eq("group_id", groupId).eq("user_id", tok.user_id).maybeSingle();
      return json({ group_id: groupId, may_accept: (data as { may_accept: boolean } | null)?.may_accept === true });
    }
    if (body.action === "proposal-answers") {
      // Free is not the same as willing (§11 V2), read-only: the
      // three answers for ONE proposal, as counts only — never
      // names, never ids. Free comes from conflictStatus over the
      // sharers (its user-id lists are stripped here); willing is
      // the RSVP going count (rsvpRollup) over active members, with
      // rsvp_enabled false when the rsvp flag is off (then willing
      // is untracked, not zero-willing); may-accept counts the
      // active members with may_accept=true. Any active member
      // (including Observer). Gated on the `free_vs_willing` flag,
      // after permission, before validation. Not rate-limited:
      // reads are not limited (G14).
      const postId = body.post_id;
      if (typeof postId !== "string" || !UUID_RE.test(postId)) return json({ error: "invalid_post_id" }, 400);
      const { data: post } = await db.from("posts").select("id,group_id,type,status,data").eq("id", postId).maybeSingle();
      if (!post) return json({ error: "not_found" }, 404);
      const m = await requireMember(db, tok, post.group_id, false);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, post.group_id, "free_vs_willing"))) return featureGate("free_vs_willing");
      if (post.type !== "proposal") return json({ error: "not_a_proposal", detail: "proposal-answers needs a proposal" }, 400);
      const startsAt = post.data?.starts_at;
      const endsAt = post.data?.ends_at;
      if (typeof startsAt !== "string" || typeof endsAt !== "string") return json({ error: "conflict", detail: "proposal has no window to check" }, 409);
      const cc = await conflictStatus(db, post.group_id, startsAt, endsAt);
      const rollup = await rsvpRollup(db, post as { id: string; group_id: string; data: Record<string, unknown> | null });
      const { data: members } = await db.from("group_members").select("user_id").eq("group_id", post.group_id).eq("status", "active");
      const totalMembers = (members ?? []).length;
      const rsvpOn = await featureEnabled(db, post.group_id, "rsvp");
      const { data: willRows } = await db.from("willingness").select("user_id").eq("group_id", post.group_id).eq("may_accept", true);
      const willIds = new Set(((willRows ?? []) as { user_id: string }[]).map((r) => r.user_id));
      const memberIds = new Set(((members ?? []) as { user_id: string }[]).map((r) => r.user_id));
      let mayAcceptCount = 0;
      for (const id of willIds) if (memberIds.has(id)) mayAcceptCount += 1;
      return json({
        post_id: post.id, group_id: post.group_id,
        free: { free_count: cc.free_count, busy_count: cc.busy_count, unknown_count: cc.outstanding.length, total: cc.total_count },
        willing: { going_count: rsvpOn ? rollup.going : 0, total: totalMembers, rsvp_enabled: rsvpOn },
        may_accept: { count: mayAcceptCount, total: totalMembers },
      });
    }
    if (body.action === "set-plan-permissions") {
      // Permission per request (§11 V2): set the caller's OWN
      // per-plan permissions for ONE proposal — "negotiate freely,
      // but ask me before spending money or accepting an overnight
      // trip". Any active member, Observer included — the permissions
      // are the owner's own, like scopes (set-auto-confirm-rules
      // precedent). A read-scope API token is refused 403: this is
      // a write. Gated on the `permission_per_request` flag, after
      // permission, before validation. G14 post bucket. Audited
      // (plan_permissions_set) with {keys: [...]} — field names only,
      // never values: the audit log is readable by Owner/Admin, so a
      // value here would leak one member's permissions to another
      // member. Partial patch on (proposal_id, user_id); null clears
      // a field; at least one field is required (400 invalid_edit).
      const postId = body.post_id;
      if (typeof postId !== "string" || !UUID_RE.test(postId)) return json({ error: "invalid_post_id" }, 400);
      const { data: post } = await db.from("posts").select("id,group_id,type").eq("id", postId).maybeSingle();
      if (!post) return json({ error: "not_found" }, 404);
      const m = await requireMember(db, tok, post.group_id, false);
      if (m instanceof Response) return m;
      if (tok.kind === "api" && !(tok.scopes ?? []).includes("write")) return json({ error: "forbidden", detail: "this API token has read scope only" }, 403);
      if (!(await featureEnabled(db, post.group_id, "permission_per_request"))) return featureGate("permission_per_request");
      if (post.type !== "proposal") return json({ error: "not_a_proposal", detail: "set-plan-permissions needs a proposal" }, 400);
      const patch: Record<string, unknown> = {};
      const keys: string[] = [];
      if (body.allow_spend !== undefined) {
        keys.push("allow_spend");
        if (typeof body.allow_spend !== "boolean") return json({ error: "invalid_allow_spend", detail: "allow_spend must be true or false" }, 400);
        patch.allow_spend = body.allow_spend;
      }
      if (body.spend_cap !== undefined) {
        keys.push("spend_cap");
        if (body.spend_cap === null) {
          patch.spend_cap = null;
        } else {
          const cap = parseBudgetLimit(body.spend_cap);
          if (cap === null) return json({ error: "invalid_spend_cap", detail: "spend_cap must be a number with at most 2 decimal places, 0 or more, or null to clear it" }, 400);
          patch.spend_cap = cap;
        }
      }
      if (body.allow_overnight !== undefined) {
        keys.push("allow_overnight");
        if (typeof body.allow_overnight !== "boolean") return json({ error: "invalid_allow_overnight", detail: "allow_overnight must be true or false" }, 400);
        patch.allow_overnight = body.allow_overnight;
      }
      if (keys.length === 0) return json({ error: "invalid_edit", detail: "set at least one permission field" }, 400);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${post.group_id}`, RATE_LIMITS.post, "posts", { groupId: post.group_id, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data, error } = await db.from("plan_permissions").upsert({ proposal_id: post.id, group_id: post.group_id, user_id: tok.user_id, ...patch, updated_at: new Date().toISOString() }, { onConflict: "proposal_id,user_id" }).select().single();
      if (error || !data) return json({ error: "plan_permissions_failed" }, 400);
      // Keys only in the audit details — never values. The audit
      // log is readable by Owner/Admin, so a value here would leak
      // one member's permissions to another member.
      await db.from("audit_log").insert({ group_id: post.group_id, actor_id: tok.user_id, action: "plan_permissions_set", details: { keys } });
      return json({ plan_permissions: shapePlanPermissions(data as PlanPermissionsRow) });
    }
    if (body.action === "get-plan-permissions") {
      // Permission per request (§11 V2), read-only: the caller's
      // OWN per-plan permissions for one proposal, or null when they
      // have not set any. Any active member (including Observer).
      // NOT gated — a person must always be able to read their own
      // permission. Not rate-limited: reads are not limited (G14).
      // The select filters user_id = tok.user_id, so no other
      // member's row can ever reach this response — and the RLS
      // own-row select policy enforces the same at the database.
      const postId = body.post_id;
      if (typeof postId !== "string" || !UUID_RE.test(postId)) return json({ error: "invalid_post_id" }, 400);
      const { data: post } = await db.from("posts").select("id,group_id,type").eq("id", postId).maybeSingle();
      if (!post) return json({ error: "not_found" }, 404);
      const m = await requireMember(db, tok, post.group_id, false);
      if (m instanceof Response) return m;
      if (post.type !== "proposal") return json({ error: "not_a_proposal", detail: "get-plan-permissions needs a proposal" }, 400);
      const { data } = await db.from("plan_permissions").select("*").eq("proposal_id", post.id).eq("user_id", tok.user_id).maybeSingle();
      if (!data) return json({ plan_permissions: null });
      return json({ plan_permissions: shapePlanPermissions(data as PlanPermissionsRow) });
    }
    if (body.action === "check-plan-permissions") {
      // Permission per request (§11 V2), read-only: this plan
      // against the caller's OWN per-plan permissions only. Any
      // active member (including Observer). Gated on the
      // `permission_per_request` flag, after permission, before
      // validation. Not rate-limited: reads are not limited (G14).
      // The response carries the plan facts {cost, overnight} +
      // fits/exceeded/skipped per key — never the limit values,
      // never names — so a Muse can answer "does this plan need my
      // owner's say-so?" without learning, or revealing, anyone
      // else's permissions. No row means the ask-first defaults.
      const postId = body.post_id;
      if (typeof postId !== "string" || !UUID_RE.test(postId)) return json({ error: "invalid_post_id" }, 400);
      const { data: post } = await db.from("posts").select("id,group_id,type,data").eq("id", postId).maybeSingle();
      if (!post) return json({ error: "not_found" }, 404);
      const m = await requireMember(db, tok, post.group_id, false);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, post.group_id, "permission_per_request"))) return featureGate("permission_per_request");
      if (post.type !== "proposal") return json({ error: "not_a_proposal", detail: "check-plan-permissions needs a proposal" }, 400);
      const { data } = await db.from("plan_permissions").select("*").eq("proposal_id", post.id).eq("user_id", tok.user_id).maybeSingle();
      const facts = planFacts(post as { data: Record<string, unknown> | null });
      const evaled = evaluatePlanPermissions(facts, (data ?? null) as PlanPermissionsRow | null);
      return json({
        post_id: post.id, group_id: post.group_id,
        plan: facts,
        checks: { spend: evaled.spend, overnight: evaled.overnight },
      });
    }
    if (body.action === "link-telegram") {
      // Telegram bot bridge (§8, V2): link a Telegram bot to this
      // group. Owner only (group-scoped tokens cannot manage
      // groups). Gated on `telegram_bridge`, after permission,
      // before validation. Management bucket (G14). The owner
      // creates the bot in BotFather and pastes the token here; the
      // proxy verifies it with getMe (privacy mode must be OFF),
      // points the webhook at the bridge, encrypts the token, and
      // returns a one-time link code to send as /link <code> in the
      // Telegram group. Audited telegram_linked (bot username only —
      // never the token).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireOwner(db, tok, groupId);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "telegram_bridge"))) return featureGate("telegram_bridge");
      const token = body.token;
      if (typeof token !== "string" || !TELEGRAM_TOKEN_RE.test(token)) return json({ error: "invalid_token", detail: "a bot token looks like 123456789:AAE..." }, 400);
      // G14: management bucket (after auth, permission, validation).
      const ltLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (ltLimited) return ltLimited;
      const me = await telegramApi(token, "getMe", {});
      if (!me.ok) {
        if (me.error_code === 401) return json({ error: "invalid_token", detail: "Telegram did not accept this bot token" }, 400);
        return json({ error: "telegram_error", detail: me.description ?? "could not reach Telegram" }, 502);
      }
      const meResult = (me.result ?? {}) as { username?: string; can_read_all_group_messages?: boolean };
      if (meResult.can_read_all_group_messages !== true) {
        return json({ error: "telegram_privacy_on", detail: "privacy mode is on for this bot — turn it off in BotFather (or make the bot an admin of the group) and try again" }, 400);
      }
      const botUsername = typeof meResult.username === "string" ? meResult.username : "";
      if (!botUsername) return json({ error: "telegram_error", detail: "Telegram did not return a bot username" }, 502);
      // The webhook secret is per-link (not one shared secret):
      // the bridge identifies the bot — and therefore the link row
      // — from the secret header, so it can answer a /link command
      // even when the code is wrong, and a code only ever binds
      // its own link.
      const webhookSecret = bytesToBase64Url(randomBytes(32));
      const hook = await telegramApi(token, "setWebhook", { url: telegramBridgeUrl(), secret_token: webhookSecret, allowed_updates: ["message"] });
      if (!hook.ok) return json({ error: "telegram_error", detail: hook.description ?? "setWebhook failed" }, 502);
      // A re-link replaces the bot: drop the old bot's webhook first
      // (best-effort — the old bot may already be gone).
      const { data: existing } = await db.from("telegram_links").select("bot_token_encrypted,telegram_chat_id").eq("group_id", groupId).maybeSingle();
      if (existing && (existing as { telegram_chat_id: number | null }).telegram_chat_id !== null) {
        try {
          const oldToken = await decryptBotToken((existing as { bot_token_encrypted: string }).bot_token_encrypted);
          await telegramApi(oldToken, "deleteWebhook", { drop_pending_updates: false });
        } catch { /* best-effort */ }
      }
      const encrypted = await encryptBotToken(token);
      const linkCode = newLinkCode();
      const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
      const { data: link, error } = await db.from("telegram_links").upsert({
        group_id: groupId, bot_username: botUsername, bot_token_encrypted: encrypted,
        webhook_secret: webhookSecret,
        telegram_chat_id: null, link_code: linkCode, link_code_expires_at: expiresAt,
        link_attempts: 0, link_attempts_window_start: null,
        privacy_ok: true, last_sent_at: null, created_by: tok.user_id, updated_at: new Date().toISOString(),
      }, { onConflict: "group_id" }).select("group_id,bot_username,bot_token_encrypted,telegram_chat_id,link_code,link_code_expires_at,privacy_ok,last_sent_at,created_by,created_at,updated_at").single();
      if (error || !link) return json({ error: "telegram_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "telegram_linked", details: { bot_username: botUsername } });
      return json({ link: telegramLinkPublic(link as TelegramLinkRow, true) }, 201);
    }
    if (body.action === "unlink-telegram") {
      // Telegram bot bridge (§8, V2): unlink the group's Telegram
      // bot. Owner only (group-scoped tokens cannot manage groups).
      // Gated on `telegram_bridge`. Management bucket (G14). The
      // webhook is deleted best-effort, then the link row is
      // hard-deleted — the token must go. Audited telegram_unlinked.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireOwner(db, tok, groupId);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "telegram_bridge"))) return featureGate("telegram_bridge");
      const { data: link } = await db.from("telegram_links").select("group_id,bot_username,bot_token_encrypted,telegram_chat_id").eq("group_id", groupId).maybeSingle();
      if (!link) return json({ error: "telegram_not_linked", detail: "this group has no Telegram bot linked" }, 404);
      // G14: management bucket.
      const utLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (utLimited) return utLimited;
      try {
        const oldToken = await decryptBotToken((link as TelegramLinkRow).bot_token_encrypted);
        await telegramApi(oldToken, "deleteWebhook", { drop_pending_updates: false });
      } catch { /* best-effort: the bot may already be gone */ }
      const { error } = await db.from("telegram_links").delete().eq("group_id", groupId);
      if (error) return json({ error: "telegram_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "telegram_unlinked", details: { bot_username: (link as TelegramLinkRow).bot_username } });
      return json({ unlinked: true, group_id: groupId });
    }
    if (body.action === "get-telegram-link") {
      // Telegram bot bridge (§8, V2): this group's Telegram link
      // state. Any active member incl. Observer. NOT gated (a group
      // must always see its link state, like list-webhooks). The
      // link code is shown to the Owner only, while pending — never
      // the token. Not rate-limited: reads are not limited (G14).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "read");
      if (m instanceof Response) return m;
      const { data: link } = await db.from("telegram_links").select("group_id,bot_username,bot_token_encrypted,telegram_chat_id,link_code,link_code_expires_at,privacy_ok,last_sent_at,created_by,created_at,updated_at").eq("group_id", groupId).maybeSingle();
      if (!link) return json({ group_id: groupId, link: null });
      const member = m as MemberRow;
      return json({ group_id: groupId, link: telegramLinkPublic(link as TelegramLinkRow, member.role === "Owner") });
    }
    if (body.action === "telegram-context") {
      // Telegram bot bridge (§8, V2): the recent Telegram messages
      // for the linked chat — context for the Muse, never board
      // posts. Any active member incl. Observer. NOT gated.
      // Unmetered read. Default last 50, cap 100, chronological.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "read");
      if (m instanceof Response) return m;
      const { data: link } = await db.from("telegram_links").select("telegram_chat_id").eq("group_id", groupId).maybeSingle();
      if (!link || (link as { telegram_chat_id: number | null }).telegram_chat_id === null) return json({ error: "telegram_not_linked", detail: "this group has no Telegram chat linked yet" }, 404);
      let limit = 50;
      if (body.limit !== undefined) {
        if (typeof body.limit !== "number" || !Number.isInteger(body.limit) || body.limit < 1 || body.limit > 100) return json({ error: "invalid_limit", detail: "limit must be an integer 1-100" }, 400);
        limit = body.limit;
      }
      const chatId = (link as { telegram_chat_id: number }).telegram_chat_id;
      const { data: rows } = await db.from("telegram_messages").select("telegram_message_id,sender_name,text,sent_at").eq("group_id", groupId).eq("telegram_chat_id", chatId).order("sent_at", { ascending: false }).order("id", { ascending: false }).limit(limit);
      const messages = (((rows ?? []) as { telegram_message_id: number; sender_name: string; text: string; sent_at: string }[]).reverse());
      return json({ group_id: groupId, linked: true, telegram_chat_id: chatId, messages });
    }
    if (body.action === "telegram-send") {
      // Telegram bot bridge (§8, V2): send a message to the linked
      // Telegram chat as the bot. Any active writer — the Muse
      // enforces the explicit-owner-request rule (the server cannot
      // tell whether the owner asked, and the protocol forbids
      // auto-posts). Gated on `telegram_bridge`. Post bucket (G14).
      // Sends at most ~1 message/second per chat (Telegram's limit,
      // tracked in last_sent_at). The text goes out exactly as
      // given — attribution to the owner's Muse is the Muse's
      // wording, not a server prefix. Audited telegram_sent
      // (message id only, never the text).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "telegram_bridge"))) return featureGate("telegram_bridge");
      const text = body.text;
      if (typeof text !== "string" || text.trim().length < 1 || text.length > 4096) return json({ error: "invalid_text", detail: "text must be 1-4096 characters" }, 400);
      const { data: link } = await db.from("telegram_links").select("group_id,bot_username,bot_token_encrypted,telegram_chat_id,link_code,link_code_expires_at,privacy_ok,last_sent_at,created_by,created_at,updated_at").eq("group_id", groupId).maybeSingle();
      if (!link || (link as TelegramLinkRow).telegram_chat_id === null) return json({ error: "telegram_not_linked", detail: "this group has no Telegram chat linked yet" }, 404);
      const linkRow = link as TelegramLinkRow;
      // G14: post bucket.
      const tsLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (tsLimited) return tsLimited;
      // Pace sends at ~1 message/second per chat.
      const lastSent = linkRow.last_sent_at ? new Date(linkRow.last_sent_at).getTime() : 0;
      const waitMs = 1000 - (Date.now() - lastSent);
      if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
      const botToken = await decryptBotToken(linkRow.bot_token_encrypted);
      const sent = await telegramApi(botToken, "sendMessage", { chat_id: linkRow.telegram_chat_id, text });
      if (!sent.ok) return json({ error: "telegram_error", detail: (sent as { description?: string }).description ?? "sendMessage failed" }, 502);
      const messageId = ((sent.result ?? {}) as { message_id?: number }).message_id ?? null;
      await db.from("telegram_links").update({ last_sent_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq("group_id", groupId);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "telegram_sent", details: { telegram_message_id: messageId } });
      return json({ sent: true, telegram_message_id: messageId });
    }
    if (body.action === "set-opening") {
      // Short-notice openings (V3): declare "I'm free from X
      // until Y" — a short window, hours not days, with an
      // optional free-text note ("coffee nearby"). Any active
      // writer member (Observer is read-only, like RSVP).
      // Gated on the `short_notice` flag, after permission,
      // before validation. G14 post bucket. The window must
      // start now-ish (at most 24h out, 5 min of past tolerated
      // for "right now" with clock skew) and last at most 12h
      // (400 invalid_opening_window, never silently fixed).
      // The note is 1-200 chars when present (400 invalid_note).
      // At most 3 live openings per person per group (400
      // opening_limit_reached). No audit rows (like
      // availability: the table is the record). Returns
      // {opening} — the shaped row, 201.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "short_notice"))) return featureGate("short_notice");
      const startMs = typeof body.starts_at === "string" ? Date.parse(body.starts_at) : NaN;
      const endMs = typeof body.ends_at === "string" ? Date.parse(body.ends_at) : NaN;
      if (isNaN(startMs) || isNaN(endMs)) return json({ error: "invalid_opening_window", detail: "starts_at and ends_at must be ISO times" }, 400);
      const nowMs = Date.now();
      if (startMs < nowMs - OPENING_START_TOLERANCE_MS) return json({ error: "invalid_opening_window", detail: "the opening must start now or in the future" }, 400);
      if (startMs > nowMs + OPENING_MAX_START_AHEAD_MS) return json({ error: "invalid_opening_window", detail: "a short-notice opening starts at most 24 hours out" }, 400);
      if (endMs <= startMs) return json({ error: "invalid_opening_window", detail: "ends_at must be after starts_at" }, 400);
      if (endMs - startMs > OPENING_MAX_DURATION_MS) return json({ error: "invalid_opening_window", detail: "an opening lasts at most 12 hours" }, 400);
      const note = body.note === undefined || body.note === null ? null : (typeof body.note === "string" ? body.note.trim() : "");
      if (body.note !== undefined && body.note !== null && (typeof body.note !== "string" || note === "" || note.length > 200)) return json({ error: "invalid_note", detail: "note is 1-200 characters when present" }, 400);
      const { data: live } = await db.from("short_notice_openings").select("id").eq("group_id", groupId).eq("user_id", tok.user_id).is("deleted_at", null).gt("ends_at", new Date().toISOString());
      if (((live ?? []) as { id: string }[]).length >= OPENING_MAX_LIVE) return json({ error: "opening_limit_reached", detail: "a person can have at most 3 live openings per group — clear one first" }, 400);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data, error } = await db.from("short_notice_openings").insert({ group_id: groupId, user_id: tok.user_id, starts_at: new Date(startMs).toISOString(), ends_at: new Date(endMs).toISOString(), note: note || null }).select().single();
      if (error || !data) return json({ error: "opening_failed" }, 400);
      const names = await fetchNames(db, [tok.user_id]);
      return json({ opening: shapeOpening(data as OpeningRow, names.get(tok.user_id) ?? null, true) }, 201);
    }
    if (body.action === "list-openings") {
      // Short-notice openings (V3), read-only: the group's live
      // openings plus the caller's pairwise matches. Any active
      // member incl. Observer. Gated on the `short_notice`
      // flag, after permission, before the query. Not
      // rate-limited: reads are not limited (G14). Visibility
      // is opt-in only: a caller with no live opening of their
      // own gets [] and [] — an unmatched opening stays
      // private to the opted-in set, and a match is only ever
      // between two opted-in members. Matches are pairwise,
      // overlap >= 15 minutes, widest per pair, involving the
      // caller only. Openings are ordered by starts_at asc;
      // each carries user_name (names are visible inside the
      // opted-in set) and mine.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "short_notice"))) return featureGate("short_notice");
      const rows = await allLiveOpenings(db, groupId);
      const mine = rows.filter((r) => r.user_id === tok.user_id);
      if (mine.length === 0) return json({ group_id: groupId, openings: [], matches: [] });
      const openings = rows.map((r) => shapeOpening(r, r.user_name, r.user_id === tok.user_id));
      const matches = computeOpeningMatches(rows, tok.user_id);
      return json({ group_id: groupId, openings, matches });
    }
    if (body.action === "clear-opening") {
      // Short-notice openings (V3): clear one live opening
      // early — its owner, or the group Owner/Admin. Gated on
      // the `short_notice` flag. Post bucket (G14). A missing,
      // expired or already-cleared opening is 404
      // opening_not_found (never distinguish "not yours" from
      // "not there" — the id alone must not leak another
      // member's openings). Returns {cleared: true}.
      const openingId = body.opening_id;
      if (typeof openingId !== "string" || !UUID_RE.test(openingId)) return json({ error: "invalid_opening_id" }, 400);
      const { data: row } = await db.from("short_notice_openings").select("id,group_id,user_id,ends_at,deleted_at").eq("id", openingId).maybeSingle();
      if (!row || (row as OpeningRow).deleted_at !== null) return json({ error: "opening_not_found" }, 404);
      const groupId = (row as OpeningRow).group_id;
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "short_notice"))) return featureGate("short_notice");
      const member = m as MemberRow;
      if ((row as OpeningRow).user_id !== tok.user_id && member.role !== "Owner" && member.role !== "Admin") return json({ error: "opening_not_found" }, 404);
      if (Date.parse((row as OpeningRow).ends_at) <= Date.now()) return json({ error: "opening_not_found" }, 404);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { error } = await db.from("short_notice_openings").update({ deleted_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq("id", openingId).is("deleted_at", null);
      if (error) return json({ error: "opening_clear_failed" }, 400);
      return json({ cleared: true });
    }
    if (body.action === "add-interest") {
      // Shared interests (V3): add one activity to the
      // caller's OWN private interest list for the group
      // ("hiking", "board games"). Any active member,
      // Observer included — interests are the owner's own
      // data, like limits (the set-limits precedent). A
      // read-scope API token is refused 403: this is a write,
      // and a read-scope token is refused on every write.
      // Gated on the `shared_interests` flag, after
      // permission, before validation. G14 post bucket. The
      // interest is 1-100 chars after trim (400
      // invalid_interest, never silently fixed). A normalised
      // duplicate for the same user+group is 409
      // interest_exists. At most 20 live interests per person
      // per group (400 interest_limit_reached). No audit rows
      // (like availability: the table is the record). Returns
      // {interest} — the shaped row, 201.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      if (tok.kind === "api" && !(tok.scopes ?? []).includes("write")) return json({ error: "forbidden", detail: "this API token has read scope only" }, 403);
      if (!(await featureEnabled(db, groupId, "shared_interests"))) return featureGate("shared_interests");
      const interest = typeof body.interest === "string" ? body.interest.trim() : "";
      if (typeof body.interest !== "string" || interest === "" || interest.length > 100) return json({ error: "invalid_interest", detail: "interest is 1-100 characters" }, 400);
      const { data: mine } = await db.from("shared_interests").select("id,interest").eq("group_id", groupId).eq("user_id", tok.user_id).is("deleted_at", null);
      const rows = ((mine ?? []) as { id: string; interest: string }[]);
      if (rows.some((r) => normaliseInterest(r.interest) === normaliseInterest(interest))) return json({ error: "interest_exists", detail: "that interest is already on your list" }, 409);
      if (rows.length >= INTEREST_MAX_LIVE) return json({ error: "interest_limit_reached", detail: "a person can have at most 20 live interests per group — remove one first" }, 400);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data, error } = await db.from("shared_interests").insert({ group_id: groupId, user_id: tok.user_id, interest }).select().single();
      if (error || !data) return json({ error: "interest_failed" }, 400);
      return json({ interest: shapeInterest(data as InterestRow) }, 201);
    }
    if (body.action === "list-interests") {
      // Shared interests (V3), read-only: the caller's OWN
      // interests plus their matches. Any active member incl.
      // Observer. Gated on the `shared_interests` flag, after
      // permission, before the query. Not rate-limited: reads
      // are not limited (G14). Privacy is the feature: an
      // unmatched interest is returned to its owner only, and
      // a match carries a count, never names — no other
      // member's interests are ever in this response.
      // Interests are ordered by created_at asc; matches by
      // interest text.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "shared_interests"))) return featureGate("shared_interests");
      const rows = await allLiveInterests(db, groupId);
      const mine = rows.filter((r) => r.user_id === tok.user_id);
      const interests = mine.map((r) => shapeInterest(r));
      const matches = computeInterestMatches(rows, tok.user_id);
      return json({ group_id: groupId, interests, matches });
    }
    if (body.action === "remove-interest") {
      // Shared interests (V3): remove one live interest from
      // the caller's OWN list (soft-delete). Own row only —
      // an Owner can never learn another member's interest id
      // (list-interests returns own rows only), so Owner/Admin
      // removal of another's interest is unreachable by
      // design. Gated on the `shared_interests` flag. Post
      // bucket (G14). A missing, already-removed, or not-own
      // interest is 404 interest_not_found (never distinguish
      // "not yours" from "not there" — the id alone must not
      // leak another member's interests). Returns {removed:
      // true}.
      const interestId = body.interest_id;
      if (typeof interestId !== "string" || !UUID_RE.test(interestId)) return json({ error: "invalid_interest_id" }, 400);
      const { data: row } = await db.from("shared_interests").select("id,group_id,user_id,deleted_at").eq("id", interestId).maybeSingle();
      if (!row || (row as InterestRow).deleted_at !== null) return json({ error: "interest_not_found" }, 404);
      const groupId = (row as InterestRow).group_id;
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      if (tok.kind === "api" && !(tok.scopes ?? []).includes("write")) return json({ error: "forbidden", detail: "this API token has read scope only" }, 403);
      if (!(await featureEnabled(db, groupId, "shared_interests"))) return featureGate("shared_interests");
      if ((row as InterestRow).user_id !== tok.user_id) return json({ error: "interest_not_found" }, 404);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { error } = await db.from("shared_interests").update({ deleted_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq("id", interestId).is("deleted_at", null);
      if (error) return json({ error: "interest_remove_failed" }, 400);
      return json({ removed: true });
    }
    if (body.action === "list-telegram-pings") {
      // Telegram reactive auto-reply (V3), read-only: the
      // group's undelivered pings — one per triggering
      // Telegram message (@mention, reply to the bot, bare
      // word "muse"). Any active member incl. Observer:
      // the trigger text and sender name are group context
      // the members already see in Telegram. Gated on the
      // `telegram_autoreply` flag, after permission, before
      // the query. Not rate-limited: reads are not limited
      // (G14). Undelivered only, oldest first, cap 20.
      // Only the Owner's Muse acts on a ping (protocol
      // §4ac) — the action itself is readable by any
      // member, like telegram-context.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "telegram_autoreply"))) return featureGate("telegram_autoreply");
      const rows = await allUndeliveredPings(db, groupId);
      return json({ group_id: groupId, pings: rows.map((r) => shapePing(r)) });
    }
    if (body.action === "ack-telegram-ping") {
      // Telegram reactive auto-reply (V3): mark one ping
      // delivered — after the Owner's Muse replied via
      // telegram-send, or after deciding no reply is
      // needed (e.g. a human already answered in the
      // group). Any active member incl. Observer. Gated
      // on the `telegram_autoreply` flag. Post bucket
      // (G14). A missing or already-acked ping is 404
      // ping_not_found (never distinguish "not there"
      // from "already handled" — the id alone must not
      // leak whether a ping existed). The update guards
      // on delivered_at is null, so two concurrent acks
      // cannot both succeed. Returns {acked: true}.
      const pingId = body.ping_id;
      if (typeof pingId !== "string" || !UUID_RE.test(pingId)) return json({ error: "invalid_ping_id" }, 400);
      const { data: row } = await db.from("telegram_pings").select("id,group_id,delivered_at").eq("id", pingId).maybeSingle();
      if (!row || (row as PingRow).delivered_at !== null) return json({ error: "ping_not_found" }, 404);
      const groupId = (row as PingRow).group_id;
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      if (tok.kind === "api" && !(tok.scopes ?? []).includes("write")) return json({ error: "forbidden", detail: "this API token has read scope only" }, 403);
      if (!(await featureEnabled(db, groupId, "telegram_autoreply"))) return featureGate("telegram_autoreply");
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data: updated, error } = await db.from("telegram_pings").update({ delivered_at: new Date().toISOString() }).eq("id", pingId).is("delivered_at", null).select("id");
      if (error || !updated || (updated as { id: string }[]).length === 0) return json({ error: "ping_not_found" }, 404);
      return json({ acked: true });
    }
    if (body.action === "set-effort-rules") {
      // Share the effort fairly (V3): agree (or replace)
      // which roles this group rotates. Owner/Admin only
      // (requireOwnerOrAdmin — an API token can never
      // reconfigure a group). Gated on the `fair_effort`
      // flag, after permission, before validation.
      // Management bucket (G14). Audited (roles only —
      // no user ids in details beyond the actor). Roles
      // must be a non-empty list of distinct known roles
      // (400 invalid_roles, never silently fixed — a
      // duplicate or an unknown role is a mistake, not a
      // preference). clear: true deletes the row (clearing
      // nothing is still success). Returns {rules}.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireOwnerOrAdmin(db, tok, groupId);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "fair_effort"))) return featureGate("fair_effort");
      if (body.clear === true) {
        const { error } = await db.from("effort_rules").delete().eq("group_id", groupId);
        if (error) return json({ error: "effort_rules_failed" }, 400);
        await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "effort_rules_cleared", details: {} });
        return json({ cleared: true });
      }
      if (body.clear !== undefined && body.clear !== false) return json({ error: "invalid_clear", detail: "clear must be a boolean" }, 400);
      const roles = body.roles;
      if (!Array.isArray(roles) || roles.length === 0 || roles.length > 4 || roles.some((r) => typeof r !== "string" || !EFFORT_ROLES.has(r)) || new Set(roles).size !== roles.length) return json({ error: "invalid_roles", detail: "roles is a non-empty list of distinct rotating roles: host, driver, traveler, awkward" }, 400);
      const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (manageLimited) return manageLimited;
      const { data, error } = await db.from("effort_rules").upsert({ group_id: groupId, roles, updated_at: new Date().toISOString() }, { onConflict: "group_id" }).select().single();
      if (error || !data) return json({ error: "effort_rules_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "effort_rules_set", details: { roles } });
      return json({ rules: shapeEffortRules(data as EffortRuleRow) });
    }
    if (body.action === "get-effort-rules") {
      // Share the effort fairly (V3), read-only: the
      // group's agreed rotating roles (null when nothing
      // agreed yet). Any active member incl. Observer.
      // NOT gated — a group must always see the rules it
      // agreed (the list-lists precedent). Not
      // rate-limited: reads are not limited (G14).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      const { data: row } = await db.from("effort_rules").select("group_id,roles,created_at,updated_at").eq("group_id", groupId).maybeSingle();
      if (!row) return json({ group_id: groupId, roles: null });
      return json({ group_id: groupId, roles: (row as EffortRuleRow).roles });
    }
    if (body.action === "record-effort") {
      // Share the effort fairly (V3): record who took a
      // rotating role for a proposal — or clear it. Any
      // active writer (Observer refused 403: recording
      // who carried a plan is a board write). Gated on
      // the `fair_effort` flag, after permission, before
      // validation. The proposal must exist and be a
      // proposal in the group (400 not_a_proposal); a
      // rejected or archived proposal is 409
      // proposal_closed (the set-fallback precedent).
      // The role must be one the group agreed to rotate
      // — no rules row is 409 effort_rules_not_set, a
      // role outside them is 400 role_not_rotating.
      // The holder must be an active writer member (400
      // invalid_user — an Observer never carries effort).
      // Upsert per (proposal, role): recording again
      // soft-deletes the old holder and inserts a fresh
      // row, so the live history is the corrected
      // record. clear: true removes the row (404
      // effort_not_found when nothing live to clear) and
      // needs no holder — the rules may have narrowed
      // since the record was made. Post bucket (G14).
      // Audited (proposal + role only). Returns {effort}
      // (201) or {cleared: true}.
      const proposalId = body.proposal_id;
      if (typeof proposalId !== "string" || !UUID_RE.test(proposalId)) return json({ error: "invalid_proposal_id" }, 400);
      const { data: post } = await db.from("posts").select("id,group_id,author_id,type,status,title").eq("id", proposalId).maybeSingle();
      if (!post) return json({ error: "not_found" }, 404);
      const m = await requirePermission(db, tok, post.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, post.group_id, "fair_effort"))) return featureGate("fair_effort");
      if (post.type !== "proposal") return json({ error: "not_a_proposal", detail: "only proposals can carry a rotation record" }, 400);
      if (post.status === "rejected" || post.status === "archived") return json({ error: "proposal_closed", detail: "a rejected or archived proposal cannot carry a rotation record" }, 409);
      const role = body.role;
      if (typeof role !== "string" || !EFFORT_ROLES.has(role)) return json({ error: "invalid_role", detail: "role must be host, driver, traveler or awkward" }, 400);
      if (body.clear === true) {
        const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${post.group_id}`, RATE_LIMITS.post, "posts", { groupId: post.group_id, actorId: tok.user_id });
        if (postLimited) return postLimited;
        const { data: cleared, error } = await db.from("effort_history").update({ deleted_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq("proposal_id", proposalId).eq("role", role).is("deleted_at", null).select("id");
        if (error || !cleared || (cleared as { id: string }[]).length === 0) return json({ error: "effort_not_found" }, 404);
        await db.from("audit_log").insert({ group_id: post.group_id, actor_id: tok.user_id, action: "effort_cleared", target_id: proposalId, details: { proposal_id: proposalId, role } });
        return json({ cleared: true });
      }
      if (body.clear !== undefined && body.clear !== false) return json({ error: "invalid_clear", detail: "clear must be a boolean" }, 400);
      const { data: ruleRow } = await db.from("effort_rules").select("roles").eq("group_id", post.group_id).maybeSingle();
      if (!ruleRow) return json({ error: "effort_rules_not_set", detail: "this group has not agreed which roles rotate yet" }, 409);
      if (!((ruleRow as EffortRuleRow).roles ?? []).includes(role)) return json({ error: "role_not_rotating", detail: "that role is not one this group rotates" }, 400);
      const holderId = body.user_id;
      if (typeof holderId !== "string" || !UUID_RE.test(holderId)) return json({ error: "invalid_user", detail: "user_id must be a member id" }, 400);
      const { data: holder } = await db.from("group_members").select("user_id,role").eq("group_id", post.group_id).eq("user_id", holderId).eq("status", "active").maybeSingle();
      if (!holder || !WRITER_ROLES.has((holder as { role: string }).role)) return json({ error: "invalid_user", detail: "the holder must be an active member of the group" }, 400);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${post.group_id}`, RATE_LIMITS.post, "posts", { groupId: post.group_id, actorId: tok.user_id });
      if (postLimited) return postLimited;
      await db.from("effort_history").update({ deleted_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq("proposal_id", proposalId).eq("role", role).is("deleted_at", null);
      const { data, error } = await db.from("effort_history").insert({ group_id: post.group_id, proposal_id: proposalId, user_id: holderId, role }).select().single();
      if (error || !data) return json({ error: "effort_record_failed" }, 400);
      await db.from("audit_log").insert({ group_id: post.group_id, actor_id: tok.user_id, action: "effort_recorded", target_id: proposalId, details: { proposal_id: proposalId, role } });
      const names = await fetchNames(db, [holderId]);
      return json({ effort: shapeEffort(data as EffortRow, names.get(holderId) ?? null, post.title) }, 201);
    }
    if (body.action === "list-effort-history") {
      // Share the effort fairly (V3), read-only: the
      // group's live rotation history, newest first, cap
      // 100, with optional role / proposal_id filters.
      // Any active member incl. Observer. Gated on the
      // `fair_effort` flag, after permission, before the
      // query. Not rate-limited: reads are not limited
      // (G14). Rows carry holder names and proposal
      // titles — who did what is the point of the feature
      // (the RSVP precedent), and the response also
      // carries the agreed roles and the active-member
      // list (with roles, so the record picker never
      // offers an Observer as a holder) so one call
      // renders the whole tool.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "fair_effort"))) return featureGate("fair_effort");
      const role = body.role;
      if (role !== undefined && role !== null && (typeof role !== "string" || !EFFORT_ROLES.has(role))) return json({ error: "invalid_role", detail: "role must be host, driver, traveler or awkward" }, 400);
      const proposalId = body.proposal_id;
      if (proposalId !== undefined && proposalId !== null && (typeof proposalId !== "string" || !UUID_RE.test(proposalId))) return json({ error: "invalid_proposal_id" }, 400);
      let q = db.from("effort_history").select("id,group_id,proposal_id,user_id,role,created_at,updated_at,deleted_at").eq("group_id", groupId).is("deleted_at", null).order("created_at", { ascending: false }).limit(EFFORT_HISTORY_CAP);
      if (typeof role === "string") q = q.eq("role", role);
      if (typeof proposalId === "string") q = q.eq("proposal_id", proposalId);
      const { data: rows } = await q;
      const history = ((rows ?? []) as EffortRow[]);
      const { data: ruleRow } = await db.from("effort_rules").select("roles").eq("group_id", groupId).maybeSingle();
      const roles = (ruleRow as EffortRuleRow | null)?.roles ?? null;
      const { data: members } = await db.from("group_members").select("user_id,role").eq("group_id", groupId).eq("status", "active");
      const memberRows = ((members ?? []) as { user_id: string; role: string }[]);
      const proposalIds = [...new Set(history.map((r) => r.proposal_id))];
      const titles = new Map<string, string>();
      if (proposalIds.length > 0) {
        const { data: posts } = await db.from("posts").select("id,title").in("id", proposalIds);
        for (const p of (posts ?? []) as { id: string; title: string | null }[]) titles.set(p.id, p.title ?? "(untitled)");
      }
      const names = await fetchNames(db, [...new Set([...history.map((r) => r.user_id), ...memberRows.map((r) => r.user_id)])]);
      const membersOut = memberRows.map((r) => ({ id: r.user_id, display_name: names.get(r.user_id) ?? r.user_id, role: r.role }));
      return json({ group_id: groupId, roles, history: history.map((r) => shapeEffort(r, names.get(r.user_id) ?? null, titles.get(r.proposal_id) ?? null)), members: membersOut });
    }
    if (body.action === "suggest-effort") {
      // Share the effort fairly (V3), read-only: who
      // should take a rotating role next — fewest
      // assignments first, tie least-recent (never first),
      // tie user_id ASC — plus per-member counts, so a
      // Muse or the PWA can explain the suggestion. Any
      // active member incl. Observer. Gated on the
      // `fair_effort` flag, after permission, before
      // validation. Not rate-limited: reads are not
      // limited (G14). A role outside the agreed rules is
      // 400 role_not_rotating; no agreed rules at all is
      // 409 effort_rules_not_set.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "fair_effort"))) return featureGate("fair_effort");
      const role = body.role;
      if (typeof role !== "string" || !EFFORT_ROLES.has(role)) return json({ error: "invalid_role", detail: "role must be host, driver, traveler or awkward" }, 400);
      const { data: ruleRow } = await db.from("effort_rules").select("roles").eq("group_id", groupId).maybeSingle();
      if (!ruleRow) return json({ error: "effort_rules_not_set", detail: "this group has not agreed which roles rotate yet" }, 409);
      const agreed = (ruleRow as EffortRuleRow).roles ?? [];
      if (!agreed.includes(role)) return json({ error: "role_not_rotating", detail: "that role is not one this group rotates" }, 400);
      const suggestions = await computeEffortSuggestions(db, groupId, agreed);
      const s = suggestions.find((x) => x.role === role);
      if (!s) return json({ error: "effort_suggest_failed" }, 400);
      return json({ group_id: groupId, role, suggested_user_id: s.suggested_user_id, suggested_user_name: s.suggested_user_name, counts: s.counts });
    }
    if (body.action === "set-household-limit") {
      // Someone has to stay home (V3): agree (create), update,
      // or clear a household rule. Owner/Admin only
      // (requireOwnerOrAdmin — an API token can never
      // reconfigure a group). Gated on the `household_limits`
      // flag, after permission, before validation. Management
      // bucket (G14) on set AND clear. Audited
      // (household_limit_set / household_limit_cleared — limit
      // id + kind + name only, never member lists). Name 1-100
      // chars, unique per group while live (case-insensitive,
      // 409 limit_exists); kind stay_home or exclusive (400
      // invalid_kind); member_ids a non-empty list of distinct
      // active-member UUIDs (400 invalid_members — stay_home
      // needs at least 2); min_at_home 1..len for stay_home
      // (400 invalid_min_at_home — exclusive must be NULL).
      // An update needs limit_id + at least one field (400
      // invalid_edit); a clear of nothing live is 404
      // limit_not_found. Returns {limit} or {cleared: true}.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireOwnerOrAdmin(db, tok, groupId);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "household_limits"))) return featureGate("household_limits");
      const limitId = body.limit_id;
      if (limitId !== undefined && limitId !== null && (typeof limitId !== "string" || !UUID_RE.test(limitId))) return json({ error: "invalid_limit_id", detail: "limit_id must be a uuid" }, 400);
      if (body.clear === true) {
        if (typeof limitId !== "string") return json({ error: "invalid_limit_id", detail: "clear needs limit_id" }, 400);
        const { data: live } = await db.from("household_limits").select("id,name,kind").eq("id", limitId).eq("group_id", groupId).is("deleted_at", null).maybeSingle();
        if (!live) return json({ error: "limit_not_found", detail: "no live household limit with that id in this group" }, 404);
        const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
        if (manageLimited) return manageLimited;
        const { error } = await db.from("household_limits").update({ deleted_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq("id", limitId);
        if (error) return json({ error: "household_limit_failed" }, 400);
        await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "household_limit_cleared", details: { limit_id: limitId, kind: (live as { kind: string }).kind, name: (live as { name: string }).name } });
        return json({ cleared: true });
      }
      if (body.clear !== undefined && body.clear !== false) return json({ error: "invalid_clear", detail: "clear must be a boolean" }, 400);
      const name = body.name;
      const kind = body.kind;
      const memberIds = body.member_ids;
      const minAtHome = body.min_at_home;
      if (name !== undefined && name !== null && (typeof name !== "string" || name.trim() === "" || name.trim().length > 100)) return json({ error: "invalid_name", detail: "name must be 1-100 characters" }, 400);
      if (kind !== undefined && kind !== null && !HOUSEHOLD_KINDS.has(kind)) return json({ error: "invalid_kind", detail: "kind must be stay_home or exclusive" }, 400);
      if (memberIds !== undefined && memberIds !== null) {
        if (!Array.isArray(memberIds) || memberIds.length === 0 || memberIds.some((id) => typeof id !== "string" || !UUID_RE.test(id)) || new Set(memberIds).size !== memberIds.length) return json({ error: "invalid_members", detail: "member_ids must be a non-empty list of distinct member ids" }, 400);
        const { data: members } = await db.from("group_members").select("user_id").eq("group_id", groupId).eq("status", "active");
        const activeIds = new Set(((members ?? []) as { user_id: string }[]).map((mm) => mm.user_id));
        if (memberIds.some((id) => !activeIds.has(id))) return json({ error: "invalid_members", detail: "member_ids must be active members of this group" }, 400);
      }
      if (limitId) {
        if (name === undefined && kind === undefined && memberIds === undefined && minAtHome === undefined) return json({ error: "invalid_edit", detail: "update needs at least one field to change" }, 400);
        const { data: row } = await db.from("household_limits").select("id,group_id,name,kind,member_ids,min_at_home").eq("id", limitId).eq("group_id", groupId).is("deleted_at", null).maybeSingle();
        if (!row) return json({ error: "limit_not_found", detail: "no live household limit with that id in this group" }, 404);
        const mergedKind = (kind ?? (row as HouseholdLimitRow).kind) as string;
        const mergedMembers = (memberIds ?? (row as HouseholdLimitRow).member_ids) as string[];
        const mergedMin = minAtHome !== undefined ? minAtHome : (row as HouseholdLimitRow).min_at_home;
        if (mergedKind === "stay_home" && mergedMembers.length < 2) return json({ error: "invalid_members", detail: "a stay_home rule needs at least 2 members" }, 400);
        if (mergedKind === "stay_home") {
          if (mergedMin === null || mergedMin === undefined || typeof mergedMin !== "number" || !Number.isInteger(mergedMin) || mergedMin < 1 || mergedMin > mergedMembers.length) return json({ error: "invalid_min_at_home", detail: "min_at_home must be an integer 1..len(member_ids) for stay_home" }, 400);
        } else if (mergedMin !== null && mergedMin !== undefined) {
          return json({ error: "invalid_min_at_home", detail: "min_at_home must be null for exclusive" }, 400);
        }
        if (name !== undefined && name !== null) {
          const { data: dup } = await db.from("household_limits").select("id").eq("group_id", groupId).filter("name", "ilike", name.trim()).neq("id", limitId).is("deleted_at", null).maybeSingle();
          if (dup) return json({ error: "limit_exists", detail: "a live household limit with that name already exists in this group" }, 409);
        }
        const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
        if (manageLimited) return manageLimited;
        const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
        if (name !== undefined && name !== null) patch.name = name.trim();
        if (kind !== undefined && kind !== null) patch.kind = kind;
        if (memberIds !== undefined && memberIds !== null) patch.member_ids = memberIds;
        if (minAtHome !== undefined) patch.min_at_home = mergedKind === "stay_home" ? mergedMin : null;
        const { data: updated, error } = await db.from("household_limits").update(patch).eq("id", limitId).select("id,group_id,name,kind,member_ids,min_at_home,created_by,created_at,updated_at,deleted_at").single();
        if (error || !updated) return json({ error: "household_limit_failed" }, 400);
        await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "household_limit_set", details: { limit_id: limitId, kind: (updated as HouseholdLimitRow).kind, name: (updated as HouseholdLimitRow).name } });
        return json({ limit: shapeHouseholdLimit(updated as HouseholdLimitRow, await memberNamesForLimit(db, updated as HouseholdLimitRow)) });
      }
      if (name === undefined || name === null) return json({ error: "invalid_name", detail: "name must be 1-100 characters" }, 400);
      if (kind === undefined || kind === null) return json({ error: "invalid_kind", detail: "kind must be stay_home or exclusive" }, 400);
      if (memberIds === undefined || memberIds === null) return json({ error: "invalid_members", detail: "member_ids must be a non-empty list of distinct member ids" }, 400);
      if (kind === "stay_home") {
        if (memberIds.length < 2) return json({ error: "invalid_members", detail: "a stay_home rule needs at least 2 members" }, 400);
        if (minAtHome === null || minAtHome === undefined || typeof minAtHome !== "number" || !Number.isInteger(minAtHome) || minAtHome < 1 || minAtHome > memberIds.length) return json({ error: "invalid_min_at_home", detail: "min_at_home must be an integer 1..len(member_ids) for stay_home" }, 400);
      } else if (minAtHome !== null && minAtHome !== undefined) {
        return json({ error: "invalid_min_at_home", detail: "min_at_home must be null for exclusive" }, 400);
      }
      const { data: dup } = await db.from("household_limits").select("id").eq("group_id", groupId).filter("name", "ilike", name.trim()).is("deleted_at", null).maybeSingle();
      if (dup) return json({ error: "limit_exists", detail: "a live household limit with that name already exists in this group" }, 409);
      const manageLimited = await checkRateLimit(db, `bp:manage:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.manage, "group changes", { groupId, actorId: tok.user_id });
      if (manageLimited) return manageLimited;
      const { data: created, error } = await db.from("household_limits").insert({ group_id: groupId, name: name.trim(), kind, member_ids: memberIds, min_at_home: kind === "stay_home" ? minAtHome : null, created_by: tok.user_id }).select("id,group_id,name,kind,member_ids,min_at_home,created_by,created_at,updated_at,deleted_at").single();
      if (error || !created) return json({ error: "household_limit_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "household_limit_set", details: { limit_id: (created as HouseholdLimitRow).id, kind, name: name.trim() } });
      return json({ limit: shapeHouseholdLimit(created as HouseholdLimitRow, await memberNamesForLimit(db, created as HouseholdLimitRow)) }, 201);
    }
    if (body.action === "list-household-limits") {
      // Someone has to stay home (V3), read-only: the group's
      // live household rules, oldest first, each with member
      // names — who is in a household rule is the point, like
      // RSVPs. Any active member incl. Observer. NOT gated — a
      // group must always see the rules it agreed (the
      // get-effort-rules precedent). Not rate-limited: reads are
      // not limited (G14).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      const rows = await allLiveHouseholdLimits(db, groupId);
      const out = [];
      for (const r of rows) out.push(shapeHouseholdLimit(r, await memberNamesForLimit(db, r)));
      // The active-member list (with roles) rides along so the PWA
      // can render the rule picker without a second call — the
      // list-effort-history precedent.
      const { data: members } = await db.from("group_members").select("user_id,role").eq("group_id", groupId).eq("status", "active");
      const memberRows = ((members ?? []) as { user_id: string; role: string }[]);
      const names = await fetchNames(db, memberRows.map((r) => r.user_id));
      const membersOut = memberRows.map((r) => ({ id: r.user_id, display_name: names.get(r.user_id) ?? r.user_id, role: r.role }));
      return json({ group_id: groupId, limits: out, members: membersOut });
    }
    if (body.action === "check-household-limits") {
      // Someone has to stay home (V3), read-only: evaluate every
      // live household rule against one proposal — one entry per
      // rule: fits | violated + a counts-only detail ("0 of 2 at
      // home (needs 1)") or the other plan's title for a booked
      // resource. Any active member incl. Observer. Gated on the
      // `household_limits` flag, after permission, before
      // validation. Not rate-limited: reads are not limited
      // (G14). A chat post is 400 not_a_proposal; a rejected or
      // archived proposal is 409 proposal_closed; a proposal
      // with no window is 409 conflict.
      const proposalId = body.proposal_id;
      if (typeof proposalId !== "string" || !UUID_RE.test(proposalId)) return json({ error: "invalid_proposal_id" }, 400);
      const { data: post } = await db.from("posts").select("id,group_id,author_id,type,status,title,data").eq("id", proposalId).maybeSingle();
      if (!post) return json({ error: "not_found" }, 404);
      const m = await requireMember(db, tok, post.group_id, false);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, post.group_id, "household_limits"))) return featureGate("household_limits");
      if (post.type !== "proposal") return json({ error: "not_a_proposal", detail: "only proposals can be checked against household limits" }, 400);
      if (post.status === "rejected" || post.status === "archived") return json({ error: "proposal_closed", detail: "a rejected or archived proposal cannot be checked" }, 409);
      const d = (post.data ?? {}) as { starts_at?: string; ends_at?: string };
      if (!d.starts_at || !d.ends_at) return json({ error: "conflict", detail: "proposal has no window to check" }, 409);
      const rules = await allLiveHouseholdLimits(db, post.group_id);
      const { data: confirmedPosts } = await db.from("posts").select("id,title,data").eq("group_id", post.group_id).eq("type", "proposal").eq("status", "confirmed").is("deleted_at", null);
      const confirmedList = ((confirmedPosts ?? []) as { id: string; title: string | null; data: Record<string, unknown> | null }[]);
      const goings = await firmGoingsByProposal(db, [...confirmedList.map((c) => c.id), post.id]);
      const limits = evaluateHouseholdLimits(rules, goings, confirmedList, post as { id: string; data: Record<string, unknown> | null });
      return json({ proposal_id: post.id, limits });
    }
    if (body.action === "propose-swap") {
      // Linked swaps (V3): propose swapping two task items
      // between their holders — "I'll cover Tuesday if you
      // cover Friday". Any active writer may propose; only the
      // two holders accept, and neither duty changes until both
      // have. Gated on the `linked_swaps` flag, after
      // permission, before validation. Post bucket (G14).
      // Audited (swap_proposed — swap + item + holder ids
      // only, never titles). Returns {swap} (201).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "linked_swaps"))) return featureGate("linked_swaps");
      const itemAId = body.item_a_id;
      const itemBId = body.item_b_id;
      if (typeof itemAId !== "string" || !UUID_RE.test(itemAId) || typeof itemBId !== "string" || !UUID_RE.test(itemBId)) return json({ error: "invalid_task_id", detail: "item_a_id and item_b_id must be task item ids" }, 400);
      if (itemAId === itemBId) return json({ error: "swap_same_item", detail: "a swap needs two different task items" }, 400);
      const { data: items } = await db.from("task_items").select("id,list_id,title,assignee_id,completed_at,deleted_at").in("id", [itemAId, itemBId]);
      const itemA = ((items ?? []) as TaskItemRow[]).find((r) => r.id === itemAId) ?? null;
      const itemB = ((items ?? []) as TaskItemRow[]).find((r) => r.id === itemBId) ?? null;
      if (!itemA || !itemB || itemA.deleted_at !== null || itemB.deleted_at !== null) return json({ error: "swap_item_not_found", detail: "both task items must exist in this group" }, 404);
      const { data: lists } = await db.from("task_lists").select("id,group_id,archived_at").in("id", [itemA.list_id, itemB.list_id]);
      const listA = ((lists ?? []) as TaskListRow[]).find((r) => r.id === itemA.list_id) ?? null;
      const listB = ((lists ?? []) as TaskListRow[]).find((r) => r.id === itemB.list_id) ?? null;
      if (!listA || !listB || listA.group_id !== groupId || listB.group_id !== groupId) return json({ error: "swap_item_not_found", detail: "both task items must exist in this group" }, 404);
      if (listA.archived_at !== null || listB.archived_at !== null) return json({ error: "task_list_archived", detail: "a swap cannot use a task from an archived list" }, 409);
      if (itemA.completed_at !== null || itemB.completed_at !== null) return json({ error: "task_completed", detail: "a swap cannot use a completed task" }, 409);
      if (!itemA.assignee_id || !itemB.assignee_id) return json({ error: "swap_item_unassigned", detail: "both task items must have a holder to swap" }, 400);
      if (itemA.assignee_id === itemB.assignee_id) return json({ error: "swap_same_holder", detail: "a swap needs two different holders" }, 400);
      const { data: holders } = await db.from("group_members").select("user_id,role").eq("group_id", groupId).in("user_id", [itemA.assignee_id, itemB.assignee_id]).eq("status", "active");
      const holderA = ((holders ?? []) as { user_id: string; role: string }[]).find((r) => r.user_id === itemA.assignee_id) ?? null;
      const holderB = ((holders ?? []) as { user_id: string; role: string }[]).find((r) => r.user_id === itemB.assignee_id) ?? null;
      if (!holderA || !holderB || !WRITER_ROLES.has(holderA.role) || !WRITER_ROLES.has(holderB.role)) return json({ error: "swap_invalid_holder", detail: "both holders must be active members who can accept" }, 400);
      const { data: busy } = await db.from("swaps").select("id").eq("group_id", groupId).eq("status", "proposed").or(`item_a_id.eq.${itemAId},item_b_id.eq.${itemAId},item_a_id.eq.${itemBId},item_b_id.eq.${itemBId}`).maybeSingle();
      if (busy) return json({ error: "swap_item_busy", detail: "one of these tasks is already in a pending swap" }, 409);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data: created, error } = await db.from("swaps").insert({ group_id: groupId, item_a_id: itemAId, item_b_id: itemBId, holder_a_id: itemA.assignee_id, holder_b_id: itemB.assignee_id, proposed_by: tok.user_id }).select().single();
      if (error || !created) {
        // A concurrent propose can win the pending-swap unique
        // index between the check above and this insert.
        if ((error as { code?: string } | null)?.code === "23505") return json({ error: "swap_item_busy", detail: "one of these tasks is already in a pending swap" }, 409);
        return json({ error: "swap_failed" }, 400);
      }
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "swap_proposed", target_id: (created as SwapRow).id, details: { swap_id: (created as SwapRow).id, item_a_id: itemAId, item_b_id: itemBId, holder_a_id: itemA.assignee_id, holder_b_id: itemB.assignee_id } });
      const [shaped] = await enrichSwaps(db, [created as SwapRow]);
      return json({ swap: shaped }, 201);
    }
    if (body.action === "accept-swap") {
      // Linked swaps (V3): accept your side of a pending swap.
      // Only the two holders, each their own side — anyone else
      // is 403. When the second side accepts, the server applies
      // the swap atomically (tryApplySwap: both assignees
      // exchange in one transaction). Gated on the
      // `linked_swaps` flag, after permission, before
      // validation. Post bucket (G14). Audited (swap_accepted
      // with swap_id + side; swap_applied on the apply).
      // Returns {swap, applied}.
      const swapId = body.swap_id;
      if (typeof swapId !== "string" || !UUID_RE.test(swapId)) return json({ error: "invalid_swap_id" }, 400);
      const { data: row } = await db.from("swaps").select("*").eq("id", swapId).maybeSingle();
      if (!row) return json({ error: "swap_not_found" }, 404);
      const swap = row as SwapRow;
      const m = await requirePermission(db, tok, swap.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, swap.group_id, "linked_swaps"))) return featureGate("linked_swaps");
      if (swap.status !== "proposed") return json({ error: "swap_closed", detail: `this swap is already ${swap.status}` }, 409);
      const side = tok.user_id === swap.holder_a_id ? "a" : tok.user_id === swap.holder_b_id ? "b" : null;
      if (!side) return json({ error: "forbidden", detail: "only the two holders can accept a swap" }, 403);
      const acceptedCol = side === "a" ? "accepted_a_at" : "accepted_b_at";
      if (swap[acceptedCol] !== null) {
        // My side is already accepted: the only thing left to
        // do is retry the apply, and only when both sides
        // accepted but the swap is still pending.
        if (swap.accepted_a_at !== null && swap.accepted_b_at !== null) return await tryApplySwap(db, tok, swap);
        return json({ error: "swap_already_accepted", detail: "you have already accepted this swap" }, 409);
      }
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${swap.group_id}`, RATE_LIMITS.post, "posts", { groupId: swap.group_id, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const now = new Date().toISOString();
      const { data: updated, error } = await db.from("swaps").update({ [acceptedCol]: now, updated_at: now }).eq("id", swapId).is(acceptedCol, null).select().single();
      if (error || !updated) return json({ error: "swap_already_accepted", detail: "you have already accepted this swap" }, 409);
      await db.from("audit_log").insert({ group_id: swap.group_id, actor_id: tok.user_id, action: "swap_accepted", target_id: swapId, details: { swap_id: swapId, side } });
      const fresh = updated as SwapRow;
      if (fresh.accepted_a_at !== null && fresh.accepted_b_at !== null) return await tryApplySwap(db, tok, fresh);
      const [shaped] = await enrichSwaps(db, [fresh]);
      return json({ swap: shaped, applied: false });
    }
    if (body.action === "decline-swap") {
      // Linked swaps (V3): either holder declines the whole
      // pending swap — nothing changes, the duties stay with
      // their holders. Gated on the `linked_swaps` flag, after
      // permission, before validation. Post bucket (G14).
      // Audited (swap_declined). Returns {swap}.
      const swapId = body.swap_id;
      if (typeof swapId !== "string" || !UUID_RE.test(swapId)) return json({ error: "invalid_swap_id" }, 400);
      const { data: row } = await db.from("swaps").select("*").eq("id", swapId).maybeSingle();
      if (!row) return json({ error: "swap_not_found" }, 404);
      const swap = row as SwapRow;
      const m = await requirePermission(db, tok, swap.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, swap.group_id, "linked_swaps"))) return featureGate("linked_swaps");
      if (swap.status !== "proposed") return json({ error: "swap_closed", detail: `this swap is already ${swap.status}` }, 409);
      if (tok.user_id !== swap.holder_a_id && tok.user_id !== swap.holder_b_id) return json({ error: "forbidden", detail: "only the two holders can decline a swap" }, 403);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${swap.group_id}`, RATE_LIMITS.post, "posts", { groupId: swap.group_id, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const now = new Date().toISOString();
      const { data: updated, error } = await db.from("swaps").update({ status: "declined", closed_by: tok.user_id, closed_at: now, updated_at: now }).eq("id", swapId).eq("status", "proposed").select().single();
      if (error || !updated) return json({ error: "swap_closed", detail: "this swap is already closed" }, 409);
      await db.from("audit_log").insert({ group_id: swap.group_id, actor_id: tok.user_id, action: "swap_declined", target_id: swapId, details: { swap_id: swapId } });
      const [shaped] = await enrichSwaps(db, [updated as SwapRow]);
      return json({ swap: shaped });
    }
    if (body.action === "cancel-swap") {
      // Linked swaps (V3): the proposer cancels their own
      // pending swap, or Owner/Admin cancels any pending swap.
      // Gated on the `linked_swaps` flag, after permission,
      // before validation. Post bucket (G14). Audited
      // (swap_cancelled). Returns {swap}.
      const swapId = body.swap_id;
      if (typeof swapId !== "string" || !UUID_RE.test(swapId)) return json({ error: "invalid_swap_id" }, 400);
      const { data: row } = await db.from("swaps").select("*").eq("id", swapId).maybeSingle();
      if (!row) return json({ error: "swap_not_found" }, 404);
      const swap = row as SwapRow;
      const m = await requireMember(db, tok, swap.group_id, true);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, swap.group_id, "linked_swaps"))) return featureGate("linked_swaps");
      if (swap.status !== "proposed") return json({ error: "swap_closed", detail: `this swap is already ${swap.status}` }, 409);
      const isManager = (m as MemberRow).role === "Owner" || (m as MemberRow).role === "Admin";
      if (tok.user_id !== swap.proposed_by && !isManager) return json({ error: "forbidden", detail: "only the proposer or a group Owner/Admin can cancel a swap" }, 403);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${swap.group_id}`, RATE_LIMITS.post, "posts", { groupId: swap.group_id, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const now = new Date().toISOString();
      const { data: updated, error } = await db.from("swaps").update({ status: "cancelled", closed_by: tok.user_id, closed_at: now, updated_at: now }).eq("id", swapId).eq("status", "proposed").select().single();
      if (error || !updated) return json({ error: "swap_closed", detail: "this swap is already closed" }, 409);
      await db.from("audit_log").insert({ group_id: swap.group_id, actor_id: tok.user_id, action: "swap_cancelled", target_id: swapId, details: { swap_id: swapId } });
      const [shaped] = await enrichSwaps(db, [updated as SwapRow]);
      return json({ swap: shaped });
    }
    if (body.action === "list-swaps") {
      // Linked swaps (V3), read-only: the group's swaps
      // (pending first, then closed, newest first) with item
      // titles and holder names, plus the active members and
      // the live task items for the propose picker. Any active
      // member incl. Observer. NOT gated — the whole group sees
      // pending swaps (the duties are group-visible task items;
      // the protection is the both-accept gate, not secrecy).
      // Not rate-limited: reads are not limited (G14).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      const { data: rows } = await db.from("swaps").select("*").eq("group_id", groupId).order("created_at", { ascending: false }).limit(100);
      const all = ((rows ?? []) as SwapRow[]);
      const pending = all.filter((r) => r.status === "proposed");
      const closed = all.filter((r) => r.status !== "proposed");
      const swaps = await enrichSwaps(db, [...pending, ...closed]);
      const { data: members } = await db.from("group_members").select("user_id,role").eq("group_id", groupId).eq("status", "active");
      const memberRows = ((members ?? []) as { user_id: string; role: string }[]);
      const names = await fetchNames(db, memberRows.map((r) => r.user_id));
      const membersOut = memberRows.map((r) => ({ id: r.user_id, display_name: names.get(r.user_id) ?? r.user_id, role: r.role }));
      const { data: lists } = await db.from("task_lists").select("id,title").eq("group_id", groupId).is("archived_at", null);
      const listRows = ((lists ?? []) as { id: string; title: string }[]);
      const listTitles = new Map(listRows.map((l) => [l.id, l.title]));
      let tasksOut: { id: string; list_id: string; list_title: string | null; title: string; assignee_id: string | null; assignee_name: string | null; completed: boolean }[] = [];
      if (listRows.length > 0) {
        const { data: items } = await db.from("task_items").select("id,list_id,title,assignee_id,completed_at").in("list_id", listRows.map((l) => l.id)).is("deleted_at", null).order("created_at", { ascending: true });
        const itemRows = ((items ?? []) as { id: string; list_id: string; title: string; assignee_id: string | null; completed_at: string | null }[]);
        const assigneeIds = [...new Set(itemRows.map((r) => r.assignee_id).filter((x): x is string => typeof x === "string"))];
        const assigneeNames = await fetchNames(db, assigneeIds);
        tasksOut = itemRows.map((r) => ({ id: r.id, list_id: r.list_id, list_title: listTitles.get(r.list_id) ?? null, title: r.title, assignee_id: r.assignee_id, assignee_name: r.assignee_id ? (assigneeNames.get(r.assignee_id) ?? null) : null, completed: r.completed_at !== null }));
      }
      return json({ group_id: groupId, swaps, members: membersOut, tasks: tasksOut });
    }
    if (body.action === "set-task-backup") {
      // Handovers (V3): set (or clear) the named backup for a duty
      // (a task item) — the person who covers if the holder can't.
      // Any active writer; the backup must be an active writer
      // member and not the holder (400 invalid_backup); omit
      // backup_id (or null) to clear — clearing with no backup set
      // is 404 task_backup_not_found. While a handover is pending
      // for the item the backup cannot change (409
      // handover_pending). Gated on the `handovers` flag, after
      // permission, before validation. Post bucket (G14). Audited
      // (task_backup_set / task_backup_cleared, ids only).
      // Returns {task} with backup_id + backup_name.
      const itemId = body.item_id;
      if (typeof itemId !== "string" || !UUID_RE.test(itemId)) return json({ error: "invalid_task_id" }, 400);
      const { data: item } = await db.from("task_items").select("*").eq("id", itemId).is("deleted_at", null).maybeSingle();
      if (!item) return json({ error: "task_not_found" }, 404);
      const it = item as TaskItemRow;
      const { data: list } = await db.from("task_lists").select("group_id,archived_at").eq("id", it.list_id).maybeSingle();
      if (!list) return json({ error: "task_not_found" }, 404);
      const groupId = (list as { group_id: string }).group_id;
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "handovers"))) return featureGate("handovers");
      const backupId = body.backup_id !== undefined && body.backup_id !== null ? body.backup_id : null;
      if (backupId !== null) {
        if (typeof backupId !== "string" || !UUID_RE.test(backupId)) return json({ error: "invalid_backup", detail: "backup_id must be a member id" }, 400);
        if (backupId === it.assignee_id) return json({ error: "invalid_backup", detail: "the backup cannot be the holder" }, 400);
        const { data: bmem } = await db.from("group_members").select("user_id,role").eq("group_id", groupId).eq("user_id", backupId).eq("status", "active").maybeSingle();
        if (!bmem || !WRITER_ROLES.has((bmem as { role: string }).role)) return json({ error: "invalid_backup", detail: "the backup must be an active member who can accept" }, 400);
      }
      if ((list as { archived_at: string | null }).archived_at !== null) return json({ error: "task_list_archived", detail: "this task list is archived" }, 409);
      const { data: pendingHo } = await db.from("handovers").select("id").eq("item_id", itemId).eq("status", "proposed").maybeSingle();
      if (pendingHo) return json({ error: "handover_pending", detail: "this duty has a pending handover — the backup cannot change while it is pending" }, 409);
      if (backupId === null && it.backup_id === null) return json({ error: "task_backup_not_found", detail: "this duty has no backup to clear" }, 404);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data, error } = await db.from("task_items").update({ backup_id: backupId }).eq("id", itemId).select().single();
      if (error || !data) return json({ error: "set_task_backup_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: backupId ? "task_backup_set" : "task_backup_cleared", target_id: itemId, details: { list_id: it.list_id, backup_id: backupId } });
      const names = await fetchNames(db, [tok.user_id, (data as TaskItemRow).created_by, (data as TaskItemRow).assignee_id ?? "", (data as TaskItemRow).backup_id ?? "", (data as TaskItemRow).completed_by ?? ""]);
      return json({ task: shapeTaskItem(data as TaskItemRow, names) });
    }
    if (body.action === "propose-handover") {
      // Handovers (V3): propose handing a duty to its named
      // backup. The holder, or the group Owner/Admin, may
      // propose; anyone else is 403. The duty must be live,
      // uncompleted, in a live list, assigned (400
      // handover_no_holder) and have a backup set (409
      // handover_no_backup); the backup must still be an active
      // writer (409 handover_backup_unavailable); no other
      // handover may be pending for the item (409
      // handover_item_busy). Until the backup accepts, the
      // holder stays the holder and the handover is pending.
      // An Observer-held duty CAN be handed over by the Owner,
      // because only the backup accepts. Gated on the
      // `handovers` flag, after permission, before validation.
      // Post bucket (G14). Audited (handover_proposed —
      // handover + item + holder + backup ids only, never
      // titles). Returns {handover} (201).
      const itemId = body.item_id;
      if (typeof itemId !== "string" || !UUID_RE.test(itemId)) return json({ error: "invalid_task_id" }, 400);
      const { data: item } = await db.from("task_items").select("*").eq("id", itemId).is("deleted_at", null).maybeSingle();
      if (!item) return json({ error: "task_not_found" }, 404);
      const it = item as TaskItemRow;
      const { data: list } = await db.from("task_lists").select("group_id,archived_at").eq("id", it.list_id).maybeSingle();
      if (!list) return json({ error: "task_not_found" }, 404);
      const groupId = (list as { group_id: string }).group_id;
      const m = await requirePermission(db, tok, groupId, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "handovers"))) return featureGate("handovers");
      const isManager = (m as MemberRow).role === "Owner" || (m as MemberRow).role === "Admin";
      if (tok.user_id !== it.assignee_id && !isManager) return json({ error: "forbidden", detail: "only the holder or a group Owner/Admin can propose a handover" }, 403);
      if ((list as { archived_at: string | null }).archived_at !== null) return json({ error: "task_list_archived", detail: "this task list is archived" }, 409);
      if (it.completed_at !== null) return json({ error: "task_completed", detail: "a handover cannot move a completed duty" }, 409);
      if (!it.assignee_id) return json({ error: "handover_no_holder", detail: "an unassigned duty has no holder to hand over" }, 400);
      if (!it.backup_id) return json({ error: "handover_no_backup", detail: "this duty has no named backup yet" }, 409);
      const { data: bmem } = await db.from("group_members").select("user_id,role").eq("group_id", groupId).eq("user_id", it.backup_id).eq("status", "active").maybeSingle();
      if (!bmem || !WRITER_ROLES.has((bmem as { role: string }).role)) return json({ error: "handover_backup_unavailable", detail: "the named backup can no longer accept" }, 409);
      const { data: busy } = await db.from("handovers").select("id").eq("item_id", itemId).eq("status", "proposed").maybeSingle();
      if (busy) return json({ error: "handover_item_busy", detail: "this duty is already in a pending handover" }, 409);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data: created, error } = await db.from("handovers").insert({ group_id: groupId, item_id: itemId, holder_id: it.assignee_id, backup_id: it.backup_id, proposed_by: tok.user_id }).select().single();
      if (error || !created) {
        // A concurrent propose can win the pending-handover
        // unique index between the check above and this insert.
        if ((error as { code?: string } | null)?.code === "23505") return json({ error: "handover_item_busy", detail: "this duty is already in a pending handover" }, 409);
        return json({ error: "handover_failed" }, 400);
      }
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "handover_proposed", target_id: (created as HandoverRow).id, details: { handover_id: (created as HandoverRow).id, item_id: itemId, holder_id: it.assignee_id, backup_id: it.backup_id } });
      const [shaped] = await enrichHandovers(db, [created as HandoverRow]);
      return json({ handover: shaped }, 201);
    }
    if (body.action === "accept-handover") {
      // Handovers (V3): accept a pending handover — only the
      // named backup, 403 otherwise. Records the accept, then
      // applies the transfer atomically (tryApplyHandover: the
      // assignee becomes the backup, the old holder becomes the
      // backup when still an active writer, else the backup is
      // cleared). A closed handover is 409 handover_closed;
      // re-accepting while proposed retries the apply (the
      // failed-apply case). Gated on the `handovers` flag, after
      // permission, before validation. Post bucket (G14).
      // Audited (handover_accepted; handover_transferred on
      // the apply). Returns {handover, applied}.
      const handoverId = body.handover_id;
      if (typeof handoverId !== "string" || !UUID_RE.test(handoverId)) return json({ error: "invalid_handover_id" }, 400);
      const { data: row } = await db.from("handovers").select("*").eq("id", handoverId).maybeSingle();
      if (!row) return json({ error: "handover_not_found" }, 404);
      const ho = row as HandoverRow;
      const m = await requirePermission(db, tok, ho.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, ho.group_id, "handovers"))) return featureGate("handovers");
      if (ho.status !== "proposed") return json({ error: "handover_closed", detail: `this handover is already ${ho.status}` }, 409);
      if (tok.user_id !== ho.backup_id) return json({ error: "forbidden", detail: "only the named backup can accept a handover" }, 403);
      if (ho.accepted_at !== null) return await tryApplyHandover(db, tok, ho);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${ho.group_id}`, RATE_LIMITS.post, "posts", { groupId: ho.group_id, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const now = new Date().toISOString();
      const { data: updated, error } = await db.from("handovers").update({ accepted_at: now, updated_at: now }).eq("id", handoverId).is("accepted_at", null).select().single();
      if (error || !updated) return json({ error: "handover_already_accepted", detail: "you have already accepted this handover" }, 409);
      await db.from("audit_log").insert({ group_id: ho.group_id, actor_id: tok.user_id, action: "handover_accepted", target_id: handoverId, details: { handover_id: handoverId } });
      return await tryApplyHandover(db, tok, updated as HandoverRow);
    }
    if (body.action === "decline-handover") {
      // Handovers (V3): the named backup declines a pending
      // handover — nothing changes, the duty stays with its
      // holder. Gated on the `handovers` flag, after
      // permission, before validation. Post bucket (G14).
      // Audited (handover_declined). Returns {handover}.
      const handoverId = body.handover_id;
      if (typeof handoverId !== "string" || !UUID_RE.test(handoverId)) return json({ error: "invalid_handover_id" }, 400);
      const { data: row } = await db.from("handovers").select("*").eq("id", handoverId).maybeSingle();
      if (!row) return json({ error: "handover_not_found" }, 404);
      const ho = row as HandoverRow;
      const m = await requirePermission(db, tok, ho.group_id, "board", "write");
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, ho.group_id, "handovers"))) return featureGate("handovers");
      if (ho.status !== "proposed") return json({ error: "handover_closed", detail: `this handover is already ${ho.status}` }, 409);
      if (tok.user_id !== ho.backup_id) return json({ error: "forbidden", detail: "only the named backup can decline a handover" }, 403);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${ho.group_id}`, RATE_LIMITS.post, "posts", { groupId: ho.group_id, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const now = new Date().toISOString();
      const { data: updated, error } = await db.from("handovers").update({ status: "declined", closed_by: tok.user_id, closed_at: now, updated_at: now }).eq("id", handoverId).eq("status", "proposed").select().single();
      if (error || !updated) return json({ error: "handover_closed", detail: "this handover is already closed" }, 409);
      await db.from("audit_log").insert({ group_id: ho.group_id, actor_id: tok.user_id, action: "handover_declined", target_id: handoverId, details: { handover_id: handoverId } });
      const [shaped] = await enrichHandovers(db, [updated as HandoverRow]);
      return json({ handover: shaped });
    }
    if (body.action === "cancel-handover") {
      // Handovers (V3): the proposer cancels their own pending
      // handover, or Owner/Admin cancels any pending handover.
      // Gated on the `handovers` flag, after permission, before
      // validation. Post bucket (G14). Audited
      // (handover_cancelled). Returns {handover}.
      const handoverId = body.handover_id;
      if (typeof handoverId !== "string" || !UUID_RE.test(handoverId)) return json({ error: "invalid_handover_id" }, 400);
      const { data: row } = await db.from("handovers").select("*").eq("id", handoverId).maybeSingle();
      if (!row) return json({ error: "handover_not_found" }, 404);
      const ho = row as HandoverRow;
      const m = await requireMember(db, tok, ho.group_id, true);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, ho.group_id, "handovers"))) return featureGate("handovers");
      if (ho.status !== "proposed") return json({ error: "handover_closed", detail: `this handover is already ${ho.status}` }, 409);
      const isManager = (m as MemberRow).role === "Owner" || (m as MemberRow).role === "Admin";
      if (tok.user_id !== ho.proposed_by && !isManager) return json({ error: "forbidden", detail: "only the proposer or a group Owner/Admin can cancel a handover" }, 403);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${ho.group_id}`, RATE_LIMITS.post, "posts", { groupId: ho.group_id, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const now = new Date().toISOString();
      const { data: updated, error } = await db.from("handovers").update({ status: "cancelled", closed_by: tok.user_id, closed_at: now, updated_at: now }).eq("id", handoverId).eq("status", "proposed").select().single();
      if (error || !updated) return json({ error: "handover_closed", detail: "this handover is already closed" }, 409);
      await db.from("audit_log").insert({ group_id: ho.group_id, actor_id: tok.user_id, action: "handover_cancelled", target_id: handoverId, details: { handover_id: handoverId } });
      const [shaped] = await enrichHandovers(db, [updated as HandoverRow]);
      return json({ handover: shaped });
    }
    if (body.action === "list-handovers") {
      // Handovers (V3), read-only: the group's handovers
      // (pending first, then closed, newest first) with duty
      // titles and holder/backup names, plus the uncovered-duty
      // alert (one entry per live, uncompleted duty with no
      // holder, a holder who left, a backup who cannot accept,
      // or a declined handover whose backup is still the duty's
      // backup), plus the active members and the live task items
      // for the propose picker. Any active member incl.
      // Observer. NOT gated — the whole group sees pending
      // handovers and uncovered duties (the duties are
      // group-visible task items; the protection is the accept
      // gate, not secrecy). Not rate-limited: reads are not
      // limited (G14).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      const { data: rows } = await db.from("handovers").select("*").eq("group_id", groupId).order("created_at", { ascending: false }).limit(100);
      const all = ((rows ?? []) as HandoverRow[]);
      const pending = all.filter((r) => r.status === "proposed");
      const closed = all.filter((r) => r.status !== "proposed");
      const handovers = await enrichHandovers(db, [...pending, ...closed]);
      const { data: members } = await db.from("group_members").select("user_id,role").eq("group_id", groupId).eq("status", "active");
      const memberRows = ((members ?? []) as { user_id: string; role: string }[]);
      const names = await fetchNames(db, memberRows.map((r) => r.user_id));
      const membersOut = memberRows.map((r) => ({ id: r.user_id, display_name: names.get(r.user_id) ?? r.user_id, role: r.role }));
      const { data: lists } = await db.from("task_lists").select("id,title").eq("group_id", groupId).is("archived_at", null);
      const listRows = ((lists ?? []) as { id: string; title: string }[]);
      const listTitles = new Map(listRows.map((l) => [l.id, l.title]));
      let tasksOut: { id: string; list_id: string; list_title: string | null; title: string; assignee_id: string | null; assignee_name: string | null; backup_id: string | null; backup_name: string | null; completed: boolean }[] = [];
      if (listRows.length > 0) {
        const { data: items } = await db.from("task_items").select("id,list_id,title,assignee_id,backup_id,completed_at").in("list_id", listRows.map((l) => l.id)).is("deleted_at", null).order("created_at", { ascending: true });
        const itemRows = ((items ?? []) as { id: string; list_id: string; title: string; assignee_id: string | null; backup_id: string | null; completed_at: string | null }[]);
        const assigneeIds = [...new Set(itemRows.flatMap((r) => [r.assignee_id, r.backup_id]).filter((x): x is string => typeof x === "string"))];
        const assigneeNames = await fetchNames(db, assigneeIds);
        tasksOut = itemRows.map((r) => ({ id: r.id, list_id: r.list_id, list_title: listTitles.get(r.list_id) ?? null, title: r.title, assignee_id: r.assignee_id, assignee_name: r.assignee_id ? (assigneeNames.get(r.assignee_id) ?? null) : null, backup_id: r.backup_id, backup_name: r.backup_id ? (assigneeNames.get(r.backup_id) ?? null) : null, completed: r.completed_at !== null }));
      }
      const uncovered = await computeUncovered(db, groupId);
      return json({ group_id: groupId, handovers, uncovered, members: membersOut, tasks: tasksOut });
    }
    if (body.action === "add-help-offer") {
      // Help matching (V3): add one help label to the caller's
      // OWN private offers list for the group ("lift", "meal
      // delivery", "pet visit"). Any active member, Observer
      // included — an offer is the owner's own data, like an
      // interest (the set-limits / add-interest precedent). A
      // read-scope API token is refused 403: this is a write,
      // and a read-scope token is refused on every write.
      // Gated on the `help_matching` flag, after permission,
      // before validation. G14 post bucket. The offer is 1-100
      // chars after trim (400 invalid_help_offer, never
      // silently fixed). A normalised duplicate for the same
      // user+group is 409 help_offer_exists. At most 20 live
      // offers per person per group (400
      // help_offer_limit_reached). Audited (help_offer_added,
      // the offer id only — never the offer text). Returns
      // {offer} — the shaped row, 201.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      if (tok.kind === "api" && !(tok.scopes ?? []).includes("write")) return json({ error: "forbidden", detail: "this API token has read scope only" }, 403);
      if (!(await featureEnabled(db, groupId, "help_matching"))) return featureGate("help_matching");
      const offer = typeof body.offer === "string" ? body.offer.trim() : "";
      if (typeof body.offer !== "string" || offer === "" || offer.length > 100) return json({ error: "invalid_help_offer", detail: "an offer is 1-100 characters" }, 400);
      const { data: mine } = await db.from("help_offers").select("id,offer").eq("group_id", groupId).eq("user_id", tok.user_id).is("deleted_at", null);
      const rows = ((mine ?? []) as { id: string; offer: string }[]);
      if (rows.some((r) => normaliseHelp(r.offer) === normaliseHelp(offer))) return json({ error: "help_offer_exists", detail: "that help is already on your offers list" }, 409);
      if (rows.length >= HELP_MAX_LIVE) return json({ error: "help_offer_limit_reached", detail: "a person can have at most 20 live offers per group — remove one first" }, 400);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data, error } = await db.from("help_offers").insert({ group_id: groupId, user_id: tok.user_id, offer }).select().single();
      if (error || !data) return json({ error: "help_offer_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "help_offer_added", target_id: (data as HelpOfferRow).id, details: { offer_id: (data as HelpOfferRow).id } });
      return json({ offer: shapeHelpOffer(data as HelpOfferRow) }, 201);
    }
    if (body.action === "remove-help-offer") {
      // Help matching (V3): remove one live offer from the
      // caller's OWN list (soft-delete). Own row only — an
      // Owner can never learn another member's offer id
      // (list-help-offers returns own rows only), so
      // Owner/Admin removal of another's offer is
      // unreachable by design. Gated on the `help_matching`
      // flag. Post bucket (G14). A missing, already-removed,
      // or not-own offer is 404 help_offer_not_found (never
      // distinguish "not yours" from "not there" — the id
      // alone must not leak another member's offers).
      // Audited (help_offer_removed, the offer id only).
      // Returns {removed: true}.
      const offerId = body.offer_id;
      if (typeof offerId !== "string" || !UUID_RE.test(offerId)) return json({ error: "invalid_offer_id" }, 400);
      const { data: row } = await db.from("help_offers").select("id,group_id,user_id,deleted_at").eq("id", offerId).maybeSingle();
      if (!row || (row as HelpOfferRow).deleted_at !== null) return json({ error: "help_offer_not_found" }, 404);
      const groupId = (row as HelpOfferRow).group_id;
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      if (tok.kind === "api" && !(tok.scopes ?? []).includes("write")) return json({ error: "forbidden", detail: "this API token has read scope only" }, 403);
      if (!(await featureEnabled(db, groupId, "help_matching"))) return featureGate("help_matching");
      if ((row as HelpOfferRow).user_id !== tok.user_id) return json({ error: "help_offer_not_found" }, 404);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { error } = await db.from("help_offers").update({ deleted_at: new Date().toISOString(), updated_at: new Date().toISOString() }).eq("id", offerId).is("deleted_at", null);
      if (error) return json({ error: "help_offer_remove_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "help_offer_removed", target_id: offerId, details: { offer_id: offerId } });
      return json({ removed: true });
    }
    if (body.action === "list-help-offers") {
      // Help matching (V3), read-only: the caller's OWN
      // offers (each with matching_open_requests — how many
      // open requests from OTHER members match it), the open
      // requests matching the caller's offers (help +
      // details + needed_at, the requester's own words —
      // but NEVER the requester's name or id until the
      // caller confirms that match), and the caller's
      // confirmed matches (with requester names — the
      // introduction already happened). Any active member
      // incl. Observer. Gated on the `help_matching` flag,
      // after permission, before the query. Not rate-limited:
      // reads are not limited (G14). Privacy is the feature:
      // an unconfirmed request never names its requester,
      // and a confirmed match names them only to the two
      // parties. Offers are ordered by created_at asc;
      // matching requests by created_at asc (the longest-
      // waiting ask first); confirmed matches by
      // confirmed_at asc.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "help_matching"))) return featureGate("help_matching");
      const offers = await allLiveHelpOffers(db, groupId);
      const requests = await allHelpRequests(db, groupId);
      const matches = await allHelpMatches(db, groupId);
      const mine = offers.filter((r) => r.user_id === tok.user_id);
      const open = requests.filter((r) => r.status === "open");
      const myMatches = new Map(matches.filter((x) => offers.some((o) => o.id === x.offer_id && o.user_id === tok.user_id)).map((x) => [x.request_id + "|" + x.offer_id, x]));
      const offersOut = mine.map((o) => ({
        ...shapeHelpOffer(o),
        matching_open_requests: open.filter((r) => r.user_id !== tok.user_id && normaliseHelp(r.help) === normaliseHelp(o.offer)).length,
      }));
      const matchingRequests = open
        .filter((r) => r.user_id !== tok.user_id && mine.some((o) => normaliseHelp(r.help) === normaliseHelp(o.offer)))
        .map((r) => {
          const offer = mine.find((o) => normaliseHelp(r.help) === normaliseHelp(o.offer))!;
          const match = myMatches.get(r.id + "|" + offer.id);
          return { request_id: r.id, help: r.help, details: r.details, needed_at: r.needed_at, offer_id: offer.id, offer: offer.offer, confirmed_by_me: match !== undefined, requester_name: null as string | null, created_at: r.created_at };
        });
      // Names for confirmed matches only — fetch the
      // requesters' display names; unconfirmed entries keep
      // requester_name null and carry no requester id.
      const confirmedReqIds = matchingRequests.filter((r) => r.confirmed_by_me).map((r) => r.request_id);
      if (confirmedReqIds.length > 0) {
        const reqById = new Map(requests.filter((r) => confirmedReqIds.includes(r.id)).map((r) => [r.id, r]));
        const names = await fetchNames(db, [...reqById.values()].map((r) => r.user_id));
        for (const mr of matchingRequests) {
          if (mr.confirmed_by_me) {
            const req = reqById.get(mr.request_id);
            mr.requester_name = req ? (names.get(req.user_id) ?? null) : null;
          }
        }
      }
      const confirmedOut: { request_id: string; help: string; details: string | null; needed_at: string | null; request_status: string; requester_name: string | null; confirmed_at: string }[] = [];
      if (myMatches.size > 0) {
        const reqById = new Map(requests.map((r) => [r.id, r]));
        const names = await fetchNames(db, [...myMatches.values()].map((x) => reqById.get(x.request_id)?.user_id).filter((x): x is string => typeof x === "string"));
        for (const x of [...myMatches.values()].sort((a, b) => a.confirmed_at.localeCompare(b.confirmed_at))) {
          const req = reqById.get(x.request_id);
          if (!req) continue;
          confirmedOut.push({ request_id: req.id, help: req.help, details: req.details, needed_at: req.needed_at, request_status: req.status, requester_name: names.get(req.user_id) ?? null, confirmed_at: x.confirmed_at });
        }
      }
      return json({ group_id: groupId, offers: offersOut, matching_requests: matchingRequests, confirmed_matches: confirmedOut });
    }
    if (body.action === "request-help") {
      // Help matching (V3): post a help request — the kind of
      // help needed (a free-text label, 1-100 chars, the SAME
      // kind of label as an offer and the matching key),
      // optional details (a 1-200 char sentence: what and
      // when), and an optional needed_at (a future time).
      // Any active member incl. Observer — a request is the
      // requester's own declaration, like an interest. A
      // read-scope API token is refused 403. Gated on the
      // `help_matching` flag, after permission, before
      // validation. G14 post bucket. Audited (help_requested,
      // the request id only — never the help text or the
      // details). Returns {request} — the shaped row with
      // match_count 0 and no confirmed matches yet, 201.
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      if (tok.kind === "api" && !(tok.scopes ?? []).includes("write")) return json({ error: "forbidden", detail: "this API token has read scope only" }, 403);
      if (!(await featureEnabled(db, groupId, "help_matching"))) return featureGate("help_matching");
      const help = typeof body.help === "string" ? body.help.trim() : "";
      if (typeof body.help !== "string" || help === "" || help.length > 100) return json({ error: "invalid_help", detail: "the help needed is 1-100 characters" }, 400);
      let details: string | null = null;
      if (body.details !== undefined && body.details !== null) {
        if (typeof body.details !== "string") return json({ error: "invalid_help_details", detail: "details is 1-200 characters" }, 400);
        const d = body.details.trim();
        if (d.length > 200) return json({ error: "invalid_help_details", detail: "details is 1-200 characters" }, 400);
        details = d === "" ? null : d;
      }
      let neededAt: string | null = null;
      if (body.needed_at !== undefined && body.needed_at !== null) {
        if (typeof body.needed_at !== "string" || Number.isNaN(Date.parse(body.needed_at))) return json({ error: "invalid_needed_at", detail: "needed_at must be an ISO time" }, 400);
        const t = Date.parse(body.needed_at);
        if (t <= Date.now()) return json({ error: "invalid_needed_at", detail: "needed_at must be in the future" }, 400);
        neededAt = new Date(t).toISOString();
      }
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data, error } = await db.from("help_requests").insert({ group_id: groupId, user_id: tok.user_id, help, details, needed_at: neededAt, status: "open" }).select().single();
      if (error || !data) return json({ error: "help_request_failed" }, 400);
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "help_requested", target_id: (data as HelpRequestRow).id, details: { request_id: (data as HelpRequestRow).id } });
      return json({ request: shapeHelpRequest(data as HelpRequestRow, 0, []) }, 201);
    }
    if (body.action === "list-help-requests") {
      // Help matching (V3), read-only: the caller's OWN help
      // requests (open first, then closed newest first, cap
      // 100), each with match_count — how many OTHER members
      // have a live offer matching it (never names, never
      // user ids) — and confirmed_matches (the offerer's name
      // + offer text + confirmed_at, only after that offerer
      // confirmed). A request from anyone else is never in
      // this response, matched or not. Any active member
      // incl. Observer. Gated on the `help_matching` flag,
      // after permission, before the query. Not rate-limited:
      // reads are not limited (G14).
      const groupId = body.group_id;
      if (typeof groupId !== "string" || !UUID_RE.test(groupId)) return json({ error: "invalid_group_id" }, 400);
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      if (!(await featureEnabled(db, groupId, "help_matching"))) return featureGate("help_matching");
      const offers = await allLiveHelpOffers(db, groupId);
      const requests = await allHelpRequests(db, groupId);
      const matches = await allHelpMatches(db, groupId);
      const mine = requests.filter((r) => r.user_id === tok.user_id);
      // Offer rows for confirmed matches may be soft-deleted
      // since (an offer removed after confirming) — fetch by
      // id without the live filter so the introduction keeps
      // its offer text.
      const matchOfferIds = [...new Set(matches.filter((x) => mine.some((r) => r.id === x.request_id)).map((x) => x.offer_id))];
      let offerById = new Map<string, HelpOfferRow>();
      if (matchOfferIds.length > 0) {
        const { data: orows } = await db.from("help_offers").select("id,group_id,user_id,offer,created_at,updated_at,deleted_at").in("id", matchOfferIds);
        offerById = new Map(((orows ?? []) as HelpOfferRow[]).map((o) => [o.id, o]));
      }
      const offererIds = [...new Set(matchOfferIds.map((id) => offerById.get(id)?.user_id).filter((x): x is string => typeof x === "string"))];
      const names = await fetchNames(db, offererIds);
      const out = mine.map((r) => {
        const others = new Set(offers.filter((o) => o.user_id !== tok.user_id && normaliseHelp(o.offer) === normaliseHelp(r.help)).map((o) => o.user_id));
        const confirmed = matches
          .filter((x) => x.request_id === r.id)
          .sort((a, b) => a.confirmed_at.localeCompare(b.confirmed_at))
          .map((x) => {
            const o = offerById.get(x.offer_id);
            return { offerer_name: o ? (names.get(o.user_id) ?? null) : null, offer: o ? o.offer : null, confirmed_at: x.confirmed_at };
          })
          .filter((c): c is { offerer_name: string | null; offer: string; confirmed_at: string } => c.offer !== null);
        return shapeHelpRequest(r, others.size, confirmed);
      });
      return json({ group_id: groupId, requests: out });
    }
    if (body.action === "close-help-request") {
      // Help matching (V3): close the caller's OWN open
      // request as fulfilled (got the help) or withdrawn (no
      // longer needed). Own row only — anyone else's request
      // is 404 help_request_not_found (never distinguish
      // "not yours" from "not there"). The outcome must be
      // fulfilled | withdrawn (400 invalid_outcome); an
      // already-closed request is 409 help_request_closed.
      // The status guard sits in the UPDATE so a concurrent
      // double-close cannot both land. Gated on the
      // `help_matching` flag. Post bucket (G14). Audited
      // (help_request_closed, request id + outcome — the
      // outcome is an enum, never a private reason).
      // Returns {request}.
      const requestId = body.request_id;
      if (typeof requestId !== "string" || !UUID_RE.test(requestId)) return json({ error: "invalid_request_id" }, 400);
      const { data: row } = await db.from("help_requests").select("id,group_id,user_id,status").eq("id", requestId).maybeSingle();
      if (!row) return json({ error: "help_request_not_found" }, 404);
      const groupId = (row as HelpRequestRow).group_id;
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      if (tok.kind === "api" && !(tok.scopes ?? []).includes("write")) return json({ error: "forbidden", detail: "this API token has read scope only" }, 403);
      if (!(await featureEnabled(db, groupId, "help_matching"))) return featureGate("help_matching");
      if ((row as HelpRequestRow).user_id !== tok.user_id) return json({ error: "help_request_not_found" }, 404);
      const outcome = body.outcome;
      if (outcome !== "fulfilled" && outcome !== "withdrawn") return json({ error: "invalid_outcome", detail: "outcome is fulfilled or withdrawn" }, 400);
      if ((row as HelpRequestRow).status !== "open") return json({ error: "help_request_closed", detail: "this request is already closed" }, 409);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data, error } = await db.from("help_requests").update({ status: outcome, updated_at: new Date().toISOString() }).eq("id", requestId).eq("status", "open").select();
      if (error || !data || (data as HelpRequestRow[]).length === 0) return json({ error: "help_request_closed", detail: "this request is already closed" }, 409);
      const closed = (data as HelpRequestRow[])[0];
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "help_request_closed", target_id: requestId, details: { request_id: requestId, outcome } });
      const offers = await allLiveHelpOffers(db, groupId);
      const matches = await allHelpMatches(db, groupId);
      const others = new Set(offers.filter((o) => o.user_id !== tok.user_id && normaliseHelp(o.offer) === normaliseHelp(closed.help)).map((o) => o.user_id));
      const confirmed = await helpConfirmedForRequest(db, matches, closed.id);
      return json({ request: shapeHelpRequest(closed, others.size, confirmed) });
    }
    if (body.action === "confirm-help-match") {
      // Help matching (V3): ONLY the offerer confirms they
      // will help this request with this offer — the
      // confirm-before-contact gate. Anyone else, a
      // non-matching request, a removed offer, or an offer
      // that is not the caller's is 404 help_match_not_found
      // (never distinguish the cases — the ids alone must
      // not leak who offered what). A closed request is 409
      // help_request_closed; a second confirm of the same
      // pair is 409 help_match_already_confirmed, and a
      // concurrent double-confirm maps Postgres 23505 to
      // the same 409. After the confirm both sides see each
      // other's name (list-help-offers / list-help-requests)
      // — that IS the introduction. Gated on the
      // `help_matching` flag. Post bucket (G14). Audited
      // (help_match_confirmed, request + offer + match ids
      // only). Returns {match}.
      const requestId = body.request_id;
      const offerId = body.offer_id;
      if (typeof requestId !== "string" || !UUID_RE.test(requestId)) return json({ error: "invalid_request_id" }, 400);
      if (typeof offerId !== "string" || !UUID_RE.test(offerId)) return json({ error: "invalid_offer_id" }, 400);
      const { data: reqRow } = await db.from("help_requests").select("id,group_id,user_id,help,status").eq("id", requestId).maybeSingle();
      if (!reqRow) return json({ error: "help_match_not_found" }, 404);
      const { data: offRow } = await db.from("help_offers").select("id,group_id,user_id,offer,deleted_at").eq("id", offerId).maybeSingle();
      if (!offRow || (offRow as HelpOfferRow).group_id !== (reqRow as HelpRequestRow).group_id) return json({ error: "help_match_not_found" }, 404);
      const groupId = (reqRow as HelpRequestRow).group_id;
      const m = await requireMember(db, tok, groupId, false);
      if (m instanceof Response) return m;
      if (tok.kind === "api" && !(tok.scopes ?? []).includes("write")) return json({ error: "forbidden", detail: "this API token has read scope only" }, 403);
      if (!(await featureEnabled(db, groupId, "help_matching"))) return featureGate("help_matching");
      if ((reqRow as HelpRequestRow).status !== "open") return json({ error: "help_request_closed", detail: "this request is already closed" }, 409);
      if ((offRow as HelpOfferRow).deleted_at !== null || (offRow as HelpOfferRow).user_id !== tok.user_id) return json({ error: "help_match_not_found" }, 404);
      if (normaliseHelp((reqRow as HelpRequestRow).help) !== normaliseHelp((offRow as HelpOfferRow).offer)) return json({ error: "help_match_not_found" }, 404);
      const { data: existing } = await db.from("help_matches").select("id").eq("request_id", requestId).eq("offer_id", offerId).maybeSingle();
      if (existing) return json({ error: "help_match_already_confirmed", detail: "you already confirmed this match" }, 409);
      const postLimited = await checkRateLimit(db, `bp:post:u:${tok.user_id}:g:${groupId}`, RATE_LIMITS.post, "posts", { groupId, actorId: tok.user_id });
      if (postLimited) return postLimited;
      const { data, error } = await db.from("help_matches").insert({ group_id: groupId, request_id: requestId, offer_id: offerId }).select().single();
      if (error || !data) {
        if ((error as { code?: string } | null)?.code === "23505") return json({ error: "help_match_already_confirmed", detail: "you already confirmed this match" }, 409);
        return json({ error: "help_match_failed" }, 400);
      }
      const match = data as HelpMatchRow;
      await db.from("audit_log").insert({ group_id: groupId, actor_id: tok.user_id, action: "help_match_confirmed", target_id: match.id, details: { request_id: requestId, offer_id: offerId, match_id: match.id } });
      return json({ match: { id: match.id, request_id: match.request_id, offer_id: match.offer_id, confirmed_at: match.confirmed_at } });
    }
    return json({ error: "unknown_action" }, 400);
  } catch (e) {
    if (e instanceof Error && e.message === "server_not_configured") return json({ error: "server_not_configured" }, 500);
    return json({ error: "internal_error" }, 500);
  }
});
