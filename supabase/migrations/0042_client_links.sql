-- Every RFQ on the Pipeline board names its client. The board reads the
-- client from rfqs.client_id, which the back-fill and older imports left
-- empty (shown as "Unknown client"), although most deals carry client_name.
--   1. Link existing RFQs to a clients row from their deal's client_name.
--   2. Keep them linked: a trigger fills client_id on new or changed RFQs
--      and deals whenever the deal names the client.
--   3. Agents (Pipeline Health, RFQ Triage) list RFQs still without a client
--      and link them once they have read the evidence (link_client).
-- Nothing here deletes. A link the agent sets is logged in activity_log.

-- Find a client by name (case and spacing ignored) or create it.
create or replace function public.find_or_create_client(p_name text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare v_name text := regexp_replace(btrim(coalesce(p_name, '')), '\s+', ' ', 'g'); v_id uuid;
begin
  if length(v_name) < 2 or v_name ilike 'unknown%' then return null; end if;
  select id into v_id from public.clients where lower(name) = lower(v_name) order by created_at limit 1;
  if v_id is null then
    insert into public.clients (name) values (v_name) returning id into v_id;
  end if;
  return v_id;
end $$;
revoke all on function public.find_or_create_client(text) from public, anon, authenticated;

-- 1. Existing RFQs: create each named client once, then link.
select public.find_or_create_client(n) from (select distinct client_name n from public.deals where client_name is not null) x;
update public.rfqs r set client_id = public.find_or_create_client(d.client_name)
  from public.deals d
 where r.client_id is null and (d.rfq_id = r.id or r.deal_id = d.id)
   and public.find_or_create_client(d.client_name) is not null;

-- 2a. A new or changed RFQ without a client takes it from its deal.
create or replace function public.rfq_fill_client()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_name text;
begin
  if new.client_id is null then
    select d.client_name into v_name from public.deals d
     where d.rfq_id = new.id or d.id = new.deal_id
     order by d.client_name is null limit 1;
    new.client_id := public.find_or_create_client(v_name);
  end if;
  return new;
end $$;
drop trigger if exists rfq_fill_client on public.rfqs;
create trigger rfq_fill_client before insert or update of client_id, deal_id on public.rfqs
  for each row execute function public.rfq_fill_client();

-- 2b. A deal that names (or renames from empty) its client links its RFQ.
create or replace function public.deal_fill_rfq_client()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_id uuid := public.find_or_create_client(new.client_name);
begin
  if v_id is not null then
    update public.rfqs set client_id = v_id
     where client_id is null and (id = new.rfq_id or deal_id = new.id);
  end if;
  return null;
end $$;
drop trigger if exists deal_fill_rfq_client on public.deals;
create trigger deal_fill_rfq_client after insert or update of client_name, rfq_id on public.deals
  for each row execute function public.deal_fill_rfq_client();

-- 3. Agent action link_client.
alter table public.agents drop constraint if exists agents_allowed_actions_check;
alter table public.agents add constraint agents_allowed_actions_check
  check (allowed_actions <@ array['advance_status','add_note','add_task','propose_change',
    'record_delivery','report_chaser','read_pipeline','read_team','record_po','read_prospects',
    'read_suppliers','read_prices','read_finance','link_client']::text[]);

select public.grant_agent_action(a, 'link_client') from (values ('pipeline-health'), ('rfq-triage')) g(a);

-- RFQs on the board with no client, with what an agent needs to identify it.
create or replace function public.agent_list_unlinked_rfqs(p_agent_id text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare a public.agents%rowtype;
begin
  a := public.agent_guard(p_agent_id, 'link_client');
  if a.id is null then return '[]'::jsonb; end if;
  return coalesce((select jsonb_agg(x order by x.received_date desc nulls last) from (
    select r.id rfq_id, r.rfq_number, r.title, left(r.notes, 300) notes, r.status, r.received_date,
           d.id deal_id, d.client_name deal_client_name
      from public.rfqs r
      left join public.deals d on d.rfq_id = r.id or d.id = r.deal_id
     where r.client_id is null
     order by r.received_date desc nulls last
     limit 100) x), '[]'::jsonb);
end $$;
grant execute on function public.agent_list_unlinked_rfqs(text) to authenticated;

-- Link an RFQ (and its deal, where the deal has no client name) to a client.
-- Refused when the RFQ already has a different client.
create or replace function public.agent_link_rfq_client(p_agent_id text, p_rfq_id uuid, p_client_name text, p_evidence text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a public.agents%rowtype; r public.rfqs%rowtype; v_client uuid; v_name text;
begin
  a := public.agent_guard(p_agent_id, 'link_client');
  if a.id is null then return jsonb_build_object('status', 'paused'); end if;
  if coalesce(length(btrim(p_client_name)), 0) not between 2 and 120
     or coalesce(length(btrim(p_evidence)), 0) not between 5 and 500 then
    raise exception 'invalid client link' using errcode = '22023';
  end if;
  select * into r from public.rfqs where id = p_rfq_id for update;
  if not found then raise exception 'unknown rfq' using errcode = 'P0002'; end if;
  v_client := public.find_or_create_client(p_client_name);
  if v_client is null then raise exception 'invalid client link' using errcode = '22023'; end if;
  select name into v_name from public.clients where id = v_client;
  if r.client_id is not null and r.client_id <> v_client then
    return jsonb_build_object('status', 'refused', 'reason', 'The RFQ already has client '
      || (select name from public.clients where id = r.client_id));
  end if;
  if r.client_id is null then
    update public.rfqs set client_id = v_client where id = r.id;
    update public.deals set client_name = v_name
     where (rfq_id = r.id or id = r.deal_id) and nullif(btrim(client_name), '') is null;
    insert into public.activity_log (actor, entity_type, entity_id, action, summary, after)
      values (a.id, 'rfq', r.id, 'client_linked',
        coalesce(r.rfq_number, r.title, 'RFQ') || ' linked to ' || v_name || '. ' || left(btrim(p_evidence), 300),
        jsonb_build_object('client_id', v_client, 'client_name', v_name));
  end if;
  return jsonb_build_object('status', 'linked', 'client', v_name);
end $$;
grant execute on function public.agent_link_rfq_client(text, uuid, text, text) to authenticated;

-- Rollback: drop triggers rfq_fill_client (rfqs) and deal_fill_rfq_client (deals);
--   drop functions rfq_fill_client, deal_fill_rfq_client, agent_list_unlinked_rfqs,
--   agent_link_rfq_client, find_or_create_client; restore the constraint from 0039;
--   remove link_client from agents.allowed_actions. Linked client_id values may stay.
