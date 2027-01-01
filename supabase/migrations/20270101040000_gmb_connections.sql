begin;

create table public.gmb_connections (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null unique references public.workspaces(id) on delete cascade,
  status text not null default 'disconnected' check (status in ('connected', 'reconnect_required', 'disconnected')),
  refresh_token_ciphertext text check (
    refresh_token_ciphertext is null or (
      char_length(refresh_token_ciphertext) between 40 and 8192
      and refresh_token_ciphertext ~ '^v1[.][A-Za-z0-9_-]{16}[.][A-Za-z0-9_-]+[.][A-Za-z0-9_-]{22}$'
    )
  ),
  granted_scope text check (granted_scope is null or granted_scope = 'https://www.googleapis.com/auth/business.manage'),
  connected_at timestamptz,
  updated_at timestamptz not null default now(),
  check ((status = 'connected') = (refresh_token_ciphertext is not null)),
  check (status <> 'connected' or (granted_scope is not null and connected_at is not null))
);

create table public.gmb_oauth_states (
  state_hash text primary key check (state_hash ~ '^[a-f0-9]{64}$'),
  workspace_id uuid not null unique references public.workspaces(id) on delete cascade,
  code_verifier_ciphertext text not null check (
    char_length(code_verifier_ciphertext) between 40 and 8192
    and code_verifier_ciphertext ~ '^v1[.][A-Za-z0-9_-]{16}[.][A-Za-z0-9_-]+[.][A-Za-z0-9_-]{22}$'
  ),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  check (expires_at > created_at and expires_at <= created_at + interval '15 minutes')
);

create index gmb_oauth_states_expiry_idx on public.gmb_oauth_states(expires_at);

alter table public.gmb_profiles
  add column gmb_account_id text check (gmb_account_id is null or gmb_account_id ~ '^accounts/[0-9]{1,100}$');

alter table public.gmb_connections enable row level security;
alter table public.gmb_oauth_states enable row level security;

revoke all on public.gmb_connections, public.gmb_oauth_states from public, anon, authenticated;
grant select (id, workspace_id, status, granted_scope, connected_at, updated_at)
  on public.gmb_connections to authenticated;
grant all on public.gmb_connections, public.gmb_oauth_states to service_role;

create policy "workspace gmb connection metadata"
on public.gmb_connections for select to authenticated
using (
  workspace_id in (
    select id from public.workspaces where owner_id = (select auth.uid())
  )
);

commit;
