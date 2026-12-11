// Supabase Edge Function: clickup-sync
//
// Sends Mission Control tasks (work_items and MITs) to ClickUp and brings
// completions back. Deployed without platform JWT verification because the
// scheduled job has no session; every request is checked here instead:
//   - an owner sign-in (any action), or
//   - the x-cron-secret header (push, pull, cron only).
//
// Actions: push { ids?, mit?: { log_date, keys } } | pull | cron |
//          register_webhook | backfill_preview | backfill_run { ids } |
//          update_task { task_id, done: true | status | archived }  (owner only)
//
// Secrets: CLICKUP_API_KEY, CRON_SECRET, and optionally APP_URL.

import { createClient } from "npm:@supabase/supabase-js@2.45.4";
import { requireOwner, unauthorized, corsHeaders, errorMessage } from "../_shared/auth.ts";
import {
  applyTaskUpdate, clickupClient, constantTimeEqual, createBody, parseTaskUpdate, updateBody, failureText, isDeletedTask, isDoneStatus, planBackfill,
  DEFAULT_APP_URL, DEFAULT_DONE_STATUS, DEFAULT_LIST_ID, MAX_PULL_TASKS, WORKSPACE_ID, type Task,
} from "../_shared/clickupCore.ts";

const SCHEDULED = ["push", "pull", "cron"];
const PUSH_BATCH = 25;
const TIME_BUDGET_MS = 100_000;
const MAX_SINGLE_CHECKS = 20;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, "Content-Type": "application/json" } });

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
// One client per instance, so the request spacing holds across invocations.
let client: ReturnType<typeof clickupClient> | null = null;
function clickup() {
  const apiKey = Deno.env.get("CLICKUP_API_KEY");
  if (!apiKey) throw new Error("CLICKUP_API_KEY is not set.");
  return (client ??= clickupClient({ apiKey, fetchImpl: fetch }));
}
const appUrl = () => Deno.env.get("APP_URL") || DEFAULT_APP_URL;

// deno-lint-ignore no-explicit-any
type Row = any;
type Settings = { enabled: boolean; listId: string; doneStatus: string };

async function check<T>(result: PromiseLike<{ data: T; error: { message: string } | null }>): Promise<T> {
  const { data, error } = await result;
  if (error) throw new Error(error.message);
  return data;
}

async function loadSettings(): Promise<Settings> {
  const s: Row = await check(db.from("app_settings")
    .select("clickup_sync_enabled, clickup_target_list_id, clickup_done_status").eq("id", true).maybeSingle());
  return {
    enabled: s?.clickup_sync_enabled !== false,
    listId: s?.clickup_target_list_id || DEFAULT_LIST_ID,
    doneStatus: s?.clickup_done_status || DEFAULT_DONE_STATUS,
  };
}

let assignee: number | null = null;
async function tokenOwner() {
  if (assignee) return assignee;
  const res = await clickup()("GET", "/user");
  if (!res.ok) throw new Error(failureText(res.status, res.data));
  return (assignee = res.data?.user?.id ?? null);
}

async function listTasks(listId: string, includeClosed: boolean): Promise<Row[]> {
  const tasks: Row[] = [];
  for (let page = 0; tasks.length < MAX_PULL_TASKS; page++) {
    const res = await clickup()("GET",
      `/list/${encodeURIComponent(listId)}/task?include_closed=${includeClosed}&subtasks=true&order_by=updated&page=${page}`);
    if (!res.ok) throw new Error(failureText(res.status, res.data));
    const batch = res.data?.tasks ?? [];
    tasks.push(...batch);
    if (res.data?.last_page === true || batch.length === 0) break;
  }
  return tasks.slice(0, MAX_PULL_TASKS);
}

type Pushed = { taskId?: string; url?: string; error?: string; deleted?: boolean };

