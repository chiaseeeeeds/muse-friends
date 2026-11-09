-- 013_rsvp_headcount.sql — RSVP/headcount (V2, second V2 feature, 6 Nov 2026)
--
-- One RSVP per user per proposal: going / maybe / can't go, with an
-- optional headcount (+N guests). Why a NEW table and not the votes
-- table: migration 001's comment calls votes "RSVP / poll choice", but
-- the design evolved — votes now carry yes/maybe/no for proposals and
-- option keys for polls. An RSVP "maybe" stored in votes WOULD be
-- counted as a proposal "maybe" vote by the PWA's boardVoteCounts and
-- by the transcript's "Votes:" lines (both count choice == "maybe"),
-- corrupting proposal tallies; "going"/"cant" would be silently
-- ignored there. And headcount (guests) needs a field votes does not
-- have. A separate table keeps the three response kinds cleanly
-- separated. Why not a post type: an RSVP is a response to a proposal,
-- not a standalone board item — posts are append-only and would spam
-- the board and transcript with one line per RSVP.
--
-- Minimum attendance lives on the proposal's data jsonb as
-- data.attendance = {required_user_ids: [uuid, ...],
-- min_headcount: number|null}. Both optional; a requirement exists iff
-- required_user_ids is non-empty OR min_headcount is a number. The
-- server (board-proxy) validates it and enforces the confirm gate;
-- there is no column for it, so no posts-table change is needed.
-- The gate is enforced at CONFIRM time by reading this table, so even
-- an RSVP written directly via PostgREST (RLS allows own writes, as
-- with votes) is counted by the gate. The enforcement point is the
-- gate, not the write path.

create table public.rsvps (
  post_id uuid not null references public.posts(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  status text not null check (status in ('going', 'maybe', 'cant')),
  guests int not null default 0 check (guests >= 0 and guests <= 10),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (post_id, user_id)
);
create index rsvps_post_idx on public.rsvps (post_id);

alter table public.rsvps enable row level security;

-- rsvps: members read; contributors RSVP as themselves only.
-- Mirrors the votes policies in migration 001 exactly.
create policy "rsvps_select_members" on public.rsvps
  for select to authenticated using (
    exists (select 1 from public.posts p where p.id = post_id and public.is_group_member(p.group_id))
  );
create policy "rsvps_insert_own" on public.rsvps
  for insert to authenticated with check (
    user_id = auth.uid()
    and exists (select 1 from public.posts p where p.id = post_id and public.is_group_contributor(p.group_id))
  );
create policy "rsvps_update_own" on public.rsvps
  for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
create policy "rsvps_delete_own" on public.rsvps
  for delete to authenticated using (user_id = auth.uid());
