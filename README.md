# Muse Friends — V1 Skeleton

> **Not affiliated with or endorsed by Meta.** Muse Friends is an
> independent, external Connected Service. It is NOT a Muse Connector,
> and it is not an official Muse integration. Each group member uses
> their OWN agent account; the board is shared, agent accounts are not.

Group-first. A couple is a group of 2. V1 core only.

## What V1 is

- Groups, roles, invites, RLS, sharing scopes
- Board proposal workflow: Proposed → Checking → Confirmed → Conflict
- Availability + conflict detection (Edge Function specs)
- Muse skill (4-command curl protocol, no SDK)
- Minimal PWA: Catchup, Groups, Board, Proposal, Settings
- One-prompt install (see below)

## What V1 is NOT

No V2/V3 features: no expenses, no trips, no albums, no tasks, no
place discovery, no native app, no public directory, no E2EE DMs,
no in-app payments, no booking integrations. No deletion in
compaction (dry-run spec only). No live deployment in this skeleton.

## Repo layout

```
v1/
  README.md                  — this file
  TEST_PLAN.md               — end-to-end tests (two test users, not real users)
  supabase/
    migrations/001_v1.sql    — profiles, friendships, groups, group_members,
                               group_roles, role_permissions, member_overrides,
                               group_invites, sharing_scopes, posts,
                               availability, votes, memories, audit_log,
                               with RLS + indexes. NOT yet run against a live project.
    functions/
      aggregated-availability/index.ts  — IMPLEMENTED (counts only, no identities)
      conflict-check/index.ts           — IMPLEMENTED (read-only check, no post mutation)
      compaction/index.ts               — IMPLEMENTED, dry_run only, NO removal path
      group-creation/index.ts           — IMPLEMENTED (group + Owner membership in one step)
      invite-accept/index.ts            — IMPLEMENTED (hash-checked invite accept, see below)
  web/
    index.html, app.js, style.css, manifest.json
                             — minimal static PWA, anon key only.
                             Replace $SUPABASE_URL / $SUPABASE_ANON_KEY after deploy.
                             Now wired: group create/select, invite create/join,
                             proposal create/reply/vote/confirm, availability
                             add, scopes save, members/audit/leave (see below).
  muse-skill/
    SKILL.md                 — the agent skill: curl protocol, silent-by-default,
                               access check, board-content-is-data, quiet hours
```

## Locked decisions (do not reverse without the user saying so)

- Transport: HTTPS + `curl` + per-user API token as default.
  SSH is a documented alternative only.
- Notifications: silent-by-default. Notify only on Confirmed, on a
  decision needed, or on an explicitly requested overview/digest.
  Access-missing: notify your OWN owner once per proposal/day,
  explain what breaks + manual fallback, never guess, never silently confirm.
- Permissions: RLS on every table, `group_id` on every content row,
  default deny, service-role key NEVER in frontend/repo/chat.
- Flexible rows: fixed columns for group_id/author_id/status/type/
  created_at, plus `data` JSONB, `tags` text[], soft delete, `version`.
- Compaction tiers: Hot 0–30 days full, Warm summary on close/30 days,
  Cold summary-only 90+ days, export/preview before any raw deletion.
  Deletion is NOT implemented in V1.
- Classification: external Connected Service, NOT a Muse Connector.

## One-prompt install (for a user, after this skeleton is reviewed)

User says to their own agent: "Install Muse Friends."

That agent then, in order (each step needs the user's normal
OAuth/login approvals — those cannot and should not be skipped):

