-- Agent access: OAuth client tokens must never count as the owner.
-- Apply this BEFORE enabling the Supabase OAuth server.
-- Rollback: re-run 0002_update_owner_email.sql.
create or replace function public.is_owner()
returns boolean
language sql
stable
as $$
  select coalesce(
    (auth.jwt() ->> 'email') = 'khalil@ultrapowerindustrialinc.com'
    and (auth.jwt() ->> 'client_id') is null,
    false
  );
$$;

-- OAuth clients allowed to call the agent functions. Deleting a row cuts access.
create table if not exists public.agent_oauth_clients (
  client_id text primary key,
  label text not null,
  created_at timestamptz not null default now()
);

alter table public.agent_oauth_clients enable row level security;
drop policy if exists "owner_all" on public.agent_oauth_clients;
create policy "owner_all" on public.agent_oauth_clients
  for all using (public.is_owner()) with check (public.is_owner());

create or replace function public.is_agent_client()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (auth.jwt() ->> 'email') = 'khalil@ultrapowerindustrialinc.com'
    and exists (
      select 1 from public.agent_oauth_clients c
      where c.client_id = (auth.jwt() ->> 'client_id')
    ),
    false
  );
$$;
