-- 045: Borrowing and lending (V3, tenth V3 item, 9 Nov 2026).
-- Match requests with items people have offered, agree
-- collection and return, and sort out competing requests
-- fairly. Borrowing works when the return is agreed up front.
--
-- Offered items: an owner's explicit opt-in declaration. An
-- item is one member's offer to lend: an `item` label (free
-- text, 1-100 chars: what it is, e.g. "Drill"), and an
-- optional `condition` (free text, 1-500 chars: what state
-- it is in, e.g. "Good condition, battery holds a charge").
-- An item stands until the owner removes it (soft-delete).
-- At most 20 live items per owner per group. One live item
-- per normalised label per owner per group (partial unique
-- on (group_id, owner_id, lower(item)) where deleted_at is
-- null) — the same label twice from the same owner is one
-- offer, not two.
--
-- Matching is normalised exact text only, on the ITEM label
-- (trim + lowercase + collapse internal whitespace, the
-- help-matching rule): "Drill" == "drill" == "  DRILL  ";
-- "Drill" != "Drill bits" != "Ladder". No taxonomy, no
-- stemming, no semantic matching — the platform has no item
-- taxonomy and must not invent one. A match is computed,
-- never stored, and only items from OTHER members count
-- (your own items never match each other). A borrower
-- requests a SPECIFIC offered item — the match is the
-- borrower's choice of item, and the label is what they
-- match on. Near-misses never match; no offered item means
-- no loan. Never match on availability, willingness, or
-- anything inferred: only items actually offered.
--
-- HONEST LIMIT, stated plainly: the platform has NO item
-- taxonomy, no categories, no condition grading — it cannot
-- know that a "cordless drill" and a "drill" are the same
-- thing, whether an item fits the borrower's need, or what
-- condition it is really in. Matching is only on the item
-- label the members themselves typed. Two members who type
-- the same words are matched; two who type different words
-- for the same thing are not. The PWA says so.
--
-- Loan requests: the borrower's side of the match. A
-- borrower requests a specific item with `collect_at` and
-- `return_at` (date-only, YYYY-MM-DD: the collection and
-- return dates are agreed as part of the loan, and the
-- return date is the point of the feature). Collection must
-- be today or later; return must be on or after collection.
-- Status is pending | accepted | declined | withdrawn |
-- returned. One pending request per (item, borrower) — a
-- declined or withdrawn request can be re-made, a pending
-- one cannot. A borrower who already has an ACCEPTED loan
-- for the item cannot request it again (409
-- borrow_already_borrowed). A request whose dates overlap
-- an already-accepted loan for the same item is refused at
-- request time (409 borrow_item_unavailable) — a pending
-- request never waits on a loan that is already confirmed.
--
-- Agreement is the help-matching confirm gate: the
-- borrower's request IS their yes, the OWNER's accept IS
-- the owner's yes — nothing happens to another person's
-- item without the owner confirming it. The owner accepts
-- or declines each request; accepting a request makes it
-- the confirmed loan for those dates. Competing requests
-- are settled by FIRST CONFIRMED WINS: when the owner
-- accepts one request, every other PENDING request for the
-- same item whose dates overlap the accepted loan is
-- auto-declined; pending requests for NON-overlapping
-- dates stay pending, so the same item can be lent to
-- different people in turn. The owner sees ALL competing
-- requests (with borrower names + dates) before confirming
-- one — list-borrow-requests returns every request on the
-- owner's items. An accepted loan is refused if another
-- accepted loan for the same item already overlaps its
-- dates (409 borrow_item_unavailable) — the check runs at
-- accept time too, so two confirmed loans can never
-- overlap. The borrower withdraws a pending request; an
-- accepted loan cannot be withdrawn — it is returned, by
-- the borrower or the owner (return-borrow-item sets
-- returned_at). A declined or withdrawn request is
-- terminal for that row. Removing an item auto-declines its
-- pending requests; accepted loans survive the removal —
-- the loan's item text is snapshotted on the request row,
-- so the loan stays readable and returnable.
--
-- Overdue is computed, never stored: an accepted loan whose
-- return_at is before today's UTC date is overdue. No cron
-- is needed.
--
-- Privacy (server-enforced, the shared-interests /
-- help-matching shape, adapted because an owner must know
-- who is asking and when): offered items are public
-- declarations — any member sees the item, owner name, and
-- condition. Who requested an item is visible only to the
-- owner (the borrower chose this owner by requesting their
-- item, so the owner sees the requester's name + dates) and
-- to the requester themself; every other member sees counts
-- only (pending_request_count). After the owner accepts,
-- both sides see each other's name — that IS the loan, and
-- collection/return itself happens outside the platform.
-- Audit rows (borrow_item_added / borrow_item_removed /
-- borrow_requested / borrow_request_accepted /
-- borrow_request_declined / borrow_request_withdrawn /
-- borrow_item_returned) carry keys + ids only, never item
-- or condition text.
--
-- RLS ON with NO policies — board-proxy only (service role),
-- like borrow_items' predecessors.
-- "Ship disabled": the `borrowing` flag is NOT seeded
-- here. Existing groups have no row for it, so it is OFF until
-- they opt in. A group created after it ships seeds the current
-- set ON (group-creation v33 seeds the same list).
create table if not exists public.borrow_items (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  item text not null,
  condition text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint borrow_items_item check (char_length(item) >= 1 and char_length(item) <= 100),
  constraint borrow_items_condition check (condition is null or (char_length(condition) >= 1 and char_length(condition) <= 500))
);
-- One live item per normalised label per owner per group.
create unique index if not exists borrow_items_group_owner_item_unique
  on public.borrow_items (group_id, owner_id, lower(item)) where deleted_at is null;
create index if not exists borrow_items_group_live_idx on public.borrow_items (group_id, deleted_at) where deleted_at is null;
create index if not exists borrow_items_owner_live_idx on public.borrow_items (group_id, owner_id, deleted_at) where deleted_at is null;
alter table public.borrow_items enable row level security;

create table if not exists public.borrow_requests (
  id uuid primary key default gen_random_uuid(),
  item_id uuid not null references public.borrow_items(id) on delete cascade,
  group_id uuid not null references public.groups(id) on delete cascade,
  owner_id uuid not null references auth.users(id) on delete cascade,
  borrower_id uuid not null references auth.users(id) on delete cascade,
  item text not null,
  collect_at date not null,
  return_at date not null,
  status text not null default 'pending'
    check (status in ('pending', 'accepted', 'declined', 'withdrawn', 'returned')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  responded_at timestamptz,
  returned_at timestamptz,
  constraint borrow_requests_dates check (return_at >= collect_at)
);
-- One pending request per borrower per item: a declined or
-- withdrawn request can be re-made, a pending one cannot.
create unique index if not exists borrow_requests_item_borrower_pending_unique
  on public.borrow_requests (item_id, borrower_id) where status = 'pending';
create index if not exists borrow_requests_item_idx on public.borrow_requests (item_id, status);
create index if not exists borrow_requests_borrower_idx on public.borrow_requests (borrower_id, status);
create index if not exists borrow_requests_owner_idx on public.borrow_requests (owner_id, status);
alter table public.borrow_requests enable row level security;
