begin;

create table public.gmb_review_alert_cursors (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  location_key text not null check (location_key ~ '^[a-f0-9]{64}$'),
  last_checked_at timestamptz not null,
  primary key (workspace_id, location_key)
);

alter table public.gmb_review_alert_cursors enable row level security;
revoke all on public.gmb_review_alert_cursors from public, anon, authenticated;
grant all on public.gmb_review_alert_cursors to service_role;

create function public.advance_gmb_review_alert_cursor(
  p_workspace_id uuid, p_connection_id uuid, p_connection_version timestamptz,
  p_location_key text, p_checked_at timestamptz
) returns timestamptz
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_previous timestamptz;
  v_now timestamptz := clock_timestamp();
begin
  if p_location_key is null or p_location_key !~ '^[a-f0-9]{64}$'
    or p_checked_at is null or p_checked_at < v_now - interval '5 minutes'
    or p_checked_at > v_now + interval '1 minute' then
    raise exception 'INVALID_REVIEW_CHECK';
  end if;
  perform 1 from public.gmb_connections
    where id = p_connection_id and workspace_id = p_workspace_id
      and status = 'connected' and updated_at = p_connection_version
    for update;
  if not found then raise exception 'CONNECTION_CHANGED'; end if;

  delete from public.gmb_review_alert_cursors
    where workspace_id = p_workspace_id and last_checked_at < v_now - interval '30 days';
  select last_checked_at into v_previous from public.gmb_review_alert_cursors
    where workspace_id = p_workspace_id and location_key = p_location_key for update;
  if v_previous is not null and v_previous >= p_checked_at then return null; end if;
  insert into public.gmb_review_alert_cursors(workspace_id, location_key, last_checked_at)
    values (p_workspace_id, p_location_key, p_checked_at)
    on conflict (workspace_id, location_key) do update set last_checked_at = excluded.last_checked_at;
  return v_previous;
end;
$$;

revoke all on function public.advance_gmb_review_alert_cursor(uuid, uuid, timestamptz, text, timestamptz)
  from public, anon, authenticated;
grant execute on function public.advance_gmb_review_alert_cursor(uuid, uuid, timestamptz, text, timestamptz)
  to service_role;

create function public.clear_gmb_review_alert_cursors_on_disconnect()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if new.status <> 'connected' or new.connected_at is distinct from old.connected_at then
    delete from public.gmb_review_alert_cursors where workspace_id = new.workspace_id;
  end if;
  return new;
end;
$$;

revoke all on function public.clear_gmb_review_alert_cursors_on_disconnect() from public, anon, authenticated;
grant execute on function public.clear_gmb_review_alert_cursors_on_disconnect() to service_role;
create trigger clear_gmb_review_alert_cursors_on_disconnect
after update of status, connected_at on public.gmb_connections
for each row execute function public.clear_gmb_review_alert_cursors_on_disconnect();

commit;
