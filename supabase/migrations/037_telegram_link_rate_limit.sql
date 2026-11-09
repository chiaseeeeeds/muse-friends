-- 037_telegram_link_rate_limit.sql — Telegram /link code rate limiting (security MEDIUM, audit item 4, 8 Nov 2026)
--
-- The /link code (6 chars, 32-char unambiguous alphabet, single-use)
-- had a 24-hour expiry and NO limit on wrong guesses: anyone in a
-- Telegram group with the bot could guess codes without limit. The
-- code space (32^6, ~1 billion) makes brute force infeasible inside
-- 24 hours even at Telegram's own message pace, but the audit asked
-- for attempts to be rate-limited and codes to expire in minutes,
-- and a guessed code is a group-binding primitive, so both are fixed
-- here. The expiry itself (24h -> 15 minutes) is a code change in
-- board-proxy link-telegram, not a schema change.
--
-- Two new columns on telegram_links, both reset on bind and on
-- re-link (link-telegram upsert sets them to 0 / null, so a fresh
-- code always starts with a clean window):
--   link_attempts: wrong /link guesses in the current window.
--   link_attempts_window_start: start of the current 1-hour fixed
--     window; null until the first wrong guess.
-- The bridge refuses a 6th wrong guess inside the window without
-- checking the code (fail closed); a correct code presented while
-- locked out is also refused — the owner re-links for a fresh code,
-- which resets the window. An expired code does not count as a
-- wrong guess (the owner was just slow; the reply already tells
-- them to re-link), and a bare /link with no code is not a guess.
-- No RLS change: telegram_links keeps RLS ON with NO policies.

alter table public.telegram_links
  add column link_attempts integer not null default 0,
  add column link_attempts_window_start timestamptz;

comment on column public.telegram_links.link_attempts is 'Wrong /link code guesses in the current 1-hour fixed window (max 5); reset on bind and on re-link.';
comment on column public.telegram_links.link_attempts_window_start is 'Start of the current /link guess window; null until the first wrong guess.';
