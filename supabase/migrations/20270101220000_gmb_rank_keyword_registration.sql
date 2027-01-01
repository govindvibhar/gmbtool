begin;

create function public.create_gmb_rank_keyword(
  p_workspace_id uuid,
  p_owner_id uuid,
  p_profile_id uuid,
  p_keyword text,
  p_center_lat numeric,
  p_center_lng numeric,
  p_grid_size smallint,
  p_spacing_m integer,
  p_country_code text,
  p_language_code text
) returns table (keyword_id uuid, outcome text)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_profile_id uuid;
  v_keyword_id uuid;
begin
  if p_workspace_id is null or p_owner_id is null or p_profile_id is null or
    p_keyword is null or p_keyword <> btrim(p_keyword) or char_length(p_keyword) not between 1 and 180 or
    p_center_lat is null or p_center_lat not between -85 and 85 or
    p_center_lng is null or p_center_lng not between -180 and 180 or
    p_grid_size is null or p_grid_size not in (3, 5, 7) or
    p_spacing_m is null or p_spacing_m not between 100 and 5000 or
    p_country_code is null or p_country_code !~ '^[A-Z]{2}$' or
    p_language_code is null or p_language_code !~ '^[a-z]{2,3}(-[A-Z]{2})?$' then
    raise exception 'Invalid rank keyword configuration' using errcode = '22023';
  end if;

  select p.id into v_profile_id
  from public.gmb_profiles p
  join public.workspaces w on w.id = p.workspace_id
  where p.id = p_profile_id
    and p.workspace_id = p_workspace_id
    and w.owner_id = p_owner_id
    and exists (
      select 1 from public.gmb_connections c
      where c.workspace_id = w.id and c.status = 'connected'
    )
  for update of p;

  if v_profile_id is null then
    return query select null::uuid, 'profile_unavailable'::text;
    return;
  end if;

  select k.id into v_keyword_id
  from public.gmb_rank_keywords k
  where k.gmb_profile_id = p_profile_id
    and lower(k.keyword) = lower(p_keyword)
    and k.country_code = p_country_code
    and k.language_code = p_language_code;

  if v_keyword_id is not null then
    return query select v_keyword_id, 'existing'::text;
    return;
  end if;

  if (select count(*) from public.gmb_rank_keywords k where k.gmb_profile_id = p_profile_id) >= 50 then
    return query select null::uuid, 'keyword_limit'::text;
    return;
  end if;

  insert into public.gmb_rank_keywords (
    gmb_profile_id, keyword, center_lat, center_lng, grid_size, spacing_m, country_code, language_code
  ) values (
    p_profile_id, p_keyword, p_center_lat, p_center_lng, p_grid_size, p_spacing_m, p_country_code, p_language_code
  )
  on conflict (gmb_profile_id, lower(keyword), country_code, language_code) do nothing
  returning id into v_keyword_id;

  if v_keyword_id is not null then
    return query select v_keyword_id, 'created'::text;
    return;
  end if;

  select k.id into v_keyword_id
  from public.gmb_rank_keywords k
  where k.gmb_profile_id = p_profile_id
    and lower(k.keyword) = lower(p_keyword)
    and k.country_code = p_country_code
    and k.language_code = p_language_code;

  return query select v_keyword_id, 'existing'::text;
end;
$$;

revoke all on function public.create_gmb_rank_keyword(uuid, uuid, uuid, text, numeric, numeric, smallint, integer, text, text)
  from public, anon, authenticated;
grant execute on function public.create_gmb_rank_keyword(uuid, uuid, uuid, text, numeric, numeric, smallint, integer, text, text)
  to service_role;

commit;
