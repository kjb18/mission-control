-- The Barracks, Phase 0. Agent roster, a change log for the pipeline, urgent
-- pipeline alerts, narrow agent actions, and owner tools for a separate
-- console connector that scheduled agents never receive.
-- Review before applying. Rollback notes at the end of this file.

-- ---------------------------------------------------------------------
-- 1. Roster fields and explicit permissions
-- ---------------------------------------------------------------------
alter table public.agents
  add column if not exists unit text not null default 'hq'
    check (unit in ('hq','sales','procurement','finance','marketing')),
  add column if not exists emblem text not null default 'cos',
  add column if not exists sort_order smallint not null default 100,
  -- Each write action an agent may take. Nothing is allowed by default.
  add column if not exists allowed_actions text[] not null default '{}'
    check (allowed_actions <@ array['advance_status','add_note','add_task',
      'propose_change','record_delivery','report_chaser']::text[]);

update public.agents set unit = 'sales', emblem = 'rfq', sort_order = 20,
  allowed_actions = '{report_chaser,add_note,propose_change}'
  where id = 'rfq-triage';
update public.agents set unit = 'hq', emblem = 'cos', sort_order = 999
  where id = 'monitoring-test';

-- New agents start switched off and unmonitored (monitor_from null), so no
-- missed-run alerts fire until each one is built and switched on.
insert into public.agents
  (id, name, description, runner, enabled, autonomy_level, model, schedule_text,
   schedule_days, schedule_times, unit, emblem, sort_order, allowed_actions)
values
  ('chief-of-staff', 'Chief of Staff', 'Runs point for every agent and reports pipeline movement to you.',
   'manual', false, 1, 'claude-sonnet-5-5', 'When you talk to it', '{}', '{}', 'hq', 'cos', 1, '{}'),
  ('morning-brief', 'Morning Brief', 'One morning message: your day, priority email, tasks and every agent''s results.',
   'claude_routine', true, 1, 'claude-opus-5-5', 'Weekdays 7:47 AM Manila', '{1,2,3,4,5}', '{07:47}', 'hq', 'brief', 2, '{}'),
  ('weekly-summary', 'Weekly Summary', 'Friday status summary of the week, ready to paste.',
   'claude_routine', true, 1, 'claude-sonnet-5-5', 'Fridays 3:42 PM Manila', '{5}', '{15:42}', 'hq', 'week', 3, '{}'),
  ('nudge', 'Nudge', 'Finds forgotten clients, tasks and projects, including emails labelled Watch.',
   'claude_routine', false, 1, 'claude-sonnet-5-5', 'Daily, through the Morning Brief', '{}', '{}', 'hq', 'nudge', 4,
   '{add_task,add_note,propose_change}'),
  ('claude-convo', 'Claude Convo', 'Finds work left open in Claude chats.',
   'claude_routine', false, 1, 'claude-sonnet-5-5', 'Daily, through Nudge', '{}', '{}', 'hq', 'convo', 5,
   '{add_task,propose_change}'),
  ('business-advisor', 'Business Advisor', 'Blunt advice on sales, strategy, finance and productivity.',
   'claude_routine', false, 1, 'claude-sonnet-5-5', 'Monday morning and Thursday evening', '{}', '{}', 'hq', 'advisor', 6,
   '{propose_change}'),
  ('gatekeeper', 'Gatekeeper', 'Researches every cold email: the company, its credentials, past projects and the sender.',
   'claude_routine', false, 1, 'claude-sonnet-5-5', 'When cold email arrives', '{}', '{}', 'hq', 'recon', 7,
   '{add_note,propose_change}'),
  ('quote-followup', 'Quote Follow-up', 'Marks quotes as quoted from sent mail and alerts you at 7, 14 and 21 days.',
   'claude_routine', false, 1, 'claude-sonnet-5-5', 'Daily', '{}', '{}', 'sales', 'quote', 21,
   '{advance_status,add_note,add_task,propose_change}'),
  ('pipeline-health', 'Pipeline Health', 'Lists dormant prospects and open quotes going cold.',
   'claude_routine', false, 1, 'claude-sonnet-5-5', 'Mondays, in the Morning Brief', '{}', '{}', 'sales', 'pipe', 22,
   '{add_note,add_task,propose_change}'),
  ('sourcing', 'Sourcing', 'Builds supplier shortlists after you approve an RFQ.',
   'claude_routine', false, 1, 'claude-sonnet-5-5', 'After your approval', '{}', '{}', 'procurement', 'source', 30,
   '{add_note,propose_change}'),
  ('supplier-price', 'Supplier Price', 'Proposes catalog price updates and flags prices older than 90 days.',
   'claude_routine', false, 1, 'claude-sonnet-5-5', 'Weekly', '{}', '{}', 'procurement', 'price', 31,
   '{propose_change}'),
  ('collections', 'Collections', 'Tracks payments due from delivery receipts and drafts reminders.',
   'claude_routine', false, 1, 'claude-sonnet-5-5', 'Daily', '{}', '{}', 'finance', 'collect', 40,
   '{add_note,add_task,propose_change}'),
  ('month-end-close', 'Month-end Close', 'Monthly pack on the 3rd working day.',
   'claude_routine', false, 1, 'claude-sonnet-5-5', 'Monthly', '{}', '{}', 'finance', 'close', 41, '{propose_change}'),
  ('doc-maker', 'Doc Maker', 'Records each delivery receipt in Mission Control when it is generated.',
   'manual', false, 1, null, 'When a DR is generated', '{}', '{}', 'finance', 'close', 42, '{record_delivery}'),
  ('website-search', 'Website Search', 'Works toward Google page 1; page changes only after your approval.',
   'claude_routine', false, 1, 'claude-sonnet-5-5', 'Weekly', '{}', '{}', 'marketing', 'seo', 50, '{propose_change}'),
  ('events-assistant', 'Events Assistant', 'Finds events to rate; approved ones go on your calendar.',
   'claude_routine', false, 1, 'claude-sonnet-5-5', 'Wednesdays, or on request', '{}', '{}', 'marketing', 'events', 51,
   '{propose_change}')
