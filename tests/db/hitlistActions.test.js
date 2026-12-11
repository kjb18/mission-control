import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createDb, asOwner, asClient } from "./harness.js";

let db;
const one = async (sql, args) => (await db.query(sql, args)).rows[0];
const item = (id) => one("select * from public.work_items where id = $1", [id]);
const add = async (cols = {}) => {
  const all = { title: "t", ...cols };
  const keys = Object.keys(all);
  return (await one(`insert into public.work_items (${keys}) values (${keys.map((_, i) => `$${i + 1}`)}) returning id`, Object.values(all))).id;
};
const synced = (n) => add({ clickup_task_id: n, sync_status: "synced" }).then(async (id) => {
  await db.query("update public.work_items set sync_status = 'synced', sync_status_dirty = false where id = $1", [id]);
  return id;
});
const setState = (id, status) => asOwner(db, (d) => d.query("select public.set_work_item_state($1, $2)", [id, status]));

before(async () => {
  db = await createDb();
});

test("archiving stamps archived_at, and restoring clears it", async () => {
  const id = await add();
  await setState(id, "archived");
  let row = await item(id);
  assert.equal(row.status, "archived");
  assert.ok(row.archived_at);
  assert.equal(row.completed_at, null);
  await setState(id, "open");
  row = await item(id);
  assert.equal(row.status, "open");
  assert.equal(row.archived_at, null);
});

test("done stamps completed_at", async () => {
  const id = await add();
  await setState(id, "done");
  assert.ok((await item(id)).completed_at);
});

test("a state already written to ClickUp is not queued to be pushed again", async () => {
  const id = await synced("cu-state");
  await setState(id, "done");
  const row = await item(id);
  assert.equal(row.sync_status, "synced");
  assert.equal(row.sync_status_dirty, false);
});

test("a task that never synced is not sent to ClickUp by marking it", async () => {
  const id = await add({ sync_status: "local_only" });
  await setState(id, "done");
  assert.equal((await item(id)).sync_status, "local_only");
});

test("archived tasks are never claimed for a push", async () => {
  const id = await add();
  await setState(id, "archived");
  assert.equal(await one("select * from public.clickup_claim_work_items(10, array[$1]::uuid[])", [id]), undefined);
});

test("ClickUp cannot complete or drop an archived task", async () => {
  const id = await synced("cu-arch");
  await setState(id, "archived");
  await db.query("select public.clickup_complete_task('cu-arch')");
  assert.equal((await item(id)).status, "archived");
  await db.query("select public.clickup_drop_task('cu-arch')");
  assert.equal((await item(id)).status, "archived");
});

test("only the owner can set a state, and only a known one", async () => {
  const id = await add();
  await assert.rejects(setState(id, "bogus"));
  await asClient(db, "some-client", (d) => d.query("select public.set_work_item_state($1, 'done')", [id])).catch(() => {});
  assert.equal((await item(id)).status, "open");
  await assert.rejects(db.exec("set role anon").then(() => db.query("select public.set_work_item_state($1, 'done')", [id]))
    .finally(() => db.exec("reset role")));
});
