import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  clickupClient, createBody, updateBody, dueFields, planBackfill, priorityFor, statusFor,
  validSignature, webhookAction,
 parseTaskUpdate, applyTaskUpdate,
} from "../supabase/functions/_shared/clickupCore.ts";

const OPTS = { assignee: 7, doneStatus: "complete", appUrl: "https://app.test" };
const TASK = { title: "Call", notes: "n", due_date: "2026-12-09", due_time: "14:30:00", priority: "Hot", status: "open", area: "Sales" };

test("status and priority maps", () => {
  assert.equal(statusFor("open"), "to do");
  assert.equal(statusFor("In Progress"), "in progress");
  assert.equal(statusFor("done", "complete"), "complete");
  assert.equal(statusFor("dropped"), null);
  assert.deepEqual(["Hot", "Medium", "Low", undefined].map(priorityFor), [2, 3, 4, 3]);
});

test("due dates are Manila time, with due_date_time only when a time exists", () => {
  assert.deepEqual(dueFields("2026-12-09", "14:30"), { due_date: Date.parse("2026-12-09T06:30:00Z"), due_date_time: true });
  assert.equal(dueFields("2026-12-09", null).due_date_time, false);
  assert.equal(dueFields("", "14:30"), null);
});

test("a created task carries notes, the hierarchy line, assignee and tag", () => {
  const body = createBody(TASK, OPTS);
  assert.equal(body.description, "n\n\nMission Control · Area: Sales · Project: none · Mission: none · https://app.test/planning");
  assert.deepEqual([body.status, body.priority, body.assignees, body.tags], ["to do", 2, [7], ["mission-control"]]);
});

test("an update sends status only when it changed here", () => {
  const opts = { ...OPTS, adopted: false };
  assert.equal("status" in updateBody(TASK, { ...opts, sendStatus: false }), false);
  assert.equal(updateBody({ ...TASK, status: "done" }, { ...opts, sendStatus: true }).status, "complete");
  assert.equal(updateBody({ ...TASK, due_date: null }, { ...opts, sendStatus: false }).due_date, null);
});

test("a task that came from ClickUp keeps its description and due date", () => {
  const body = updateBody({ ...TASK, due_date: null }, { ...OPTS, sendStatus: false, adopted: true, existingDescription: "theirs" });
  assert.equal("description" in body, false);
  assert.equal("due_date" in body, false);
});

test("webhook signatures: only the exact HMAC of the raw body passes", async () => {
  const raw = '{"event":"taskDeleted","task_id":"a"}';
  const good = createHmac("sha256", "s").update(raw).digest("hex");
  assert.equal(await validSignature(raw, good, "s"), true);
  assert.equal(await validSignature(raw + " ", good, "s"), false);
  assert.equal(await validSignature(raw, "0".repeat(64), "s"), false);
  assert.equal(await validSignature(raw, "", "s"), false);
  assert.equal(await validSignature(raw, good, null), false);
});

test("webhook events: done completes, deleted drops, anything else is ignored", () => {
  const status = (to) => ({ event: "taskStatusUpdated", task_id: "a", history_items: [{ field: "status", after: { status: to } }] });
  assert.deepEqual(webhookAction(status("Complete"), "complete"), { action: "complete", taskId: "a" });
  assert.equal(webhookAction(status("in progress"), "complete"), null);
  assert.deepEqual(webhookAction({ event: "taskDeleted", task_id: "a" }, "complete"), { action: "drop", taskId: "a" });
  assert.equal(webhookAction({ event: "taskCreated", task_id: "a" }, "complete"), null);
});

test("requests are spaced under 80 a minute and a 429 is retried", async () => {
  let clock = 0;
  const times = [];
  let calls = 0;
  const request = clickupClient({
    apiKey: "k",
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
    fetchImpl: async () => {
      times.push(clock);
      return ++calls === 3
        ? new Response("{}", { status: 429, headers: { "retry-after": "2" } })
        : new Response("{}", { status: 200 });
    },
  });
  for (let i = 0; i < 80; i++) await request("GET", "/x");
  assert.ok(times[79] >= 60000);
  assert.equal(calls, 81);
});

test("backfill links by title once, creates once, and skips repeats", () => {
  const plan = planBackfill(
    [{ id: "1", title: "Call Joy" }, { id: "2", title: "call joy " }, { id: "3", title: "New" }],
    [{ id: "cu", name: "CALL JOY" }]);
  assert.deepEqual(plan.map((p) => p.action), ["link", "skip", "create"]);
  assert.equal(plan[0].task_id, "cu");
});

// ---- update_task: the Hitlist's Done, Archive and Undo -------------------------
const fakeClickUp = (task = {}, statuses = []) => {
  const calls = [];
  const request = async (method, path, body) => {
    calls.push({ method, path, body });
    if (path.startsWith("/list/")) return { ok: true, status: 200, data: { statuses } };
    return { ok: true, status: 200, data: { status: { status: "in progress" }, archived: false, list: { id: "L1" }, ...task } };
  };
  return { calls, request, puts: () => calls.filter((c) => c.method === "PUT").map((c) => c.body) };
};

test("update_task takes a task id and exactly one change, nothing else", () => {
  const ok = (extra) => parseTaskUpdate({ action: "update_task", task_id: "86abc", ...extra });
  assert.deepEqual(ok({ done: true }), { taskId: "86abc", change: { done: true } });
  assert.deepEqual(ok({ status: "to do" }), { taskId: "86abc", change: { status: "to do" } });
  assert.deepEqual(ok({ archived: false }), { taskId: "86abc", change: { archived: false } });
  for (const bad of [{}, { done: false }, { archived: "yes" }, { status: "" }, { status: "x", archived: true },
    { done: true, name: "renamed" }, { archived: true, priority: 1 }]) {
    assert.throws(() => ok(bad), undefined, JSON.stringify(bad));
  }
  for (const task_id of [undefined, "", "../list/1", "a?b=1", 5]) {
    assert.throws(() => parseTaskUpdate({ action: "update_task", task_id, done: true }), undefined, String(task_id));
  }
});

test("done uses the list's closed status and reports the one before it", async () => {
  const cu = fakeClickUp({}, [{ status: "to do", type: "open" }, { status: "shipped", type: "done" }, { status: "Closed", type: "closed" }]);
  const out = await applyTaskUpdate(cu.request, { taskId: "a", change: { done: true } }, "complete");
  assert.deepEqual(cu.puts(), [{ status: "Closed" }]);
  assert.deepEqual(out, { previous_status: "in progress", previous_archived: false });
});

test("done falls back to the configured status when the list has no closed one", async () => {
  const cu = fakeClickUp({}, [{ status: "to do", type: "open" }]);
  await applyTaskUpdate(cu.request, { taskId: "a", change: { done: true } }, "complete");
  assert.deepEqual(cu.puts(), [{ status: "complete" }]);
});

test("archive and restore send only that field", async () => {
  const cu = fakeClickUp();
  await applyTaskUpdate(cu.request, { taskId: "a", change: { archived: true } }, "complete");
  await applyTaskUpdate(cu.request, { taskId: "a", change: { status: "in progress" } }, "complete");
  assert.deepEqual(cu.puts(), [{ archived: true }, { status: "in progress" }]);
});

test("a ClickUp refusal is thrown, not reported as success", async () => {
  const request = async (method) => method === "PUT"
    ? { ok: false, status: 400, data: { err: "Status not found" } }
    : { ok: true, status: 200, data: { status: { status: "to do" }, list: { id: "L" } } };
  await assert.rejects(applyTaskUpdate(request, { taskId: "a", change: { status: "nope" } }, "complete"), /Status not found/);
});
