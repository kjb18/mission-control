import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeHitlist } from "../src/lib/hitlistMerge.js";

const cu = (id, label) => ({ id, label, age: 2, source: "clickup" });
const row = (n, label, clickupId = null) => ({ id: `mc-${n}`, workItemId: n, clickupId, label, age: 0, source: "mc" });

test("a task created here appears once, with the CU badge", () => {
  const out = mergeHitlist({ clickup: [cu("a", "Renamed over there")], mc: [row("1", "Call", "a")] });
  assert.equal(out.length, 1);
  assert.deepEqual([out[0].id, out[0].source], ["mc-1", "clickup"]);
});

test("two different ClickUp tasks with one title both show", () => {
  assert.equal(mergeHitlist({ clickup: [cu("a", "Call"), cu("b", "Call")] }).length, 2);
});

test("a row with no id is matched by title", () => {
  const out = mergeHitlist({ clickup: [cu("a", "Call Joy")], mc: [row("1", "call joy ")] });
  assert.equal(out.length, 1);
  assert.equal(out[0].workItemId, "1");
});

test("done tasks leave, even while ClickUp and the typed list still have them", () => {
  const at = "2026-12-08T01:00:00Z";
  const out = mergeHitlist({
    clickup: [cu("a", "Call")],
    closed: [{ workItemId: "1", clickupId: "a", title: "Call", createdAt: at }],
    logTasks: [
      { id: "local-1", text: "Call", createdAt: at, work_item_id: "1" },
      { id: "local-2", text: "Call", createdAt: at },
    ],
  });
  assert.deepEqual(out, []);
});

test("a task held by a MIT is not listed again", () => {
  const out = mergeHitlist({
    clickup: [cu("a", "Call")],
    mc: [row("1", "Call", "a"), row("2", "Other")],
    mits: [{ clickupId: "a" }, { workItemId: "2" }],
  });
  assert.deepEqual(out, []);
});

test("a typed task with no row is still shown", () => {
  const out = mergeHitlist({ logTasks: [{ id: "local-1", text: "Offline", createdAt: new Date().toISOString() }] });
  assert.equal(out[0].label, "Offline");
});

test("typed tasks marked done or archived are not shown", () => {
  const createdAt = new Date().toISOString();
  assert.deepEqual(mergeHitlist({ logTasks: [
    { id: "local-1", text: "A", createdAt, done: true },
    { id: "local-2", text: "B", createdAt, archived: true },
  ] }), []);
});
