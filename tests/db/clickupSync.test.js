import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createDb, asOwner } from "./harness.js";

let db;
const rows = async (sql, args) => (await db.query(sql, args)).rows;
const one = async (sql, args) => (await rows(sql, args))[0];
const item = (id) => one("select * from public.work_items where id = $1", [id]);
const addItem = async (cols = {}) => {
  const all = { title: "t", ...cols };
  const keys = Object.keys(all);
  const r = await one(
    `insert into public.work_items (${keys}) values (${keys.map((_, i) => `$${i + 1}`)}) returning id`,
    Object.values(all));
  return r.id;
};
const claim = async (id) => (await one("select to_jsonb(c) j from public.clickup_claim_work_items(10, array[$1]::uuid[]) c", [id]))?.j;
const finish = (id, claimed, taskId = "cu1", error = null) =>
  db.query("select public.clickup_finish_work_item($1, $2, $3, 'https://x', $4)", [id, claimed, taskId, error]);

// A client save of today's MITs, as the home page does it (an upsert).
const saveMits = (date, mits) => {
  const cols = { log_date: date };
  const meta = {};
  mits.forEach((m, i) => {
    cols[`mit_${i + 1}`] = m.label;
    cols[`mit_${i + 1}_done`] = Boolean(m.done);
    meta[i + 1] = m.meta ?? {};
  });
  for (let i = mits.length + 1; i <= 3; i++) {
    cols[`mit_${i}`] = null;
    cols[`mit_${i}_done`] = false;
  }
  cols.mit_meta = JSON.stringify(meta);
  const keys = Object.keys(cols);
  return db.query(
    `insert into public.daily_logs (${keys}) values (${keys.map((_, i) => `$${i + 1}`)})
     on conflict (log_date) do update set ${keys.map((k) => `${k} = excluded.${k}`)}`,
    Object.values(cols));
};
const day = (date) => one("select * from public.daily_logs where log_date = $1", [date]);

before(async () => {
  db = await createDb();
});

test("a new task is pending; a sync-column update does not mark it again", async () => {
  const id = await addItem();
  assert.equal((await item(id)).sync_status, "pending");
  await db.query("update public.work_items set sync_status = 'synced', clickup_task_id = 'a1' where id = $1", [id]);
  assert.equal((await item(id)).sync_status, "synced");
  await db.query("update public.work_items set title = 'new' where id = $1", [id]);
  const row = await item(id);
  assert.equal(row.sync_status, "pending");
  assert.equal(row.sync_status_dirty, false);
});

test("completing sets completed_at and marks the status as changed here", async () => {
  const id = await addItem();
  await db.query("update public.work_items set status = 'done' where id = $1", [id]);
  const row = await item(id);
  assert.ok(row.completed_at);
  assert.equal(row.sync_status_dirty, true);
});

test("dropped tasks and non-tasks do not sync", async () => {
  const a = await addItem();
  await db.query("update public.work_items set status = 'dropped' where id = $1", [a]);
  assert.equal((await item(a)).sync_status, "local_only");
  assert.equal((await item(await addItem({ type: "project" }))).sync_status, "local_only");
});

test("a claimed task cannot be claimed twice, and finishing marks it synced", async () => {
  const id = await addItem();
  const claimed = await claim(id);
  assert.ok(claimed);
  assert.equal(await claim(id), undefined);
  await finish(id, claimed, "cu-claim");
  const row = await item(id);
  assert.equal(row.sync_status, "synced");
  assert.equal(row.clickup_task_id, "cu-claim");
});

test("an edit made during a push keeps the task pending", async () => {
  const id = await addItem();
  const claimed = await claim(id);
  await db.query("update public.work_items set title = 'edited meanwhile' where id = $1", [id]);
  await finish(id, claimed, "cu-race");
  const row = await item(id);
  assert.equal(row.sync_status, "pending");
  assert.equal(row.clickup_task_id, "cu-race");
});

test("after five failures a task is no longer claimed, until it is edited", async () => {
  const id = await addItem();
  for (let i = 0; i < 5; i++) {
    await db.query("update public.work_items set sync_locked_at = null where id = $1", [id]);
    await finish(id, await claim(id), null, "HTTP 500");
  }
  assert.equal((await item(id)).sync_status, "error");
  assert.equal(await claim(id), undefined);
  await db.query("update public.work_items set title = 'again' where id = $1", [id]);
  assert.ok(await claim(id));
});

test("a ClickUp completion is applied once and does not queue a push", async () => {
  const id = await addItem();
  await finish(id, await claim(id), "cu-done");
  const first = await one("select public.clickup_complete_task('cu-done') r");
  assert.equal(first.r.tasks, 1);
  const row = await item(id);
  assert.equal(row.status, "done");
  assert.ok(row.completed_at);
  assert.equal(row.sync_status, "synced");
  assert.equal((await one("select public.clickup_complete_task('cu-done') r")).r.tasks, 0);
});

