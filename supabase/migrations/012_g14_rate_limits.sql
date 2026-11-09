-- 012: G14 rate limits — fixed 1-hour counter buckets.
-- One row per (key, hour). The key is a namespaced string built by the
-- Edge Function, e.g. 'bp:post:u:<user-id>:g:<group-id>' or
-- 'su:ip:<sha256-of-ip>'. IPs are hashed by the caller, never stored raw.
-- The counter is bumped by public.check_rate_limit (SECURITY DEFINER,
-- service_role only); the Edge Functions call it via RPC and return 429
-- when the new count exceeds the limit. Fixed windows keep the retry
-- math trivial (seconds to the next hour boundary) and the table tiny:
-- the function prunes buckets older than 24h on every call.
-- RLS is on with no policies: only the service role (which bypasses RLS)
-- can read or write counters. No client, token, or prompt ever sees them.
create table if not exists public.rate_limit_counters (
  key text not null,
  window_start timestamptz not null,
  count int not null default 1,
  primary key (key, window_start)
);
alter table public.rate_limit_counters enable row level security;

create or replace function public.check_rate_limit(p_key text, p_limit int)
returns int
language plpgsql
security definer
as $$
declare
  v_count int;
begin
  -- Bound the table: drop buckets older than a day. Cheap (few rows)
  -- and it runs on every call, so no separate cleanup job is needed.
  delete from public.rate_limit_counters
    where window_start < now() - interval '24 hours';
  insert into public.rate_limit_counters (key, window_start, count)
    values (p_key, date_trunc('hour', now()), 1)
    on conflict (key, window_start)
    do update set count = public.rate_limit_counters.count + 1
    returning public.rate_limit_counters.count into v_count;
  return v_count;
end;
$$;
revoke all on function public.check_rate_limit(text, int) from public;
grant execute on function public.check_rate_limit(text, int) to service_role;
