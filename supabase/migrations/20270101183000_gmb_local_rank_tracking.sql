begin;

create table public.gmb_rank_keywords (
  id uuid primary key default gen_random_uuid(),
  gmb_profile_id uuid not null references public.gmb_profiles(id) on delete cascade,
  keyword text not null check (keyword = btrim(keyword) and char_length(keyword) between 1 and 180),
  center_lat numeric(9,6) not null check (center_lat between -85 and 85),
  center_lng numeric(9,6) not null check (center_lng between -180 and 180),
  grid_size smallint not null default 3 check (grid_size in (3, 5, 7)),
  spacing_m integer not null default 1000 check (spacing_m between 100 and 5000),
  country_code text not null check (country_code ~ '^[A-Z]{2}$'),
  language_code text not null default 'en' check (language_code ~ '^[a-z]{2,3}(-[A-Z]{2})?$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (updated_at >= created_at)
);

create unique index gmb_rank_keywords_profile_keyword_idx
  on public.gmb_rank_keywords (gmb_profile_id, lower(keyword), country_code, language_code);

create table public.gmb_rank_scans (
  id uuid primary key default gen_random_uuid(),
  keyword_id uuid not null references public.gmb_rank_keywords(id) on delete cascade,
  request_key uuid not null,
  keyword text not null check (keyword = btrim(keyword) and char_length(keyword) between 1 and 180),
  center_lat numeric(9,6) not null check (center_lat between -85 and 85),
  center_lng numeric(9,6) not null check (center_lng between -180 and 180),
  grid_size smallint not null check (grid_size in (3, 5, 7)),
  spacing_m integer not null check (spacing_m between 100 and 5000),
  country_code text not null check (country_code ~ '^[A-Z]{2}$'),
  language_code text not null check (language_code ~ '^[a-z]{2,3}(-[A-Z]{2})?$'),
  target_place_id text not null check (target_place_id = btrim(target_place_id) and char_length(target_place_id) between 1 and 255),
  provider text not null check (provider ~ '^[a-z][a-z0-9_]{1,39}$'),
  search_depth smallint not null default 20 check (search_depth between 1 and 100),
  status text not null default 'queued' check (status in ('queued', 'running', 'completed', 'partial', 'failed')),
  requested_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  unique (keyword_id, request_key),
  unique (id, grid_size, search_depth),
  check (started_at is null or started_at >= requested_at),
  check (finished_at is null or finished_at >= coalesce(started_at, requested_at)),
  check (
    (status = 'queued' and started_at is null and finished_at is null)
    or (status = 'running' and started_at is not null and finished_at is null)
    or (status in ('completed', 'partial') and started_at is not null and finished_at is not null)
    or (status = 'failed' and finished_at is not null)
  )
);

create unique index gmb_rank_scans_active_idx
  on public.gmb_rank_scans (keyword_id) where status in ('queued', 'running');

create index gmb_rank_scans_history_idx
  on public.gmb_rank_scans (keyword_id, requested_at desc);

create table public.gmb_rank_points (
  scan_id uuid not null,
  grid_size smallint not null,
  search_depth smallint not null,
  grid_row smallint not null check (grid_row >= 0 and grid_row < grid_size),
  grid_col smallint not null check (grid_col >= 0 and grid_col < grid_size),
  latitude numeric(9,6) not null check (latitude between -90 and 90),
  longitude numeric(9,6) not null check (longitude between -180 and 180),
  status text not null default 'pending' check (status in ('pending', 'ranked', 'not_found', 'error')),
  rank smallint check (rank between 1 and search_depth),
  checked_at timestamptz,
  primary key (scan_id, grid_row, grid_col),
  foreign key (scan_id, grid_size, search_depth) references public.gmb_rank_scans(id, grid_size, search_depth) on delete cascade,
  check ((status = 'ranked') = (rank is not null)),
  check ((status = 'pending') = (checked_at is null))
);

alter table public.gmb_rank_keywords enable row level security;
alter table public.gmb_rank_scans enable row level security;
alter table public.gmb_rank_points enable row level security;

revoke all on public.gmb_rank_keywords, public.gmb_rank_scans, public.gmb_rank_points from public, anon, authenticated;
grant select on public.gmb_rank_keywords, public.gmb_rank_scans, public.gmb_rank_points to authenticated;
grant all on public.gmb_rank_keywords, public.gmb_rank_scans, public.gmb_rank_points to service_role;

create policy "workspace rank keywords" on public.gmb_rank_keywords for select to authenticated
using (gmb_profile_id in (
  select p.id from public.gmb_profiles p
  join public.workspaces w on w.id = p.workspace_id
  where w.owner_id = (select auth.uid())
));

create policy "workspace rank scans" on public.gmb_rank_scans for select to authenticated
using (keyword_id in (select id from public.gmb_rank_keywords));

create policy "workspace rank points" on public.gmb_rank_points for select to authenticated
using (scan_id in (select id from public.gmb_rank_scans));

commit;
