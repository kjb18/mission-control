-- Instruction history; re-enabling restarts monitoring so paused slots are not "missed".
create or replace function public.agents_before_update()
returns trigger language plpgsql as $$
begin
  if new.standing_instructions is distinct from old.standing_instructions then
    new.instructions_version := old.instructions_version + 1;
    insert into public.agent_instruction_history (agent_id, body, version)
    values (new.id, new.standing_instructions, new.instructions_version);
  end if;
  if new.enabled and not old.enabled and old.monitor_from is not null then
    new.monitor_from := now();
  end if;
  return new;
end $$;
drop trigger if exists agents_before_update on public.agents;
create trigger agents_before_update before update on public.agents
  for each row execute function public.agents_before_update();

create or replace function public.agent_slots(p_agent_id text, p_from timestamptz, p_to timestamptz)
returns setof timestamptz language sql stable set search_path = '' as $$
  select (d::date + t) at time zone 'Asia/Manila'
  from public.agents a
  cross join generate_series(
    ((p_from at time zone 'Asia/Manila')::date)::timestamp,
    ((p_to at time zone 'Asia/Manila')::date)::timestamp,
    interval '1 day') d
  cross join unnest(a.schedule_times) t
  where a.id = p_agent_id
    and extract(isodow from d)::smallint = any(a.schedule_days)
    and ((d::date + t) at time zone 'Asia/Manila') between p_from and p_to;
$$;

