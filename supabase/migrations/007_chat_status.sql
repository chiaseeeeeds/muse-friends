-- 007: chat posts are not proposals, so they must not carry a proposal status.
-- Canonical post shape (all readers, list/transcript/PWA):
--   id, group_id, author_id, author_name, type, status, title, body,
--   parent_id, data, created_at, updated_at
-- For chat: type='chat', status='chat', title is empty, parent_id is null,
-- never votable, never confirmable, never counted as a proposal.
-- For proposals: status in proposed/checking/confirmed/conflict/archived.
-- This migration adds 'chat' to the status check and repairs existing
-- chat posts that were stored with the placeholder status 'proposed'.
alter table public.posts drop constraint if exists posts_status_check;
alter table public.posts add constraint posts_status_check
  check (status in ('proposed', 'checking', 'confirmed', 'conflict', 'archived', 'chat'));
update public.posts set status = 'chat' where type = 'chat' and status = 'proposed';
