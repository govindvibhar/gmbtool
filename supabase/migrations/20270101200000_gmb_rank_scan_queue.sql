begin;

create function public.enqueue_gmb_rank_scan(
  p_workspace_id uuid,
  p_keyword_id uuid,
  p_request_key uuid,
  p_target_place_id text,
  p_search_depth smallint default 20
) returns table (scan_id uuid, outcome text)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_keyword public.gmb_rank_keywords%rowtype;
  v_scan_id uuid;
begin
  if p_workspace_id is null or p_keyword_id is null or p_request_key is null then
    raise exception 'Invalid rank scan identifiers' using errcode = '22023';
  end if;

  select k.* into v_keyword
  from public.gmb_rank_keywords k
  join public.gmb_profiles gp on gp.id = k.gmb_profile_id
  where k.id = p_keyword_id and gp.workspace_id = p_workspace_id
  for update of k;

  if not found then
    return query select null::uuid, 'keyword_not_found'::text;
    return;
  end if;

  select s.id into v_scan_id
  from public.gmb_rank_scans s
  where s.keyword_id = p_keyword_id and s.request_key = p_request_key;

  if found then
    return query select v_scan_id, 'existing'::text;
    return;
  end if;

  select s.id into v_scan_id
  from public.gmb_rank_scans s
  where s.keyword_id = p_keyword_id and s.status in ('queued', 'running');

  if found then
    return query select v_scan_id, 'active'::text;
    return;
  end if;

  if p_target_place_id is null or p_target_place_id <> btrim(p_target_place_id)
    or char_length(p_target_place_id) not between 1 and 255
    or p_search_depth is null or p_search_depth not between 1 and 100 then
    raise exception 'Invalid rank scan configuration' using errcode = '22023';
  end if;

  insert into public.gmb_rank_scans (
    keyword_id, request_key, keyword, center_lat, center_lng, grid_size, spacing_m,
    country_code, language_code, target_place_id, provider, search_depth
  ) values (
    v_keyword.id, p_request_key, v_keyword.keyword, v_keyword.center_lat,
    v_keyword.center_lng, v_keyword.grid_size, v_keyword.spacing_m,
    v_keyword.country_code, v_keyword.language_code, p_target_place_id,
    'bright_data_serp', p_search_depth
  ) returning id into v_scan_id;

  insert into public.gmb_rank_points (
    scan_id, grid_size, search_depth, grid_row, grid_col, latitude, longitude
  )
  with offsets as (
    select r as grid_row, c as grid_col,
      ((v_keyword.grid_size - 1) / 2 - r) * v_keyword.spacing_m::double precision as north_m,
      (c - (v_keyword.grid_size - 1) / 2) * v_keyword.spacing_m::double precision as east_m
    from generate_series(0, v_keyword.grid_size - 1) r
    cross join generate_series(0, v_keyword.grid_size - 1) c
  ), bearings as (
    select grid_row, grid_col,
      sqrt(north_m * north_m + east_m * east_m) / 6371008.8 as distance,
      case when north_m = 0 and east_m = 0 then 0 else atan2(east_m, north_m) end as bearing,
      radians(v_keyword.center_lat::double precision) as phi,
      radians(v_keyword.center_lng::double precision) as lambda
    from offsets
  ), latitudes as (
    select *, asin(greatest(-1.0, least(1.0,
      sin(phi) * cos(distance) + cos(phi) * sin(distance) * cos(bearing)
    ))) as target_phi
    from bearings
  ), destinations as (
    select grid_row, grid_col, degrees(target_phi) as latitude,
      degrees(lambda + atan2(
        sin(bearing) * sin(distance) * cos(phi),
        cos(distance) - sin(phi) * sin(target_phi)
      )) as longitude
    from latitudes
  )
  select v_scan_id, v_keyword.grid_size, p_search_depth, grid_row, grid_col,
    round(latitude::numeric, 6),
    round((longitude - 360.0 * floor((longitude + 180.0) / 360.0))::numeric, 6)
  from destinations;

  return query select v_scan_id, 'queued'::text;
end;
$$;

create function public.claim_next_gmb_rank_scan()
returns table (scan_id uuid, workspace_id uuid)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_scan_id uuid;
  v_workspace_id uuid;
begin
  select s.id, gp.workspace_id into v_scan_id, v_workspace_id
  from public.gmb_rank_scans s
  join public.gmb_rank_keywords k on k.id = s.keyword_id
  join public.gmb_profiles gp on gp.id = k.gmb_profile_id
  where s.status = 'queued'
    and (select count(*) from public.gmb_rank_points p where p.scan_id = s.id and p.status = 'pending')
      = s.grid_size * s.grid_size
  order by s.requested_at, s.id
  limit 1
  for update of s skip locked;

  if not found then
    return;
  end if;

  update public.gmb_rank_scans s
  set status = 'running', started_at = greatest(clock_timestamp(), s.requested_at)
  where s.id = v_scan_id;

  return query select v_scan_id, v_workspace_id;
end;
$$;

revoke all on function public.enqueue_gmb_rank_scan(uuid, uuid, uuid, text, smallint) from public, anon, authenticated;
revoke all on function public.claim_next_gmb_rank_scan() from public, anon, authenticated;
grant execute on function public.enqueue_gmb_rank_scan(uuid, uuid, uuid, text, smallint) to service_role;
grant execute on function public.claim_next_gmb_rank_scan() to service_role;

commit;
