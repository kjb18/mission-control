-- Two-way ClickUp task sync: work_items and the MITs in daily_logs.
-- BEFORE running: create the Vault secrets project_url and CRON_SECRET
-- (CRON_SECRET must equal the CRON_SECRET function secret).
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- ---------------------------------------------------------------------------
-- Columns
-- ---------------------------------------------------------------------------
-- Existing rows get 'local_only', so nothing already here is pushed by itself
-- (the Settings backfill button is the only way). New rows default to 'pending'.
alter table public.work_items
  add column if not exists clickup_task_id text,
  add column if not exists clickup_url text,
  add column if not exists sync_status text default 'local_only'
    check (sync_status in ('pending','synced','error','local_only')),
  add column if not exists sync_error text,
  add column if not exists sync_attempts int default 0,
  add column if not exists synced_at timestamptz,
  add column if not exists completed_at timestamptz,
  -- Status changed here and not yet pushed: only then is it sent to ClickUp.
  add column if not exists sync_status_dirty boolean not null default false,
  -- Claimed by a running push, so two pushes cannot create two tasks.
  add column if not exists sync_locked_at timestamptz,
  -- The ClickUp task existed before this row was linked to it.
  add column if not exists clickup_adopted boolean not null default false;
alter table public.work_items alter column sync_status set default 'pending';

-- These exist on the live database but in no earlier migration.
alter table public.daily_logs
  add column if not exists mit_1 text,
  add column if not exists mit_2 text,
  add column if not exists mit_3 text;

create unique index if not exists work_items_clickup_task_id_key
  on public.work_items (clickup_task_id) where clickup_task_id is not null;

alter table public.app_settings
  add column if not exists clickup_sync_enabled boolean default true,
  add column if not exists clickup_target_list_id text default '901614973021',
  add column if not exists clickup_done_status text default 'complete',
  add column if not exists clickup_last_sync timestamptz,
  add column if not exists clickup_webhook_id text;

-- ---------------------------------------------------------------------------
-- work_items trigger
-- ---------------------------------------------------------------------------
create or replace function public.work_items_clickup_sync()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.status = 'done' then
    if tg_op = 'INSERT' then
      new.completed_at := coalesce(new.completed_at, now());
    elsif old.status is distinct from 'done' then
      new.completed_at := now();
    end if;
  else
    new.completed_at := null;
  end if;

  -- Writes made by the sync functions themselves.
  if coalesce(current_setting('mc.clickup_worker', true), '') = 'on' then return new; end if;

  if tg_op = 'INSERT' then
    new.sync_status_dirty := new.clickup_task_id is not null
      and (not new.clickup_adopted or coalesce(new.status, 'open') <> 'open');
    if new.sync_status is distinct from 'local_only' then new.sync_status := 'pending'; end if;
  else
    -- Updates that touch only sync columns never mark the row again.
    if new.title is not distinct from old.title
       and new.notes is not distinct from old.notes
       and new.due_date is not distinct from old.due_date
       and new.due_time is not distinct from old.due_time
       and new.priority is not distinct from old.priority
       and new.status is not distinct from old.status then
      return new;
    end if;
    if new.status is distinct from old.status then new.sync_status_dirty := true; end if;
    new.sync_status := 'pending';
    new.sync_attempts := 0;
    new.sync_error := null;
    if old.sync_error = 'deleted_in_clickup' then
      new.sync_status := 'local_only';
      new.sync_error := old.sync_error;
    end if;
  end if;

  -- Only tasks sync, and dropped ones do not.
  if coalesce(new.type, 'task') <> 'task' or new.status = 'dropped' then
    new.sync_status := 'local_only';
  end if;
  return new;
end $$;

drop trigger if exists work_items_clickup_sync on public.work_items;
create trigger work_items_clickup_sync before insert or update on public.work_items
  for each row execute function public.work_items_clickup_sync();

