-- Agent monitoring tables. Owner-only through public.is_owner(); agents never
-- touch these tables directly, only through the functions in 0031.

create table if not exists public.agents (
  id text primary key check (id ~ '^[a-z0-9-]{2,40}$'),
  name text not null,
  description text not null default '',
  runner text not null check (runner in ('claude_routine','mc_scheduled','manual')),
  enabled boolean not null default true,
  autonomy_level smallint not null default 1 check (autonomy_level between 1 and 4),
  model text,
  schedule_text text not null default '',
  -- Machine-readable schedule, Asia/Manila. ISO weekdays: 1 = Monday.
  schedule_days smallint[] not null default '{}'
    check (schedule_days <@ array[1,2,3,4,5,6,7]::smallint[]),
  schedule_times time[] not null default '{}',
  expected_window_minutes integer not null default 45
    check (expected_window_minutes between 5 and 720),
  alert_tier_failure text not null default 'critical'
    check (alert_tier_failure in ('critical','important','info')),
  alert_tier_missed text not null default 'critical'
    check (alert_tier_missed in ('critical','important','info')),
  standing_instructions text not null default '',
  instructions_version integer not null default 0,
  -- Null means not monitored yet: no missed-run checks.
  monitor_from timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.agent_runs (
  id uuid primary key default gen_random_uuid(),
  agent_id text not null references public.agents(id) on delete cascade,
  status text not null
    check (status in ('running','success','warning','failed','missed','paused')),
  scheduled_for timestamptz,
  late boolean not null default false,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  items_processed integer check (items_processed >= 0),
  items_flagged integer check (items_flagged >= 0),
  -- Null means "not reported", which is different from zero.
  tokens_in bigint check (tokens_in >= 0),
  tokens_out bigint check (tokens_out >= 0),
  cost_usd numeric(12,4) check (cost_usd >= 0),
  summary text,
  error text,
  output_url text check (output_url is null or output_url like 'https://%'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists agent_runs_agent_started_idx
  on public.agent_runs (agent_id, started_at desc);
create index if not exists agent_runs_slot_idx
  on public.agent_runs (agent_id, scheduled_for);
create unique index if not exists agent_runs_one_missed_per_slot
  on public.agent_runs (agent_id, scheduled_for) where status = 'missed';

create table if not exists public.agent_instruction_history (
  id uuid primary key default gen_random_uuid(),
  agent_id text not null references public.agents(id) on delete cascade,
  body text not null,
  version integer not null,
  created_at timestamptz not null default now(),
  unique (agent_id, version)
);

create table if not exists public.agent_messages (
  id uuid primary key default gen_random_uuid(),
  agent_id text not null references public.agents(id) on delete cascade,
  body text not null check (length(body) between 1 and 4000),
  status text not null default 'pending' check (status in ('pending','read','answered')),
  response text,
  created_at timestamptz not null default now(),
  read_at timestamptz,
  answered_at timestamptz
);
create index if not exists agent_messages_agent_status_idx
  on public.agent_messages (agent_id, status);

create table if not exists public.agent_approvals (
  id uuid primary key default gen_random_uuid(),
  agent_id text not null references public.agents(id) on delete cascade,
  run_id uuid references public.agent_runs(id) on delete set null,
  action_type text not null,
  title text not null,
  proposal text not null,
  evidence jsonb not null default '[]'::jsonb,
  status text not null default 'pending'
    check (status in ('pending','approved','rejected','expired')),
  decision_note text,
  created_at timestamptz not null default now(),
  decided_at timestamptz
);
create index if not exists agent_approvals_pending_idx
  on public.agent_approvals (agent_id) where status = 'pending';

create table if not exists public.alerts (
  id uuid primary key default gen_random_uuid(),
  tier text not null check (tier in ('critical','important','info')),
  kind text not null check (kind in ('run_failed','run_missed','test')),
  agent_id text references public.agents(id) on delete cascade,
  run_id uuid references public.agent_runs(id) on delete set null,
  title text not null,
  body_short text not null,
  link text not null default '/agents',
  dedupe_key text unique,
  channels_sent jsonb not null default '{}'::jsonb,
  attempts integer not null default 0,
  last_error text,
  claimed_at timestamptz,
  delivered_at timestamptz,
  created_at timestamptz not null default now(),
  acknowledged_at timestamptz
);
create index if not exists alerts_undelivered_idx
  on public.alerts (created_at) where delivered_at is null;

-- Non-secret routing only. ntfy topic and tokens live in Supabase secrets.
alter table public.app_settings
  add column if not exists alert_channel_map jsonb not null default
  '{"critical":["ntfy","clickup"],"important":[],"info":[],"clickup":{"list_id":null,"assignee_id":null}}'::jsonb;

drop trigger if exists set_updated_at on public.agents;
create trigger set_updated_at before update on public.agents
  for each row execute function public.set_updated_at();
drop trigger if exists set_updated_at on public.agent_runs;
create trigger set_updated_at before update on public.agent_runs
  for each row execute function public.set_updated_at();

do $$
declare t text;
begin
  foreach t in array array['agents','agent_runs','agent_instruction_history',
                           'agent_messages','agent_approvals','alerts']
  loop
    execute format('alter table public.%I enable row level security;', t);
    execute format('drop policy if exists "owner_all" on public.%I;', t);
    execute format(
      'create policy "owner_all" on public.%I for all
       using (public.is_owner()) with check (public.is_owner());', t);
    if not exists (select 1 from pg_publication_tables
                   where pubname = 'supabase_realtime'
                     and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I;', t);
    end if;
  end loop;
end $$;
