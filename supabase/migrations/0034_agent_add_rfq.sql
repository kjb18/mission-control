-- Lets the RFQ checker add a waiting entry to Triage, and nothing else. It cannot
-- read, change, accept or delete entries. Connector sign-ins still have no table access.
-- Rollback: drop function public.agent_add_rfq(text, jsonb);

create or replace function public.agent_add_rfq(p_agent_id text, p_rfq jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  a public.agents%rowtype;
  v_thread text := p_rfq ->> 'gmail_thread_id';
  v_client text := btrim(p_rfq ->> 'client_name');
  v_subject text := btrim(p_rfq ->> 'subject');
  v_reason text := btrim(p_rfq ->> 'reason');
  v_verdict text := p_rfq ->> 'verdict';
  v_buyer text := nullif(btrim(p_rfq ->> 'buyer'), '');
  v_ref text := nullif(btrim(p_rfq ->> 'rfq_number'), '');
  v_docs text := nullif(btrim(p_rfq ->> 'documents'), '');
  v_from text := nullif(btrim(p_rfq ->> 'from_email'), '');
  v_items jsonb := coalesce(p_rfq -> 'items', '[]'::jsonb);
  v_closing_text text := p_rfq ->> 'closing_date';
  v_closing date;
  v_ref_key text;
  v_client_key text;
  v_key_thread text;
begin
  if not (public.is_agent_client() or public.is_owner()) or p_agent_id is distinct from 'rfq-triage' then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into a from public.agents where id = p_agent_id;
  if not found then raise exception 'unknown agent' using errcode = 'P0002'; end if;
  if not a.enabled then return jsonb_build_object('status', 'paused'); end if;

  if v_thread is null or v_thread !~ '^[A-Za-z0-9_-]{1,64}$'
     or coalesce(length(v_client), 0) not between 1 and 200
     or coalesce(length(v_subject), 0) not between 1 and 300
     or coalesce(length(v_reason), 0) not between 1 and 600
     or v_verdict is null or v_verdict not in ('go','go_with_clarification','decline')
     or coalesce(length(v_buyer), 0) > 200 or coalesce(length(v_ref), 0) > 200
     or coalesce(length(v_docs), 0) > 300 or coalesce(length(v_from), 0) > 200
     or jsonb_typeof(v_items) <> 'array' then
    raise exception 'invalid RFQ' using errcode = '22023';
  end if;
  if jsonb_array_length(v_items) > 12 or exists (
       select 1 from jsonb_array_elements(v_items) i
       where jsonb_typeof(i) <> 'string' or length(i #>> '{}') > 200) then
    raise exception 'invalid items' using errcode = '22023';
  end if;
  if v_closing_text is not null then
    if v_closing_text !~ '^\d{4}-\d{2}-\d{2}$' then
      raise exception 'invalid closing date' using errcode = '22023';
    end if;
    begin
      v_closing := v_closing_text::date;
    exception when others then
      raise exception 'invalid closing date' using errcode = '22023';
    end;
  end if;

  -- One add at a time, so two calls cannot both pass the repeat check.
  perform pg_advisory_xact_lock(hashtext('agent_add_rfq'));

  -- References and client names are compared without case or punctuation. Words
  -- such as "No reference" are not references.
  v_ref_key := regexp_replace(upper(coalesce(v_ref, '')), '[^A-Z0-9]', '', 'g');
  if v_ref_key !~ '\d' then v_ref_key := null; end if;
  v_client_key := regexp_replace(lower(v_client), '[^a-z0-9]', '', 'g');

  if v_ref_key is not null and exists (
    select 1 from (
      select t.rfq_number as ref, t.client_name as client from public.triage_queue t
      union all
      select r.rfq_number, c.name from public.rfqs r join public.clients c on c.id = r.client_id
    ) known
    cross join lateral (select regexp_replace(lower(coalesce(known.client, '')), '[^a-z0-9]', '', 'g') as key) k
    where regexp_replace(upper(coalesce(known.ref, '')), '[^A-Z0-9]', '', 'g') = v_ref_key
      and k.key <> '' and v_client_key <> ''
      and (k.key = v_client_key
        or (least(length(k.key), length(v_client_key)) >= 4
            and (position(k.key in v_client_key) > 0 or position(v_client_key in k.key) > 0)))
  ) then
    return jsonb_build_object('status', 'duplicate');
  end if;

  -- The same email thread is a repeat unless it carries a different reference.
  v_key_thread := v_thread;
  -- The same thread and reference is a repeat, however the client is spelt.
  if v_ref_key is not null and exists (
    select 1 from public.triage_queue t
    where (t.gmail_thread_id = v_thread or starts_with(t.gmail_thread_id, v_thread || '#'))
      and regexp_replace(upper(coalesce(t.rfq_number, '')), '[^A-Z0-9]', '', 'g') = v_ref_key
  ) then
    return jsonb_build_object('status', 'duplicate');
  end if;
  if exists (select 1 from public.triage_queue t where t.gmail_thread_id = v_thread) then
    if v_ref_key is null or exists (
      select 1 from public.triage_queue t
      where t.gmail_thread_id = v_thread
        and regexp_replace(upper(coalesce(t.rfq_number, '')), '[^A-Z0-9]', '', 'g') !~ '\d'
    ) then
      return jsonb_build_object('status', 'duplicate');
    end if;
    v_key_thread := v_thread || '#' || v_ref_key;
  end if;

  -- A limit on what a tricked or broken run could pile up.
  if (select count(*) from public.triage_queue t
      where t.triage_source = 'gmail_agent' and t.created_at > now() - interval '24 hours') >= 40 then
    return jsonb_build_object('status', 'limit');
  end if;

  insert into public.triage_queue (
    gmail_thread_id, from_email, from_name, subject, received_at, rfq_number, client_name,
    items_detected, closing_date, claude_verdict, claude_reason, status, triage_source)
  values (
    v_key_thread, v_from, v_buyer, v_subject, now(), v_ref, v_client,
    coalesce((select jsonb_agg(jsonb_build_object('name', i)) from jsonb_array_elements_text(v_items) i), '[]'::jsonb),
    v_closing, v_verdict,
    v_reason || coalesce(E'\nDocuments: ' || v_docs, ''),
    'pending', 'gmail_agent');
  return jsonb_build_object('status', 'added');
end $$;

revoke all on function public.agent_add_rfq(text, jsonb) from public, anon;
grant execute on function public.agent_add_rfq(text, jsonb) to authenticated;