-- ---------------------------------------------------------------------------
-- MITs: daily_logs.mit_meta[slot] carries the ClickUp link
-- ---------------------------------------------------------------------------
-- The parts of a MIT that ClickUp receives, for change detection.
create or replace function public.clickup_mit_signature(p_label text, p_done boolean, p_meta jsonb)
returns jsonb language sql immutable set search_path = '' as $$
  select jsonb_build_array(
    p_label, coalesce(p_done, false),
    coalesce(p_meta ->> 'time', ''), coalesce(p_meta ->> 'due_date', ''),
    coalesce(p_meta ->> 'due_time', ''), coalesce(nullif(p_meta ->> 'priority', ''), 'Medium'),
    coalesce(p_meta ->> 'notes', ''),
    lower(coalesce(nullif(p_meta ->> 'status', ''), case when p_done then 'done' else 'open' end)));
$$;

-- The home page rewrites mit_meta and the done flags on every save, sometimes
-- from a tab loaded before ClickUp changed them. This keeps the link with its
-- MIT when it moves slots, and stops a stale tab undoing a ClickUp completion.
create or replace function public.daily_logs_clickup_sync()
returns trigger language plpgsql set search_path = '' as $$
declare
  -- Written only by the sync functions; a client's copy is ignored.
  server_keys constant text[] := array['clickup_task_id','clickup_url','clickup_adopted','clickup_sync',
    'clickup_error','clickup_attempts','clickup_locked_at','clickup_pending_at',
    'clickup_status_dirty','clickup_done_at'];
  meta jsonb := coalesce(new.mit_meta, '{}'::jsonb);
  old_meta jsonb := '{}'::jsonb;
  new_row jsonb := to_jsonb(new);
  old_row jsonb := '{}'::jsonb;
  used int[] := '{}';
  n int; k int; found_slot int;
  label text; old_label text;
  done boolean; was_done boolean; changed boolean;
  m jsonb; o jsonb; r jsonb;
begin
  if coalesce(current_setting('mc.clickup_worker', true), '') = 'on' then return new; end if;
  if tg_op = 'UPDATE' then
    old_meta := coalesce(old.mit_meta, '{}'::jsonb);
    old_row := to_jsonb(old);
  end if;

  for n in 1..3 loop
    label := nullif(btrim(coalesce(new_row ->> ('mit_' || n), '')), '');
    if label is null then
      if new.mit_meta is not null then meta := meta - n::text; end if;
      continue;
    end if;
    label := new_row ->> ('mit_' || n);
    done := coalesce((new_row ->> ('mit_' || n || '_done'))::boolean, false);
    m := coalesce(new.mit_meta -> n::text, '{}'::jsonb);

    -- The same MIT before this write: by its key, else by its title.
    found_slot := null;
    for k in 1..3 loop
      if not (k = any(used)) and old_row ->> ('mit_' || k) is not null
         and old_meta -> k::text ->> 'clickup_key' = m ->> 'clickup_key' then
        found_slot := k; exit;
      end if;
    end loop;
    if found_slot is null then
      for k in 1..3 loop
        if not (k = any(used)) and old_row ->> ('mit_' || k) = label then found_slot := k; exit; end if;
      end loop;
    end if;

    if found_slot is null then
      o := '{}'::jsonb; old_label := null; was_done := false;
    else
      used := used || found_slot;
      o := coalesce(old_meta -> found_slot::text, '{}'::jsonb);
      old_label := old_row ->> ('mit_' || found_slot);
      was_done := coalesce((old_row ->> ('mit_' || found_slot || '_done'))::boolean, false);
    end if;

    -- Stale tab: it has not seen the ClickUp completion, so it cannot undo it.
    if o ? 'clickup_done_at' and (m ->> 'clickup_done_at') is distinct from (o ->> 'clickup_done_at')
       and was_done and not done then
      done := true;
      m := m || '{"status":"Done"}'::jsonb;
    end if;

    r := (m - server_keys) || coalesce(
      (select jsonb_object_agg(key, value) from jsonb_each(o) where key = any(server_keys)), '{}'::jsonb);
    -- An upsert runs this as an INSERT first, then as an UPDATE with the result,
    -- so what the client has seen must survive the first pass.
    if tg_op = 'INSERT' and m ? 'clickup_done_at' then
      r := r || jsonb_build_object('clickup_done_at', m -> 'clickup_done_at');
    end if;
    -- A link brought along by the client (a Hitlist task promoted to MIT).
    if not (r ? 'clickup_task_id') and nullif(m ->> 'clickup_task_id', '') is not null then
      r := r || jsonb_strip_nulls(jsonb_build_object('clickup_task_id', m -> 'clickup_task_id',
        'clickup_url', m -> 'clickup_url', 'clickup_adopted', m -> 'clickup_adopted'));
    end if;
    r := r || jsonb_build_object('clickup_key',
      coalesce(o ->> 'clickup_key', m ->> 'clickup_key', gen_random_uuid()::text));
    if not (r ? 'work_item_id') and o ? 'work_item_id' then
      r := r || jsonb_build_object('work_item_id', o -> 'work_item_id');
    end if;
    if was_done and not done then r := r - 'clickup_done_at'; end if;

    changed := found_slot is null
      or public.clickup_mit_signature(label, done, m) <> public.clickup_mit_signature(old_label, was_done, o);
    if changed and coalesce(r ->> 'clickup_sync', '') <> 'deleted' then
      if lower(coalesce(m ->> 'status', '')) = 'dropped' then
        r := r || '{"clickup_sync":"skipped"}'::jsonb;
      else
        r := (r - 'clickup_error') || jsonb_build_object('clickup_sync', 'pending',
          'clickup_attempts', 0, 'clickup_pending_at', now());
      end if;
      if done is distinct from was_done then r := r || '{"clickup_status_dirty":true}'::jsonb; end if;
    end if;

    meta := meta || jsonb_build_object(n::text, r);
    if n = 1 then new.mit_1_done := done; elsif n = 2 then new.mit_2_done := done; else new.mit_3_done := done; end if;
  end loop;

  if new.mit_meta is not null or meta <> '{}'::jsonb then new.mit_meta := meta; end if;
  return new;
