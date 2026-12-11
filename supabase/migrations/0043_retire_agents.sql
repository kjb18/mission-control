-- Retired agents leave the Barracks. A retired agent keeps its record and
-- service log (nothing is deleted) but no longer shows in the Lineup, on
-- Headquarters or on Mission Control's Agents page, and stays switched off.
-- First retired: Claude Convo (12 Dec 2026), because scheduled agents cannot
-- read Claude chats.

alter table public.agents add column if not exists retired_at timestamptz;

update public.agents set retired_at = coalesce(retired_at, now()), enabled = false
 where id = 'claude-convo';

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
      from public.agents a where a.id <> 'monitoring-test' and a.retired_at is null), '[]'::jsonb),
    'approvals_waiting', (select count(*) from public.agent_approvals where status = 'pending'),
    'urgent_today', (select count(*) from public.activity_log
                     where urgent and created_at >= date_trunc('day', now() at time zone 'Asia/Manila') at time zone 'Asia/Manila'),
    'server_time_manila', to_char(now() at time zone 'Asia/Manila', 'YYYY-MM-DD"T"HH24:MI:SS"+08:00"'));
end $$;

-- Rollback: restore console_get_barracks from 0035; alter table public.agents drop column retired_at.