/** Creates or updates one ClickUp task. Failures come back, never throw. */
async function send(task: Task, link: { taskId?: string | null; adopted?: boolean; sendStatus?: boolean }, s: Settings): Promise<Pushed> {
  try {
    const opts = { assignee: await tokenOwner(), doneStatus: s.doneStatus, appUrl: appUrl() };
    if (link.taskId) {
      const path = `/task/${encodeURIComponent(link.taskId)}`;
      let existingDescription: string | null = null;
      if (link.adopted) {
        const current = await clickup()("GET", path);
        if (isDeletedTask(current.status, current.data)) return { taskId: link.taskId, deleted: true };
        if (!current.ok) return { error: failureText(current.status, current.data) };
        existingDescription = current.data?.description ?? current.data?.text_content ?? "";
      }
      const res = await clickup()("PUT", path, updateBody(task, {
        ...opts, adopted: Boolean(link.adopted), sendStatus: Boolean(link.sendStatus), existingDescription,
      }));
      if (isDeletedTask(res.status, res.data)) return { taskId: link.taskId, deleted: true };
      if (!res.ok) return { error: failureText(res.status, res.data) };
      return { taskId: link.taskId, url: res.data?.url };
    }
    const path = `/list/${encodeURIComponent(s.listId)}/task`;
    const body = createBody(task, opts);
    let res = await clickup()("POST", path, body);
    // The tag is a nicety: create without it if ClickUp refuses.
    if (!res.ok && res.status >= 400 && res.status < 500 && res.status !== 429) {
      const { tags: _tags, ...untagged } = body;
      res = await clickup()("POST", path, untagged);
    }
    if (!res.ok || !res.data?.id) return { error: failureText(res.status, res.data) };
    return { taskId: res.data.id, url: res.data.url };
  } catch (e) {
    return { error: errorMessage(e).slice(0, 200) };
  }
}

async function names() {
  const [areas, projects, missions] = await Promise.all(
    ["areas", "projects", "missions"].map((t) => check(db.from(t).select("id, name"))),
  );
  const byId = (rows: Row) => new Map<string, string>((rows ?? []).map((r: Row) => [r.id, r.name]));
  return { area: byId(areas), project: byId(projects), mission: byId(missions) };
}

async function pushWorkItems(s: Settings, ids: string[] | null, deadline: number) {
  const rows: Row[] = await check(db.rpc("clickup_claim_work_items", { p_limit: PUSH_BATCH, p_ids: ids })) ?? [];
  const out: Row[] = [];
  if (!rows.length) return out;
  const n = await names();
  for (const row of rows) {
    if (Date.now() > deadline) break; // The claim expires; the next run takes it.
    const result = await send({
      title: row.title, notes: row.notes, due_date: row.due_date, due_time: row.due_time,
      priority: row.priority, status: row.status,
      area: n.area.get(row.area_id), project: n.project.get(row.project_id), mission: n.mission.get(row.mission_id),
    }, { taskId: row.clickup_task_id, adopted: row.clickup_adopted, sendStatus: row.sync_status_dirty }, s);
    if (result.deleted) {
      await check(db.rpc("clickup_drop_task", { p_task_id: result.taskId }));
    } else {
      await check(db.rpc("clickup_finish_work_item", {
        p_id: row.id, p_claimed: row, p_task_id: result.taskId ?? null, p_url: result.url ?? null,
        p_error: result.error ?? null,
      }));
      // Also crosses out a MIT holding the same task.
      if (!result.error && row.status === "done") await check(db.rpc("clickup_complete_task", { p_task_id: result.taskId }));
    }
    out.push({ id: row.id, clickup_task_id: result.taskId ?? null, clickup_url: result.url ?? null, error: result.error ?? null });
  }
  return out;
}

