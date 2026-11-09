-- 018_tasks.sql — Tasks & checklists (V2, eleventh V2 feature, 7 Nov 2026)
--
-- A task list is a named collection of tasks a group keeps together:
-- "who's bringing what", with assignees and due dates, plus a
-- completion state. This is what Shared lists deliberately does NOT
-- have — per-item assignee and due date. A task is a task, not a
-- plan: a task never becomes a proposal by itself.
--
-- task_lists: one row per list. archived_at is a soft delete
-- (archive, never hard-delete); no unarchive in v1 — end it and
-- create a new one, like a list or a recurrence.
--   title: 1-200 chars (enforced server-side; the check below is
--     a backstop for empty titles only).
-- task_items: one row per task. deleted_at is a soft delete
-- (remove-task); completed_at / completed_by record who marked it
-- done; assignee_id / due_at are the per-item assignee and due date.
--   title: 1-200 chars; note: up to 500 chars (enforced server-side).
--   assignee_id must be an active member of the list's group and
--     due_at must be a parseable date (both enforced server-side).
--
-- Limits (enforced server-side): 20 live task lists per group,
-- 200 live items per list.
--
-- "Ship disabled" (Feature flags, V2): the `tasks` flag is NOT
-- seeded here. Existing groups have no row for it, so it is OFF
-- until they opt in. A group created after it ships seeds the
-- current set ON (board-proxy seedGroupFeatures reads
-- KNOWN_FEATURES; group-creation v7 seeds the same list).
--
-- Tasks are NOT posts: they never appear in the transcript or the
-- digest (both are posts-based). The PWA has its own Tasks section,
-- and the Muse reads them with list-task-lists.

create table public.task_lists (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  created_by uuid not null references auth.users(id),
  title text not null check (char_length(title) >= 1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  archived_at timestamptz
);

create table public.task_items (
  id uuid primary key default gen_random_uuid(),
  list_id uuid not null references public.task_lists(id) on delete cascade,
  created_by uuid not null references auth.users(id),
  title text not null check (char_length(title) >= 1),
  note text,
  assignee_id uuid references auth.users(id),
  due_at timestamptz,
  completed_at timestamptz,
  completed_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

alter table public.task_lists enable row level security;
alter table public.task_items enable row level security;

-- task_lists: any active member of the group can read its lists
-- (the PWA "Tasks" section lists them). Writes go through
-- board-proxy only (service role bypasses RLS); there is
-- deliberately no write policy for direct access.
create policy "task_lists_select_member" on public.task_lists
  for select to authenticated using (
    exists (
      select 1 from public.group_members m
      where m.group_id = task_lists.group_id
        and m.user_id = auth.uid()
        and m.status = 'active'
    )
  );

-- task_items: any active member of the list's group can read
-- its tasks. Writes go through board-proxy only.
create policy "task_items_select_member" on public.task_items
  for select to authenticated using (
    exists (
      select 1 from public.task_lists l
      join public.group_members m on m.group_id = l.group_id
      where l.id = task_items.list_id
        and m.user_id = auth.uid()
        and m.status = 'active'
    )
  );

create index task_lists_group_idx on public.task_lists (group_id, created_at);
create index task_items_list_idx on public.task_items (list_id, created_at);