create or replace function public.agent_get_config(p_agent_id text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare a public.agents%rowtype;
begin
  if not (public.is_agent_client() or public.is_owner()) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into a from public.agents where id = p_agent_id;
  if not found then raise exception 'unknown agent' using errcode = 'P0002'; end if;
  return jsonb_build_object(
    'agent_id', a.id,
    'enabled', a.enabled,
    'autonomy_level', a.autonomy_level,
    'standing_instructions', case when a.enabled then a.standing_instructions else '' end,
    'instructions_version', a.instructions_version,
    'messages', case when a.enabled then coalesce((
        select jsonb_agg(jsonb_build_object('id', m.id, 'body', m.body, 'status', m.status)
                         order by m.created_at)
        from public.agent_messages m
        where m.agent_id = a.id and m.status in ('pending','read')), '[]'::jsonb)
      else '[]'::jsonb end,
    'server_time_manila', to_char(now() at time zone 'Asia/Manila', 'YYYY-MM-DD"T"HH24:MI:SS"+08:00"')
  );
end $$;

create or replace function public.agent_log_run(p_agent_id text, p_run jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  a public.agents%rowtype;
  r public.agent_runs%rowtype;
  v_status text := p_run ->> 'status';
  v_run_id uuid := nullif(p_run ->> 'run_id', '')::uuid;
  v_slot timestamptz;
  v_late boolean := false;
  m jsonb;
begin
  if not (public.is_agent_client() or public.is_owner()) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into a from public.agents where id = p_agent_id;
  if not found then raise exception 'unknown agent' using errcode = 'P0002'; end if;
  -- 'missed' is set only by the server.
  if v_status is null or v_status not in ('running','success','warning','failed','paused') then
    raise exception 'invalid status' using errcode = '22023';
  end if;

  if v_run_id is not null then
    select * into r from public.agent_runs
      where id = v_run_id and agent_id = a.id for update;
    if not found then raise exception 'unknown run' using errcode = 'P0002'; end if;
    -- Finished runs are immutable, so retries are harmless.
    if r.finished_at is not null or v_status = 'running' then
      return jsonb_build_object('run_id', r.id, 'status', r.status, 'enabled', a.enabled);
    end if;
    if r.late and v_status = 'success' then v_status := 'warning'; end if;
    update public.agent_runs set
      status = v_status,
      finished_at = now(),
      items_processed = (p_run ->> 'items_processed')::integer,
      items_flagged = (p_run ->> 'items_flagged')::integer,
      tokens_in = (p_run ->> 'tokens_in')::bigint,
      tokens_out = (p_run ->> 'tokens_out')::bigint,
      cost_usd = (p_run ->> 'cost_usd')::numeric,
      summary = left(p_run ->> 'summary', 500),
      error = left(p_run ->> 'error', 2000),
      output_url = p_run ->> 'output_url'
    where id = r.id;
  else
    if not a.enabled then v_status := 'paused'; end if;
    -- The latest slot (up to 10 minutes early) that no real run has claimed.
    select s into v_slot
      from public.agent_slots(a.id, now() - interval '12 hours', now() + interval '10 minutes') s
      order by s desc limit 1;
    if v_slot is not null and exists (
        select 1 from public.agent_runs x
        where x.agent_id = a.id and x.scheduled_for = v_slot and x.status <> 'missed') then
      v_slot := null;
    end if;
    v_late := v_slot is not null
      and now() > v_slot + make_interval(mins => a.expected_window_minutes);
    if v_late and v_status = 'success' then v_status := 'warning'; end if;

    insert into public.agent_runs (
      agent_id, status, scheduled_for, late, finished_at, items_processed, items_flagged,
      tokens_in, tokens_out, cost_usd, summary, error, output_url)
    values (
      a.id, v_status, v_slot, v_late,
      case when v_status = 'running' then null else now() end,
      case when v_status = 'paused' then null else (p_run ->> 'items_processed')::integer end,
      case when v_status = 'paused' then null else (p_run ->> 'items_flagged')::integer end,
      (p_run ->> 'tokens_in')::bigint,
      (p_run ->> 'tokens_out')::bigint,
      (p_run ->> 'cost_usd')::numeric,
      case when v_status = 'paused' then 'Paused by owner' else left(p_run ->> 'summary', 500) end,
      case when v_status = 'paused' then null else left(p_run ->> 'error', 2000) end,
      case when v_status = 'paused' then null else p_run ->> 'output_url' end)
    returning id into v_run_id;
  end if;

  if a.enabled then
    update public.agent_messages set status = 'read', read_at = now()
      where agent_id = a.id and status = 'pending'
        and id::text in (select jsonb_array_elements_text(
              coalesce(p_run -> 'messages_read', '[]'::jsonb)));
    for m in select * from jsonb_array_elements(coalesce(p_run -> 'message_responses', '[]'::jsonb))
    loop
      update public.agent_messages set
        status = 'answered', response = left(m ->> 'response', 4000),
        read_at = coalesce(read_at, now()), answered_at = now()
      where agent_id = a.id and id = (m ->> 'id')::uuid and status <> 'answered';
    end loop;
  end if;

  return jsonb_build_object(
    'run_id', v_run_id, 'status', v_status, 'enabled', a.enabled,
    'message', case when a.enabled then null
      else 'Paused by owner. Exit now without reading or writing anything.' end);
end $$;

-- Alert text comes from fixed templates. Agent-written text never leaves the app.
create or replace function public.agent_runs_raise_alert()
returns trigger language plpgsql as $$
declare
  a public.agents%rowtype;
  v_at timestamptz := coalesce(new.scheduled_for, new.started_at);
begin
  if new.status not in ('failed','missed') then return new; end if;
  if tg_op = 'UPDATE' and old.status = new.status then return new; end if;
  select * into a from public.agents where id = new.agent_id;
  insert into public.alerts (tier, kind, agent_id, run_id, title, body_short, link, dedupe_key)
  values (
    case when new.status = 'missed' then a.alert_tier_missed else a.alert_tier_failure end,
    'run_' || new.status, a.id, new.id,
    a.name || case when new.status = 'missed' then ': run missed' else ': run failed' end,
    to_char(v_at at time zone 'Asia/Manila', 'DD Mon, HH12:MI AM') || ' Manila. Open Mission Control.',
    '/agents?agent=' || a.id,
    -- One alert per agent, status and slot (or per hour for off-schedule runs).
    a.id || ':' || new.status || ':' ||
      extract(epoch from coalesce(new.scheduled_for, date_trunc('hour', new.started_at)))::bigint)
  on conflict (dedupe_key) do nothing;
  return new;
end $$;
drop trigger if exists agent_runs_raise_alert on public.agent_runs;
create trigger agent_runs_raise_alert after insert or update of status on public.agent_runs
  for each row execute function public.agent_runs_raise_alert();

create or replace function public.agent_check_missed()
returns void language plpgsql security definer set search_path = '' as $$
begin
  -- A run that never reported a finish counts as failed. finished_at stays
  -- null so a very late finish can still correct it.
  update public.agent_runs r set status = 'failed', error = 'No finish reported in the expected window'
  from public.agents a
  where a.id = r.agent_id and r.status = 'running'
    and r.started_at < now() - make_interval(mins => a.expected_window_minutes);

  insert into public.agent_runs (agent_id, status, scheduled_for, finished_at, error)
  select a.id, 'missed', s, now(), 'No run reported in the expected window'
  from public.agents a
  cross join lateral public.agent_slots(a.id, now() - interval '24 hours', now()) s
  where a.enabled and a.monitor_from is not null
    and s >= a.monitor_from
    and s + make_interval(mins => a.expected_window_minutes) < now()
    and not exists (
      select 1 from public.agent_runs x
      where x.agent_id = a.id
        and (x.scheduled_for = s
             or (x.status <> 'missed'
                 and x.started_at between s - interval '10 minutes'
                     and s + make_interval(mins => a.expected_window_minutes))))
  on conflict (agent_id, scheduled_for) where status = 'missed' do nothing;
end $$;

create or replace function public.claim_alerts(p_limit integer default 10)
returns setof public.alerts language sql security definer set search_path = '' as $$
  update public.alerts set claimed_at = now(), attempts = attempts + 1
  where id in (
    select id from public.alerts
    where delivered_at is null and attempts < 5
      and (claimed_at is null or claimed_at < now() - interval '2 minutes')
    order by created_at limit p_limit
    for update skip locked)
  returning *;
$$;

revoke all on function public.agent_get_config(text) from public, anon;
revoke all on function public.agent_log_run(text, jsonb) from public, anon;
grant execute on function public.agent_get_config(text) to authenticated;
grant execute on function public.agent_log_run(text, jsonb) to authenticated;
revoke all on function public.agent_check_missed() from public, anon, authenticated;
revoke all on function public.claim_alerts(integer) from public, anon, authenticated;
grant execute on function public.claim_alerts(integer) to service_role;

insert into public.agents
  (id, name, description, runner, autonomy_level, model, schedule_text,
   schedule_days, schedule_times, expected_window_minutes)
values
  ('rfq-triage', 'Ultra Power RFQ Triage',
   'Reads new email and records RFQs with a recommended verdict.',
   'claude_routine', 1, 'claude-sonnet-5-5',
   'Weekdays 8:45 AM, 12:45 PM and 4:45 PM Manila',
   '{1,2,3,4,5}', '{08:45,12:45,16:45}', 45),
  ('monitoring-test', 'Monitoring test',
   'A harmless agent for testing monitoring and alerts.',
   'manual', 1, null, 'No schedule', '{}', '{}', 5)
on conflict (id) do nothing;
