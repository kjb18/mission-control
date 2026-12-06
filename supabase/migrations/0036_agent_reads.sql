-- The Barracks, Phase 1. Read-only tools so agents can see the pipeline
-- (Nudge, Quote Follow-up, Pipeline Health, Collections) and the team's
-- results (Morning Brief, Weekly Summary). Each is gated per agent by
-- allowed_actions, like the write actions in 0035. Nothing here writes.

alter table public.agents drop constraint if exists agents_allowed_actions_check;
alter table public.agents add constraint agents_allowed_actions_check
  check (allowed_actions <@ array['advance_status','add_note','add_task','propose_change',
    'record_delivery','report_chaser','read_pipeline','read_team']::text[]);

update public.agents set allowed_actions = allowed_actions || '{read_pipeline}'
  where id in ('nudge','quote-followup','pipeline-health','collections','rfq-triage')
    and not ('read_pipeline' = any(allowed_actions));
update public.agents set allowed_actions = '{read_team,read_pipeline}'
  where id in ('morning-brief','weekly-summary');
-- Nudge folds Claude Convo's findings into its list; Gatekeeper checks
-- whether a cold sender is already a client.
update public.agents set allowed_actions = allowed_actions || '{read_team}'
  where id = 'nudge' and not ('read_team' = any(allowed_actions));
update public.agents set allowed_actions = allowed_actions || '{read_pipeline}'
  where id = 'gatekeeper' and not ('read_pipeline' = any(allowed_actions));

-- Deals, tasks and projects with no movement for p_days, oldest first.
create or replace function public.agent_list_stale(p_agent_id text, p_days integer)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare a public.agents%rowtype;
  v_days integer := least(greatest(coalesce(p_days, 30), 1), 365);
  v_today date := (now() at time zone 'Asia/Manila')::date;
begin
  a := public.agent_guard(p_agent_id, 'read_pipeline');
  if a.id is null then return jsonb_build_object('status', 'paused'); end if;
  return jsonb_build_object(
    'days', v_days,
    'deals_idle', coalesce((select jsonb_agg(x) from (
      select id, rfq_number, client_name, title, status, closing_date, payment_due_date,
        (v_today - greatest(updated_at, stage_changed_at)::date) as days_idle
      from public.deals
      where coalesce(status, '') not in ('invoiced','declined','rejected')
        and greatest(updated_at, stage_changed_at) < now() - make_interval(days => v_days)
      order by greatest(updated_at, stage_changed_at) limit 30) x), '[]'::jsonb),
    'tasks_overdue', coalesce((select jsonb_agg(x) from (
      select id, title, due_date, (v_today - due_date) as days_overdue
      from public.work_items
      where type = 'task' and due_date < v_today
        and coalesce(status, 'open') not in ('done','completed','cancelled','archived')
      order by due_date limit 30) x), '[]'::jsonb),
    'projects_idle', coalesce((select jsonb_agg(x) from (
      select id, title, type, (v_today - updated_at::date) as days_idle
      from public.work_items
      where type <> 'task' and updated_at < now() - make_interval(days => v_days)
        and coalesce(status, 'open') not in ('done','completed','cancelled','archived')
      order by updated_at limit 30) x), '[]'::jsonb),
    'payments_overdue', coalesce((select jsonb_agg(x) from (
      select id, rfq_number, client_name, payment_due_date, (v_today - payment_due_date) as days_overdue
      from public.deals
      where payment_due_date < v_today and coalesce(payment_status, 'Unpaid') <> 'Paid'
      order by payment_due_date limit 30) x), '[]'::jsonb));
end $$;

-- Find deals by RFQ reference or client name (for matching email to a deal).
create or replace function public.agent_find_deals(p_agent_id text, p_query text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare a public.agents%rowtype; v_q text := btrim(coalesce(p_query, ''));
  v_key text := regexp_replace(upper(coalesce(p_query, '')), '[^A-Z0-9]', '', 'g');
begin
  a := public.agent_guard(p_agent_id, 'read_pipeline');
  if a.id is null then return jsonb_build_object('status', 'paused'); end if;
  if length(v_q) < 3 or length(v_q) > 200 then raise exception 'invalid query' using errcode = '22023'; end if;
  return coalesce((select jsonb_agg(x) from (
    select id, rfq_number, client_name, title, status, payment_terms, payment_due_date,
      payment_status, closing_date, updated_at
    from public.deals
    where (length(v_key) >= 3 and regexp_replace(upper(coalesce(rfq_number, '')), '[^A-Z0-9]', '', 'g') = v_key)
       or client_name ilike '%' || replace(replace(v_q, '%', ''), '_', '') || '%'
    order by updated_at desc limit 10) x), '[]'::jsonb);
end $$;

-- Every agent's runs in the last 24 hours, proposals waiting, urgent moves.
create or replace function public.agent_get_team_report(p_agent_id text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare a public.agents%rowtype;
begin
  a := public.agent_guard(p_agent_id, 'read_team');
  if a.id is null then return jsonb_build_object('status', 'paused'); end if;
  return jsonb_build_object(
    'runs', coalesce((select jsonb_agg(x order by x.started_at desc) from (
      select r.agent_id, g.name, r.status, r.summary, r.items_processed, r.items_flagged, r.started_at
      from public.agent_runs r join public.agents g on g.id = r.agent_id
      where r.started_at > now() - interval '24 hours' and r.agent_id <> a.id and r.status <> 'running'
      order by r.started_at desc limit 50) x), '[]'::jsonb),
    'approvals_waiting', (select count(*) from public.agent_approvals where status = 'pending'),
    'urgent', coalesce((select jsonb_agg(x order by x.created_at desc) from (
      select summary, actor, created_at from public.activity_log
      where urgent and created_at > now() - interval '24 hours' limit 20) x), '[]'::jsonb));
end $$;

-- Rollback: drop the three functions; restore agents_allowed_actions_check
-- from 0035; remove read_pipeline and read_team from allowed_actions.
