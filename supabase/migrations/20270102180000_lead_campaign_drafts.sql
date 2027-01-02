begin;

create unique index lead_gmb_profiles_workspace_identity_idx on public.gmb_profiles(workspace_id, id);

create table public.lead_campaigns (
  workspace_id uuid primary key references public.lead_trials(workspace_id) on delete cascade,
  gmb_profile_id uuid not null,
  channel text not null check (channel in ('email', 'whatsapp', 'rcs', 'sms')),
  consent_changed_at timestamptz not null,
  audited_at timestamptz not null,
  created_at timestamptz not null default clock_timestamp(),
  status text not null default 'draft' check (status = 'draft'),
  drafts jsonb not null check (jsonb_typeof(drafts) = 'array' and jsonb_array_length(drafts) between 1 and 3),
  foreign key (workspace_id, gmb_profile_id) references public.gmb_profiles(workspace_id, id) on delete cascade
);

alter table public.lead_campaigns enable row level security;
revoke all on public.lead_campaigns from public, anon, authenticated;
grant select on public.lead_campaigns to authenticated;
grant all on public.lead_campaigns to service_role;

create policy "own lead campaign drafts" on public.lead_campaigns for select to authenticated
using (workspace_id in (select id from public.workspaces where owner_id = (select auth.uid())));

create function public.save_lead_campaign_drafts(
  p_workspace_id uuid,
  p_owner_id uuid,
  p_profile_id uuid,
  p_connection_id uuid,
  p_connection_version timestamptz,
  p_channel text,
  p_consent_changed_at timestamptz,
  p_audited_at timestamptz,
  p_drafts jsonb
) returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_trial public.lead_trials%rowtype;
  v_now timestamptz := clock_timestamp();
  v_draft jsonb;
  v_stage text;
  v_at timestamptz;
  v_previous_at timestamptz;
  v_index integer := 0;
  v_count integer;
begin
  if p_workspace_id is null or p_owner_id is null or p_profile_id is null or
     p_connection_id is null or p_connection_version is null or p_channel is null or
     p_channel not in ('email', 'whatsapp', 'rcs', 'sms') or
     p_consent_changed_at is null or p_audited_at is null or
     p_drafts is null or jsonb_typeof(p_drafts) <> 'array' then
    raise exception 'Invalid lead campaign' using errcode = '22023';
  end if;

  v_count := jsonb_array_length(p_drafts);
  if v_count < 1 or v_count > 3 then
    raise exception 'Invalid lead campaign size' using errcode = '22023';
  end if;

  select t.* into v_trial from public.lead_trials t
  join public.workspaces w on w.id = t.workspace_id
  where t.workspace_id = p_workspace_id and w.owner_id = p_owner_id
  for update of t;

  if not found then return 'ineligible'; end if;
  v_now := clock_timestamp();
  if v_trial.ended_at is not null or
     v_trial.started_at > p_audited_at or p_audited_at > v_now or
     p_audited_at < v_now - interval '1 day' or v_trial.ends_at <= v_now then
    return 'ineligible';
  end if;

  if exists (select 1 from public.subscriptions s where s.workspace_id = p_workspace_id) then
    return 'ineligible';
  end if;

  perform 1 from public.gmb_connections c
  where c.id = p_connection_id and c.workspace_id = p_workspace_id
    and c.status = 'connected' and c.updated_at = p_connection_version
    and c.granted_scope = 'https://www.googleapis.com/auth/business.manage'
  for share;
  if not found then return 'ineligible'; end if;

  perform 1 from public.gmb_profiles p
  where p.id = p_profile_id and p.workspace_id = p_workspace_id
  for key share;
  if not found then return 'ineligible'; end if;

  perform 1 from public.lead_marketing_preferences m
  where m.workspace_id = p_workspace_id and m.channel = p_channel
    and m.granted and m.consent_version = 'rankpulse-trial-marketing-v1'
    and m.changed_at = p_consent_changed_at
    and m.changed_at <= v_now and m.verified_at is not null
    and m.verified_at <= v_now and m.destination_fingerprint is not null
  for share;
  if not found then return 'ineligible'; end if;

  if exists (select 1 from public.lead_campaigns c where c.workspace_id = p_workspace_id) then
    return 'exists';
  end if;

  for v_draft in select value from jsonb_array_elements(p_drafts) loop
    v_index := v_index + 1;
    v_stage := v_draft->>'stage';
    if jsonb_typeof(v_draft) <> 'object' or
       v_draft - array['stage', 'channel', 'proposedAt', 'checkId', 'message', 'status', 'sent',
         'requiresUnsubscribe', 'requiresEligibilityRecheck']::text[] <> '{}'::jsonb or
       v_stage is null or v_stage not in ('audit', 'improvement', 'upgrade') or
       (v_index = 1 and v_stage <> 'audit') or (v_index > 1 and v_stage = 'audit') or
       (v_stage = 'improvement' and v_index <> 2) or
       (v_stage = 'upgrade' and v_index <> v_count) or
       v_draft->>'channel' is distinct from p_channel or
       v_draft->>'checkId' is null or v_draft->>'checkId' not in
         ('merchant_voice', 'listing_health', 'primary_category', 'business_name', 'description') or
       v_draft->>'status' is distinct from 'draft' or
       v_draft->'sent' is distinct from 'false'::jsonb or
       v_draft->'requiresUnsubscribe' is distinct from 'true'::jsonb or
       v_draft->'requiresEligibilityRecheck' is distinct from 'true'::jsonb or
       jsonb_typeof(v_draft->'message') is distinct from 'string' or
       char_length(v_draft->>'message') not between 1 and 600 or
       v_draft->>'message' not like 'RankPulse: %' or
       jsonb_typeof(v_draft->'proposedAt') is distinct from 'string' then
      raise exception 'Invalid lead draft' using errcode = '22023';
    end if;

    v_at := (v_draft->>'proposedAt')::timestamptz;
    if v_at < p_audited_at or v_at >= v_trial.ends_at or
       (v_index = 1 and v_at > v_now + interval '1 minute') or
       (v_previous_at is not null and v_at < v_previous_at + interval '48 hours') then
      raise exception 'Invalid lead draft schedule' using errcode = '22023';
    end if;
    v_previous_at := v_at;
  end loop;

  insert into public.lead_campaigns (workspace_id, gmb_profile_id, channel, consent_changed_at, audited_at, drafts)
  values (p_workspace_id, p_profile_id, p_channel, p_consent_changed_at, p_audited_at, p_drafts);
  return 'created';
end;
$$;

revoke all on function public.save_lead_campaign_drafts(uuid, uuid, uuid, uuid, timestamptz, text, timestamptz, timestamptz, jsonb)
  from public, anon, authenticated;
grant execute on function public.save_lead_campaign_drafts(uuid, uuid, uuid, uuid, timestamptz, text, timestamptz, timestamptz, jsonb)
  to service_role;

commit;
