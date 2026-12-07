-- Agents learn what Khalil decided on their proposals. get_agent_config now
-- returns "decisions" (approved or rejected in the last 30 days and not yet
-- acted on) and "open_proposals" (still pending, so an agent does not propose
-- the same thing twice). An agent marks a decision done once it has acted.

alter table public.agent_approvals add column if not exists acted_at timestamptz;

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
    'decisions', case when a.enabled then coalesce((
        select jsonb_agg(jsonb_build_object('approval_id', p.id, 'action_type', p.action_type, 'title', p.title,
                           'proposal', p.proposal, 'status', p.status, 'decision_note', p.decision_note,
                           'decided_at', p.decided_at) order by p.decided_at)
        from public.agent_approvals p
        where p.agent_id = a.id and p.status in ('approved','rejected') and p.acted_at is null
          and p.decided_at > now() - interval '30 days'), '[]'::jsonb)
      else '[]'::jsonb end,
    'open_proposals', case when a.enabled then coalesce((
        select jsonb_agg(jsonb_build_object('title', p.title, 'action_type', p.action_type, 'created_at', p.created_at)
                         order by p.created_at)
        from public.agent_approvals p
        where p.agent_id = a.id and p.status = 'pending' and p.created_at > now() - interval '60 days'), '[]'::jsonb)
      else '[]'::jsonb end,
    'server_time_manila', to_char(now() at time zone 'Asia/Manila', 'YYYY-MM-DD"T"HH24:MI:SS"+08:00"')
  );
end $$;

create or replace function public.agent_mark_decision_done(p_agent_id text, p_approval_id uuid, p_note text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a public.agents%rowtype;
begin
  if not (public.is_agent_client() or public.is_owner()) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into a from public.agents where id = p_agent_id;
  if not found then raise exception 'unknown agent' using errcode = 'P0002'; end if;
  if not a.enabled then return jsonb_build_object('status', 'paused'); end if;
  update public.agent_approvals
     set acted_at = now(),
         decision_note = coalesce(decision_note, '') || case when p_note is null then '' else ' | Done: ' || left(p_note, 300) end
   where id = p_approval_id and agent_id = p_agent_id and status in ('approved','rejected') and acted_at is null;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  return jsonb_build_object('status', 'done');
end $$;

-- Rollback: restore agent_get_config from 0031; drop function agent_mark_decision_done;
--   alter table public.agent_approvals drop column acted_at.
