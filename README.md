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
      aggregated-availability/index.ts  — STUB + spec (counts only, no identities)
      conflict-check/index.ts           — STUB + spec (unknown is never free)
      compaction/index.ts               — SPEC ONLY, dry_run only, NO deletion
  web/
    index.html, app.js, style.css, manifest.json
                             — minimal static PWA, anon key only.
                             Replace $SUPABASE_URL / $SUPABASE_ANON_KEY after deploy.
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
5. `supabase functions deploy aggregated-availability conflict-check compaction`
   — note: in V1 these deploy as stubs returning 501 until implemented
   (see each function's header). Do not present them as working.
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
6. That a stranger can install from one prompt with no help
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
