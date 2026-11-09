-- 017_shared_lists.sql — Shared lists (V2, tenth V2 feature, 7 Nov 2026)
--
-- A list is a named collection of items a group keeps together:
-- "cafes to try", "movies", "restaurants", "trip ideas" — with
-- one vote per member per item and a "tried it" state. A list is a
-- list, not a plan: a list item never becomes a proposal by itself.
--
-- shared_lists: one row per list. archived_at is a soft delete
-- (archive, never hard-delete); no unarchive in v1 — end it and
-- create a new one, like a recurrence.
--   title: 1-200 chars (enforced server-side; the check below is
--     a backstop for empty titles only).
-- shared_list_items: one row per item. deleted_at is a soft delete
-- (remove-item); tried_at / tried_by record who marked it tried.
--   title: 1-200 chars; note: up to 500 chars (enforced server-side).
-- shared_list_item_votes: one upvote per member per item. A vote is
-- "I want to try this"; there is no downvote in v1. The PK makes
-- the one-vote-per-member rule structural; vote/unvote is an
-- idempotent upsert/delete.
--
-- Limits (enforced server-side): 20 live lists per group, 200 live
-- items per list.
--
-- "Ship disabled" (Feature flags, V2): the `shared_lists` flag is
-- NOT seeded here. Existing groups have no row for it, so it is OFF
-- until they opt in. A group created after it ships seeds the
-- current set ON (board-proxy seedGroupFeatures reads
-- KNOWN_FEATURES; group-creation v6 seeds the same list).
--
-- Lists are NOT posts: they never appear in the transcript or the
-- digest (both are posts-based). The PWA has its own Shared lists
-- section, and the Muse reads them with list-lists.

create table public.shared_lists (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  created_by uuid not null references auth.users(id),
  title text not null check (char_length(title) >= 1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  archived_at timestamptz
);

create table public.shared_list_items (
  id uuid primary key default gen_random_uuid(),
  list_id uuid not null references public.shared_lists(id) on delete cascade,
  created_by uuid not null references auth.users(id),
  title text not null check (char_length(title) >= 1),
  note text,
  tried_at timestamptz,
  tried_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table public.shared_list_item_votes (
  list_item_id uuid not null references public.shared_list_items(id) on delete cascade,
  user_id uuid not null references auth.users(id),
  created_at timestamptz not null default now(),
  primary key (list_item_id, user_id)
);

alter table public.shared_lists enable row level security;
alter table public.shared_list_items enable row level security;
alter table public.shared_list_item_votes enable row level security;

-- shared_lists: any active member of the group can read its lists
-- (the PWA "Shared lists" section lists them). Writes go through
-- board-proxy only (service role bypasses RLS); there is
-- deliberately no write policy for direct access.
create policy "shared_lists_select_member" on public.shared_lists
  for select to authenticated using (
    exists (
      select 1 from public.group_members m
      where m.group_id = shared_lists.group_id
        and m.user_id = auth.uid()
        and m.status = 'active'
    )
  );

-- shared_list_items: any active member of the list's group can read
-- its items. Writes go through board-proxy only.
create policy "shared_list_items_select_member" on public.shared_list_items
  for select to authenticated using (
    exists (
      select 1 from public.shared_lists l
      join public.group_members m on m.group_id = l.group_id
      where l.id = shared_list_items.list_id
        and m.user_id = auth.uid()
        and m.status = 'active'
    )
  );

-- shared_list_item_votes: any active member of the item's group can
-- read its votes (voter names are shown in list-lists, like poll
-- tallies). Writes go through board-proxy only.
create policy "shared_list_item_votes_select_member" on public.shared_list_item_votes
  for select to authenticated using (
    exists (
      select 1 from public.shared_list_items i
      join public.shared_lists l on l.id = i.list_id
      join public.group_members m on m.group_id = l.group_id
      where i.id = shared_list_item_votes.list_item_id
        and m.user_id = auth.uid()
        and m.status = 'active'
    )
  );

create index shared_lists_group_idx on public.shared_lists (group_id, created_at);
create index shared_list_items_list_idx on public.shared_list_items (list_id, created_at);
create index shared_list_item_votes_item_idx on public.shared_list_item_votes (list_item_id, user_id);
