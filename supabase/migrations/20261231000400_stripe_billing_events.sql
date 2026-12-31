begin;

alter table public.subscriptions
  add column stripe_customer_id text,
  add column stripe_livemode boolean not null default false,
  add column reservation_key text,
  add column stripe_event_created bigint not null default 0;

create table public.stripe_billing_events (
  event_id text primary key,
  event_created bigint not null check (event_created > 0),
  livemode boolean not null,
  processed_at timestamptz not null default now()
);

alter table public.stripe_billing_events enable row level security;
revoke all on public.stripe_billing_events from public, anon, authenticated;
grant select, insert on public.stripe_billing_events to service_role;

create function public.apply_stripe_billing_event(
  p_event_id text,
  p_event_created bigint,
  p_workspace_id uuid,
  p_reservation_key text,
  p_livemode boolean,
  p_kind text,
  p_subscription_id text,
  p_customer_id text,
  p_plan text,
  p_status text,
  p_period_end timestamptz
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_subscription public.subscriptions%rowtype;
  v_has_subscription boolean;
  v_has_reservation boolean;
begin
  if p_event_id is null or p_event_id !~ '^evt_[A-Za-z0-9]+$'
     or p_event_created is null or p_event_created <= 0
     or p_workspace_id is null or p_livemode is null
     or p_reservation_key is null or p_reservation_key !~ '^checkout:[0-9a-fA-F-]{36}$'
     or p_kind is null or p_kind not in ('expired', 'subscription')
     or p_plan is null or p_plan not in ('starter', 'pro') then
    raise exception 'Invalid billing event' using errcode = '22023';
  end if;

  perform 1 from public.workspaces as w
  where w.id = p_workspace_id
  for update;
  if not found then
    return;
  end if;

  insert into public.stripe_billing_events (event_id, event_created, livemode)
  values (p_event_id, p_event_created, p_livemode)
  on conflict (event_id) do nothing;
  if not found then
    return;
  end if;

  select exists (
    select 1 from public.billing_checkout_reservations as r
    where r.workspace_id = p_workspace_id and r.idempotency_key = p_reservation_key
  ) into v_has_reservation;

  if p_kind = 'expired' then
    delete from public.billing_checkout_reservations as r
    where r.workspace_id = p_workspace_id and r.idempotency_key = p_reservation_key and r.plan = p_plan;
    return;
  end if;

  if p_subscription_id is null or p_subscription_id !~ '^sub_[A-Za-z0-9]+$'
     or p_customer_id is null or p_customer_id !~ '^cus_[A-Za-z0-9]+$'
     or p_status is null or p_status not in ('incomplete', 'incomplete_expired', 'trialing', 'active', 'past_due', 'canceled', 'unpaid', 'paused')
     or p_period_end is null then
    raise exception 'Invalid subscription state' using errcode = '22023';
  end if;

  select s.* into v_subscription from public.subscriptions as s where s.workspace_id = p_workspace_id;
  v_has_subscription := found;

  if v_has_subscription and v_subscription.stripe_id = p_subscription_id then
    if v_subscription.stripe_livemode <> p_livemode or v_subscription.reservation_key is distinct from p_reservation_key then
      raise exception 'Subscription identity mismatch' using errcode = '55000';
    end if;
    if p_event_created < v_subscription.stripe_event_created then
      return;
    end if;
  elsif not v_has_reservation then
    return;
  elsif v_has_subscription and v_subscription.status not in ('canceled', 'incomplete_expired') then
    raise exception 'Conflicting active subscription' using errcode = '55000';
  elsif v_has_subscription and v_subscription.stripe_livemode and not p_livemode then
    raise exception 'Test event cannot replace live billing' using errcode = '55000';
  end if;

  insert into public.subscriptions (workspace_id, stripe_id, stripe_customer_id, plan, status, current_period_end, stripe_livemode, reservation_key, stripe_event_created)
  values (p_workspace_id, p_subscription_id, p_customer_id, p_plan, p_status, p_period_end, p_livemode, p_reservation_key, p_event_created)
  on conflict (workspace_id) do update set
    stripe_id = excluded.stripe_id,
    stripe_customer_id = excluded.stripe_customer_id,
    plan = excluded.plan,
    status = excluded.status,
    current_period_end = excluded.current_period_end,
    stripe_livemode = excluded.stripe_livemode,
    reservation_key = excluded.reservation_key,
    stripe_event_created = excluded.stripe_event_created;

  delete from public.billing_checkout_reservations as r
  where r.workspace_id = p_workspace_id and r.idempotency_key = p_reservation_key;
end;
$$;

revoke all on function public.apply_stripe_billing_event(text, bigint, uuid, text, boolean, text, text, text, text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.apply_stripe_billing_event(text, bigint, uuid, text, boolean, text, text, text, text, text, timestamptz) to service_role;

commit;
