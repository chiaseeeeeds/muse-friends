-- Muse Friends V1 — Migration 006: beta waitlist
-- ---------------------------------------------------------------------------
-- Purpose: the landing page's beta waitlist. This table holds ONLY what
-- the waitlist needs: an email to contact, an optional name, and an
-- optional free-text note about who the person would plan with.
-- Nothing else personal is collected here.
--
-- Privacy / RLS:
--   - RLS is ON.
--   - Anon may INSERT a row. The public form goes through the
--     waitlist-signup Edge Function (service-role insert), and the
--     insert policy also permits a direct anon insert — that is the
--     same write-only shape as the form, and it cannot read anything
--     back, so it cannot leak waitlist rows.
--   - There is deliberately NO select policy for anon or for
--     authenticated users: waitlist rows must never be readable
--     through PostgREST. Reads are for service-role / operators only,
--     outside this migration.
--   - Email is unique, lowercased by the function before insert, so
--     the same address cannot be listed twice. On a duplicate, the
--     function returns the same generic success as a new sign-up,
--     so a caller cannot probe whether an email is already listed.
--   - contacted_at is null until an operator contacts the person;
--     it is not set by the public form.
-- NOT APPLIED LIVE by the builder of this file — apply only after
-- review, as part of the landing-page release.

create table public.waitlist (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  name text,
  note text,
  created_at timestamptz not null default now(),
  contacted_at timestamptz
);

alter table public.waitlist enable row level security;

create policy "waitlist_insert_anon" on public.waitlist
  for insert with check (true);
