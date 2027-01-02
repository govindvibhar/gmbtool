begin;

create function public.record_verified_lead_marketing_preference(
  p_workspace_id uuid,
  p_owner_id uuid,
  p_channel text,
  p_destination_fingerprint text
) returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_now timestamptz;
begin
  if p_workspace_id is null or p_owner_id is null or p_channel is null or
     p_channel not in ('email', 'whatsapp', 'rcs', 'sms') or
     p_destination_fingerprint is null or p_destination_fingerprint !~ '^[a-f0-9]{64}$' then
    raise exception 'Invalid verified marketing preference' using errcode = '22023';
  end if;

  perform 1 from public.workspaces w
  where w.id = p_workspace_id and w.owner_id = p_owner_id
  for share;
  if not found then return false; end if;

  v_now := clock_timestamp();
  insert into public.lead_marketing_preferences as m (
    workspace_id, channel, granted, consent_version, changed_at, verified_at, destination_fingerprint
  ) values (
    p_workspace_id, p_channel, true, 'rankpulse-trial-marketing-v1', v_now, v_now, p_destination_fingerprint
  ) on conflict (workspace_id, channel) do update set
    granted = true,
    consent_version = excluded.consent_version,
    changed_at = greatest(excluded.changed_at, m.changed_at + interval '1 microsecond'),
    verified_at = greatest(excluded.verified_at, m.changed_at + interval '1 microsecond'),
    destination_fingerprint = excluded.destination_fingerprint;

  return true;
end;
$$;

revoke all on function public.record_verified_lead_marketing_preference(uuid, uuid, text, text)
  from public, anon, authenticated;
grant execute on function public.record_verified_lead_marketing_preference(uuid, uuid, text, text)
  to service_role;

commit;
