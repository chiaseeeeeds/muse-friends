-- Muse Friends V1 — Migration 005: friendship removal
-- ---------------------------------------------------------------------------
-- Removing a friend (decline a request, cancel an outgoing request, or
-- remove an accepted friend) deletes the friendships row. Migration 001
-- had select/insert/update policies only, so removal was impossible
-- through PostgREST. Either party may delete a row they belong to.
-- Blocking is a status update (already allowed); deletion is removal.

create policy "friendships_delete_parties" on public.friendships
  for delete to authenticated
  using (requester_id = auth.uid() or addressee_id = auth.uid());
