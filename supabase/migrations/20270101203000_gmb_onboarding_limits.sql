begin;

create table public.gmb_onboarding_limits (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  action text not null check (action in ('status', 'options', 'start', 'complete', 'categories', 'validate', 'create')),
  window_start timestamptz not null,
  attempts int not null check (attempts > 0),
  primary key (workspace_id, action)
);
alter table public.gmb_onboarding_limits enable row level security;
revoke all on public.gmb_onboarding_limits from public, anon, authenticated;
grant all on public.gmb_onboarding_limits to service_role;

create function public.reserve_gmb_onboarding(p_workspace_id uuid, p_action text)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_period interval;
  v_limit int;
  v_attempts int;
begin
  if p_workspace_id is null or p_action is null then return false; end if;
  if p_action = 'create' then v_limit := 1; v_period := interval '10 minutes';
  elsif p_action = 'start' then v_limit := 1; v_period := interval '10 minutes';
  elsif p_action = 'complete' then v_limit := 5; v_period := interval '10 minutes';
  elsif p_action in ('status','options','categories','validate') then v_limit := 6; v_period := interval '1 minute';
  else return false;
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_workspace_id::text || ':onboarding:' || p_action, 0));
  insert into public.gmb_onboarding_limits as limits (workspace_id, action, window_start, attempts)
  values (p_workspace_id, p_action, v_now, 1)
  on conflict (workspace_id, action) do update set
    window_start = case when limits.window_start <= v_now - v_period then v_now else limits.window_start end,
    attempts = case when limits.window_start <= v_now - v_period then 1 else limits.attempts + 1 end
  where limits.window_start <= v_now - v_period or limits.attempts < v_limit
  returning attempts into v_attempts;
  return v_attempts is not null;
end;
$$;
revoke all on function public.reserve_gmb_onboarding(uuid,text) from public, anon, authenticated;
grant execute on function public.reserve_gmb_onboarding(uuid,text) to service_role;

commit;
