-- 008: a proposal that is turned down must close cleanly, not sit as
-- 'proposed' with a reply that a reader has to interpret.
-- Add 'rejected' as a terminal proposal status. A rejected proposal
-- can never be confirmed or voted on afterwards. The reject action
-- in board-proxy sets this status; the rejecting member's reason,
-- if any, is stored in data.rejected_reason, and the availability
-- row for the slot should already be 'busy' if the rejecter checked
-- a calendar first (see the calendar-first rule in the skill).
alter table public.posts drop constraint if exists posts_status_check;
alter table public.posts add constraint posts_status_check
  check (status in ('proposed', 'checking', 'confirmed', 'conflict', 'archived', 'chat', 'rejected'));
