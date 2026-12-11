import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createDb } from "./harness.js";

let db;
const command = async (name) =>
  (await db.query("select command from cron.job where jobname = $1", [name])).rows[0].command;
const requests = async () => (await db.query("select * from net.requests")).rows;

before(async () => {
  db = await createDb();
  await db.exec(`insert into vault.decrypted_secrets values
    ('project_url', 'https://ref.supabase.co'), ('dispatch_secret', 'test-only-value')`);
});

test("the missed-run check can be applied on its own, with no alert delivery", async () => {
  const alone = await createDb({ skip: (file) => file.includes("alert_dispatch") || file.includes("barracks") || file.includes("agent_reads")
    || file.includes("collections") || file.includes("phase2") || file.includes("decisions") || file.includes("clickup") || file.includes("client_links") || file.includes("retire_agents") || file.includes("task_archive") });
  const { rows } = await alone.query("select jobname, schedule from cron.job");
  assert.deepEqual(rows, [{ jobname: "agent-check-missed", schedule: "*/5 * * * *" }]);
});

test("every job is scheduled once every migration has run", async () => {
  const { rows } = await db.query("select jobname, schedule from cron.job order by jobname");
  assert.deepEqual(rows, [
    { jobname: "agent-check-missed", schedule: "*/5 * * * *" },
    { jobname: "agent-dispatch-alerts", schedule: "* * * * *" },
    { jobname: "clickup-sync", schedule: "*/5 * * * *" },
    { jobname: "pipeline-closing-check", schedule: "7 * * * *" },
  ]);
});

test("the RFQ closing job's command runs", async () => {
  await db.exec(await command("pipeline-closing-check"));
});

test("the missed-run job's command runs", async () => {
  await db.exec(await command("agent-check-missed"));
});

test("nothing is called while no alert is waiting", async () => {
  await db.exec(await command("agent-dispatch-alerts"));
  assert.equal((await requests()).length, 0);
});

test("a waiting alert calls dispatch-alerts with the secret from Vault", async () => {
  await db.query("insert into public.alerts (tier, kind, title, body_short) values ('critical', 'test', 't', 'b')");
  await db.exec(await command("agent-dispatch-alerts"));
  const [r] = await requests();
  assert.equal(r.url, "https://ref.supabase.co/functions/v1/dispatch-alerts");
  assert.equal(r.headers["x-dispatch-secret"], "test-only-value");
});

test("an alert that has used all attempts no longer triggers calls", async () => {
  await db.exec("delete from net.requests; update public.alerts set attempts = 5");
  await db.exec(await command("agent-dispatch-alerts"));
  assert.equal((await requests()).length, 0);
});
