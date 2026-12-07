-- The Barracks, Collections. Doc Maker records each delivery receipt (DR)
-- against its deal, with the payment terms from the PO or quotation, so the
-- deal gets a payment due date. Collections reads what is receivable and
-- reminds Khalil on the due date, then 7 and 14 days after it.
--
-- 1. deals.po_number, so a DR that names a client PO finds its deal.
-- 2. find_deals also matches the PO number.
-- 3. record_delivery may carry the payment terms when the deal has none.
-- 4. list_receivables: delivered or invoiced deals not yet paid.
-- 5. Doc Maker may read the pipeline (to find the deal).

alter table public.deals add column if not exists po_number text;

-- The 7 December back-fill wrote the PO into the notes; lift it out.
update public.deals
   set po_number = substring(notes from 'Client PO ([A-Za-z0-9-]+) dated')
 where po_number is null and notes like 'Back-fill 2026-12-07%' and notes like '%Client PO %';

create or replace function public.agent_find_deals(p_agent_id text, p_query text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare a public.agents%rowtype; v_q text := btrim(coalesce(p_query, ''));
  v_key text := regexp_replace(upper(coalesce(p_query, '')), '[^A-Z0-9]', '', 'g');
begin
  a := public.agent_guard(p_agent_id, 'read_pipeline');
  if a.id is null then return jsonb_build_object('status', 'paused'); end if;
  if length(v_q) < 3 or length(v_q) > 200 then raise exception 'invalid query' using errcode = '22023'; end if;
  return coalesce((select jsonb_agg(x) from (
    select id, rfq_number, po_number, client_name, title, status, payment_terms, payment_due_date,
      payment_status, closing_date, updated_at
    from public.deals
    where (length(v_key) >= 3 and regexp_replace(upper(coalesce(rfq_number, '')), '[^A-Z0-9]', '', 'g') = v_key)
       or (length(v_key) >= 3 and regexp_replace(upper(coalesce(po_number, '')), '[^A-Z0-9]', '', 'g') = v_key)
       or client_name ilike '%' || replace(replace(v_q, '%', ''), '_', '') || '%'
    order by updated_at desc limit 10) x), '[]'::jsonb);
end $$;

drop function if exists public.agent_record_delivery(text, uuid, text, date);
create or replace function public.agent_record_delivery(p_agent_id text, p_deal_id uuid, p_dr_number text,
  p_delivery_date date, p_payment_terms text default null, p_po_number text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a public.agents%rowtype; d public.deals%rowtype; v_terms text; v_days integer; v_due date;
begin
  a := public.agent_guard(p_agent_id, 'record_delivery');
  if a.id is null then return jsonb_build_object('status', 'paused'); end if;
  if coalesce(length(btrim(p_dr_number)), 0) not between 1 and 60 or p_delivery_date is null
     or coalesce(length(p_payment_terms), 0) > 200 or coalesce(length(p_po_number), 0) > 60 then
    raise exception 'invalid delivery' using errcode = '22023';
  end if;
  select * into d from public.deals where id = p_deal_id for update;
  if not found then raise exception 'unknown deal' using errcode = 'P0002'; end if;
  -- Terms already on the deal win; the DR's terms only fill a gap.
  v_terms := coalesce(nullif(btrim(d.payment_terms), ''), nullif(btrim(p_payment_terms), ''));
  v_days := public.payment_days(v_terms);
  v_due := case when v_days is null then null else p_delivery_date + v_days end;
  perform set_config('mc.actor', a.id, true);
  perform set_config('mc.reason', 'DR ' || btrim(p_dr_number), true);
  update public.deals set
    payment_terms = v_terms,
    po_number = coalesce(po_number, nullif(btrim(p_po_number), '')),
    payment_due_date = coalesce(v_due, payment_due_date),
    status = case when coalesce(public.pipeline_rank(status), 0) < 4 then 'delivered' else status end,
    stage = case when coalesce(public.pipeline_rank(status), 0) < 4 then 'delivered' else stage end
  where id = d.id;
  update public.rfqs set status = 'delivered'
    where (id = d.rfq_id or deal_id = d.id) and coalesce(public.pipeline_rank(status), 0) < 4;
  insert into public.activity_log (actor, entity_type, entity_id, action, summary, after)
  values (a.id, 'deal', d.id, 'delivery_recorded', 'DR ' || btrim(p_dr_number) || ' recorded',
    jsonb_build_object('dr_number', btrim(p_dr_number), 'delivery_date', p_delivery_date,
                       'payment_terms', v_terms, 'payment_due_date', v_due));
  return jsonb_build_object('status', 'recorded', 'payment_due_date', v_due,
    'note', case when v_due is null then 'Payment terms are unclear, so no due date was set.' end);
end $$;

create or replace function public.next_weekday(p_date date)
returns date language sql immutable as $$
  select case extract(isodow from p_date) when 6 then p_date + 2 when 7 then p_date + 1 else p_date end;
$$;

-- Delivered or invoiced deals with money still owed, by due date. The
-- reminder field names the step due today: due date, then +7 and +14
-- (moved to the next weekday when it falls on a weekend; Collections
-- handles holidays itself).
create or replace function public.agent_list_receivables(p_agent_id text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare a public.agents%rowtype; v_today date := (now() at time zone 'Asia/Manila')::date;
begin
  a := public.agent_guard(p_agent_id, 'read_pipeline');
  if a.id is null then return jsonb_build_object('status', 'paused'); end if;
  return jsonb_build_object('today', v_today, 'receivables', coalesce((select jsonb_agg(x) from (
    select d.id, d.rfq_number, d.po_number, d.client_name, d.title, d.status, d.payment_terms,
      d.payment_due_date, d.invoice_amount, coalesce(d.payment_status, 'Unpaid') as payment_status,
      (v_today - d.payment_due_date) as days_past_due,
      case
        when v_today = public.next_weekday(d.payment_due_date) then 'due_today'
        when v_today = public.next_weekday(d.payment_due_date + 7) then 'plus_7'
        when v_today = public.next_weekday(d.payment_due_date + 14) then 'plus_14'
      end as reminder
    from public.deals d
    where d.status in ('delivered', 'invoiced')
      and coalesce(d.payment_status, 'Unpaid') <> 'Paid'
      and d.payment_due_date is not null
      and d.payment_due_date <= v_today + 7
    order by d.payment_due_date limit 50) x), '[]'::jsonb));
end $$;

update public.agents set allowed_actions = allowed_actions || '{read_pipeline}'
  where id = 'doc-maker' and not ('read_pipeline' = any(allowed_actions));

-- Rollback: drop function agent_list_receivables, next_weekday; restore
--   agent_find_deals and agent_record_delivery from 0036 and 0035;
--   alter table public.deals drop column po_number.