end $$;

drop trigger if exists daily_logs_clickup_sync on public.daily_logs;
create trigger daily_logs_clickup_sync before insert or update on public.daily_logs
  for each row execute function public.daily_logs_clickup_sync();

-- ---------------------------------------------------------------------------
-- Functions for the Edge Functions (service role only)
-- ---------------------------------------------------------------------------
create or replace function public.clickup_claim_work_items(p_limit int, p_ids uuid[] default null)
returns setof public.work_items language sql security definer set search_path = '' as $$
  update public.work_items set sync_locked_at = now()
  where id in (
    select id from public.work_items
    where sync_status in ('pending','error') and coalesce(sync_attempts, 0) < 5
      and coalesce(type, 'task') = 'task' and coalesce(status, 'open') <> 'dropped'
      and (sync_locked_at is null or sync_locked_at < now() - interval '2 minutes')
      and (p_ids is null or id = any(p_ids))
    order by created_at limit p_limit
    for update skip locked)
  returning *;
$$;

-- p_claimed is the row as it was when claimed. An edit made while the push was
-- running leaves the row pending, so it is pushed again.
create or replace function public.clickup_finish_work_item(
  p_id uuid, p_claimed jsonb, p_task_id text, p_url text, p_error text)
returns void language plpgsql security definer set search_path = '' as $$
declare w public.work_items%rowtype; same boolean;
begin
  select * into w from public.work_items where id = p_id for update;
  if not found then return; end if;
  perform set_config('mc.clickup_worker', 'on', true);
  same := w.title is not distinct from (p_claimed ->> 'title')
    and w.notes is not distinct from (p_claimed ->> 'notes')
    and w.due_date is not distinct from (p_claimed ->> 'due_date')::date
    and w.due_time is not distinct from (p_claimed ->> 'due_time')::time
    and w.priority is not distinct from (p_claimed ->> 'priority')
    and w.status is not distinct from (p_claimed ->> 'status');
  update public.work_items set
    clickup_task_id = coalesce(p_task_id, clickup_task_id),
    clickup_url = coalesce(p_url, clickup_url),
    sync_locked_at = null,
    sync_status = case when not same then sync_status when p_error is null then 'synced' else 'error' end,
    sync_error = case when same then p_error else sync_error end,
    sync_attempts = case when not same then sync_attempts when p_error is null then 0
                         else coalesce(sync_attempts, 0) + 1 end,
    sync_status_dirty = case when same and p_error is null then false else sync_status_dirty end,
    synced_at = case when p_error is null then now() else synced_at end
  where id = p_id;
  perform set_config('mc.clickup_worker', '', true);
