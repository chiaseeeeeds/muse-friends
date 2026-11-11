-- 047: Group orders (V3, twelfth V3 item, 9 Nov 2026).
-- Let one person collect an order for the group, for a
-- takeaway or a bulk purchase. Why it matters: every group
-- has a takeaway night or a bulk buy. Depends on: expenses.
-- Requires: everyone lists what they want, one person
-- collects it, costs and payments settle with expenses.
-- One person can take one order for the group, and everyone
-- lists what they want.
--
-- A group order is one collector's order — `title` (1-200
-- chars: what it is, e.g. "Pizza night", "Costco run"),
-- `kind` (`takeaway` | `bulk`), `currency` (3-letter ISO,
-- default SGD — the currency the whole order is priced in),
-- `delivery_fee_cents` (integer cents, default 0 — the
-- delivery or service fee on the order, split evenly among
-- the people who ordered), optional `note` (1-500 chars:
-- where it is from, when it closes, e.g. "Ordering from
-- Pizza Hut, closes 7pm"), and `status` (open | closed |
-- collected | settled | cancelled). The collector is the
-- member who created the order — exactly one collector per
-- order. At most 5 open-or-closed orders per collector per
-- group. A settled order records the expense it settled
-- into (`expense_id` -> expenses, null until settled).
--
-- An order item is one person's line on an order — `item`
-- (1-200 chars: what they want), `quantity` (1-99),
-- optional `price_cents` (integer cents — the unit price in
-- the order's currency, where known; null until the
-- collector fills it in at close time), optional
-- `preferences` (1-200 chars: how they want it, e.g. "no
-- chilli, less sugar"), optional `substitutes` (1-200
-- chars: what is acceptable instead, e.g. "if sold out,
-- get the chicken rice"), optional `spending_limit_cents`
-- (integer cents — the most the requester will pay for this
-- line in total, i.e. price x quantity; the collector may
-- not commit them beyond it). Money is integer cents in
-- the database (the errands precedent — spending limits
-- stored as integer cents) and validated on the wire by
-- the expenses money rule (a positive number with at most
-- 2 decimals, never silently rounded). A person may list
-- the same item twice — each line is a distinct want, so
-- there is no normalised-duplicate check (the errands
-- precedent). At most 20 live items per person per order.
-- Items are soft-deleted on removal (deleted_at), so a
-- cancelled order keeps its items as history.
--
-- Lifecycle: open (taking items) -> closed (the collector
-- approved the complete order — the approve-before-buy
-- gate: nothing is ever bought without the collector
-- approving the complete order) -> collected (delivered /
-- picked up) -> settled (the expense is recorded).
-- Cancel is allowed from open or closed only — a collected
-- order cannot be un-bought. Close, collect, settle and
-- cancel are the collector's, or Owner/Admin for any
-- order. Closing fills in any unpriced items (the
-- collector enters the actual prices) and may set the
-- final delivery fee; an order with no items cannot close
-- (409 group_order_empty); an item still unpriced after
-- the fill cannot close (409 group_order_unpriced_items);
-- a price that pushes a line over its spending limit
-- cannot close (409 group_order_over_limit).
--
-- Money rules: a person's total is the sum of their own
-- lines (price x quantity) PLUS an even share of the
-- delivery fee. The fee is split evenly among the people
-- who ordered (the expenses equal-split rule — integer
-- cents, a remainder of 1 cent goes one cent each to the
-- first orderers in order-of-first-item order); the
-- collector's own items count too when they ordered.
-- Nobody is ever charged a fee the group did not agree
-- to: the fee is set at creation, may be corrected at
-- close, and is shown in every order view. Totals are
-- computed, never stored — items are locked at close, so
-- close and settle always agree.
--
-- Settlement — the expenses settle-up, NOT a second
-- payment system: settling a collected order creates ONE
-- expense (payer = the collector, amount = the order
-- total, currency = the order currency, split = by_item —
-- one item per orderer, {label, amount: their total,
-- participants: [that orderer]}) through the same
-- validation create-expense runs (validateSplit, the 200
-- live-expenses cap). The order records the expense id.
-- The order's prices are as listed — the platform never
-- adds GST or a service charge to an order. If the
-- restaurant's prices exclude tax, the collector enters
-- the tax-inclusive amounts. Settling needs the expenses
-- flag ON as well as group_orders (403 feature_disabled
-- naming expenses when it is off). If an orderer has left
-- the group, settling is refused (409
-- group_order_settle_blocked) — their share is settled
-- outside the platform, or the collector records the
-- expense by hand with a custom split. Editing or
-- removing the settled expense is the normal expense flow
-- (a settled expense is refused 409 expense_settled until
-- un-settled) — the order keeps pointing at it, and
-- list-group-orders reports whether that expense is still
-- live (expense_live).
--
-- Privacy (server-enforced, the swaps precedent —
-- visibility is the point, the gate is the conflict check,
-- not secrecy): an order only works if the whole group can
-- see it — everyone needs to see the order to add to it,
-- and the collector needs to see every line to approve
-- and buy it. Orders and their items are GROUP-VISIBLE by
-- design — any member sees every order (title, collector
-- name, kind, currency, fee, status, totals) and every
-- item (who ordered what, quantity, price, preferences,
-- substitutes, line total). Per-person totals carry user
-- ids + names — who owes what is the point, like expense
-- shares. Audit rows (group_order_created /
-- group_order_item_added / group_order_item_removed /
-- group_order_closed / group_order_collected /
-- group_order_settled / group_order_cancelled) carry keys
-- + ids only, never title, item, preferences, or
-- substitutes text. The expense_created audit for a
-- settled order carries title + amount + currency, like
-- every create-expense.
--
-- RLS ON with NO policies — board-proxy only (service role),
-- like group orders' predecessors.
-- "Ship disabled": the `group_orders` flag is NOT seeded
-- here. Existing groups have no row for it, so it is OFF until
-- they opt in. A group created after it ships seeds the current
-- set ON (group-creation v35 seeds the same list).
create table if not exists public.group_orders (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  collector_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  kind text not null default 'takeaway',
  currency text not null default 'SGD',
  delivery_fee_cents integer not null default 0,
  note text,
  status text not null default 'open',
  expense_id uuid references public.expenses(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  closed_at timestamptz,
  collected_at timestamptz,
  settled_at timestamptz,
  cancelled_at timestamptz,
  constraint group_orders_title check (char_length(title) >= 1 and char_length(title) <= 200),
  constraint group_orders_kind check (kind in ('takeaway', 'bulk')),
  constraint group_orders_currency check (char_length(currency) = 3),
  constraint group_orders_fee check (delivery_fee_cents >= 0),
  constraint group_orders_note check (note is null or (char_length(note) >= 1 and char_length(note) <= 500)),
  constraint group_orders_status check (status in ('open', 'closed', 'collected', 'settled', 'cancelled'))
);
create index if not exists group_orders_group_idx on public.group_orders (group_id, status);
create index if not exists group_orders_collector_idx on public.group_orders (group_id, collector_id, status);
alter table public.group_orders enable row level security;

create table if not exists public.group_order_items (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.group_orders(id) on delete cascade,
  group_id uuid not null references public.groups(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  item text not null,
  quantity integer not null default 1,
  price_cents integer,
  preferences text,
  substitutes text,
  spending_limit_cents integer,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  constraint group_order_items_item check (char_length(item) >= 1 and char_length(item) <= 200),
  constraint group_order_items_quantity check (quantity >= 1 and quantity <= 99),
  constraint group_order_items_price check (price_cents is null or price_cents >= 0),
  constraint group_order_items_preferences check (preferences is null or (char_length(preferences) >= 1 and char_length(preferences) <= 200)),
  constraint group_order_items_substitutes check (substitutes is null or (char_length(substitutes) >= 1 and char_length(substitutes) <= 200)),
  constraint group_order_items_limit check (spending_limit_cents is null or spending_limit_cents >= 0)
);
create index if not exists group_order_items_order_idx on public.group_order_items (order_id, deleted_at);
create index if not exists group_order_items_group_user_idx on public.group_order_items (group_id, user_id, deleted_at);
alter table public.group_order_items enable row level security;