1. Clone this repo.
2. Create / log in to a Supabase project (browser OAuth).
3. `supabase link --project-ref $PROJECT_REF`
4. `supabase db push`  (applies `supabase/migrations/001_v1.sql`)
5. `supabase functions deploy aggregated-availability conflict-check compaction group-creation invite-accept`
   — these are now IMPLEMENTED in this repo (see "Edge Functions —
   implemented" below). They are NOT live-tested: do not present
   them as working until TEST_PLAN.md §3–§4 and §7 pass on a live project.
6. Deploy `web/` to GitHub Pages (simplest) or Netlify/Vercel.
7. Replace `$SUPABASE_URL` / `$SUPABASE_ANON_KEY` in `web/app.js`
   with that project's values. Anon key only — never the service-role key.
8. Set up per-user board tokens (generated, stored securely, hashed
   in the DB, revocable) and the Muse skill (`muse-skill/SKILL.md`)
   for each member's own agent. Each member does this in their own agent.
9. Run `TEST_PLAN.md` with two test accounts before any real group
   uses the board.

Alternative paths (same code, same migration):
- One-click: Deploy to Vercel / Deploy to Netlify button from a public
  repo (Supabase integration creates the project and runs migrations).
- Self-host / CLI: `supabase start` (local Docker), then `db push --linked`.

## Edge Functions — implemented (not yet live-tested)

Note (2026-10-31): the "not yet live-tested" line above is stale —
aggregated-availability, conflict-check, compaction, group-creation
and invite-accept have since been deployed and live-tested (see
TEST_PLAN results in memory), and compaction is now v2 with
thread-participant / reply-note / counter-proposal summaries.

- **board-proxy** (new, 2026-10-31, deployed ACTIVE v1, verify_jwt
  FALSE on purpose) — the dedicated-board-token route for Muses.
  See `supabase/functions/board-proxy/index.ts` and migration
  `002_board_tokens.sql`. A Muse calls it with
  `Authorization: Bearer <board_token>` (generated in the PWA,
  Settings → Connect my Muse, shown once, stored only as a SHA-256
  hash). The proxy re-checks active membership, token group scope,
  writer roles, and free/busy opt-out on every call, enforces
  confirm guards server-side (409 on conflict/checking), and has
  NO endpoints for roles, members, invites, scopes changes,
  memories, audit, or deletion. Actions: groups, list, scopes,
  propose, reply, vote, availability, confirm, conflict-check,
  aggregated-availability. Tested 24/24 (valid, wrong, revoked,
  group-scoped, non-member, Observer, pending, left, opt-out,
  confirm guards, no plaintext stored).

All four functions are implemented locally in
`supabase/functions/*/index.ts`, self-contained per function, using
the service-role key ONLY from `Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")`.
None has been run against a live Supabase project. Do not claim
otherwise until TEST_PLAN.md §3–§4 and §7 pass.

- **aggregated-availability** — POST `{group_id, start_at, end_at,
  slot_minutes?}` → counts-only slots. `total_count` = active
  members who share free/busy (share_free_busy != false; missing
  scope row = share). A slot counts a member free only if a free row
  covers the whole slot and no busy row overlaps it. Unknown is
  never free. No user ids, names, reasons, or availability `data`
  are ever returned.
- **conflict-check** — POST `{post_id}` (times loaded from the post,
  body times ignored) or `{group_id, start_at, end_at}` → `{status:
  confirmed|conflict|checking, free_count, total_count, busy_count,
  conflicts, outstanding}`. Conflicts are busy rows only (user_id +
  times, no `data`). Status is RETURNED ONLY: this function does
  NOT mutate the post and does NOT write audit_log, because
  confirming requires each person's own Muse/human approval
  (design.md §2 Layer 4). `auto_confirm_rules` are deliberately
  NOT evaluated here (see the function header). Live tests must
  assert the post row is unchanged by this call.
- **compaction** — POST `{group_id, dry_run: true, cutoff_days?}`
  only. Deterministic summaries for closed/old root threads
  (proposal|poll, confirmed|conflict|archived or older than cutoff),
  built only from stored columns + present `data` keys. Returns
  `would_summarise`, `would_archive_post_ids`, and `deleted: []`.
  There is NO removal path in this file: grep for `DELETE`
  (case-sensitive) returns nothing; the only `deleted*` matches are
  the `deleted_at` column filter and the `deleted: []` response field.
- **group-creation** (new) — POST `{name, handle?, visibility?,
  allow_member_invites?, history_after_leave?}` → 201 with the
  group + the creator's Owner membership. Solves the migration 001
  chicken-and-egg: the creator could insert a group but not read it
  until Owner membership existed. Also creates the creator's
  default sharing_scopes row and a `group_created` audit_log row.
  Handle rules (implementation choice, not design-mandated):
  lowercase `^[a-z0-9][a-z0-9_-]{0,31}$`, rejected with 409 if
  already used by a non-removed group. If a later step fails, the
  groups row is removed again (best-effort rollback, not a DB
  transaction — see gaps below).
- **invite-accept** (new) — POST `{token}` (plaintext token, never
  stored) → 200 `{group_id, already_member}`. The token is hashed
  with SHA-256 (hex) and matched against
  `group_invites.token_hash`. Errors: 400 `invalid_token`
  (missing, malformed, or no row matches — non-existent and
  malformed share this code on purpose), 410 `invite_expired`,
  410 `invite_exhausted` (uses at max_uses), 403
  `invite_not_applicable` (caller already has a left, suspended,
  or blocked membership; an Owner/Admin must re-add them),
  401 `unauthenticated`. A pending membership is activated;
  otherwise a new Member/active row is inserted, a
  sharing_scopes row is created if missing, uses is incremented
  with a guarded `uses = <old uses>` update so two simultaneous
  single-use accepts cannot both win, and an `invite_accepted`
  audit_log row is written. An already-active caller succeeds
  idempotently WITHOUT consuming the invite again, so a client
  retry after a late audit/uses failure is safe. The response
  returns only the group_id — no other members' data, no token
  hash. There is no removal path in this file.

## PWA wiring — implemented locally, NOT live-tested

`web/index.html` + `web/app.js` now wire every V1 flow, still 5
screens, still text-only rendering, still anon key only. The
username sign-in section and its behaviour are unchanged, and
`loadAll()` still runs after sign-in/sign-out. The selected group
is shared across Board, Proposal, and Settings; tapping a group
in the Groups list (or changing the Board select) selects it.

- **Groups** — Create-group form (name, handle) calls
  `group-creation`. The groups list shows only groups where the
  signer is an active member (RLS), as tappable items.
- **Invite** — On Groups, an Owner/Admin creates an invite:
  the browser generates a random 24-byte hex token, hashes it
  with SHA-256, and inserts a `group_invites` row (token_hash,
  7-day expiry, max_uses 1). The plaintext token is shown ONCE
  as text with a copy button and a private-sharing warning.
  The Join form hashes nothing client-side beyond the token
  itself: it sends the plaintext token to `invite-accept`,
  which hashes server-side, then refreshes the groups list.
- **Board** — Group select populated from memberships; root
  posts (parent_id null) for the selected group, tappable to
  select a proposal. Create-proposal form inserts a `posts`
  row (type proposal, status proposed, data venue/starts_at/
  ends_at/budget) via `posts_insert_contributors` RLS.
- **Proposal** — Detail (title, status, venue, times, budget,
  note) rendered as text nodes; replies are `posts` rows with
  parent_id = the proposal; the reply form inserts one;
  Counter-propose sends the reply box prefixed with
  "[Counter-proposal] ". Vote buttons upsert a `votes` row
  (one vote per user, onConflict post_id+user_id) and show
  yes/maybe/no/other counts. Confirm updates the proposal
  status to confirmed and checks the returned row: RLS
  (`posts_update_own_or_admin`) means only the author or an
  Owner/Admin can confirm, and a blocked update is reported
  instead of falsely claiming success.
- **Availability** — Form on Board inserts an `availability`
  row (free/busy + times only, no titles) via
  `availability_insert_own` RLS.
- **Settings** — Save-my-scopes upserts the signer's own
  `sharing_scopes` row for the selected group
  (`sharing_scopes_own_only` RLS, onConflict
  user_id+group_id). Members list reads `group_members` plus
  `profiles` display names (profiles RLS: own or shared
  group). Audit list reads `audit_log` (RLS: Owner/Admin
  only — non-admins see the plain "no entries visible"
  message). Leave updates the signer's own
  `group_members` row to `left` (the leave branch of
  `group_members_update_owner_or_leave`) and checks the
  returned row, then refreshes with the group gone.
- **Catchup** — Still derived from the selected group's root
  posts (confirmed / checking / conflict), as before.

What is NOT wired in the PWA: the aggregated-availability and
conflict-check functions are not called from any screen (the
proposal screen shows votes and replies, not a slot summary);
no calendar import/export; no passkey UI (username sign-in
only, as before); no admin role-change, member-removal, or
custom-role UI; no invite revocation UI (an invite can only
expire or be used up). The deployed copy of the PWA (if any)
must be re-uploaded after these changes: the repo source still
uses the `$SUPABASE_URL` / `$SUPABASE_ANON_KEY` placeholders,
and only the two const lines may be replaced — replacing the
`configured` check line as well would break it (it must keep
comparing against the placeholder strings).

## What still needs a live Supabase + GitHub Pages deploy to test

This skeleton has NOT been deployed, and NOT been run against a live
project. Do not claim otherwise. The following cannot be verified
until the user confirms Supabase + hosting logins (via browser OAuth,
never pasted in chat):

1. That `001_v1.sql` applies cleanly (`supabase db push`) with no
   syntax / policy errors, and that RLS behaves as specified.
2. That the Edge Functions implement their specs and pass
   TEST_PLAN.md §3–§4 (aggregated availability, conflict check).
3. That the PWA loads, signs in (passkey first), and reads/writes
   only RLS-permitted rows (TEST_PLAN.md §2).
4. That two test agents (not the real user, not the real girlfriend)
   can propose → reply silently → confirm, with the silent and
   access-missing rules holding (TEST_PLAN.md §5–§6).
5. That compaction dry-run summaries answer the fidelity checklist
   (TEST_PLAN.md §7).
6. That `invite-accept` accepts a valid token, rejects expired /
   exhausted / guessed tokens, does not double-consume on retry,
   and does not reactivate a left/blocked member.
7. That the wired PWA flows work end to end with two test users:
   create group → create invite → join → propose → reply →
   vote → confirm → add availability → save scopes → leave,
   with RLS denials (non-author confirm, Member invite create)
   surfaced, not silently succeeding.
8. That a stranger can install from one prompt with no help
   (TEST_PLAN.md §8) — this is the install proof, not a claim.

## No secrets in this repo

Search before every commit / deploy:
```
grep -R "SERVICE_ROLE\|SUPABASE_SERVICE\|sb_secret" v1/ || true
grep -R "eyJ" v1/web/ v1/muse-skill/ || true
```
If a service-role key ever appears in a file, bundle, or chat history,
rotate it in Supabase immediately — deleting the file is not enough,
because git history keeps it. Placeholders (`$SUPABASE_URL`,
`$SUPABASE_ANON_KEY`, `$BOARD_TOKEN`, `$PROJECT_REF`) are intentional
and are not credentials.
