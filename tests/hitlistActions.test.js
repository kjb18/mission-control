import { test } from "node:test";
import assert from "node:assert/strict";
import { closeTask, applyExits } from "../src/lib/hitlistActions.js";

// Records every remote write; `fail` names the calls that should throw.
function fake({ rows = [], logTasks = [], fail = [], previous = { previous_status: "in progress", previous_archived: false } } = {}) {
  const calls = [];
  const state = { logTasks };
  const call = (name, ...args) => {
    calls.push([name, ...args]);
    if (fail.includes(name)) throw new Error(`${name} failed`);
  };
  return {
    calls,
    state,
    deps: {
      clickup: async (taskId, change) => { call("clickup", taskId, change); return previous; },
      findRows: async (q) => { call("findRows", q); return rows; },
      setRow: async (id, status) => { call("setRow", id, status); },
      logTasks: () => state.logTasks,
      saveLogTasks: async (next) => { call("saveLogTasks"); state.logTasks = next; },
    },
  };
}
const writes = (calls) => calls.filter(([n]) => n !== "findRows");

test("done on a task in both sources updates ClickUp and the row; undo puts both back", async () => {
  const f = fake({ rows: [{ id: "w1", status: "in_progress" }] });
  const undo = await closeTask(f.deps, { id: "mc-w1", workItemId: "w1", clickupId: "cu1", label: "Call" }, "done");
  assert.deepEqual(writes(f.calls), [["clickup", "cu1", { done: true }], ["setRow", "w1", "done"]]);
  f.calls.length = 0;
  await undo();
  assert.deepEqual(f.calls, [["setRow", "w1", "in_progress"], ["clickup", "cu1", { status: "in progress" }]]);
});

test("archive sends archived, and undo unarchives", async () => {
  const f = fake();
  const undo = await closeTask(f.deps, { id: "cu1", clickupId: "cu1", label: "Call" }, "archived");
  await undo();
  assert.deepEqual(writes(f.calls), [["clickup", "cu1", { archived: true }], ["clickup", "cu1", { archived: false }]]);
});

test("a typed task is flagged in the daily log, with its row", async () => {
  const f = fake({ rows: [{ id: "w1", status: "open" }], logTasks: [{ id: "local-1", text: "Call", done: false, work_item_id: "w1" }, { id: "local-2", text: "Other" }] });
  const undo = await closeTask(f.deps, { id: "local-1", label: "Call", local: true }, "archived");
  assert.equal(f.state.logTasks[0].archived, true);
  assert.equal(f.state.logTasks[1].archived, undefined);
  assert.deepEqual(f.calls.filter(([n]) => n === "setRow"), [["setRow", "w1", "archived"]]);
  assert.equal(f.calls.some(([n]) => n === "clickup"), false);
  await undo();
  assert.equal(f.state.logTasks[0].archived, false);
});

test("done flags a typed copy of a Mission Control task too", async () => {
  const f = fake({ rows: [{ id: "w1", status: "open" }], logTasks: [{ id: "local-1", text: "Call", work_item_id: "w1" }] });
  await closeTask(f.deps, { id: "mc-w1", workItemId: "w1", label: "Call" }, "done");
  assert.equal(f.state.logTasks[0].done, true);
});

test("a row that only knows its ClickUp id from the database still writes to ClickUp", async () => {
  const f = fake({ rows: [{ id: "w1", status: "open", clickup_task_id: "cu9" }] });
  await closeTask(f.deps, { id: "local-1", label: "Call", local: true, workItemId: "w1" }, "done");
  assert.deepEqual(writes(f.calls)[0], ["clickup", "cu9", { done: true }]);
});

test("when ClickUp fails nothing else is written", async () => {
  const f = fake({ rows: [{ id: "w1", status: "open" }], fail: ["clickup"] });
  await assert.rejects(closeTask(f.deps, { id: "mc-w1", workItemId: "w1", clickupId: "cu1", label: "Call" }, "done"));
  assert.deepEqual(writes(f.calls).map(([n]) => n), ["clickup"]);
});

test("when the database fails, the ClickUp change is rolled back", async () => {
  const f = fake({ rows: [{ id: "w1", status: "open" }], fail: ["setRow"] });
  await assert.rejects(closeTask(f.deps, { id: "mc-w1", workItemId: "w1", clickupId: "cu1", label: "Call" }, "done"), /setRow failed/);
  assert.deepEqual(writes(f.calls).at(-1), ["clickup", "cu1", { status: "in progress" }]);
});

const t = (id) => ({ id, label: id });
test("a leaving row stays in place until it has animated, then goes", () => {
  const view = [t("a"), t("b"), t("c")];
  const leaving = applyExits(view, [{ item: t("b"), index: 1, phase: "leaving" }]);
  assert.deepEqual(leaving.map((x) => [x.id, Boolean(x.leaving)]), [["a", false], ["b", true], ["c", false]]);
  assert.deepEqual(applyExits(view, [{ item: t("b"), index: 1, phase: "gone" }]).map((x) => x.id), ["a", "c"]);
});

test("a restored row returns to its old position, even if a refresh dropped it", () => {
  const exit = { item: t("b"), index: 1, phase: "restored" };
  assert.deepEqual(applyExits([t("a"), t("c")], [exit]).map((x) => x.id), ["a", "b", "c"]);
  assert.deepEqual(applyExits([t("a"), t("b"), t("c")], [exit]).map((x) => x.id), ["a", "b", "c"]);
});

test("the same task under another id is still hidden", () => {
  const out = applyExits([{ id: "cu1", clickupId: "cu1", label: "x" }], [{ item: { id: "mc-w1", workItemId: "w1", clickupId: "cu1" }, index: 0, phase: "gone" }]);
  assert.deepEqual(out, []);
});
