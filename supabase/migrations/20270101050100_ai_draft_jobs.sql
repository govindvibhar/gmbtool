begin;

create table public.ai_draft_jobs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  kind text not null check (kind in ('website_fix', 'profile_fix', 'review_reply', 'post_rewrite')),
  created_at timestamptz not null,
  lease_expires_at timestamptz not null,
  finished_at timestamptz
);

create index ai_draft_jobs_created_idx on public.ai_draft_jobs (created_at);
create index ai_draft_jobs_workspace_idx on public.ai_draft_jobs (workspace_id, created_at);

alter table public.ai_draft_jobs enable row level security;
revoke all on public.ai_draft_jobs from public, anon, authenticated;
grant select, insert, update, delete on public.ai_draft_jobs to service_role;

create function public.reserve_ai_draft(p_user_id uuid, p_kind text)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_workspace_id uuid;
  v_job_id uuid;
  v_now timestamptz;
  v_cooldown interval;
  v_kind_limit integer;
begin
  if p_user_id is null or p_kind is null or p_kind not in ('website_fix', 'profile_fix', 'review_reply', 'post_rewrite') then
    raise exception 'INVALID_DRAFT_REQUEST';
  end if;

  select w.id into v_workspace_id from public.workspaces w where w.owner_id = p_user_id;
  if v_workspace_id is null then raise exception 'WORKSPACE_NOT_FOUND'; end if;

  perform pg_advisory_xact_lock(813429517, 5);
  v_now := clock_timestamp();
  v_cooldown := case when p_kind in ('website_fix', 'profile_fix') then interval '15 seconds' else interval '5 seconds' end;
  v_kind_limit := case when p_kind in ('website_fix', 'profile_fix') then 5 else 10 end;

  delete from public.ai_draft_jobs where created_at < v_now - interval '24 hours';

  if (select count(*) from public.ai_draft_jobs j where j.finished_at is null and j.lease_expires_at > v_now) >= 2
    or exists (select 1 from public.ai_draft_jobs j where j.workspace_id = v_workspace_id and j.finished_at is null and j.lease_expires_at > v_now)
    or (select count(*) from public.ai_draft_jobs j where j.created_at > v_now - interval '1 hour') >= 30
    or (select count(*) from public.ai_draft_jobs j where j.workspace_id = v_workspace_id and j.created_at > v_now - interval '1 hour') >= 10
    or (select count(*) from public.ai_draft_jobs j where j.workspace_id = v_workspace_id and j.kind = p_kind and j.created_at > v_now - interval '1 hour') >= v_kind_limit
    or exists (select 1 from public.ai_draft_jobs j where j.workspace_id = v_workspace_id and j.created_at > v_now - v_cooldown)
  then
    raise exception 'AI_DRAFT_LIMIT';
  end if;

  insert into public.ai_draft_jobs (workspace_id, kind, created_at, lease_expires_at)
  values (v_workspace_id, p_kind, v_now, v_now + interval '1 minute')
  returning id into v_job_id;

  return v_job_id;
end;
$$;

create function public.release_ai_draft(p_user_id uuid, p_job_id uuid)
returns void
language sql
security invoker
set search_path = ''
as $$
  update public.ai_draft_jobs j
  set finished_at = clock_timestamp()
  from public.workspaces w
  where j.id = p_job_id and w.id = j.workspace_id and w.owner_id = p_user_id
    and j.finished_at is null;
$$;

revoke all on function public.reserve_ai_draft(uuid, text) from public, anon, authenticated;
grant execute on function public.reserve_ai_draft(uuid, text) to service_role;
revoke all on function public.release_ai_draft(uuid, uuid) from public, anon, authenticated;
grant execute on function public.release_ai_draft(uuid, uuid) to service_role;

commit;
