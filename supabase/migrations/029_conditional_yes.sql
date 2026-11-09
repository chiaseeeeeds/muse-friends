-- Migration 029: "I can come if…" plans (§11 V2, 7 Nov 2026)
-- Conditional yeses on RSVPs: a condition field + a resolved flag.
-- The condition must be group-visible (the group can only sort a
-- lift it can see), so no RLS change: RSVPs are group-visible by
-- design. Existing rows are firm as before (condition null,
-- resolved false).
alter table public.rsvps add column if not exists condition text;
alter table public.rsvps add column if not exists condition_resolved boolean not null default false;
