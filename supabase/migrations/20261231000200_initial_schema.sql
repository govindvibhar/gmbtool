create table public.workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 120),
  owner_id uuid not null unique references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

create table public.sites (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  url text not null check (char_length(url) between 1 and 2048),
  created_at timestamptz not null default now(),
  unique (workspace_id, url)
);

create table public.audits (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references public.sites(id) on delete cascade,
  score int check (score between 0 and 100),
  data jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table public.keywords (
  id uuid primary key default gen_random_uuid(),
  site_id uuid not null references public.sites(id) on delete cascade,
  keyword text not null,
  rank int check (rank > 0),
  checked_at timestamptz not null default now()
);

create table public.gmb_profiles (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  gmb_location_id text not null,
  name text not null,
  connected_at timestamptz not null default now(),
  unique (workspace_id, gmb_location_id)
);

create table public.gmb_reviews (
  id uuid primary key default gen_random_uuid(),
  gmb_profile_id uuid not null references public.gmb_profiles(id) on delete cascade,
  review_id text not null,
  rating int not null check (rating between 1 and 5),
  text text,
  replied boolean not null default false,
  created_at timestamptz not null default now(),
  unique (gmb_profile_id, review_id)
);

create table public.subscriptions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null unique references public.workspaces(id) on delete cascade,
  stripe_id text not null unique,
  plan text not null check (plan in ('starter', 'pro')),
  status text not null,
  current_period_end timestamptz
);

create index audits_site_id_idx on public.audits(site_id);
create index keywords_site_id_idx on public.keywords(site_id);

alter table public.workspaces enable row level security;
alter table public.sites enable row level security;
alter table public.audits enable row level security;
alter table public.keywords enable row level security;
alter table public.gmb_profiles enable row level security;
alter table public.gmb_reviews enable row level security;
alter table public.subscriptions enable row level security;

revoke all on public.workspaces, public.sites, public.audits, public.keywords, public.gmb_profiles, public.gmb_reviews, public.subscriptions from anon, authenticated;
grant select, insert, update on public.workspaces to authenticated;
grant select, insert, update, delete on public.sites, public.audits, public.keywords to authenticated;
grant select on public.gmb_profiles, public.gmb_reviews, public.subscriptions to authenticated;
grant all on public.workspaces, public.sites, public.audits, public.keywords, public.gmb_profiles, public.gmb_reviews, public.subscriptions to service_role;

create policy "own workspace" on public.workspaces for all to authenticated
using (owner_id = (select auth.uid()))
with check (owner_id = (select auth.uid()));

create policy "workspace sites" on public.sites for all to authenticated
using (workspace_id in (select id from public.workspaces where owner_id = (select auth.uid())))
with check (workspace_id in (select id from public.workspaces where owner_id = (select auth.uid())));

create policy "workspace audits" on public.audits for all to authenticated
using (site_id in (select id from public.sites))
with check (site_id in (select id from public.sites));

create policy "workspace keywords" on public.keywords for all to authenticated
using (site_id in (select id from public.sites))
with check (site_id in (select id from public.sites));

create policy "workspace gmb profiles" on public.gmb_profiles for select to authenticated
using (workspace_id in (select id from public.workspaces));

create policy "workspace gmb reviews" on public.gmb_reviews for select to authenticated
using (gmb_profile_id in (select id from public.gmb_profiles));

create policy "workspace subscriptions" on public.subscriptions for select to authenticated
using (workspace_id in (select id from public.workspaces));
