begin;

create table public.lead_trials (
  workspace_id uuid primary key references public.workspaces(id) on delete cascade,
  started_at timestamptz not null,
  ends_at timestamptz not null,
  ended_at timestamptz,
  check (ends_at > started_at),
  check (ended_at is null or ended_at >= started_at)
);

create table public.lead_marketing_preferences (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  channel text not null check (channel in ('email', 'whatsapp', 'rcs', 'sms')),
  granted boolean not null default false,
  consent_version text not null check (char_length(consent_version) between 1 and 80),
  changed_at timestamptz not null default now(),
  verified_at timestamptz,
  destination_fingerprint text,
  primary key (workspace_id, channel),
  check (
    (verified_at is null and destination_fingerprint is null)
    or (
      granted and verified_at is not null and verified_at >= changed_at
      and destination_fingerprint is not null and destination_fingerprint ~ '^[a-f0-9]{64}$'
    )
  )
);

alter table public.lead_trials enable row level security;
alter table public.lead_marketing_preferences enable row level security;

revoke all on public.lead_trials, public.lead_marketing_preferences from public, anon, authenticated;
grant select on public.lead_trials to authenticated;
grant select (workspace_id, channel, granted, consent_version, changed_at, verified_at)
  on public.lead_marketing_preferences to authenticated;
grant all on public.lead_trials, public.lead_marketing_preferences to service_role;

create policy "own lead trial" on public.lead_trials for select to authenticated
using (workspace_id in (select id from public.workspaces where owner_id = (select auth.uid())));

create policy "own marketing preferences" on public.lead_marketing_preferences for select to authenticated
using (workspace_id in (select id from public.workspaces where owner_id = (select auth.uid())));

create function public.record_lead_marketing_preference(p_channel text, p_granted boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_workspace_id uuid;
begin
  if auth.uid() is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;
  if p_granted is null or p_channel is null or p_channel not in ('email', 'whatsapp', 'rcs', 'sms') then
    raise exception 'Invalid marketing preference' using errcode = '22023';
  end if;

  select id into v_workspace_id from public.workspaces where owner_id = auth.uid();
  if v_workspace_id is null then
    raise exception 'Workspace required' using errcode = '42501';
  end if;

  insert into public.lead_marketing_preferences (
    workspace_id, channel, granted, consent_version, changed_at
  )
  values (
    v_workspace_id, p_channel, p_granted, 'rankpulse-trial-marketing-v1', clock_timestamp()
  )
  on conflict (workspace_id, channel) do update set
    granted = excluded.granted,
    consent_version = excluded.consent_version,
    changed_at = clock_timestamp(),
    verified_at = null,
    destination_fingerprint = null;
end;
$$;

revoke all on function public.record_lead_marketing_preference(text, boolean) from public, anon, authenticated;
grant execute on function public.record_lead_marketing_preference(text, boolean) to authenticated;

commit;
