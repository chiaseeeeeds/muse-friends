-- 039: Linked swaps (V3, fifth V3 item, 8 Nov 2026).
-- "I'll cover Tuesday if you cover Friday" — confirm the swap
-- only when both sides accept. One row per swap, linking two
-- task items (the platform's duties) with different holders.
-- RLS ON with NO policies — board-proxy only (the
-- household_limits / effort precedent). The apply step is
-- atomic: apply_swap() re-validates both items and swaps the
-- assignees in a single transaction, so neither duty changes
-- until both sides have accepted and the swap applies whole.
create table if not exists public.swaps (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  item_a_id uuid not null references public.task_items(id) on delete cascade,
  item_b_id uuid not null references public.task_items(id) on delete cascade,
  holder_a_id uuid not null references auth.users(id) on delete cascade,
  holder_b_id uuid not null references auth.users(id) on delete cascade,
  proposed_by uuid references auth.users(id) on delete cascade,
  status text not null default 'proposed'
    check (status in ('proposed', 'applied', 'declined', 'cancelled')),
  accepted_a_at timestamptz,
  accepted_b_at timestamptz,
  closed_by uuid references auth.users(id) on delete cascade,
  closed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint swaps_items_differ check (item_a_id <> item_b_id),
  constraint swaps_holders_differ check (holder_a_id <> holder_b_id)
);
-- A task item can be in at most one pending swap, on either
-- side: an item proposed as A in one swap cannot be proposed
-- as B in another while the first is still pending.
create unique index if not exists swaps_pending_item_a_unique
  on public.swaps (item_a_id) where status = 'proposed';
create unique index if not exists swaps_pending_item_b_unique
  on public.swaps (item_b_id) where status = 'proposed';
create index if not exists swaps_group_idx
  on public.swaps (group_id, created_at desc);
alter table public.swaps enable row level security;

-- apply_swap: the atomic apply. Called by board-proxy (service
-- role) once both holders have accepted. Locks the swap row,
-- re-validates both items (still live, not completed, assignee
-- still the recorded holder, list not archived), then swaps the
-- assignees and marks the swap applied — all in one transaction.
-- Returns {ok: true} or {ok: false, error: <code>}. Nothing is
-- mutated on any failure path: every check runs before the first
-- write. Security definer, executable by service_role only —
-- the proxy is the only caller (a direct call could only apply a
-- swap both holders already accepted, but least privilege wins).
create or replace function public.apply_swap(p_swap_id uuid)
returns jsonb
language plpgsql
security definer
as $$
declare
  v public.swaps%rowtype;
  a public.task_items%rowtype;
  b public.task_items%rowtype;
  a_list_archived timestamptz;
  b_list_archived timestamptz;
begin
  select * into v from public.swaps where id = p_swap_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'swap_not_found');
  end if;
  if v.status <> 'proposed' then
    return jsonb_build_object('ok', false, 'error', 'swap_not_proposed');
  end if;
  if v.accepted_a_at is null or v.accepted_b_at is null then
    return jsonb_build_object('ok', false, 'error', 'swap_not_both_accepted');
  end if;
  select * into a from public.task_items where id = v.item_a_id;
  if not found or a.deleted_at is not null or a.completed_at is not null then
    return jsonb_build_object('ok', false, 'error', 'swap_item_unavailable', 'side', 'a');
  end if;
  if a.assignee_id is distinct from v.holder_a_id then
    return jsonb_build_object('ok', false, 'error', 'swap_item_unavailable', 'side', 'a');
  end if;
  select * into b from public.task_items where id = v.item_b_id;
  if not found or b.deleted_at is not null or b.completed_at is not null then
    return jsonb_build_object('ok', false, 'error', 'swap_item_unavailable', 'side', 'b');
  end if;
  if b.assignee_id is distinct from v.holder_b_id then
    return jsonb_build_object('ok', false, 'error', 'swap_item_unavailable', 'side', 'b');
  end if;
  select archived_at into a_list_archived from public.task_lists where id = a.list_id;
  if a_list_archived is not null then
    return jsonb_build_object('ok', false, 'error', 'swap_item_unavailable', 'side', 'a');
  end if;
  select archived_at into b_list_archived from public.task_lists where id = b.list_id;
  if b_list_archived is not null then
    return jsonb_build_object('ok', false, 'error', 'swap_item_unavailable', 'side', 'b');
  end if;
  update public.task_items set assignee_id = v.holder_b_id, updated_at = now() where id = v.item_a_id;
  update public.task_items set assignee_id = v.holder_a_id, updated_at = now() where id = v.item_b_id;
  update public.swaps set status = 'applied', closed_at = now(), updated_at = now() where id = p_swap_id;
  return jsonb_build_object('ok', true);
end;
$$;
revoke all on function public.apply_swap(uuid) from public;
grant execute on function public.apply_swap(uuid) to service_role;