on conflict (id) do nothing;

-- ---------------------------------------------------------------------
-- 2. Change log (the audit trail behind Pipeline movement)
-- ---------------------------------------------------------------------
create table if not exists public.activity_log (
  id uuid primary key default gen_random_uuid(),
  -- 'owner', an agent id, or 'system'.
  actor text not null,
  entity_type text not null check (entity_type in ('deal','rfq','purchase_order','delivery','work_item','pipeline')),
  entity_id uuid,
  action text not null,
  summary text not null,
  before jsonb,
  after jsonb,
  urgent boolean not null default false,
  reversible boolean not null default false,
  reverted_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists activity_log_created_idx on public.activity_log (created_at desc);
create index if not exists activity_log_entity_idx on public.activity_log (entity_type, entity_id);

alter table public.activity_log enable row level security;
drop policy if exists "owner_all" on public.activity_log;
create policy "owner_all" on public.activity_log
  for all using (public.is_owner()) with check (public.is_owner());

-- Who made the change. Agent functions set mc.actor for their own transaction.
create or replace function public.activity_actor()
returns text language sql stable set search_path = '' as $$
  select coalesce(nullif(current_setting('mc.actor', true), ''),
    case when public.is_owner() then 'owner' else 'system' end);
$$;

-- Pipeline order. Declined and rejected are closures, not steps.
create or replace function public.pipeline_rank(p_status text)
returns integer language sql immutable as $$
  select case p_status
    when 'triage_pending' then 0 when 'intake_confirmed' then 0
    when 'sourcing' then 1 when 'sourced' then 1
    when 'quoted' then 2 when 'awarded' then 3
    when 'delivered' then 4 when 'invoiced' then 5
    else null end;
$$;

-- ---------------------------------------------------------------------
-- 3. Urgent pipeline alerts (push through the existing dispatcher)
-- ---------------------------------------------------------------------
alter table public.alerts drop constraint if exists alerts_kind_check;
alter table public.alerts add constraint alerts_kind_check
  check (kind in ('run_failed','run_missed','test','po_received','client_chaser','rfq_closing'));

-- Alert text is fixed: no client names, prices or RFQ details leave the app.
create or replace function public.raise_pipeline_alert(p_kind text, p_dedupe text, p_link text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  insert into public.alerts (tier, kind, title, body_short, link, dedupe_key)
  values ('critical', p_kind,
    case p_kind when 'po_received' then 'Mission Control: PO received'
                when 'client_chaser' then 'Mission Control: a client is chasing'
                else 'Mission Control: RFQ closing soon' end,
    'Open Mission Control for the details.', p_link, p_dedupe)
  on conflict (dedupe_key) do nothing;
end $$;

create or replace function public.log_deal_change()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_actor text := public.activity_actor();
begin
  if new.status is not distinct from old.status then return new; end if;
  insert into public.activity_log (actor, entity_type, entity_id, action, summary, before, after, urgent, reversible)
  values (v_actor, 'deal', new.id, 'status_change',
    coalesce(new.client_name, 'A deal') || ': ' || coalesce(old.status, 'none') || ' to ' || coalesce(new.status, 'none')
      || coalesce(' (' || nullif(current_setting('mc.reason', true), '') || ')', ''),
    jsonb_build_object('status', old.status, 'stage', old.stage),
    jsonb_build_object('status', new.status, 'stage', new.stage),
    new.status = 'awarded', true);
  if new.status = 'awarded' then
    perform public.raise_pipeline_alert('po_received', 'po:deal:' || new.id, '/pipeline');
  end if;
  return new;
end $$;
drop trigger if exists log_deal_change on public.deals;
create trigger log_deal_change after update of status on public.deals
  for each row execute function public.log_deal_change();

create or replace function public.log_pipeline_insert()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_actor text := public.activity_actor();
begin
  if tg_table_name = 'rfqs' then
    insert into public.activity_log (actor, entity_type, entity_id, action, summary)
    values (v_actor, 'rfq', new.id, 'created', 'New RFQ: ' || coalesce(new.rfq_number, new.title));
  elsif tg_table_name = 'purchase_orders' then
    insert into public.activity_log (actor, entity_type, entity_id, action, summary, urgent)
    values (v_actor, 'purchase_order', new.id, 'created', 'PO received: ' || coalesce(new.po_number, 'no number'), true);
    perform public.raise_pipeline_alert('po_received', 'po:' || new.id, '/pipeline');
  elsif tg_table_name = 'deliveries' then
    insert into public.activity_log (actor, entity_type, entity_id, action, summary)
    values (v_actor, 'delivery', new.id, 'created', 'Delivery recorded: ' || coalesce(new.status, 'pending'));
  end if;
  return new;
end $$;
drop trigger if exists log_pipeline_insert on public.rfqs;
create trigger log_pipeline_insert after insert on public.rfqs
  for each row execute function public.log_pipeline_insert();
drop trigger if exists log_pipeline_insert on public.purchase_orders;
create trigger log_pipeline_insert after insert on public.purchase_orders
  for each row execute function public.log_pipeline_insert();
drop trigger if exists log_pipeline_insert on public.deliveries;
create trigger log_pipeline_insert after insert on public.deliveries
  for each row execute function public.log_pipeline_insert();

-- Open RFQs closing today, tomorrow or the day after (Manila). One alert per
-- RFQ per closing date.
create or replace function public.pipeline_check_closing()
returns integer language plpgsql security definer set search_path = '' as $$
declare v_today date := (now() at time zone 'Asia/Manila')::date; r record; n integer := 0;
begin
  for r in
    select id, closing_date from public.rfqs
    where closing_date between v_today and v_today + 2
      and coalesce(public.pipeline_rank(status), 0) < 2
      and status not in ('declined','rejected')
  loop
    perform public.raise_pipeline_alert('rfq_closing', 'closing:' || r.id || ':' || r.closing_date, '/pipeline');
    n := n + 1;
  end loop;
  return n;
end $$;
select cron.schedule('pipeline-closing-check', '7 * * * *', 'select public.pipeline_check_closing()');

-- ---------------------------------------------------------------------
-- 4. Agent actions (agent connector)
-- ---------------------------------------------------------------------
-- Returns the agent when it may take the action, null when it is switched off.
create or replace function public.agent_guard(p_agent_id text, p_action text)
returns public.agents language plpgsql stable security definer set search_path = '' as $$
declare a public.agents%rowtype;
begin
  if not (public.is_agent_client() or public.is_owner()) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into a from public.agents where id = p_agent_id;
  if not found then raise exception 'unknown agent' using errcode = 'P0002'; end if;
  if not (p_action = any(a.allowed_actions)) then
    raise exception 'action not allowed for this agent' using errcode = '42501';
  end if;
  if not a.enabled then return null; end if;
  return a;
end $$;

create or replace function public.agent_advance_status(p_agent_id text, p_deal_id uuid, p_status text, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a public.agents%rowtype; d public.deals%rowtype; v_from integer; v_to integer;
begin
  a := public.agent_guard(p_agent_id, 'advance_status');
  if a.id is null then return jsonb_build_object('status', 'paused'); end if;
  select * into d from public.deals where id = p_deal_id for update;
  if not found then raise exception 'unknown deal' using errcode = 'P0002'; end if;
  v_from := public.pipeline_rank(d.status);
  v_to := public.pipeline_rank(p_status);
  if v_to is null or v_from is null or v_to <= v_from then
    return jsonb_build_object('status', 'refused', 'reason', 'Only forward moves along the pipeline are allowed.');
  end if;
  perform set_config('mc.actor', a.id, true);
  perform set_config('mc.reason', left(coalesce(p_reason, ''), 200), true);
  update public.deals set status = p_status, stage = p_status, stage_changed_at = now() where id = d.id;
  update public.rfqs set status = p_status where id = d.rfq_id or deal_id = d.id;
  return jsonb_build_object('status', 'moved', 'from', d.status, 'to', p_status);
end $$;

create or replace function public.agent_add_note(p_agent_id text, p_deal_id uuid, p_body text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a public.agents%rowtype; v_body text := btrim(p_body);
begin
  a := public.agent_guard(p_agent_id, 'add_note');
  if a.id is null then return jsonb_build_object('status', 'paused'); end if;
  if coalesce(length(v_body), 0) not between 1 and 1000 then
    raise exception 'invalid note' using errcode = '22023';
  end if;
  update public.deals set notes = concat_ws(E'\n', nullif(notes, ''),
      to_char(now() at time zone 'Asia/Manila', 'DD Mon') || ', ' || a.name || ': ' || v_body)
    where id = p_deal_id;
  if not found then raise exception 'unknown deal' using errcode = 'P0002'; end if;
  insert into public.activity_log (actor, entity_type, entity_id, action, summary)
  values (a.id, 'deal', p_deal_id, 'note', left(v_body, 300));
  return jsonb_build_object('status', 'added');
end $$;

create or replace function public.agent_add_task(p_agent_id text, p_title text, p_due_date date, p_notes text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a public.agents%rowtype; v_id uuid; v_title text := btrim(p_title);
begin
  a := public.agent_guard(p_agent_id, 'add_task');
  if a.id is null then return jsonb_build_object('status', 'paused'); end if;
  if coalesce(length(v_title), 0) not between 1 and 200 or coalesce(length(p_notes), 0) > 1000 then
    raise exception 'invalid task' using errcode = '22023';
  end if;
  insert into public.work_items (title, due_date, notes, type)
  values (v_title, p_due_date, concat_ws(E'\n', 'Created by ' || a.name || '.', nullif(btrim(p_notes), '')), 'task')
  returning id into v_id;
  insert into public.activity_log (actor, entity_type, entity_id, action, summary)
  values (a.id, 'work_item', v_id, 'task_created', v_title);
  return jsonb_build_object('status', 'added', 'task_id', v_id);
end $$;

create or replace function public.agent_propose_change(p_agent_id text, p_proposal jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a public.agents%rowtype; v_id uuid;
  v_type text := btrim(p_proposal ->> 'action_type');
  v_title text := btrim(p_proposal ->> 'title');
  v_text text := btrim(p_proposal ->> 'proposal');
  v_evidence jsonb := coalesce(p_proposal -> 'evidence', '[]'::jsonb);
begin
  a := public.agent_guard(p_agent_id, 'propose_change');
  if a.id is null then return jsonb_build_object('status', 'paused'); end if;
  if coalesce(length(v_type), 0) not between 1 and 60 or coalesce(length(v_title), 0) not between 1 and 200
     or coalesce(length(v_text), 0) not between 1 and 4000 or jsonb_typeof(v_evidence) <> 'array'
     or jsonb_array_length(v_evidence) > 20 then
    raise exception 'invalid proposal' using errcode = '22023';
  end if;
  insert into public.agent_approvals (agent_id, run_id, action_type, title, proposal, evidence)
  values (a.id, nullif(p_proposal ->> 'run_id', '')::uuid, v_type, v_title, v_text, v_evidence)
  returning id into v_id;
  return jsonb_build_object('status', 'proposed', 'approval_id', v_id);
end $$;

-- Days from free-text terms: "30 days", "Net 45", "COD". Null when unclear.
create or replace function public.payment_days(p_terms text)
returns integer language sql immutable as $$
  select case
    when p_terms is null then null
    when p_terms ~* '(^|[^a-z])(cod|cash)([^a-z]|$)' then 0
    else coalesce(substring(p_terms from '(?i)(\d{1,3})\s*days?'),
                  substring(p_terms from '(?i)net\s*(\d{1,3})'))::integer
  end;
$$;

create or replace function public.agent_record_delivery(p_agent_id text, p_deal_id uuid, p_dr_number text, p_delivery_date date)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a public.agents%rowtype; d public.deals%rowtype; v_days integer; v_due date;
begin
  a := public.agent_guard(p_agent_id, 'record_delivery');
  if a.id is null then return jsonb_build_object('status', 'paused'); end if;
  if coalesce(length(btrim(p_dr_number)), 0) not between 1 and 60 or p_delivery_date is null then
    raise exception 'invalid delivery' using errcode = '22023';
  end if;
  select * into d from public.deals where id = p_deal_id for update;
  if not found then raise exception 'unknown deal' using errcode = 'P0002'; end if;
  v_days := public.payment_days(d.payment_terms);
  v_due := case when v_days is null then null else p_delivery_date + v_days end;
  perform set_config('mc.actor', a.id, true);
  perform set_config('mc.reason', 'DR ' || btrim(p_dr_number), true);
  update public.deals set
    payment_due_date = coalesce(v_due, payment_due_date),
    status = case when coalesce(public.pipeline_rank(status), 0) < 4 then 'delivered' else status end,
    stage = case when coalesce(public.pipeline_rank(status), 0) < 4 then 'delivered' else stage end
  where id = d.id;
  update public.rfqs set status = 'delivered'
    where (id = d.rfq_id or deal_id = d.id) and coalesce(public.pipeline_rank(status), 0) < 4;
  insert into public.activity_log (actor, entity_type, entity_id, action, summary, after)
  values (a.id, 'deal', d.id, 'delivery_recorded', 'DR ' || btrim(p_dr_number) || ' recorded',
    jsonb_build_object('dr_number', btrim(p_dr_number), 'delivery_date', p_delivery_date, 'payment_due_date', v_due));
  return jsonb_build_object('status', 'recorded', 'payment_due_date', v_due,
    'note', case when v_due is null then 'Payment terms on the deal are unclear, so no due date was set.' end);
end $$;

create or replace function public.agent_report_chaser(p_agent_id text, p_rfq_number text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a public.agents%rowtype; v_key text; v_rfq uuid;
begin
  a := public.agent_guard(p_agent_id, 'report_chaser');
  if a.id is null then return jsonb_build_object('status', 'paused'); end if;
  v_key := regexp_replace(upper(coalesce(p_rfq_number, '')), '[^A-Z0-9]', '', 'g');
  if v_key !~ '\d' then raise exception 'invalid reference' using errcode = '22023'; end if;
  select id into v_rfq from public.rfqs
    where regexp_replace(upper(coalesce(rfq_number, '')), '[^A-Z0-9]', '', 'g') = v_key limit 1;
  insert into public.activity_log (actor, entity_type, entity_id, action, summary, urgent)
  values (a.id, 'rfq', v_rfq, 'client_chaser', 'Client chasing ' || left(p_rfq_number, 60), true);
  perform public.raise_pipeline_alert('client_chaser',
    'chaser:' || v_key || ':' || (now() at time zone 'Asia/Manila')::date, '/pipeline');
  return jsonb_build_object('status', 'reported');
end $$;

-- ---------------------------------------------------------------------
-- 5. Console access (the Barracks). A separate allow-list; a client on the
--    agent list is never a console client.
-- ---------------------------------------------------------------------
create table if not exists public.console_oauth_clients (
  client_id text primary key,
  label text not null,
  created_at timestamptz not null default now()
);
alter table public.console_oauth_clients enable row level security;
drop policy if exists "owner_all" on public.console_oauth_clients;
create policy "owner_all" on public.console_oauth_clients
  for all using (public.is_owner()) with check (public.is_owner());

create or replace function public.is_console_client()
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce(
    (auth.jwt() ->> 'email') = 'khalil@ultrapowerindustrialinc.com'
    and exists (select 1 from public.console_oauth_clients c where c.client_id = (auth.jwt() ->> 'client_id'))
    and not exists (select 1 from public.agent_oauth_clients c where c.client_id = (auth.jwt() ->> 'client_id')),
    false);
$$;

create or replace function public.console_check()
returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if not (public.is_console_client() or public.is_owner()) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
end $$;

create or replace function public.console_get_barracks()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.console_check();
  return jsonb_build_object(
    'agents', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', a.id, 'name', a.name, 'description', a.description, 'unit', a.unit, 'emblem', a.emblem,
        'enabled', a.enabled, 'autonomy_level', a.autonomy_level, 'model', a.model,
        'schedule_text', a.schedule_text, 'allowed_actions', a.allowed_actions,
        'last_run', (select jsonb_build_object('status', r.status, 'started_at', r.started_at, 'summary', r.summary)
                     from public.agent_runs r where r.agent_id = a.id order by r.started_at desc limit 1),
        'pending_messages', (select count(*) from public.agent_messages m where m.agent_id = a.id and m.status = 'pending'),
        'pending_approvals', (select count(*) from public.agent_approvals p where p.agent_id = a.id and p.status = 'pending'))
        order by a.sort_order, a.name)
      from public.agents a where a.id <> 'monitoring-test'), '[]'::jsonb),
    'approvals_waiting', (select count(*) from public.agent_approvals where status = 'pending'),
    'urgent_today', (select count(*) from public.activity_log
                     where urgent and created_at >= date_trunc('day', now() at time zone 'Asia/Manila') at time zone 'Asia/Manila'),
    'server_time_manila', to_char(now() at time zone 'Asia/Manila', 'YYYY-MM-DD"T"HH24:MI:SS"+08:00"'));
end $$;

create or replace function public.console_get_agent(p_agent_id text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare a public.agents%rowtype;
begin
  perform public.console_check();
  select * into a from public.agents where id = p_agent_id;
  if not found then raise exception 'unknown agent' using errcode = 'P0002'; end if;
  return jsonb_build_object(
    'agent', to_jsonb(a),
    'runs', coalesce((select jsonb_agg(to_jsonb(r) order by r.started_at desc) from (
      select id, status, started_at, finished_at, items_processed, items_flagged, summary, error, output_url
      from public.agent_runs where agent_id = a.id order by started_at desc limit 20) r), '[]'::jsonb),
    'orders_history', coalesce((select jsonb_agg(to_jsonb(h) order by h.version desc) from (
      select version, body, created_at from public.agent_instruction_history
      where agent_id = a.id order by version desc limit 10) h), '[]'::jsonb),
    'messages', coalesce((select jsonb_agg(to_jsonb(m) order by m.created_at desc) from (
      select id, body, status, response, created_at, answered_at from public.agent_messages
      where agent_id = a.id order by created_at desc limit 20) m), '[]'::jsonb),
    'approvals', coalesce((select jsonb_agg(to_jsonb(p) order by p.created_at desc) from (
      select id, action_type, title, proposal, evidence, status, created_at from public.agent_approvals
      where agent_id = a.id and status = 'pending' order by created_at desc limit 20) p), '[]'::jsonb));
end $$;

create or replace function public.console_set_orders(p_agent_id text, p_body text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_version integer;
begin
  perform public.console_check();
  if coalesce(length(p_body), 0) > 8000 then raise exception 'orders too long' using errcode = '22023'; end if;
  update public.agents set standing_instructions = coalesce(p_body, '') where id = p_agent_id
    returning instructions_version into v_version;
  if not found then raise exception 'unknown agent' using errcode = 'P0002'; end if;
  return jsonb_build_object('status', 'saved', 'version', v_version);
end $$;

create or replace function public.console_send_message(p_agent_id text, p_body text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  perform public.console_check();
  if coalesce(length(btrim(p_body)), 0) not between 1 and 4000 then
    raise exception 'invalid message' using errcode = '22023';
  end if;
  if not exists (select 1 from public.agents where id = p_agent_id) then
    raise exception 'unknown agent' using errcode = 'P0002';
  end if;
  insert into public.agent_messages (agent_id, body) values (p_agent_id, btrim(p_body)) returning id into v_id;
  return jsonb_build_object('status', 'sent', 'message_id', v_id);
end $$;

create or replace function public.console_set_enabled(p_agent_id text, p_enabled boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform public.console_check();
  update public.agents set enabled = p_enabled where id = p_agent_id;
  if not found then raise exception 'unknown agent' using errcode = 'P0002'; end if;
  return jsonb_build_object('status', 'saved', 'enabled', p_enabled);
end $$;

create or replace function public.console_decide_approval(p_approval_id uuid, p_decision text, p_note text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform public.console_check();
  if p_decision not in ('approved','rejected') then raise exception 'invalid decision' using errcode = '22023'; end if;
  update public.agent_approvals set status = p_decision, decided_at = now(), decision_note = left(p_note, 1000)
    where id = p_approval_id and status = 'pending';
  if not found then return jsonb_build_object('status', 'not_pending'); end if;
  return jsonb_build_object('status', p_decision);
end $$;

create or replace function public.console_get_movements(p_limit integer default 30)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform public.console_check();
  return coalesce((select jsonb_agg(to_jsonb(l) order by l.created_at desc) from (
    select id, actor, entity_type, entity_id, action, summary, urgent, reversible, reverted_at, created_at
    from public.activity_log order by created_at desc limit least(greatest(coalesce(p_limit, 30), 1), 100)) l), '[]'::jsonb);
end $$;

-- Undoes a status change by restoring the earlier status, and logs the undo.
create or replace function public.console_revert_activity(p_activity_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare l public.activity_log%rowtype;
begin
  perform public.console_check();
  select * into l from public.activity_log where id = p_activity_id for update;
  if not found then raise exception 'unknown change' using errcode = 'P0002'; end if;
  if not l.reversible or l.reverted_at is not null or l.entity_type <> 'deal' or l.action <> 'status_change' then
    return jsonb_build_object('status', 'not_reversible');
  end if;
  perform set_config('mc.actor', 'owner', true);
  perform set_config('mc.reason', 'undo', true);
  update public.deals set status = l.before ->> 'status', stage = l.before ->> 'stage', stage_changed_at = now()
    where id = l.entity_id;
  update public.rfqs set status = l.before ->> 'status'
    where id = (select rfq_id from public.deals where id = l.entity_id) or deal_id = l.entity_id;
  update public.activity_log set reverted_at = now() where id = l.id;
  return jsonb_build_object('status', 'reverted');
end $$;

-- Rollback, in this order:
--   select cron.unschedule('pipeline-closing-check');
--   drop trigger log_deal_change on public.deals; drop trigger log_pipeline_insert on public.rfqs,
--     public.purchase_orders, public.deliveries (one statement each);
--   drop the functions created above; drop table public.console_oauth_clients, public.activity_log;
--   restore the alerts_kind_check constraint from 0030;
--   delete the seeded agents; alter table public.agents drop column unit, emblem, sort_order, allowed_actions.