test("a task reopened here is not completed again before the reopen is pushed", async () => {
  const id = await addItem();
  await finish(id, await claim(id), "cu-reopen");
  await db.query("select public.clickup_complete_task('cu-reopen')");
  await db.query("update public.work_items set status = 'open' where id = $1", [id]);
  await db.query("select public.clickup_complete_task('cu-reopen')");
  assert.equal((await item(id)).status, "open");
});

test("deleted in ClickUp: open becomes dropped, done stays done, nothing is removed", async () => {
  const open = await addItem({ clickup_task_id: "cu-del-1" });
  const done = await addItem({ clickup_task_id: "cu-del-2", status: "done" });
  await db.query("select public.clickup_drop_task('cu-del-1'), public.clickup_drop_task('cu-del-2')");
  assert.equal((await item(open)).status, "dropped");
  assert.equal((await item(done)).status, "done");
  await db.query("update public.work_items set status = 'open' where id = $1", [open]);
  assert.equal((await item(open)).sync_status, "local_only");
});

test("a MIT gets a key and is pending; its link follows it to another slot", async () => {
  await saveMits("2026-12-01", [{ label: "A", meta: { clickup_key: "ka" } }, { label: "B", meta: { clickup_key: "kb" } }]);
  const { r } = await one("select public.clickup_claim_mit('2026-12-01', 'kb') r");
  assert.equal(r.state, "claimed");
  assert.equal((await one("select public.clickup_claim_mit('2026-12-01', 'kb') r")).r.state, "busy");
  await db.query("select public.clickup_finish_mit('2026-12-01', 'kb', $1, 'cu-b', 'https://b', null)", [r]);
  // A is removed, so B moves to slot 1. The client does not know B's ClickUp id.
  await saveMits("2026-12-01", [{ label: "B", meta: { clickup_key: "kb" } }]);
  const row = await day("2026-12-01");
  assert.equal(row.mit_meta[1].clickup_task_id, "cu-b");
  assert.equal(row.mit_meta[1].clickup_sync, "synced");
  assert.equal(row.mit_meta[2], undefined);
});

test("a ClickUp completion crosses out the MIT, and a stale tab cannot undo it", async () => {
  await saveMits("2026-12-02", [{ label: "C", meta: { clickup_key: "kc", clickup_task_id: "cu-c" } }]);
  await db.query("select public.clickup_complete_task('cu-c')");
  assert.equal((await day("2026-12-02")).mit_1_done, true);
  await saveMits("2026-12-02", [{ label: "C", meta: { clickup_key: "kc", time: "10:00" } }]);
  let row = await day("2026-12-02");
  assert.equal(row.mit_1_done, true);
  assert.equal(row.mit_meta[1].clickup_task_id, "cu-c");
  // A tab that has loaded the completion may reopen it.
  await saveMits("2026-12-02", [{ label: "C", meta: { ...row.mit_meta[1], status: "Open" } }]);
  row = await day("2026-12-02");
  assert.equal(row.mit_1_done, false);
  assert.equal(row.mit_meta[1].clickup_status_dirty, true);
  assert.equal(row.mit_meta[1].clickup_done_at, undefined);
});

test("a save that does not touch MITs leaves their state alone", async () => {
  await saveMits("2026-12-03", [{ label: "D", meta: { clickup_key: "kd" } }]);
  const before = (await day("2026-12-03")).mit_meta;
  await db.query("update public.daily_logs set feeling = 'Calm' where log_date = '2026-12-03'");
  assert.deepEqual((await day("2026-12-03")).mit_meta, before);
});

test("the owner cannot call the worker functions", async () => {
  await assert.rejects(asOwner(db, (d) => d.query("select public.clickup_webhook_secret()")), /permission denied/);
  await assert.rejects(asOwner(db, (d) => d.query("select public.clickup_complete_task('x')")), /permission denied/);
});

test("the webhook secret is stored once and replaced after", async () => {
  await db.query("select public.clickup_store_webhook_secret('one')");
  await db.query("select public.clickup_store_webhook_secret('two')");
  assert.equal((await one("select public.clickup_webhook_secret() s")).s, "two");
  assert.equal((await rows("select 1 from vault.decrypted_secrets where name = 'CLICKUP_WEBHOOK_SECRET'")).length, 1);
});

test("the scheduled job calls clickup-sync with the Vault secret", async () => {
  await db.exec(`delete from net.requests; insert into vault.decrypted_secrets (name, decrypted_secret)
    values ('project_url', 'https://ref.supabase.co'), ('CRON_SECRET', 'test-only')`);
  await db.exec("insert into public.app_settings (id) values (true) on conflict do nothing");
  await db.exec((await one("select command from cron.job where jobname = 'clickup-sync'")).command);
  const r = await one("select * from net.requests");
  assert.equal(r.url, "https://ref.supabase.co/functions/v1/clickup-sync");
  assert.equal(r.headers["x-cron-secret"], "test-only");
});
