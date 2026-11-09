-- 011: commitment receipts — a receipt is a board post (type 'receipt')
-- recording that a member's Muse recorded the commitment and whether
-- the follow-up step (the calendar entry) actually worked. Receipt
-- posts are children of the proposal (parent_id), status 'confirmed',
-- so they show in the transcript and proposal-detail replies without
-- cluttering the board list (roots only). Same constraint-rewrite
-- pattern as migration 008 (which added 'rejected' to the status
-- CHECK).
alter table public.posts drop constraint if exists posts_type_check;
alter table public.posts add constraint posts_type_check
  check (type in ('proposal', 'reply', 'poll', 'chat', 'note', 'summary', 'receipt'));
