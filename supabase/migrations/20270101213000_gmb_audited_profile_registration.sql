begin;

create function public.register_gmb_audited_profile(
  p_workspace_id uuid,
  p_owner_id uuid,
  p_connection_id uuid,
  p_connection_version timestamptz,
  p_location_name text
) returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_connection_id uuid;
  v_profile_id uuid;
begin
  if p_workspace_id is null or p_owner_id is null or p_connection_id is null or
     p_connection_version is null or p_location_name is null or
     p_location_name !~ '^locations/[0-9]{1,100}$' then
    raise exception 'Invalid GBP profile registration' using errcode = '22023';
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
    return null;
  end if;

  select p.id into v_profile_id
  from public.gmb_profiles p
  where p.workspace_id = p_workspace_id
    and p.gmb_location_id = p_location_name;

  if v_profile_id is not null then
    return v_profile_id;
  end if;

  insert into public.gmb_profiles (workspace_id, gmb_location_id, name)
  values (p_workspace_id, p_location_name, 'Google Business Profile')
  on conflict (workspace_id, gmb_location_id) do nothing
  returning id into v_profile_id;

  if v_profile_id is null then
    select p.id into v_profile_id
    from public.gmb_profiles p
    where p.workspace_id = p_workspace_id
      and p.gmb_location_id = p_location_name;
  end if;

  return v_profile_id;
end;
$$;

revoke all on function public.register_gmb_audited_profile(uuid, uuid, uuid, timestamptz, text)
  from public, anon, authenticated;
grant execute on function public.register_gmb_audited_profile(uuid, uuid, uuid, timestamptz, text)
  to service_role;

commit;
