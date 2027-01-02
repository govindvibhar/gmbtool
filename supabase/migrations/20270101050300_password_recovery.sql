begin;

create table public.password_recovery_sessions (
  session_id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  expires_at timestamptz not null,
  consumed_at timestamptz
);
alter table public.password_recovery_sessions enable row level security;
revoke all on public.password_recovery_sessions from public, anon, authenticated;
grant select, insert, update, delete on public.password_recovery_sessions to service_role;

create function public.register_password_recovery(p_user_id uuid, p_session_id uuid)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
begin
  delete from public.password_recovery_sessions where expires_at < clock_timestamp();
  insert into public.password_recovery_sessions(session_id, user_id, expires_at)
  values (p_session_id, p_user_id, clock_timestamp() + interval '15 minutes')
  on conflict (session_id) do nothing;
  return found;
end;
$$;

create function public.consume_password_recovery(p_user_id uuid, p_session_id uuid)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
begin
  update public.password_recovery_sessions
  set consumed_at = clock_timestamp()
  where user_id = p_user_id and session_id = p_session_id
    and consumed_at is null and expires_at > clock_timestamp();
  return found;
end;
$$;

revoke all on function public.register_password_recovery(uuid, uuid) from public, anon, authenticated;
grant execute on function public.register_password_recovery(uuid, uuid) to service_role;
revoke all on function public.consume_password_recovery(uuid, uuid) from public, anon, authenticated;
grant execute on function public.consume_password_recovery(uuid, uuid) to service_role;

commit;
