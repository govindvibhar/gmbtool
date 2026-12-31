begin;

create table public.billing_checkout_reservations (
  workspace_id uuid primary key references public.workspaces(id) on delete cascade,
  plan text not null check (plan in ('starter', 'pro')),
  idempotency_key text not null unique default ('checkout:' || gen_random_uuid()::text),
  created_at timestamptz not null default now()
);

alter table public.billing_checkout_reservations enable row level security;

revoke all on public.billing_checkout_reservations from public, anon, authenticated;
grant select, insert, update, delete on public.billing_checkout_reservations to service_role;

create function public.reserve_billing_checkout(p_workspace_id uuid, p_plan text)
returns table (idempotency_key text, plan text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid := auth.uid();
  v_reservation public.billing_checkout_reservations%rowtype;
begin
  if v_user is null or p_plan is null or p_plan not in ('starter', 'pro') then
    raise exception 'Invalid checkout request' using errcode = '22023';
  end if;

  perform 1 from public.workspaces as w
  where w.id = p_workspace_id and w.owner_id = v_user
  for update;

  if not found then
    raise exception 'Workspace unavailable' using errcode = '42501';
  end if;

  if exists (
    select 1 from public.subscriptions as s
    where s.workspace_id = p_workspace_id
      and s.status not in ('canceled', 'incomplete_expired')
  ) then
    raise exception 'Subscription already exists' using errcode = '55000';
  end if;

  insert into public.billing_checkout_reservations as r (workspace_id, plan)
  values (p_workspace_id, p_plan)
  on conflict (workspace_id) do nothing;

  select r.* into strict v_reservation
  from public.billing_checkout_reservations as r
  where r.workspace_id = p_workspace_id;

  if v_reservation.created_at <= now() - interval '23 hours' then
    raise exception 'Checkout requires reconciliation' using errcode = '55000';
  end if;

  return query select v_reservation.idempotency_key, v_reservation.plan;
end;
$$;

revoke all on function public.reserve_billing_checkout(uuid, text) from public, anon, authenticated;
grant execute on function public.reserve_billing_checkout(uuid, text) to authenticated;

commit;