end $$;

-- Which slot (1-3) of a day holds the MIT with this key.
create or replace function public.clickup_mit_slot(p_row public.daily_logs, p_key text)
returns int language sql stable set search_path = '' as $$
  select n from generate_series(1, 3) n
  where p_row.mit_meta -> n::text ->> 'clickup_key' = p_key
    and to_jsonb(p_row) ->> ('mit_' || n) is not null
  limit 1;
$$;

create or replace function public.clickup_claim_mit(p_log_date date, p_key text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare d public.daily_logs%rowtype; n int; m jsonb;
begin
  select * into d from public.daily_logs where log_date = p_log_date for update;
  if not found then return jsonb_build_object('state', 'skip'); end if;
  n := public.clickup_mit_slot(d, p_key);
  if n is null then return jsonb_build_object('state', 'skip'); end if;
  m := d.mit_meta -> n::text;
  if coalesce(m ->> 'clickup_sync', '') not in ('pending','error')
     or coalesce((m ->> 'clickup_attempts')::int, 0) >= 5 then
    return jsonb_build_object('state', 'skip', 'meta', m);
  end if;
  if (m ->> 'clickup_locked_at')::timestamptz > now() - interval '2 minutes' then
    return jsonb_build_object('state', 'busy', 'meta', m);
  end if;
  m := m || jsonb_build_object('clickup_locked_at', now());
  perform set_config('mc.clickup_worker', 'on', true);
  update public.daily_logs set mit_meta = jsonb_set(mit_meta, array[n::text], m) where id = d.id;
  perform set_config('mc.clickup_worker', '', true);
  return jsonb_build_object('state', 'claimed', 'title', to_jsonb(d) ->> ('mit_' || n),
    'done', coalesce((to_jsonb(d) ->> ('mit_' || n || '_done'))::boolean, false), 'meta', m);
end $$;

create or replace function public.clickup_finish_mit(
  p_log_date date, p_key text, p_claimed jsonb, p_task_id text, p_url text, p_error text)
returns void language plpgsql security definer set search_path = '' as $$
declare d public.daily_logs%rowtype; n int; m jsonb; same boolean;
begin
  select * into d from public.daily_logs where log_date = p_log_date for update;
  if not found then return; end if;
  n := public.clickup_mit_slot(d, p_key);
  if n is null then return; end if;
  m := (d.mit_meta -> n::text) - 'clickup_locked_at';
  same := public.clickup_mit_signature(to_jsonb(d) ->> ('mit_' || n),
      (to_jsonb(d) ->> ('mit_' || n || '_done'))::boolean, m)
    = public.clickup_mit_signature(p_claimed ->> 'title', (p_claimed ->> 'done')::boolean, p_claimed -> 'meta');
  if p_task_id is not null then
    m := m || jsonb_strip_nulls(jsonb_build_object('clickup_task_id', p_task_id, 'clickup_url', p_url));
  end if;
  if same and p_error is null then
    m := (m - array['clickup_error','clickup_status_dirty'])
      || '{"clickup_sync":"synced","clickup_attempts":0}'::jsonb;
  elsif same then
    m := m || jsonb_build_object('clickup_sync', 'error', 'clickup_error', p_error,
      'clickup_attempts', coalesce((m ->> 'clickup_attempts')::int, 0) + 1);
  end if;
  perform set_config('mc.clickup_worker', 'on', true);
  update public.daily_logs set mit_meta = jsonb_set(mit_meta, array[n::text], m) where id = d.id;
  perform set_config('mc.clickup_worker', '', true);
end $$;

-- MITs waiting for the scheduled push (recent days only). The 30 s delay leaves
-- the browser's own immediate push to go first.
create or replace function public.clickup_pending_mits()
returns table (log_date date, key text)
language sql stable security definer set search_path = '' as $$
  select d.log_date, d.mit_meta -> n::text ->> 'clickup_key'
  from public.daily_logs d, generate_series(1, 3) n
  where d.log_date >= (now() at time zone 'Asia/Manila')::date - 7
    and to_jsonb(d) ->> ('mit_' || n) is not null
    and d.mit_meta -> n::text ->> 'clickup_sync' in ('pending','error')
    and coalesce((d.mit_meta -> n::text ->> 'clickup_attempts')::int, 0) < 5
    and coalesce((d.mit_meta -> n::text ->> 'clickup_pending_at')::timestamptz, 'epoch')
        < now() - interval '30 seconds'
  order by 1;
$$;

-- Completion, from the webhook, the pull or a push. Idempotent: anything
-- already done, dropped, or reopened here and not yet pushed is left alone.
create or replace function public.clickup_complete_task(p_task_id text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_tasks int; v_mits int := 0; d public.daily_logs%rowtype; n int; m jsonb; meta jsonb; flags boolean[];
begin
  if coalesce(p_task_id, '') = '' then return jsonb_build_object('tasks', 0, 'mits', 0); end if;
  perform set_config('mc.clickup_worker', 'on', true);
  update public.work_items set status = 'done', synced_at = now()
    where clickup_task_id = p_task_id and coalesce(status, 'open') not in ('done','dropped')
      and not sync_status_dirty;
  get diagnostics v_tasks = row_count;

  for d in select * from public.daily_logs
           where exists (select 1 from generate_series(1, 3) i
                         where mit_meta -> i::text ->> 'clickup_task_id' = p_task_id)
           for update loop
    meta := d.mit_meta;
    flags := array[d.mit_1_done, d.mit_2_done, d.mit_3_done];
    for n in 1..3 loop
      m := meta -> n::text;
      if m ->> 'clickup_task_id' = p_task_id and to_jsonb(d) ->> ('mit_' || n) is not null
         and not coalesce(flags[n], false) and not coalesce((m ->> 'clickup_status_dirty')::boolean, false) then
        flags[n] := true;
        meta := jsonb_set(meta, array[n::text], m || jsonb_build_object('status', 'Done', 'clickup_done_at', now()));
        v_mits := v_mits + 1;
      end if;
    end loop;
    update public.daily_logs set mit_meta = meta, mit_1_done = flags[1], mit_2_done = flags[2], mit_3_done = flags[3]
      where id = d.id;
  end loop;
  perform set_config('mc.clickup_worker', '', true);
  return jsonb_build_object('tasks', v_tasks, 'mits', v_mits);
end $$;

-- Deleted in ClickUp: open tasks are marked dropped, completed ones stay
-- completed. Either way they stop syncing. Nothing is removed.
create or replace function public.clickup_drop_task(p_task_id text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_tasks int; v_mits int := 0; d public.daily_logs%rowtype; n int; m jsonb; meta jsonb;
begin
  if coalesce(p_task_id, '') = '' then return jsonb_build_object('tasks', 0, 'mits', 0); end if;
  perform set_config('mc.clickup_worker', 'on', true);
  update public.work_items set
      status = case when status = 'done' then status else 'dropped' end,
      sync_status = 'local_only', sync_error = 'deleted_in_clickup', sync_locked_at = null, synced_at = now()
    where clickup_task_id = p_task_id and sync_error is distinct from 'deleted_in_clickup';
  get diagnostics v_tasks = row_count;

  for d in select * from public.daily_logs
           where exists (select 1 from generate_series(1, 3) i
                         where mit_meta -> i::text ->> 'clickup_task_id' = p_task_id)
           for update loop
    meta := d.mit_meta;
    for n in 1..3 loop
      m := meta -> n::text;
      if m ->> 'clickup_task_id' = p_task_id and coalesce(m ->> 'clickup_sync', '') <> 'deleted' then
        m := (m - 'clickup_locked_at') || '{"clickup_sync":"deleted"}'::jsonb;
        if not coalesce((to_jsonb(d) ->> ('mit_' || n || '_done'))::boolean, false) then
          m := m || '{"status":"Dropped"}'::jsonb;
        end if;
        meta := jsonb_set(meta, array[n::text], m);
        v_mits := v_mits + 1;
      end if;
    end loop;
    update public.daily_logs set mit_meta = meta where id = d.id;
  end loop;
  perform set_config('mc.clickup_worker', '', true);
  return jsonb_build_object('tasks', v_tasks, 'mits', v_mits);
end $$;

-- Linked tasks still open here: what the pull checks against ClickUp.
create or replace function public.clickup_open_task_ids()
returns setof text language sql stable security definer set search_path = '' as $$
  select clickup_task_id from public.work_items
    where clickup_task_id is not null and coalesce(status, 'open') in ('open','in_progress')
      and sync_error is distinct from 'deleted_in_clickup'
  union
  select d.mit_meta -> n::text ->> 'clickup_task_id'
    from public.daily_logs d, generate_series(1, 3) n
    where d.log_date >= (now() at time zone 'Asia/Manila')::date - 30
      and to_jsonb(d) ->> ('mit_' || n) is not null
      and not coalesce((to_jsonb(d) ->> ('mit_' || n || '_done'))::boolean, false)
      and d.mit_meta -> n::text ->> 'clickup_task_id' is not null
      and coalesce(d.mit_meta -> n::text ->> 'clickup_sync', '') <> 'deleted';
$$;

-- The webhook signing secret, kept in Vault.
create or replace function public.clickup_webhook_secret()
returns text language sql stable security definer set search_path = '' as $$
  select decrypted_secret from vault.decrypted_secrets where name = 'CLICKUP_WEBHOOK_SECRET';
$$;

create or replace function public.clickup_store_webhook_secret(p_secret text)
returns void language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  select id into v_id from vault.decrypted_secrets where name = 'CLICKUP_WEBHOOK_SECRET';
  if v_id is null then
    perform vault.create_secret(p_secret, 'CLICKUP_WEBHOOK_SECRET');
  else
    perform vault.update_secret(v_id, p_secret);
  end if;
end $$;

do $$
declare f text;
begin
  foreach f in array array[
    'clickup_claim_work_items(int, uuid[])', 'clickup_finish_work_item(uuid, jsonb, text, text, text)',
    'clickup_claim_mit(date, text)', 'clickup_finish_mit(date, text, jsonb, text, text, text)',
    'clickup_pending_mits()', 'clickup_complete_task(text)', 'clickup_drop_task(text)',
    'clickup_open_task_ids()', 'clickup_webhook_secret()', 'clickup_store_webhook_secret(text)'
  ] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', f);
    execute format('grant execute on function public.%s to service_role', f);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Schedule: push then pull every 5 minutes
-- ---------------------------------------------------------------------------
select cron.schedule('clickup-sync', '*/5 * * * *', $$
  select net.http_post(
    url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url')
           || '/functions/v1/clickup-sync',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret',
      (select decrypted_secret from vault.decrypted_secrets where name = 'CRON_SECRET')),
    body := '{"action":"cron"}'::jsonb,
    timeout_milliseconds := 120000)
  where exists (select 1 from vault.decrypted_secrets where name = 'CRON_SECRET')
    and exists (select 1 from public.app_settings where clickup_sync_enabled);
$$);
-- Rollback: select cron.unschedule('clickup-sync');
