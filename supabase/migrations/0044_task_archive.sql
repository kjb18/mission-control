-- Hitlist quick actions: Done and Archive.
-- Archived is set aside, not completed: it leaves every open list, never syncs
-- as a status, and ClickUp cannot complete or drop it. Nothing is removed.
-- work_items.status has no check constraint, so there is none to widen.
alter table public.work_items add column if not exists archived_at timestamptz;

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

  if new.status = 'archived' then
    new.archived_at := coalesce(new.archived_at, now());
  else
    new.archived_at := null;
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

  -- Only tasks sync, and dropped or archived ones do not.
  if coalesce(new.type, 'task') <> 'task' or new.status in ('dropped','archived') then
    new.sync_status := 'local_only';
  end if;
  return new;
end $$;

create or replace function public.clickup_claim_work_items(p_limit int, p_ids uuid[] default null)
returns setof public.work_items language sql security definer set search_path = '' as $$
  update public.work_items set sync_locked_at = now()
  where id in (
    select id from public.work_items
    where sync_status in ('pending','error') and coalesce(sync_attempts, 0) < 5
      and coalesce(type, 'task') = 'task' and coalesce(status, 'open') not in ('dropped','archived')
      and (sync_locked_at is null or sync_locked_at < now() - interval '2 minutes')
      and (p_ids is null or id = any(p_ids))
    order by created_at limit p_limit
    for update skip locked)
  returning *;
$$;

create or replace function public.clickup_complete_task(p_task_id text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_tasks int; v_mits int := 0; d public.daily_logs%rowtype; n int; m jsonb; meta jsonb; flags boolean[];
begin
  if coalesce(p_task_id, '') = '' then return jsonb_build_object('tasks', 0, 'mits', 0); end if;
  perform set_config('mc.clickup_worker', 'on', true);
  update public.work_items set status = 'done', synced_at = now()
    where clickup_task_id = p_task_id and coalesce(status, 'open') not in ('done','dropped','archived')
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

create or replace function public.clickup_drop_task(p_task_id text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_tasks int; v_mits int := 0; d public.daily_logs%rowtype; n int; m jsonb; meta jsonb;
begin
  if coalesce(p_task_id, '') = '' then return jsonb_build_object('tasks', 0, 'mits', 0); end if;
  perform set_config('mc.clickup_worker', 'on', true);
  update public.work_items set
      status = case when status in ('done','archived') then status else 'dropped' end,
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

-- Sets a task's status without queueing a push: the app has already made the
-- matching change in ClickUp (or the task is not there). Used by Done, Archive,
-- Undo and Restore. Runs as the caller, so only the owner can reach any row.
create or replace function public.set_work_item_state(p_id uuid, p_status text)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  if p_status is null or p_status not in ('open','in_progress','done','dropped','archived') then
    raise exception 'Unknown task status';
  end if;
  perform set_config('mc.clickup_worker', 'on', true);
  update public.work_items set status = p_status, sync_status_dirty = false where id = p_id;
  if not found then raise exception 'Task not found'; end if;
  perform set_config('mc.clickup_worker', '', true);
end $$;

revoke all on function public.set_work_item_state(uuid, text) from public, anon;
grant execute on function public.set_work_item_state(uuid, text) to authenticated, service_role;
