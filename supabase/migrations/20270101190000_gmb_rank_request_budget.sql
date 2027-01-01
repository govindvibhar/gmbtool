begin;

create table public.gmb_rank_monthly_usage (
  month_start date primary key check (extract(day from month_start) = 1),
  request_count integer not null default 0 check (request_count between 0 and 4500)
);

create table public.gmb_rank_workspace_monthly_usage (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  month_start date not null check (extract(day from month_start) = 1),
  request_count integer not null default 0 check (request_count between 0 and 500),
  primary key (workspace_id, month_start)
);

create table public.gmb_rank_request_reservations (
  scan_id uuid not null,
  grid_row smallint not null,
  grid_col smallint not null,
  month_start date not null references public.gmb_rank_monthly_usage(month_start),
  reserved_at timestamptz not null default clock_timestamp(),
  primary key (scan_id, grid_row, grid_col),
  foreign key (scan_id, grid_row, grid_col) references public.gmb_rank_points(scan_id, grid_row, grid_col) on delete cascade
);

alter table public.gmb_rank_monthly_usage enable row level security;
alter table public.gmb_rank_workspace_monthly_usage enable row level security;
alter table public.gmb_rank_request_reservations enable row level security;

revoke all on public.gmb_rank_monthly_usage, public.gmb_rank_workspace_monthly_usage, public.gmb_rank_request_reservations from public, anon, authenticated;
grant all on public.gmb_rank_monthly_usage, public.gmb_rank_workspace_monthly_usage, public.gmb_rank_request_reservations to service_role;

create function public.reserve_gmb_rank_point_request(
  p_workspace_id uuid,
  p_scan_id uuid,
  p_grid_row smallint,
  p_grid_col smallint,
  p_global_limit integer default 4500,
  p_workspace_limit integer default 500
) returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_month date;
  v_global_count integer;
  v_workspace_count integer;
begin
  if p_workspace_id is null or p_scan_id is null
    or p_grid_row is null or p_grid_col is null
    or p_global_limit is null or p_global_limit not between 0 and 4500
    or p_workspace_limit is null or p_workspace_limit not between 0 and 500 then
    raise exception 'Invalid rank request budget parameters' using errcode = '22023';
  end if;

  perform 1
  from public.gmb_rank_scans s
  join public.gmb_rank_keywords k on k.id = s.keyword_id
  join public.gmb_profiles gp on gp.id = k.gmb_profile_id
  join public.gmb_rank_points p on p.scan_id = s.id
  where s.id = p_scan_id
    and gp.workspace_id = p_workspace_id
    and s.provider = 'bright_data_serp'
    and s.status = 'running'
    and p.grid_row = p_grid_row
    and p.grid_col = p_grid_col
    and p.status = 'pending'
  for update of s, p;

  if not found then
    return 'invalid_point';
  end if;

  if exists (
    select 1 from public.gmb_rank_request_reservations r
    where r.scan_id = p_scan_id and r.grid_row = p_grid_row and r.grid_col = p_grid_col
  ) then
    return 'already_reserved';
  end if;

  v_month := date_trunc('month', timezone('UTC', clock_timestamp()))::date;

  insert into public.gmb_rank_monthly_usage (month_start)
  values (v_month) on conflict do nothing;

  select request_count into strict v_global_count
  from public.gmb_rank_monthly_usage
  where month_start = v_month for update;

  if v_global_count >= p_global_limit then
    return 'global_limit';
  end if;

  insert into public.gmb_rank_workspace_monthly_usage (workspace_id, month_start)
  values (p_workspace_id, v_month) on conflict do nothing;

  select request_count into strict v_workspace_count
  from public.gmb_rank_workspace_monthly_usage
  where workspace_id = p_workspace_id and month_start = v_month for update;

  if v_workspace_count >= p_workspace_limit then
    return 'workspace_limit';
  end if;

  insert into public.gmb_rank_request_reservations (scan_id, grid_row, grid_col, month_start)
  values (p_scan_id, p_grid_row, p_grid_col, v_month);

  update public.gmb_rank_monthly_usage
  set request_count = request_count + 1 where month_start = v_month;

  update public.gmb_rank_workspace_monthly_usage
  set request_count = request_count + 1
  where workspace_id = p_workspace_id and month_start = v_month;

  return 'reserved';
end;
$$;

revoke all on function public.reserve_gmb_rank_point_request(uuid, uuid, smallint, smallint, integer, integer) from public, anon, authenticated;
grant execute on function public.reserve_gmb_rank_point_request(uuid, uuid, smallint, smallint, integer, integer) to service_role;

commit;
