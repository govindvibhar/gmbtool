begin;

create table public.audit_jobs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  site_id uuid references public.sites(id) on delete set null,
  audit_id uuid references public.audits(id) on delete set null,
  url text not null check (char_length(url) between 1 and 2048),
  status text not null default 'running' check (status in ('running', 'completed', 'failed')),
  page_limit int not null default 10 check (page_limit between 1 and 500),
  started_at timestamptz not null default now(),
  lease_expires_at timestamptz not null default (now() + interval '3 minutes'),
  finished_at timestamptz,
  error text check (char_length(error) <= 300),
  check (lease_expires_at > started_at),
  check ((status = 'running') = (finished_at is null))
);

create index audit_jobs_workspace_started_idx
on public.audit_jobs(workspace_id, started_at desc);

create unique index audit_jobs_single_running_idx
on public.audit_jobs ((status))
where status = 'running';

alter table public.audit_jobs enable row level security;

revoke all on public.audit_jobs from public, anon, authenticated;
grant select on public.audit_jobs to authenticated;
grant all on public.audit_jobs to service_role;

create policy "workspace audit jobs"
on public.audit_jobs for select to authenticated
using (
  workspace_id in (
    select id from public.workspaces
    where owner_id = (select auth.uid())
  )
);

revoke insert, update, delete on public.audits from anon, authenticated;
grant select on public.audits to authenticated;

create function public.reserve_website_audit(p_user_id uuid, p_url text)
returns table(job_id uuid, site_id uuid, page_limit int)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_workspace_id uuid;
  v_site_id uuid;
  v_job_id uuid;
  v_now timestamptz := clock_timestamp();
begin
  if p_user_id is null or p_url is null
    or char_length(p_url) not between 1 and 2048
    or p_url !~ '^https?://'
    or p_url <> btrim(p_url) then
    raise exception 'INVALID_AUDIT_REQUEST';
  end if;

  perform pg_advisory_xact_lock(813429517, 4);

  select w.id into v_workspace_id
  from public.workspaces as w
  where w.owner_id = p_user_id;

  if v_workspace_id is null then
    raise exception 'WORKSPACE_NOT_FOUND';
  end if;

  update public.audit_jobs as j
  set status = 'failed',
      finished_at = v_now,
      error = 'Audit expired before completion.'
  where j.status = 'running'
    and j.lease_expires_at <= v_now;

  if exists (
    select 1 from public.audit_jobs as j where j.status = 'running'
  ) then
    raise exception 'AUDIT_BUSY';
  end if;

  if exists (
    select 1 from public.audit_jobs as j
    where j.workspace_id = v_workspace_id
      and j.started_at > v_now - interval '5 minutes'
  ) then
    raise exception 'AUDIT_COOLDOWN';
  end if;

  if (
    select count(*) from public.audit_jobs as j
    where j.workspace_id = v_workspace_id
      and j.started_at > v_now - interval '24 hours'
  ) >= 10 then
    raise exception 'AUDIT_DAILY_LIMIT';
  end if;

  insert into public.sites as s (workspace_id, url)
  values (v_workspace_id, p_url)
  on conflict (workspace_id, url) do update set url = excluded.url
  returning s.id into v_site_id;

  insert into public.audit_jobs as j (
    workspace_id, site_id, url, page_limit, started_at, lease_expires_at
  )
  values (
    v_workspace_id, v_site_id, p_url, 10, v_now, v_now + interval '3 minutes'
  )
  returning j.id into v_job_id;

  return query select v_job_id, v_site_id, 10;
end;
$$;

revoke all on function public.reserve_website_audit(uuid, text)
from public, anon, authenticated;
grant execute on function public.reserve_website_audit(uuid, text)
to service_role;

create function public.finish_website_audit(
  p_user_id uuid,
  p_job_id uuid,
  p_data jsonb,
  p_error text
)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_job public.audit_jobs%rowtype;
  v_audit_id uuid;
  v_now timestamptz := clock_timestamp();
begin
  perform pg_advisory_xact_lock(813429517, 4);

  select j.* into v_job
  from public.audit_jobs as j
  join public.workspaces as w on w.id = j.workspace_id
  where j.id = p_job_id
    and w.owner_id = p_user_id
  for update of j;

  if not found then
    raise exception 'AUDIT_JOB_NOT_FOUND';
  end if;

  if v_job.status = 'completed' then
    return v_job.audit_id;
  end if;

  if v_job.status = 'failed' then
    return null;
  end if;

  if v_job.lease_expires_at <= v_now
    or v_job.site_id is null
    or p_error is not null then
    update public.audit_jobs
    set status = 'failed',
        finished_at = v_now,
        error = left(
          case
            when v_job.lease_expires_at <= v_now then 'Audit expired before completion.'
            when v_job.site_id is null then 'The website was removed.'
            else coalesce(nullif(btrim(p_error), ''), 'Audit failed.')
          end,
          300
        )
    where id = v_job.id;
    return null;
  end if;

  if jsonb_typeof(p_data) is distinct from 'object'
    or jsonb_typeof(p_data -> 'pages') is distinct from 'array'
    or octet_length(p_data::text) > 8388608 then
    raise exception 'INVALID_AUDIT_RESULT';
  end if;

  if jsonb_array_length(p_data -> 'pages') not between 1 and v_job.page_limit
    or not jsonb_path_exists(p_data, '$.pages[*] ? (@.data.type() == "object")') then
    raise exception 'INVALID_AUDIT_RESULT';
  end if;

  if not exists (
    select 1 from public.sites as s
    where s.id = v_job.site_id and s.workspace_id = v_job.workspace_id
  ) then
    update public.audit_jobs
    set status = 'failed',
        finished_at = v_now,
        error = 'The website was removed.'
    where id = v_job.id;
    return null;
  end if;

  insert into public.audits (site_id, score, data)
  values (v_job.site_id, null, p_data)
  returning id into v_audit_id;

  update public.audit_jobs
  set status = 'completed',
      audit_id = v_audit_id,
      finished_at = v_now,
      error = null
  where id = v_job.id;

  return v_audit_id;
end;
$$;

revoke all on function public.finish_website_audit(uuid, uuid, jsonb, text)
from public, anon, authenticated;
grant execute on function public.finish_website_audit(uuid, uuid, jsonb, text)
to service_role;

commit;
