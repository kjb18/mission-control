-- The Barracks, Phase 2: what the remaining agents need.
--   record_po        RFQ Triage and Quote Follow-up record a client PO on its deal.
--   read_prospects   Pipeline Health and Business Advisor see dormant prospects.
--   read_suppliers   Sourcing finds suppliers in Mission Control.
--   read_prices      Supplier Price and Sourcing see supplier prices and their age.
--   read_finance     Month-end Close and Business Advisor see a month's figures.
-- Every write stays forward-only and logged; nothing here deletes.

alter table public.agents drop constraint if exists agents_allowed_actions_check;
alter table public.agents add constraint agents_allowed_actions_check
  check (allowed_actions <@ array['advance_status','add_note','add_task','propose_change',
    'record_delivery','report_chaser','read_pipeline','read_team','record_po','read_prospects',
    'read_suppliers','read_prices','read_finance']::text[]);

create or replace function public.grant_agent_action(p_agent_id text, p_action text)
returns void language sql as $$
  update public.agents set allowed_actions = allowed_actions || array[p_action]
   where id = p_agent_id and not (p_action = any(allowed_actions));
$$;

select public.grant_agent_action(a, x) from (values
  ('rfq-triage','record_po'), ('quote-followup','record_po'),
  ('pipeline-health','read_prospects'),
  ('sourcing','read_pipeline'), ('sourcing','read_suppliers'), ('sourcing','read_prices'), ('sourcing','add_task'),
  ('supplier-price','read_prices'), ('supplier-price','read_suppliers'),
  ('business-advisor','read_pipeline'), ('business-advisor','read_team'),
  ('business-advisor','read_prospects'), ('business-advisor','read_finance'),
  ('month-end-close','read_pipeline'), ('month-end-close','read_finance')) g(a, x);

