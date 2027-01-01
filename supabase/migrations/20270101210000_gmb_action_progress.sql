begin;

create table public.gmb_action_progress (
  gmb_profile_id uuid not null references public.gmb_profiles(id) on delete cascade,
  check_id text not null check (check_id in (
    'business_name', 'primary_category', 'phone', 'website',
    'address_service_area', 'regular_hours', 'special_hours', 'description',
    'services', 'merchant_voice', 'operating_status', 'listing_health'
  )),
  status text not null default 'todo' check (status in ('todo', 'in_progress', 'marked_done')),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (gmb_profile_id, check_id),
  check (updated_at >= created_at)
);

alter table public.gmb_action_progress enable row level security;

revoke all on public.gmb_action_progress from public, anon, authenticated;
grant select on public.gmb_action_progress to authenticated;
grant insert (gmb_profile_id, check_id, status) on public.gmb_action_progress to authenticated;
grant update (status) on public.gmb_action_progress to authenticated;
grant all on public.gmb_action_progress to service_role;

create policy "workspace action progress read"
on public.gmb_action_progress for select to authenticated
using (gmb_profile_id in (
  select p.id
  from public.gmb_profiles p
  join public.workspaces w on w.id = p.workspace_id
  where w.owner_id = (select auth.uid())
));

create policy "workspace action progress insert"
on public.gmb_action_progress for insert to authenticated
with check (gmb_profile_id in (
  select p.id
  from public.gmb_profiles p
  join public.workspaces w on w.id = p.workspace_id
  where w.owner_id = (select auth.uid())
));

create policy "workspace action progress update"
on public.gmb_action_progress for update to authenticated
using (gmb_profile_id in (
  select p.id
  from public.gmb_profiles p
  join public.workspaces w on w.id = p.workspace_id
  where w.owner_id = (select auth.uid())
))
with check (gmb_profile_id in (
  select p.id
  from public.gmb_profiles p
  join public.workspaces w on w.id = p.workspace_id
  where w.owner_id = (select auth.uid())
));

create function public.stamp_gmb_action_progress()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := clock_timestamp();
    new.updated_at := new.created_at;
  else
    if new.gmb_profile_id <> old.gmb_profile_id or new.check_id <> old.check_id then
      raise exception 'Action progress identity cannot be changed' using errcode = '22023';
    end if;
    new.created_at := old.created_at;
    new.updated_at := greatest(clock_timestamp(), old.updated_at);
  end if;
  return new;
end;
$$;

create trigger gmb_action_progress_stamp
before insert or update on public.gmb_action_progress
for each row execute function public.stamp_gmb_action_progress();

revoke all on function public.stamp_gmb_action_progress() from public, anon, authenticated;
grant execute on function public.stamp_gmb_action_progress() to service_role;

create function public.set_gmb_action_progress(
  p_profile_id uuid,
  p_check_id text,
  p_status text
) returns public.gmb_action_progress
language sql
security invoker
set search_path = ''
as $$
  insert into public.gmb_action_progress (gmb_profile_id, check_id, status)
  values (p_profile_id, p_check_id, p_status)
  on conflict (gmb_profile_id, check_id)
  do update set status = excluded.status
  returning *;
$$;

revoke all on function public.set_gmb_action_progress(uuid, text, text) from public, anon, authenticated;
grant execute on function public.set_gmb_action_progress(uuid, text, text) to authenticated, service_role;

commit;
