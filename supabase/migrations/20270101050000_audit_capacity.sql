begin;

drop index public.audit_jobs_single_running_idx;

create unique index audit_jobs_workspace_running_idx
on public.audit_jobs (workspace_id)
where status = 'running';

create index audit_jobs_active_idx on public.audit_jobs (lease_expires_at)
where status = 'running';

create table public.audit_capacity (
  singleton boolean primary key default true check (singleton),
  max_concurrent integer not null default 2 check (max_concurrent between 1 and 32)
);

insert into public.audit_capacity (singleton, max_concurrent) values (true, 2);
alter table public.audit_capacity enable row level security;
revoke all on public.audit_capacity from public, anon, authenticated;
grant select, update on public.audit_capacity to service_role;

create or replace function public.reserve_website_audit(p_user_id uuid, p_url text)
returns table(job_id uuid, site_id uuid, page_limit int)
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_workspace_id uuid;
  v_site_id uuid;
  v_job_id uuid;
  v_now timestamptz;
  v_capacity integer;
begin
  if p_user_id is null or p_url is null
    or char_length(p_url) not between 1 and 2048
    or p_url !~ '^https?://'
    or p_url <> btrim(p_url) then
    raise exception 'INVALID_AUDIT_REQUEST';
  end if;

  perform pg_advisory_xact_lock(813429517, 4);
  v_now := clock_timestamp();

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
    select 1 from public.audit_jobs as j where j.status = 'running' and j.workspace_id = v_workspace_id
  ) then
    raise exception 'AUDIT_WORKSPACE_BUSY';
  end if;

  select c.max_concurrent into v_capacity from public.audit_capacity as c where c.singleton;
  if v_capacity is null then
    raise exception 'AUDIT_CAPACITY_UNAVAILABLE';
  end if;
  if (select count(*) from public.audit_jobs as j where j.status = 'running') >= v_capacity then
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

update public.audits
set score = (data #>> '{analysis,seo,score}')::integer
where score is null
  and jsonb_typeof(data #> '{analysis,seo,score}') = 'number'
  and (data #>> '{analysis,seo,score}') ~ '^(0|[1-9][0-9]?|100)$';

commit;
