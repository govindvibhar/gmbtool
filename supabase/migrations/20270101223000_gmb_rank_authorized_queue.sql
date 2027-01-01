begin;

create function public.enqueue_authorized_gmb_rank_scan(
  p_workspace_id uuid,
  p_owner_id uuid,
  p_connection_id uuid,
  p_connection_version timestamptz,
  p_location_name text,
  p_keyword_id uuid,
  p_request_key uuid,
  p_target_place_id text
) returns table (scan_id uuid, outcome text)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_connection_id uuid;
  v_grid_size smallint;
  v_scan_id uuid;
  v_month date;
  v_global_requests integer;
  v_workspace_requests integer;
begin
  if p_workspace_id is null or p_owner_id is null or p_connection_id is null or
    p_connection_version is null or p_keyword_id is null or p_request_key is null or
    p_location_name is null or p_location_name !~ '^locations/[0-9]{1,100}$' or
    p_target_place_id is null or p_target_place_id !~ '^[A-Za-z0-9_-]{1,255}$' then
    raise exception 'Invalid rank scan request' using errcode = '22023';
  end if;

  select c.id into v_connection_id
  from public.gmb_connections c
  join public.workspaces w on w.id = c.workspace_id
  where c.id = p_connection_id
    and c.workspace_id = p_workspace_id
    and w.owner_id = p_owner_id
    and c.status = 'connected'
    and c.granted_scope = 'https://www.googleapis.com/auth/business.manage'
    and c.updated_at = p_connection_version
  for update of c;

  if v_connection_id is null then
    return query select null::uuid, 'connection_changed'::text;
    return;
  end if;

  select k.grid_size into v_grid_size
  from public.gmb_rank_keywords k
  join public.gmb_profiles p on p.id = k.gmb_profile_id
  where k.id = p_keyword_id
    and p.workspace_id = p_workspace_id
    and p.gmb_location_id = p_location_name
  for update of k;

  if v_grid_size is null then
    return query select null::uuid, 'keyword_not_found'::text;
    return;
  end if;

  select s.id into v_scan_id
  from public.gmb_rank_scans s
  where s.keyword_id = p_keyword_id and s.request_key = p_request_key;

  if v_scan_id is not null then
    return query select v_scan_id, 'existing'::text;
    return;
  end if;

  select s.id into v_scan_id
  from public.gmb_rank_scans s
  where s.keyword_id = p_keyword_id and s.status in ('queued', 'running');

  if v_scan_id is not null then
    return query select v_scan_id, 'active'::text;
    return;
  end if;

  if exists (
    select 1
    from public.gmb_rank_scans s
    join public.gmb_rank_keywords k on k.id = s.keyword_id
    join public.gmb_profiles p on p.id = k.gmb_profile_id
    where p.workspace_id = p_workspace_id and s.status in ('queued', 'running')
  ) then
    return query select null::uuid, 'workspace_busy'::text;
    return;
  end if;

  if exists (
    select 1
    from public.gmb_rank_scans s
    join public.gmb_rank_keywords k on k.id = s.keyword_id
    join public.gmb_profiles p on p.id = k.gmb_profile_id
    where p.workspace_id = p_workspace_id
      and s.requested_at > clock_timestamp() - interval '1 minute'
  ) then
    return query select null::uuid, 'cooldown'::text;
    return;
  end if;

  v_month := date_trunc('month', timezone('UTC', clock_timestamp()))::date;
  select u.request_count into v_global_requests
  from public.gmb_rank_monthly_usage u where u.month_start = v_month;

  if coalesce(v_global_requests, 0) + v_grid_size * v_grid_size > 4500 then
    return query select null::uuid, 'global_limit'::text;
    return;
  end if;

  select u.request_count into v_workspace_requests
  from public.gmb_rank_workspace_monthly_usage u
  where u.workspace_id = p_workspace_id and u.month_start = v_month;

  if coalesce(v_workspace_requests, 0) + v_grid_size * v_grid_size > 500 then
    return query select null::uuid, 'workspace_limit'::text;
    return;
  end if;

  return query select e.scan_id, e.outcome
  from public.enqueue_gmb_rank_scan(p_workspace_id, p_keyword_id, p_request_key, p_target_place_id, 20::smallint) e;
end;
$$;

revoke all on function public.enqueue_authorized_gmb_rank_scan(uuid, uuid, uuid, timestamptz, text, uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function public.enqueue_authorized_gmb_rank_scan(uuid, uuid, uuid, timestamptz, text, uuid, uuid, text)
  to service_role;

commit;
