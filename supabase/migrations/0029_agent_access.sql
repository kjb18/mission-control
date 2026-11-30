-- Agent access: only the owner's own sign-in may reach owner data.
-- Apply this BEFORE enabling the Supabase OAuth server.
-- Rollback of is_owner(): re-run 0002_update_owner_email.sql.

-- 1. Remove loose rules found on the live database (not from any migration):
-- "owner_all" using (auth.uid() is not null). Policies are OR'd together, so
-- each one let ANY signed-in account read, change and delete the whole table.
do $$
declare p record;
begin
  for p in
    select tablename from pg_policies
    where schemaname = 'public' and policyname = 'owner_all'
      and qual = '(auth.uid() IS NOT NULL)'
  loop
    -- Never leave the owner locked out: the real owner rule must exist.
    if not exists (
      select 1 from pg_policies o
      where o.schemaname = 'public' and o.tablename = p.tablename
        and o.cmd = 'ALL' and o.qual = 'is_owner()'
    ) then
      raise exception 'public.% has no owner-only policy; nothing was changed', p.tablename;
    end if;
    execute format('drop policy "owner_all" on public.%I', p.tablename);
  end loop;
end $$;

-- 2. OAuth client tokens must never count as the owner.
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
