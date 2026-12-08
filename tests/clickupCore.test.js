import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  clickupClient, createBody, updateBody, dueFields, planBackfill, priorityFor, statusFor,
  validSignature, webhookAction,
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
