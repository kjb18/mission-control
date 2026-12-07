-- The Barracks lock. Claude attaches every account connector to every
-- scheduled task, so an agent can reach the Barracks connector even though
-- its instructions forbid it. From here on, every change made through the
-- connector needs a device key that only a linked Barracks app holds.
-- Reading stays open. The owner's own Mission Control session (no OAuth
-- client) needs no key.
--
-- Linking: in Mission Control the owner creates an 8-character code
-- (valid 10 minutes, 5 tries). The Barracks app sends the code once and
-- receives its key; only the key's SHA-256 hash is stored. Agents never
-- see a code or a key.

create table if not exists public.console_devices (
  id uuid primary key default gen_random_uuid(),
  label text not null,
  key_hash text not null unique,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz
);
alter table public.console_devices enable row level security;
drop policy if exists "owner_all" on public.console_devices;
create policy "owner_all" on public.console_devices
  for all using (public.is_owner()) with check (public.is_owner());

create table if not exists public.console_link_codes (
  id uuid primary key default gen_random_uuid(),
  code_hash text not null,
  expires_at timestamptz not null,
  attempts integer not null default 0,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
alter table public.console_link_codes enable row level security;
drop policy if exists "owner_all" on public.console_link_codes;
create policy "owner_all" on public.console_link_codes
  for all using (public.is_owner()) with check (public.is_owner());

create or replace function public.console_hash(p_text text)
returns text language sql immutable set search_path = '' as $$
  select encode(sha256(convert_to(coalesce(p_text, ''), 'UTF8')), 'hex');
$$;

-- Owner only (Mission Control web session). Replaces any unused code.
create or replace function public.owner_create_console_code()
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  v_alphabet constant text := 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  v_bytes bytea := uuid_send(gen_random_uuid());
  v_code text := '';
  i integer;
begin
  if not public.is_owner() then raise exception 'not allowed' using errcode = '42501'; end if;
  -- Bytes 6 and 8 of a v4 UUID carry fixed version bits; use the others.
  foreach i in array array[0,1,2,3,4,5,9,10] loop
    v_code := v_code || substr(v_alphabet, (get_byte(v_bytes, i) % 32) + 1, 1);
  end loop;
  update public.console_link_codes set used_at = now() where used_at is null;
  insert into public.console_link_codes (code_hash, expires_at)
    values (public.console_hash(v_code), now() + interval '10 minutes');
  return jsonb_build_object('code', v_code, 'expires_in_minutes', 10);
end $$;

-- Console client only. Wrong codes are counted, so this returns a status
-- instead of raising (a raise would roll the count back).
create or replace function public.console_link_device(p_code text, p_label text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  c public.console_link_codes%rowtype;
  v_key text;
begin
  if not public.is_console_client() then raise exception 'not allowed' using errcode = '42501'; end if;
  select * into c from public.console_link_codes
    where used_at is null and expires_at > now() order by created_at desc limit 1 for update;
  if not found then return jsonb_build_object('status', 'no_code'); end if;
  if c.attempts >= 5 then
    update public.console_link_codes set used_at = now() where id = c.id;
    return jsonb_build_object('status', 'locked');
  end if;
  if c.code_hash <> public.console_hash(upper(btrim(coalesce(p_code, '')))) then
    update public.console_link_codes set attempts = attempts + 1 where id = c.id;
    return jsonb_build_object('status', 'wrong_code', 'tries_left', 4 - c.attempts);
  end if;
  update public.console_link_codes set used_at = now() where id = c.id;
  v_key := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  insert into public.console_devices (label, key_hash)
    values (left(coalesce(nullif(btrim(p_label), ''), 'Barracks'), 80), public.console_hash(v_key));
  return jsonb_build_object('status', 'linked', 'device_key', v_key);
end $$;

-- Gate for every console write. The owner's web session passes without a key.
create or replace function public.console_require_key(p_device_key text)
returns void language plpgsql volatile security definer set search_path = '' as $$
begin
  if public.is_owner() then return; end if;
  perform public.console_check();
  update public.console_devices set last_used_at = now()
    where key_hash = public.console_hash(p_device_key) and revoked_at is null;
  if not found then
    raise exception 'Barracks not linked: changes need a linked Barracks app' using errcode = '28000';
  end if;
end $$;

-- The write functions gain a device key. The old signatures are dropped so
-- nothing can bypass the gate.
drop function if exists public.console_set_orders(text, text);
drop function if exists public.console_send_message(text, text);
drop function if exists public.console_set_enabled(text, boolean);
drop function if exists public.console_decide_approval(uuid, text, text);
drop function if exists public.console_revert_activity(uuid);

create or replace function public.console_set_orders(p_agent_id text, p_body text, p_device_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_version integer;
begin
  perform public.console_require_key(p_device_key);
  if coalesce(length(p_body), 0) > 8000 then raise exception 'orders too long' using errcode = '22023'; end if;
  update public.agents set standing_instructions = coalesce(p_body, '') where id = p_agent_id
    returning instructions_version into v_version;
  if not found then raise exception 'unknown agent' using errcode = 'P0002'; end if;
  return jsonb_build_object('status', 'saved', 'version', v_version);
end $$;

create or replace function public.console_send_message(p_agent_id text, p_body text, p_device_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  perform public.console_require_key(p_device_key);
  if coalesce(length(btrim(p_body)), 0) not between 1 and 4000 then
    raise exception 'invalid message' using errcode = '22023';
  end if;
  if not exists (select 1 from public.agents where id = p_agent_id) then
    raise exception 'unknown agent' using errcode = 'P0002';
  end if;
  insert into public.agent_messages (agent_id, body) values (p_agent_id, btrim(p_body)) returning id into v_id;
  return jsonb_build_object('status', 'sent', 'message_id', v_id);
end $$;

create or replace function public.console_set_enabled(p_agent_id text, p_enabled boolean, p_device_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform public.console_require_key(p_device_key);
  update public.agents set enabled = p_enabled where id = p_agent_id;
  if not found then raise exception 'unknown agent' using errcode = 'P0002'; end if;
  return jsonb_build_object('status', 'saved', 'enabled', p_enabled);
end $$;

create or replace function public.console_decide_approval(p_approval_id uuid, p_decision text, p_note text, p_device_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform public.console_require_key(p_device_key);
  if p_decision not in ('approved','rejected') then raise exception 'invalid decision' using errcode = '22023'; end if;
  update public.agent_approvals set status = p_decision, decided_at = now(), decision_note = left(p_note, 1000)
    where id = p_approval_id and status = 'pending';
  if not found then return jsonb_build_object('status', 'not_pending'); end if;
  return jsonb_build_object('status', p_decision);
end $$;

create or replace function public.console_revert_activity(p_activity_id uuid, p_device_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare l public.activity_log%rowtype;
begin
  perform public.console_require_key(p_device_key);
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

-- Helpers stay internal.
revoke execute on function public.console_require_key(text) from public, anon;
revoke execute on function public.console_hash(text) from public, anon;
revoke execute on function public.owner_create_console_code() from anon;
revoke execute on function public.console_link_device(text, text) from anon;

-- Rollback: drop the five new write functions and recreate them from 0035;
--   drop function console_require_key, console_link_device, owner_create_console_code, console_hash;
--   drop table public.console_link_codes, public.console_devices.