async function pushMit(s: Settings, logDate: string, key: string) {
  const claim: Row = await check(db.rpc("clickup_claim_mit", { p_log_date: logDate, p_key: key }));
  const meta = claim?.meta ?? {};
  const answer = (extra: Row = {}) => ({
    key, clickup_task_id: meta.clickup_task_id ?? null, clickup_url: meta.clickup_url ?? null, ...extra,
  });
  if (claim?.state !== "claimed") return answer({ busy: claim?.state === "busy" });

  // A Hitlist task promoted to MIT shares its ClickUp task.
  const item: Row = meta.work_item_id
    ? await check(db.from("work_items")
      .select("id, clickup_task_id, clickup_url, clickup_adopted, sync_locked_at").eq("id", meta.work_item_id).maybeSingle())
    : null;
  const taskId = meta.clickup_task_id ?? item?.clickup_task_id ?? null;
  const finish = (claimed: Row, result: Pushed) => check(db.rpc("clickup_finish_mit", {
    p_log_date: logDate, p_key: key, p_claimed: claimed, p_task_id: result.taskId ?? null,
    p_url: result.url ?? null, p_error: result.error ?? null,
  }));
  // Its row is being pushed right now: leave the MIT pending and use that task next time.
  if (!taskId && item?.sync_locked_at && Date.now() - Date.parse(item.sync_locked_at) < 120_000) {
    await finish(null, {});
    return answer({ busy: true });
  }

  const time = meta.due_time || meta.time || null;
  const status = claim.done ? "done" : String(meta.status ?? "").toLowerCase() === "done" ? "open" : meta.status;
  const result = await send({
    title: claim.title, notes: meta.notes, due_date: meta.due_date || (time ? logDate : null), due_time: time,
    priority: meta.priority, status, area: meta.area, project: meta.project, mission: meta.mission,
  }, {
    taskId,
    adopted: meta.clickup_adopted ?? item?.clickup_adopted,
    sendStatus: meta.clickup_status_dirty === true || String(status).toLowerCase() === "in progress",
  }, s);

  if (result.deleted) {
    await check(db.rpc("clickup_drop_task", { p_task_id: result.taskId }));
    return answer();
  }
  await finish({ title: claim.title, done: claim.done, meta }, result);
  if (!result.error) {
    if (item && !item.clickup_task_id) {
      await db.from("work_items").update({ clickup_task_id: result.taskId, clickup_url: result.url })
        .eq("id", item.id).is("clickup_task_id", null);
    }
    if (claim.done) {
      await check(db.rpc("clickup_complete_task", { p_task_id: result.taskId }));
    } else if (meta.clickup_status_dirty === true) {
      // Reopened MIT: the same task in the Hitlist reopens with it.
      await db.from("work_items").update({ status: "open" }).eq("clickup_task_id", result.taskId).eq("status", "done");
    }
  }
  return answer({
    clickup_task_id: result.taskId ?? taskId, clickup_url: result.url ?? meta.clickup_url ?? null, error: result.error ?? null,
  });
}

// deno-lint-ignore no-explicit-any
async function push(s: Settings, body: any = {}) {
  const deadline = Date.now() + TIME_BUDGET_MS;
  const mits: Row[] = [];
  let tasks: Row[] = [];
  if (body.mit?.log_date && Array.isArray(body.mit.keys)) {
    for (const key of body.mit.keys.slice(0, 3)) mits.push(await pushMit(s, body.mit.log_date, String(key)));
  } else if (Array.isArray(body.ids)) {
    tasks = await pushWorkItems(s, body.ids.slice(0, PUSH_BATCH), deadline);
  } else {
    // MITs first: a promoted task passes its id to its row before the row is pushed.
    const pending: Row[] = await check(db.rpc("clickup_pending_mits")) ?? [];
    for (const m of pending) {
      if (Date.now() > deadline) break;
      mits.push(await pushMit(s, m.log_date, m.key));
    }
    tasks = await pushWorkItems(s, null, deadline);
  }
  return { tasks, mits };
}

async function pull(s: Settings) {
  const open = new Set<string>(await check(db.rpc("clickup_open_task_ids")) ?? []);
  const listed = await listTasks(s.listId, true);
  let completed = 0;
  let dropped = 0;
  const complete = async (id: string) => {
    await check(db.rpc("clickup_complete_task", { p_task_id: id }));
    completed += 1;
  };
  for (const t of listed) {
    if (open.delete(t.id) && isDoneStatus(t.status?.status, s.doneStatus)) await complete(t.id);
  }
  // Linked tasks outside the target list (or past the first 500) are read singly.
  const others = [...open].sort(() => Math.random() - 0.5).slice(0, MAX_SINGLE_CHECKS);
  for (const id of others) {
    const res = await clickup()("GET", `/task/${encodeURIComponent(id)}`);
    if (isDeletedTask(res.status, res.data)) {
      await check(db.rpc("clickup_drop_task", { p_task_id: id }));
      dropped += 1;
    } else if (!res.ok) {
      await db.from("work_items").update({ sync_error: failureText(res.status, res.data) }).eq("clickup_task_id", id);
    } else if (isDoneStatus(res.data?.status?.status, s.doneStatus) || res.data?.status?.type === "closed") {
      await complete(id);
    }
  }
  await check(db.from("app_settings").update({ clickup_last_sync: new Date().toISOString() }).eq("id", true));
  return { checked: listed.length + others.length, completed, dropped };
}

