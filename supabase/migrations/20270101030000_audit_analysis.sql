begin;

create or replace function public.finish_website_audit(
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
  v_analysis jsonb;
  v_score int;
  v_value jsonb;
  v_number numeric;
  v_gemini_status text;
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

  if p_data ? 'analysis' then
    v_analysis := p_data -> 'analysis';

    if jsonb_typeof(v_analysis) is distinct from 'object'
      or (v_analysis -> 'version') is distinct from '1'::jsonb
      or jsonb_typeof(v_analysis -> 'seo') is distinct from 'object'
      or jsonb_typeof(v_analysis -> 'readiness') is distinct from 'object'
      or jsonb_typeof(v_analysis -> 'gemini') is distinct from 'object'
      or (v_analysis #> '{seo,version}') is distinct from '1'::jsonb
      or (v_analysis #> '{readiness,version}') is distinct from '1'::jsonb
      or jsonb_typeof(v_analysis #> '{seo,issues}') is distinct from 'array'
      or jsonb_typeof(v_analysis #> '{seo,pages}') is distinct from 'array'
      or jsonb_typeof(v_analysis #> '{readiness,issues}') is distinct from 'array'
      or jsonb_typeof(v_analysis #> '{readiness,pages}') is distinct from 'array'
      or jsonb_typeof(v_analysis #> '{seo,score}') is distinct from 'number' then
      raise exception 'INVALID_AUDIT_RESULT';
    end if;

    v_number := (v_analysis #>> '{seo,score}')::numeric;

    if v_number < 0 or v_number > 100 or trunc(v_number) <> v_number then
      raise exception 'INVALID_AUDIT_RESULT';
    end if;

    v_score := v_number::int;

    foreach v_value in array array[
      v_analysis #> '{readiness,aeoScore}',
      v_analysis #> '{readiness,geoScore}'
    ] loop
      if jsonb_typeof(v_value) is distinct from 'null' then
        if jsonb_typeof(v_value) is distinct from 'number' then
          raise exception 'INVALID_AUDIT_RESULT';
        end if;
        v_number := (v_value #>> '{}')::numeric;
        if v_number < 0 or v_number > 100 or trunc(v_number) <> v_number then
          raise exception 'INVALID_AUDIT_RESULT';
        end if;
      end if;
    end loop;

    v_gemini_status := v_analysis #>> '{gemini,status}';

    if v_gemini_status is null
      or v_gemini_status not in ('completed', 'skipped', 'failed') then
      raise exception 'INVALID_AUDIT_RESULT';
    end if;

    if v_gemini_status = 'completed' then
      if jsonb_typeof(v_analysis #> '{gemini,score}') is distinct from 'number'
        or jsonb_typeof(v_analysis #> '{gemini,issues}') is distinct from 'array'
        or jsonb_typeof(v_analysis #> '{gemini,model}') is distinct from 'string' then
        raise exception 'INVALID_AUDIT_RESULT';
      end if;

      v_number := (v_analysis #>> '{gemini,score}')::numeric;

      if v_number < 0 or v_number > 100 or trunc(v_number) <> v_number then
        raise exception 'INVALID_AUDIT_RESULT';
      end if;
    elsif jsonb_typeof(v_analysis #> '{gemini,reason}') is distinct from 'string' then
      raise exception 'INVALID_AUDIT_RESULT';
    end if;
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
  values (v_job.site_id, v_score, p_data)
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
