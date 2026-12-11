// ClickUp task sync: everything that does not need Supabase. No imports, so
// `node --test` can load it too.

export const CLICKUP_BASE = "https://api.clickup.com/api/v2";
export const WORKSPACE_ID = "90161542297";
export const DEFAULT_LIST_ID = "901614973021";
export const DEFAULT_DONE_STATUS = "complete";
export const DEFAULT_APP_URL = "https://mission-control-37t.pages.dev";
export const TAG = "mission-control";
export const MAX_PULL_TASKS = 500;
// Marks a description this app wrote.
const FOOTER = "Mission Control · ";

const PRIORITY: Record<string, number> = { Hot: 2, High: 2, Medium: 3, Low: 4 };
export const priorityFor = (p?: string | null) => PRIORITY[p ?? ""] ?? 3;

/** The ClickUp status for a Mission Control status; null for one that does not sync. */
export function statusFor(status: string | null | undefined, doneStatus = DEFAULT_DONE_STATUS): string | null {
  const key = String(status ?? "open").trim().toLowerCase().replace(/ /g, "_");
  if (key === "open" || key === "") return "to do";
  if (key === "in_progress") return "in progress";
  if (key === "done") return doneStatus;
  return null;
}

export type Task = {
  title: string;
  notes?: string | null;
  due_date?: string | null;
  due_time?: string | null;
  priority?: string | null;
  status?: string | null;
  area?: string | null;
  project?: string | null;
  mission?: string | null;
};

/** Dates and times are Asia/Manila wall-clock. Without a time, noon keeps the day. */
export function dueFields(date?: string | null, time?: string | null) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) return null;
  const hm = /^\d{2}:\d{2}/.exec(time ?? "")?.[0];
  return { due_date: Date.parse(`${date}T${hm ?? "12:00"}:00+08:00`), due_date_time: Boolean(hm) };
}

export function buildDescription(task: Task, appUrl: string): string {
  const where = [`Area: ${task.area || "none"}`, `Project: ${task.project || "none"}`, `Mission: ${task.mission || "none"}`];
  const footer = `${FOOTER}${where.join(" · ")} · ${appUrl.replace(/\/+$/, "")}/planning`;
  return [task.notes?.trim(), footer].filter(Boolean).join("\n\n");
}

export function createBody(task: Task, opts: { assignee: number | null; doneStatus: string; appUrl: string }) {
  return {
    name: task.title,
    description: buildDescription(task, opts.appUrl),
    priority: priorityFor(task.priority),
    status: statusFor(task.status, opts.doneStatus) ?? "to do",
    tags: [TAG],
    ...(opts.assignee ? { assignees: [opts.assignee] } : {}),
    ...(dueFields(task.due_date, task.due_time) ?? {}),
  };
}

/**
 * sendStatus: the status was changed in Mission Control. Otherwise ClickUp keeps
 * its own, so a title edit cannot reopen a task completed over there.
 * adopted: the task existed in ClickUp first, so its own description is not
 * replaced and an empty due date here does not clear the one there.
 */
export function updateBody(task: Task, opts: {
  assignee: number | null; doneStatus: string; appUrl: string;
  sendStatus: boolean; adopted: boolean; existingDescription?: string | null;
}) {
  const status = opts.sendStatus ? statusFor(task.status, opts.doneStatus) : null;
  const existing = (opts.existingDescription ?? "").trim();
  const keepTheirs = opts.adopted && existing !== "" && !existing.includes(FOOTER);
  const due = dueFields(task.due_date, task.due_time);
  return {
    name: task.title,
    priority: priorityFor(task.priority),
    ...(keepTheirs ? {} : { description: buildDescription(task, opts.appUrl) }),
    ...(due ?? (opts.adopted ? {} : { due_date: null })),
    ...(status ? { status } : {}),
    ...(opts.assignee ? { assignees: { add: [opts.assignee] } } : {}),
  };
}

export function isDeletedTask(status: number, body: unknown): boolean {
  const code = (body as { ECODE?: string } | null)?.ECODE;
  return status === 404 || code === "ITEM_013";
}

export const isDoneStatus = (status: unknown, doneStatus: string) =>
  typeof status === "string" && status.trim().toLowerCase() === doneStatus.trim().toLowerCase();

/** What a webhook delivery asks of Mission Control. */
export function webhookAction(payload: unknown, doneStatus: string): { action: "complete" | "drop"; taskId: string } | null {
  const p = payload as { event?: string; task_id?: unknown; history_items?: { field?: string; after?: { status?: string } }[] };
  const taskId = typeof p?.task_id === "string" ? p.task_id : "";
  if (!taskId) return null;
  if (p.event === "taskDeleted") return { action: "drop", taskId };
  if (p.event !== "taskStatusUpdated") return null;
  const item = (p.history_items ?? []).find((h) => h.field === "status") ?? p.history_items?.[0];
  return isDoneStatus(item?.after?.status, doneStatus) ? { action: "complete", taskId } : null;
}