/** Registers (or re-reads) the webhook. The signing secret goes straight to Vault. */
async function registerWebhook(s: Settings) {
  const endpoint = `${Deno.env.get("SUPABASE_URL")!.replace(/\/+$/, "")}/functions/v1/clickup-webhook`;
  const store = async (id: string, secret: string) => {
    await check(db.rpc("clickup_store_webhook_secret", { p_secret: secret }));
    await check(db.from("app_settings").update({ clickup_webhook_id: id }).eq("id", true));
    return { registered: true };
  };
  const existing = await clickup()("GET", `/team/${WORKSPACE_ID}/webhook`);
  if (!existing.ok) throw new Error(failureText(existing.status, existing.data));
  for (const hook of (existing.data?.webhooks ?? []).filter((h: Row) => h.endpoint === endpoint)) {
    if (String(hook.list_id) === s.listId && hook.secret && hook.health?.status !== "failing" && hook.health?.status !== "suspended") {
      return await store(hook.id, hook.secret);
    }
    await clickup()("DELETE", `/webhook/${encodeURIComponent(hook.id)}`);
  }
  const created = await clickup()("POST", `/team/${WORKSPACE_ID}/webhook`, {
    endpoint, events: ["taskStatusUpdated", "taskDeleted"], list_id: Number(s.listId),
  });
  const secret = created.data?.webhook?.secret;
  if (!created.ok || !secret) throw new Error(failureText(created.status, created.data));
  return await store(created.data.id, secret);
}

async function backfillPlan(s: Settings) {
  const rows: Row[] = await check(db.from("work_items").select("id, title")
    .is("clickup_task_id", null).in("status", ["open", "in_progress"]).eq("type", "task")
    .in("sync_status", ["local_only", "error"]).order("created_at").limit(500)) ?? [];
  const linked: Row[] = await check(db.from("work_items").select("clickup_task_id").not("clickup_task_id", "is", null)) ?? [];
  const ids = new Set<string>(linked.map((r) => r.clickup_task_id));
  for (const id of await check(db.rpc("clickup_open_task_ids")) ?? []) ids.add(id as string);
  return planBackfill(rows, await listTasks(s.listId, false), ids);
}

async function backfillRun(s: Settings, confirmed: string[]) {
  // Only what was previewed, matched again against the current list.
  const wanted = new Set(confirmed);
  const plan = (await backfillPlan(s)).filter((p) => wanted.has(p.id));
  const now = new Date().toISOString();
  let linked = 0;
  let queued = 0;
  for (const p of plan) {
    if (p.action === "link") {
      await check(db.from("work_items").update({
        clickup_task_id: p.task_id, clickup_url: p.url ?? null, clickup_adopted: true,
        sync_status: "synced", sync_error: null, synced_at: now,
      }).eq("id", p.id));
      linked += 1;
    } else if (p.action === "create") {
      await check(db.from("work_items").update({ sync_status: "pending", sync_attempts: 0, sync_error: null }).eq("id", p.id));
      queued += 1;
    }
  }
  // The first batch now; the scheduled job takes the rest.
  if (queued) await pushWorkItems(s, plan.filter((p) => p.action === "create").map((p) => p.id).slice(0, PUSH_BATCH), Date.now() + TIME_BUDGET_MS);
  return { linked, queued, skipped: plan.length - linked - queued };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });

  const cronSecret = Deno.env.get("CRON_SECRET");
  const header = req.headers.get("x-cron-secret");
  const scheduled = Boolean(cronSecret && header && constantTimeEqual(header, cronSecret));
  if (!scheduled && !(await requireOwner(req))) return unauthorized();

  try {
    const body = await req.json().catch(() => ({}));
    const action = String(body.action ?? "");
    if (scheduled && !SCHEDULED.includes(action)) return unauthorized();
    const s = await loadSettings();

    if (SCHEDULED.includes(action) && !s.enabled) return json({ ok: true, skipped: "disabled" });
    if (action === "push") return json({ ok: true, ...(await push(s, body)) });
    if (action === "pull") return json({ ok: true, ...(await pull(s)) });
    if (action === "cron") {
      // A failed push must not stop completions coming back.
      const pushed = await push(s).catch((e) => ({ error: errorMessage(e) }));
      const pulled = await pull(s);
      return json({ ok: true, pushed, pulled });
    }
    if (action === "update_task") {
      const input = parseTaskUpdate(body);
      return json({ ok: true, ...(await applyTaskUpdate(clickup(), input, s.doneStatus)) });
    }
    if (action === "register_webhook") return json({ ok: true, ...(await registerWebhook(s)) });
    if (action === "backfill_preview") return json({ ok: true, plan: await backfillPlan(s) });
    if (action === "backfill_run") return json({ ok: true, ...(await backfillRun(s, Array.isArray(body.ids) ? body.ids : [])) });
    return json({ error: "Unknown action" }, 400);
  } catch (error) {
    console.error("clickup-sync:", errorMessage(error));
    return json({ error: errorMessage(error) }, 500);
  }
});
