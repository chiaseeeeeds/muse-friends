-- 023_memories.sql — Memories/albums (V2, fifteenth V2 feature, 7 Nov 2026)
--
-- Two tables, following the Tasks / Trip itineraries container+items
-- precedent (migrations 018, 020): a memory album is a shared photo
-- album per group/event, with per-photo visibility and download
-- controls (features.md §7: "Shared memories: photo album per
-- group/event, with per-photo visibility and download controls").
-- Albums are NOT posts: they never appear in the transcript or the
-- digest, and a photo never becomes a proposal by itself.
--
-- memory_albums: title (1-200 chars), note (at most 500 chars),
--   event_date (date, nullable — the event the album is for),
--   created_by, archived_at (soft delete via archive-album, no
--   unarchive in v1).
-- memory_photos: album_id FK cascade, title (1-200 chars), caption
--   (at most 500 chars), photo_url (text — an http(s) URL reference,
--   validated server-side, at most 2000 chars), taken_on (date,
--   nullable), visibility ('group' | 'private', default 'group'),
--   allow_download (boolean, default true), created_by, deleted_at
--   (soft delete via remove-photo). No hard-delete endpoint in v1.
--
-- Photos are URL references in v1 — no binary upload. Binary upload
-- needs Supabase Storage buckets + a signed-URL upload flow + PWA
-- file input + size/type limits, a separate storage item; the album
-- surface (albums, per-photo visibility, download controls) works on
-- URL references first, the same way Expenses shipped without
-- in-app payment and Trips shipped without booking.
--
-- Visibility: 'group' = every active member can see the photo;
-- 'private' = only its uploader + the group Owner/Admin can see it
-- (enforced server-side in list-albums; anyone else gets 404 on a
-- direct edit/remove, so the photo's existence does not leak).
-- allow_download governs whether the PWA offers a download link for
-- the photo. A URL is a URL — this is a UI affordance, not DRM: a
-- member who already has the URL can fetch it directly.
--
-- Ordering is server-side: albums newest first (created_at desc);
-- photos inside an album by taken_on asc (no date last), then
-- created_at asc — the chronological way to view an event's photos.
-- Dates are date-only YYYY-MM-DD — no datetimes, no timezone teeth.
--
-- Limits (enforced server-side): 20 live albums per group, 200 live
-- photos per album.
--
-- "Ship disabled" (Feature flags, V2): the `memories` flag is NOT
-- seeded here. Existing groups have no row for it, so it is OFF until
-- they opt in. A group created after it ships seeds the current set
-- ON (board-proxy seedGroupFeatures reads KNOWN_FEATURES;
-- group-creation v11 seeds the same list).

create table public.memory_albums (
  id uuid primary key default gen_random_uuid(),
  group_id uuid not null references public.groups(id) on delete cascade,
  created_by uuid not null references auth.users(id),
  title text not null check (char_length(title) >= 1),
  note text,
  event_date date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  archived_at timestamptz
);

create table public.memory_photos (
  id uuid primary key default gen_random_uuid(),
  album_id uuid not null references public.memory_albums(id) on delete cascade,
  created_by uuid not null references auth.users(id),
  title text not null check (char_length(title) >= 1),
  caption text,
  photo_url text not null check (char_length(photo_url) >= 1),
  taken_on date,
  visibility text not null default 'group' check (visibility in ('group', 'private')),
  allow_download boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

alter table public.memory_albums enable row level security;
alter table public.memory_photos enable row level security;

-- memory_albums / memory_photos: any active member of the group can
-- read them (the PWA "Memories" section lists them; the server filters
-- private photos out of the list for members who may not see them).
-- Writes go through board-proxy only (service role bypasses RLS);
-- there is deliberately no write policy for direct access.
create policy "memory_albums_select_member" on public.memory_albums
  for select to authenticated using (
    exists (
      select 1 from public.group_members m
      where m.group_id = memory_albums.group_id
        and m.user_id = auth.uid()
        and m.status = 'active'
    )
  );

create policy "memory_photos_select_member" on public.memory_photos
  for select to authenticated using (
    exists (
      select 1 from public.memory_albums a
      join public.group_members m on m.group_id = a.group_id
      where a.id = memory_photos.album_id
        and m.user_id = auth.uid()
        and m.status = 'active'
    )
  );

create index memory_albums_group_idx on public.memory_albums (group_id, created_at desc);
create index memory_photos_album_idx on public.memory_photos (album_id, taken_on, created_at);
