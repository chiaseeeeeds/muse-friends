-- 021_reminders.sql — Reminders (display) (V2, fourteenth V2 feature, 7 Nov 2026)
--
-- One table, following the Tasks precedent (migration 018): a reminder
-- is a dated (or undated) nudge a group keeps together — birthdays,
-- bookings, deadlines — the reminder side that Tasks deliberately does
-- NOT have (Tasks: "a due date is a date, not a deadline with teeth —
-- no overdue nudge or auto-escalation in v1 (that is the separate
-- Reminders item)"). Posts are append-only, so per-reminder done state
-- cannot live on posts without rewriting a whole post's `data` blob on
-- every tap; a reminder never becomes a proposal by itself.
--
-- reminders: title (1-200 chars), note (at most 500 chars), due_date
--   (date, nullable — a reminder may be undated), assignee_id (uuid,
--   nullable — must be an active member of the group, enforced
--   server-side), done_at / done_by (nullable — done state, set by
--   set-reminder-done), created_by, deleted_at (soft delete via
--   remove-reminder). No hard-delete endpoint in v1.
--
-- Reminders are ordered server-side: open first by due_date asc (no
-- date last), then created_at asc; done after open, by done_at desc.
-- Due dates are date-only YYYY-MM-DD — no datetimes, no timezone
-- teeth. No range check: a reminder can be any date.
--
-- No money fields in v1: a reminder is a nudge, not a cost. No
-- recurrence (that's Recurring proposals). No server-side auto-nudging
-- or push (G4: no push server; Muse-chat ping is the notification
-- channel — the Muse reads the list on wake and pings the owner).
--
-- Limits (enforced server-side): 200 live reminders per group.
--
-- "Ship disabled" (Feature flags, V2): the `reminders` flag is NOT
-- seeded here. Existing groups have no row for it, so it is OFF until
-- they opt in. A group created after it ships seeds the current set
-- ON (board-proxy seedGroupFeatures reads KNOWN_FEATURES;
-- group-creation v10 seeds the same list).
--
-- Reminders are NOT posts: they never appear in the transcript or
-- the digest (both are posts-based). The PWA has its own Reminders
-- section, and the Muse reads them with list-reminders.

create table public.reminders (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  created_by uuid not null references auth.users(id),
  title text not null check (char_length(title) >= 1),
  note text,
  due_date date,
  assignee_id uuid references auth.users(id),
  done_at timestamptz,
  done_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

alter table public.reminders enable row level security;

-- reminders: any active member of the group can read them (the PWA
-- "Reminders" section lists them). Writes go through board-proxy
-- only (service role bypasses RLS); there is deliberately no write
-- policy for direct access.
create policy "reminders_select_member" on public.reminders
  for select to authenticated using (
    exists (
      select 1 from public.group_members m
      where m.group_id = reminders.group_id
        and m.user_id = auth.uid()
        and m.status = 'active'
    )
  );

create index reminders_group_idx on public.reminders (group_id, due_date, created_at);
