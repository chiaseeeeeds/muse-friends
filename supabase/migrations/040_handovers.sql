-- 040: Handovers with a named backup (V3, sixth V3 item, 9 Nov 2026).
-- A duty only moves to someone else after they accept; an uncovered
-- duty is shown clearly. A duty is a task item (the platform's duty
-- record): its holder is task_items.assignee_id and its named backup
-- is the new task_items.backup_id — a named person, not a role.
-- A handover transfers one duty to its recorded backup, and only
-- after the backup accepts; until then the holder stays the holder
-- and the handover is pending. One row per handover, linking one
-- task item to its holder and backup snapshotted at propose time.
-- RLS ON with NO policies — board-proxy only (the swaps /
-- household_limits / effort precedent). The apply step is atomic:
-- apply_handover() re-validates the item and the backup, then moves
-- the duty (assignee becomes the backup; the old holder becomes the
-- backup when they are still an active writer, else the backup is
-- cleared) and marks the handover transferred — all in one
-- transaction, so no duty changes before its backup accepts.
--
-- No DB CHECK that backup_id <> assignee_id on task_items: the
-- invariant is enforced server-side (set-task-backup, add-task,
-- assign-task, apply_handover). A CHECK would break apply_swap
-- (migration 039), which swaps assignees between two items without
-- touching backups — a duty whose backup is the incoming holder
-- would fail the swap apply.
create table if not exists public.handovers (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  item_id uuid not null references public.task_items(id) on delete cascade,
  holder_id uuid not null references auth.users(id) on delete cascade,
  backup_id uuid not null references auth.users(id) on delete cascade,
  proposed_by uuid references auth.users(id) on delete cascade,
  status text not null default 'proposed'
    check (status in ('proposed', 'transferred', 'declined', 'cancelled')),
  accepted_at timestamptz,
  closed_by uuid references auth.users(id) on delete cascade,
  closed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint handovers_holder_backup_differ check (holder_id <> backup_id)
);
-- A task item can be in at most one pending handover.
create unique index if not exists handovers_pending_item_unique
  on public.handovers (item_id) where status = 'proposed';
create index if not exists handovers_group_idx
  on public.handovers (group_id, created_at desc);
alter table public.handovers enable row level security;

-- The named backup lives on the duty record itself.
alter table public.task_items
  add column if not exists backup_id uuid references auth.users(id) on delete set null;

-- apply_handover: the atomic apply. Called by board-proxy (service
-- role) once the named backup has accepted. Locks the handover row,
-- re-validates the item (still live, not completed, assignee still
-- the recorded holder, list not archived) and the backup (still an
-- active writer member), then moves the duty — the backup becomes
-- the holder, and the old holder becomes the backup when they are
-- still an active writer (else the backup is cleared) — and marks
-- the handover transferred, all in one transaction. Returns
-- {ok: true} or {ok: false, error: <code>}. Nothing is mutated on
-- any failure path: every check runs before the first write.
-- Security definer, executable by service_role only — the proxy is
-- the only caller (a direct call could only transfer a duty whose
-- backup already accepted, but least privilege wins).
create or replace function public.apply_handover(p_handover_id uuid)
returns jsonb
language plpgsql
security definer
as $$
declare
  v public.handovers%rowtype;
  it public.task_items%rowtype;
  list_archived timestamptz;
  backup_active boolean;
  old_holder_active boolean;
begin
  select * into v from public.handovers where id = p_handover_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'handover_not_found');
  end if;
  if v.status <> 'proposed' then
    return jsonb_build_object('ok', false, 'error', 'handover_not_proposed');
  end if;
  if v.accepted_at is null then
    return jsonb_build_object('ok', false, 'error', 'handover_not_accepted');
  end if;
  select * into it from public.task_items where id = v.item_id;
  if not found or it.deleted_at is not null or it.completed_at is not null then
    return jsonb_build_object('ok', false, 'error', 'handover_item_unavailable');
  end if;
  if it.assignee_id is distinct from v.holder_id then
    return jsonb_build_object('ok', false, 'error', 'handover_item_unavailable');
  end if;
  select archived_at into list_archived from public.task_lists where id = it.list_id;
  if list_archived is not null then
    return jsonb_build_object('ok', false, 'error', 'handover_item_unavailable');
  end if;
  select exists (
    select 1 from public.group_members
    where group_id = v.group_id and user_id = v.backup_id and status = 'active'
      and role in ('Owner', 'Admin', 'Member')
  ) into backup_active;
  if not backup_active then
    return jsonb_build_object('ok', false, 'error', 'handover_backup_unavailable');
  end if;
  select exists (
    select 1 from public.group_members
    where group_id = v.group_id and user_id = v.holder_id and status = 'active'
      and role in ('Owner', 'Admin', 'Member')
  ) into old_holder_active;
  update public.task_items
    set assignee_id = v.backup_id,
        backup_id = case when old_holder_active then v.holder_id else null end,
        updated_at = now()
    where id = v.item_id;
  update public.handovers
    set status = 'transferred', closed_by = v.backup_id, closed_at = now(), updated_at = now()
    where id = p_handover_id;
  return jsonb_build_object('ok', true);
end;
$$;
revoke all on function public.apply_handover(uuid) from public;
grant execute on function public.apply_handover(uuid) to service_role;
