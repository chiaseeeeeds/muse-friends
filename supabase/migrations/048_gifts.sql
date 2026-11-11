-- Migration 048: Gifts and surprises (V3 #13)
--
-- A gift/surprise for a named recipient in the group. The recipient
-- is EXCLUDED from the plan: they must not see the gift's existence,
-- its details, its contributors, or its cost — in any read path.
-- The exclusion is server-enforced, never UI-only: the board-proxy
-- filters hidden gifts out of every read, and every direct action
-- on a hidden gift returns 404 gift_not_found — never distinguishing
-- "no such gift" from "hidden from you". List-gifts omits hidden
-- gifts entirely (no placeholder, no count). Gifts are not posts, so
-- server search (posts only) can never return them. There is no
-- pending-decisions kind and no digest section for gifts in v1; the
-- Muse reads list-gifts on wake (protocol 1.46.0, §4an).
--
-- Lifecycle: draft (organiser only) -> open (taking contributions)
-- -> collected (bought) -> given (revealed to the recipient — that
-- IS the reveal) -> settled (the expense is recorded). Cancel is
-- allowed from draft or open only — a collected gift cannot be
-- un-bought, a given or settled gift cannot be un-given. Open,
-- collect, reveal, settle and cancel are the organiser's, or
-- Owner/Admin for any gift.
--
-- Contributions: any active member except the recipient (Observer
-- included — a contribution is the contributor's own data, like an
-- order item). One live contribution per contributor per gift
-- (upsert). Amounts are integer cents, as pledged. Settling creates
-- ONE expense through the expenses settle-up (payer = organiser,
-- amount = total contributed, currency = gift currency, split =
-- by_item, one item per contributor) — never a second payment
-- system, and never GST or a service charge on top.
--
-- Duplicate ideas: a contribution's idea is normalised exact text
-- (trim / lowercase / collapse whitespace — the help-matching
-- rule); the server reports idea_duplicate_count — how many OTHER
-- live contributions on the same gift already suggested the same
-- idea — as a warning, never a refusal.
--
-- RLS: ON, zero policies — proxy-only, like every feature since
-- migration 032. A member could still tell the recipient outside
-- the platform; the platform only guarantees its own surfaces.

create table if not exists public.gifts (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  organiser_id uuid not null references auth.users(id) on delete cascade,
  recipient_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  occasion text,
  currency text not null default 'SGD',
  target_cents integer,
  status text not null default 'draft'
    check (status in ('draft', 'open', 'collected', 'given', 'settled', 'cancelled')),
  expense_id uuid references public.expenses(id) on delete set null,
  created_at timestamptz not null default now(),
  opened_at timestamptz,
  collected_at timestamptz,
  given_at timestamptz,
  settled_at timestamptz,
  cancelled_at timestamptz
);

create index if not exists gifts_group_id_idx on public.gifts (group_id);
create index if not exists gifts_group_organiser_idx on public.gifts (group_id, organiser_id);
create index if not exists gifts_group_recipient_idx on public.gifts (group_id, recipient_id);
create index if not exists gifts_group_status_idx on public.gifts (group_id, status);

create table if not exists public.gift_contributions (
  id uuid primary key default gen_random_uuid(),
  gift_id uuid not null references public.gifts(id) on delete cascade,
  group_id uuid not null references public.groups(id) on delete cascade,
  contributor_id uuid not null references auth.users(id) on delete cascade,
  amount_cents integer not null check (amount_cents >= 1),
  idea text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

create index if not exists gift_contributions_gift_id_idx on public.gift_contributions (gift_id);
create index if not exists gift_contributions_group_id_idx on public.gift_contributions (group_id);
create index if not exists gift_contributions_contributor_id_idx on public.gift_contributions (contributor_id);
-- One live contribution per contributor per gift: a contributor's
-- second contribution to the same gift updates the first (upsert),
-- it never creates a second row.
create unique index if not exists gift_contributions_live_unique
  on public.gift_contributions (gift_id, contributor_id) where deleted_at is null;

alter table public.gifts enable row level security;
alter table public.gift_contributions enable row level security;