-- A client PO moves the deal to awarded (forward only) and records the PO
-- number, date and terms. The awarded move raises the urgent "PO received"
-- alert through log_deal_change.
create or replace function public.agent_record_po(p_agent_id text, p_deal_id uuid, p_po_number text,
  p_po_date date, p_payment_terms text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a public.agents%rowtype; d public.deals%rowtype;
begin
  a := public.agent_guard(p_agent_id, 'record_po');
  if a.id is null then return jsonb_build_object('status', 'paused'); end if;
  if coalesce(length(btrim(p_po_number)), 0) not between 1 and 60 or p_po_date is null
     or coalesce(length(p_payment_terms), 0) > 200 then
    raise exception 'invalid purchase order' using errcode = '22023';
  end if;
  select * into d from public.deals where id = p_deal_id for update;
  if not found then raise exception 'unknown deal' using errcode = 'P0002'; end if;
  if d.po_number is not null and upper(btrim(d.po_number)) <> upper(btrim(p_po_number)) then
    return jsonb_build_object('status', 'refused', 'reason', 'The deal already has PO ' || d.po_number);
  end if;
  perform set_config('mc.actor', a.id, true);
  perform set_config('mc.reason', 'PO ' || btrim(p_po_number), true);
  update public.deals set
    po_number = btrim(p_po_number),
    po_date = coalesce(po_date, p_po_date),
    payment_terms = coalesce(nullif(btrim(payment_terms), ''), nullif(btrim(p_payment_terms), '')),
    status = case when coalesce(public.pipeline_rank(status), 0) < 3 then 'awarded' else status end,
    stage = case when coalesce(public.pipeline_rank(status), 0) < 3 then 'awarded' else stage end
  where id = d.id;
  update public.rfqs set status = 'awarded'
    where (id = d.rfq_id or deal_id = d.id) and coalesce(public.pipeline_rank(status), 0) < 3;
  return jsonb_build_object('status', 'recorded');
end $$;

-- Prospects (companies typed Prospect, not yet clients) with no touchpoint
-- for p_days. A touchpoint is last_touchpoint_date, an interaction, or a deal.
create or replace function public.agent_list_dormant_prospects(p_agent_id text, p_days integer)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare a public.agents%rowtype; v_days integer := least(greatest(coalesce(p_days, 90), 7), 730);
begin
  a := public.agent_guard(p_agent_id, 'read_prospects');
  if a.id is null then return jsonb_build_object('status', 'paused'); end if;
  return coalesce((select jsonb_agg(x) from (
    select c.id, c.name, c.industry, c.priority, c.next_suggested_action, c.estimated_deal_value, t.last_touch,
      ((now() at time zone 'Asia/Manila')::date - t.last_touch) as days_quiet
    from public.companies c
    cross join lateral (select greatest(
        c.last_touchpoint_date,
        (select max(i.interaction_date)::date from public.contact_interactions i where i.company_id = c.id),
        (select max(coalesce(d.received_date, d.created_at::date)) from public.deals d where d.company_id = c.id),
        c.created_at::date) as last_touch) t
    where 'Prospect' = any(c.types) and not ('Client' = any(c.types)) and c.status = 'active'
      and t.last_touch < (now() at time zone 'Asia/Manila')::date - v_days
    order by c.estimated_deal_value desc nulls last, t.last_touch limit 30) x), '[]'::jsonb);
end $$;

create or replace function public.agent_find_suppliers(p_agent_id text, p_query text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare a public.agents%rowtype; v_q text := replace(replace(btrim(coalesce(p_query, '')), '%', ''), '_', '');
begin
  a := public.agent_guard(p_agent_id, 'read_suppliers');
  if a.id is null then return jsonb_build_object('status', 'paused'); end if;
  if length(v_q) < 2 or length(v_q) > 200 then raise exception 'invalid query' using errcode = '22023'; end if;
  return coalesce((select jsonb_agg(x) from (
    select s.id, s.name, s.category, s.contact_name, s.email, s.website, s.rating, s.notes,
      (select max(q.quoted_at) from public.supplier_quotes q where q.supplier_id = s.id) as last_quoted
    from public.suppliers s
    where s.status = 'active'
      and (s.name ilike '%' || v_q || '%' or s.category ilike '%' || v_q || '%' or s.notes ilike '%' || v_q || '%')
    order by s.rating desc nulls last, s.name limit 20) x), '[]'::jsonb);
end $$;

-- Latest supplier price per part, with its age. p_stale_days limits the list
-- to prices at least that old (0 = all); p_query narrows by part or description.
create or replace function public.agent_list_supplier_prices(p_agent_id text, p_stale_days integer, p_query text default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare a public.agents%rowtype; v_days integer := least(greatest(coalesce(p_stale_days, 90), 0), 3650);
  v_q text := replace(replace(btrim(coalesce(p_query, '')), '%', ''), '_', '');
begin
  a := public.agent_guard(p_agent_id, 'read_prices');
  if a.id is null then return jsonb_build_object('status', 'paused'); end if;
  return coalesce((select jsonb_agg(y order by y.age_days desc) from (select * from (
    select distinct on (coalesce(p.id::text, l.description)) p.part_number, p.manufacturer,
      coalesce(p.description, l.description) as description, s.name as supplier, q.unit_price,
      q.lead_time_days, q.quoted_at, ((now() at time zone 'Asia/Manila')::date - q.quoted_at) as age_days
    from public.supplier_quotes q
    join public.rfq_lines l on l.id = q.rfq_line_id
    join public.suppliers s on s.id = q.supplier_id
    left join public.part_signatures p on p.id = l.part_signature_id
    where q.unit_price is not null and q.quoted_at is not null
      and (v_q = '' or p.part_number ilike '%' || v_q || '%' or coalesce(p.description, l.description) ilike '%' || v_q || '%')
    order by coalesce(p.id::text, l.description), q.quoted_at desc) x
    where x.age_days >= v_days
    order by x.age_days desc limit 50) y), '[]'::jsonb);
end $$;

-- One month's pipeline figures (Asia/Manila calendar month containing p_month).
create or replace function public.agent_month_summary(p_agent_id text, p_month date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare a public.agents%rowtype; v_from date := date_trunc('month', coalesce(p_month, now()::date))::date;
  v_to date := (date_trunc('month', coalesce(p_month, now()::date)) + interval '1 month')::date;
begin
  a := public.agent_guard(p_agent_id, 'read_finance');
  if a.id is null then return jsonb_build_object('status', 'paused'); end if;
  return jsonb_build_object(
    'month', to_char(v_from, 'YYYY-MM'),
    'rfqs_received', (select count(*) from public.deals where received_date >= v_from and received_date < v_to),
    'rfqs_by_client', coalesce((select jsonb_object_agg(client_name, n) from (
      select coalesce(client_name, 'Unknown') client_name, count(*) n from public.deals
      where received_date >= v_from and received_date < v_to group by 1) c), '{}'::jsonb),
    'pos_received', coalesce((select jsonb_agg(x) from (
      select client_name, po_number, po_date, invoice_amount, title from public.deals
      where po_date >= v_from and po_date < v_to order by po_date) x), '[]'::jsonb),
    'invoiced_amount', (select coalesce(sum(invoice_amount), 0) from public.deals
      where invoice_date >= v_from and invoice_date < v_to),
    'gross_profit', (select coalesce(sum(gross_profit), 0) from public.deals
      where invoice_date >= v_from and invoice_date < v_to),
    'deliveries', (select count(*) from public.activity_log
      where action = 'delivery_recorded' and created_at >= v_from and created_at < v_to),
    'open_receivables', coalesce((select jsonb_agg(x) from (
      select client_name, po_number, payment_due_date, invoice_amount from public.deals
      where status in ('delivered','invoiced') and coalesce(payment_status, 'Unpaid') <> 'Paid'
        and payment_due_date is not null order by payment_due_date) x), '[]'::jsonb),
    'open_quotes', (select count(*) from public.deals where status = 'quoted'),
    'win_rate_note', 'Awarded deals divided by quoted plus awarded deals received in the month; small months mislead.',
    'awarded_of_quoted', (select jsonb_build_object(
        'awarded', count(*) filter (where public.pipeline_rank(status) >= 3),
        'quoted_or_better', count(*) filter (where public.pipeline_rank(status) >= 2))
      from public.deals where received_date >= v_from and received_date < v_to));
end $$;

-- Rollback: drop the five functions above and grant_agent_action; restore the
--   constraint from 0036; remove the new actions from agents.allowed_actions.