/** Compares in time that does not depend on where the strings differ. */
export function constantTimeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ (b.charCodeAt(i % (b.length || 1)) || 0);
  return diff === 0;
}

export async function hmacHex(body: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body)));
  return Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function validSignature(rawBody: string, header: string | null, secret: string | null | undefined) {
  if (!header || !secret) return false;
  return constantTimeEqual(header.trim().toLowerCase(), await hmacHex(rawBody, secret));
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * ClickUp requests, spaced to stay under 80 a minute (75 here), waiting and
 * retrying on 429. Never throws for an HTTP error: callers read `ok`.
 */
export function clickupClient(opts: {
  apiKey: string; fetchImpl: Fetch; sleep?: (ms: number) => Promise<unknown>; now?: () => number;
}) {
  const sleep = opts.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now ?? Date.now;
  const gap = 60000 / 75;
  let next = 0;
  return async function request(method: string, path: string, body?: unknown) {
    for (let attempt = 0; ; attempt++) {
      const wait = next - now();
      next = Math.max(now(), next) + gap;
      if (wait > 0) await sleep(wait);
      const res = await opts.fetchImpl(`${CLICKUP_BASE}${path}`, {
        method,
        headers: { Authorization: opts.apiKey, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      if (res.status === 429 && attempt < 3) {
        const retryAfter = Number(res.headers.get("retry-after"));
        const reset = Number(res.headers.get("x-ratelimit-reset"));
        const ms = retryAfter ? retryAfter * 1000 : reset ? reset * 1000 - now() : 2000 * 2 ** attempt;
        await sleep(Math.min(Math.max(ms, 1000), 60000));
        continue;
      }
      // deno-lint-ignore no-explicit-any
      const data: any = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, data };
    }
  };
}

export type TaskChange = { done: true } | { status: string } | { archived: boolean };

/** The body of an update_task call: a task id and exactly one change. */
export function parseTaskUpdate(body: Record<string, unknown>): { taskId: string; change: TaskChange } {
  const { action: _action, task_id, ...rest } = body;
  if (typeof task_id !== "string" || !/^[A-Za-z0-9_-]+$/.test(task_id)) throw new Error("task_id is required.");
  const keys = Object.keys(rest);
  const { done, status, archived } = rest;
  if (keys.length === 1) {
    if (done === true) return { taskId: task_id, change: { done } };
    if (typeof status === "string" && status.trim()) return { taskId: task_id, change: { status } };
    if (typeof archived === "boolean") return { taskId: task_id, change: { archived } };
  }
  throw new Error("Send exactly one of done: true, status, or archived.");
}

type Request = (method: string, path: string, body?: unknown) => Promise<{ ok: boolean; status: number; data: unknown }>;

/**
 * Applies the change and returns what the task was before it, so it can be
 * undone. "done" means the status of type closed in the task's own list.
 */
export async function applyTaskUpdate(request: Request, input: { taskId: string; change: TaskChange }, doneStatus: string) {
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await request(method, path, body);
    if (!res.ok) throw new Error(failureText(res.status, res.data));
    // deno-lint-ignore no-explicit-any
    return res.data as any;
  };
  const path = `/task/${encodeURIComponent(input.taskId)}`;
  const before = await call("GET", path);
  let change: object = input.change;
  if ("done" in input.change) {
    const list = await call("GET", `/list/${encodeURIComponent(before.list?.id)}`);
    // deno-lint-ignore no-explicit-any
    const closed = (list.statuses ?? []).find((x: any) => x.type === "closed");
    change = { status: closed?.status ?? doneStatus };
  }
  await call("PUT", path, change);
  return { previous_status: before.status?.status ?? null, previous_archived: before.archived === true };
}

/** A short, safe description of a failed ClickUp call for sync_error. */
export function failureText(status: number, data: unknown): string {
  const d = data as { err?: string; ECODE?: string } | null;
  return `ClickUp HTTP ${status}${d?.err ? `: ${String(d.err).slice(0, 160)}` : ""}${d?.ECODE ? ` (${d.ECODE})` : ""}`;
}

const same = (s: string) => s.trim().toLowerCase();

/**
 * Backfill preview: link a row to an open ClickUp task with the same title,
 * else create. Each ClickUp task and each title is used once.
 */
export function planBackfill(
  rows: { id: string; title: string }[],
  openTasks: { id: string; name: string; url?: string }[],
  linkedIds: Set<string> = new Set(),
) {
  const free = new Map<string, { id: string; url?: string }[]>();
  for (const t of openTasks) {
    if (linkedIds.has(t.id)) continue;
    free.set(same(t.name), [...(free.get(same(t.name)) ?? []), t]);
  }
  const seen = new Set<string>();
  return rows.map((r) => {
    const key = same(r.title);
    if (seen.has(key)) return { id: r.id, title: r.title, action: "skip" as const };
    seen.add(key);
    const match = free.get(key)?.shift();
    return match
      ? { id: r.id, title: r.title, action: "link" as const, task_id: match.id, url: match.url }
      : { id: r.id, title: r.title, action: "create" as const };
  });
}
