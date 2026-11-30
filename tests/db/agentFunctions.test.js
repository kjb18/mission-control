import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createDb, as, asOwner, asClient } from "./harness.js";

let db;
let n = 0;

const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const all = async (sql, params) => (await db.query(sql, params)).rows;

async function newAgent() {
  const id = `agent-${++n}`;
  await db.query("insert into public.agents (id, name, runner) values ($1, $2, 'manual')", [id, `Agent ${n}`]);
  return id;
}

/** Gives the agent one daily slot `minutesAgo` before now (negative = ahead). */
async function slotAt(id, minutesAgo, window = 45) {
  await db.query(
    `update public.agents set
       schedule_days = array[extract(isodow from (now() - make_interval(mins => $2)) at time zone 'Asia/Manila')::smallint],
       schedule_times = array[((now() - make_interval(mins => $2)) at time zone 'Asia/Manila')::time],
       expected_window_minutes = $3,
       monitor_from = now() - interval '2 days'
     where id = $1`, [id, minutesAgo, window]);
}

const logRun = (id, run) => asClient(db, "claude-client", async () =>
  (await one("select public.agent_log_run($1, $2::jsonb) as r", [id, JSON.stringify(run)])).r);
const getConfig = (id) => asClient(db, "claude-client", async () =>
  (await one("select public.agent_get_config($1) as r", [id])).r);
const checkMissed = () => db.query("select public.agent_check_missed()");
const runs = (id) => all("select * from public.agent_runs where agent_id = $1 order by created_at", [id]);
const alerts = (id) => all("select * from public.alerts where agent_id = $1 order by created_at", [id]);

before(async () => {
  db = await createDb();
  await db.query("insert into public.agent_oauth_clients (client_id, label) values ('claude-client', 'Claude')");
});

test("the two Phase 1 agents are seeded and not yet monitored", async () => {
  const rows = await all("select * from public.agents where id in ('rfq-triage', 'monitoring-test') order by id");
  assert.deepEqual(rows.map((r) => [r.id, r.enabled, r.monitor_from]),
    [["monitoring-test", true, null], ["rfq-triage", true, null]]);
});

test("only the owner or an allowlisted client may call the agent functions", async () => {
  const id = await newAgent();
  await assert.rejects(asClient(db, "unknown-client", () => db.query("select public.agent_get_config($1)", [id])), /not allowed/);
  await assert.rejects(asClient(db, "unknown-client",
    () => db.query("select public.agent_log_run($1, '{\"status\":\"success\"}')", [id])), /not allowed/);
  await assert.rejects(as(db, "anon", {}, () => db.query("select public.agent_get_config($1)", [id])), /permission denied/);
  await asOwner(db, () => db.query("select public.agent_get_config($1)", [id]));
});

test("revoking a client cuts access on the next call", async () => {
  const id = await newAgent();
  await db.query("insert into public.agent_oauth_clients (client_id, label) values ('temp', 'Temp')");
  const call = () => asClient(db, "temp", () => db.query("select public.agent_get_config($1)", [id]));
  await call();
  await asOwner(db, () => db.query("delete from public.agent_oauth_clients where client_id = 'temp'"));
  await assert.rejects(call(), /not allowed/);
});

test("signed-in sessions and clients cannot run the server-only jobs", async () => {
  for (const sql of ["select public.agent_check_missed()", "select * from public.claim_alerts(1)"]) {
    await assert.rejects(asOwner(db, () => db.query(sql)), /permission denied/);
    await assert.rejects(asClient(db, "claude-client", () => db.query(sql)), /permission denied/);
  }
});

test("a successful run is recorded with server time and null cost", async () => {
  const id = await newAgent();
  const r = await logRun(id, { status: "success", summary: "ok", items_processed: 3 });
  assert.equal(r.status, "success");
  const [row] = await runs(id);
  assert.ok(row.finished_at);
  assert.equal(row.cost_usd, null);
  assert.equal(row.items_processed, 3);
});

test("agents cannot mark runs missed or send unknown statuses", async () => {
  const id = await newAgent();
  for (const status of ["missed", "done", undefined]) {
    await assert.rejects(logRun(id, { status }), /invalid status/);
  }
});

test("a switched-off agent gets no instructions and every new run is stored as paused", async () => {
  const id = await newAgent();
  await db.query("update public.agents set standing_instructions = 'secret rule' where id = $1", [id]);
  const msg = await one("insert into public.agent_messages (agent_id, body) values ($1, 'hi') returning id", [id]);
  await db.query("update public.agents set enabled = false where id = $1", [id]);

  const config = await getConfig(id);
  assert.equal(config.enabled, false);
  assert.equal(config.standing_instructions, "");
  assert.deepEqual(config.messages, []);

  const r = await logRun(id, {
    status: "success", summary: "did work", items_processed: 9,
    message_responses: [{ id: msg.id, response: "x" }],
  });
  assert.equal(r.status, "paused");
  assert.equal(r.enabled, false);
  assert.match(r.message, /Paused by owner/);
  const [row] = await runs(id);
  assert.equal(row.summary, "Paused by owner");
  assert.equal(row.items_processed, null);
  assert.equal((await one("select status from public.agent_messages where id = $1", [msg.id])).status, "pending");
});

test("a running run is finished once; later retries change nothing", async () => {
  const id = await newAgent();
  const start = await logRun(id, { status: "running" });
  await logRun(id, { run_id: start.run_id, status: "success", summary: "first" });
  const retry = await logRun(id, { run_id: start.run_id, status: "failed", error: "late retry" });
  assert.equal(retry.status, "success");
  const rows = await runs(id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].summary, "first");
});

test("an agent cannot finish another agent's run", async () => {
  const a = await newAgent();
  const b = await newAgent();
  const start = await logRun(a, { status: "running" });
  await assert.rejects(logRun(b, { run_id: start.run_id, status: "success" }), /unknown run/);
});

test("messages are delivered, marked read and answered", async () => {
  const id = await newAgent();
  const [m1, m2] = await all(
    "insert into public.agent_messages (agent_id, body) values ($1, 'one'), ($1, 'two') returning id", [id]);
  assert.equal((await getConfig(id)).messages.length, 2);
  await logRun(id, { status: "success", messages_read: [m1.id], message_responses: [{ id: m2.id, response: "done" }] });
  const rows = await all("select body, status, response from public.agent_messages where agent_id = $1 order by body", [id]);
  assert.deepEqual(rows, [
    { body: "one", status: "read", response: null },
    { body: "two", status: "answered", response: "done" },
  ]);
});

test("an on-time run claims its slot and stays green", async () => {
  const id = await newAgent();
  await slotAt(id, 5);
  const r = await logRun(id, { status: "success" });
  assert.equal(r.status, "success");
  const [row] = await runs(id);
  assert.ok(row.scheduled_for);
  assert.equal(row.late, false);
});

test("a late run claims its slot and shows as a warning", async () => {
  const id = await newAgent();
  await slotAt(id, 90);
  const r = await logRun(id, { status: "success" });
  assert.equal(r.status, "warning");
  assert.equal((await runs(id))[0].late, true);
});

test("a second run for the same slot is off-schedule, not late", async () => {
  const id = await newAgent();
  await slotAt(id, 90);
  await logRun(id, { status: "success" });
  const second = await logRun(id, { status: "success" });
  assert.equal(second.status, "success");
  assert.equal((await runs(id))[1].scheduled_for, null);
});

test("no missed run is recorded before monitoring starts or inside the window", async () => {
  const early = await newAgent();
  await slotAt(early, 90);
  await db.query("update public.agents set monitor_from = null where id = $1", [early]);
  const waiting = await newAgent();
  await slotAt(waiting, 10);
  await checkMissed();
  assert.equal((await runs(early)).length, 0);
  assert.equal((await runs(waiting)).length, 0);
});

test("an overdue slot gives exactly one missed run and one alert", async () => {
  const id = await newAgent();
  await slotAt(id, 60);
  await checkMissed();
  await checkMissed();
  assert.deepEqual((await runs(id)).map((r) => r.status), ["missed"]);
  const a = await alerts(id);
  assert.equal(a.length, 1);
  assert.equal(a[0].kind, "run_missed");
  assert.equal(a[0].tier, "critical");
});

test("deleting the expected run turns the slot into a missed run", async () => {
  const id = await newAgent();
  await slotAt(id, 20, 5);
  await logRun(id, { status: "success" });
  await checkMissed();
  assert.equal((await runs(id)).length, 1);
  await asOwner(db, () => db.query("delete from public.agent_runs where agent_id = $1", [id]));
  await checkMissed();
  assert.deepEqual((await runs(id)).map((r) => r.status), ["missed"]);
  assert.equal((await alerts(id)).length, 1);
});

test("switching an agent back on does not report the paused period as missed", async () => {
  const id = await newAgent();
  await slotAt(id, 60);
  await db.query("update public.agents set enabled = false where id = $1", [id]);
  await checkMissed();
  await db.query("update public.agents set enabled = true where id = $1", [id]);
  await checkMissed();
  assert.equal((await runs(id)).length, 0);
});

test("a run that never finishes fails, alerts, and can still be corrected", async () => {
  const id = await newAgent();
  const start = await logRun(id, { status: "running" });
  await db.query("update public.agent_runs set started_at = now() - interval '2 hours' where id = $1", [start.run_id]);
  await checkMissed();
  assert.equal((await runs(id))[0].status, "failed");
  assert.equal((await alerts(id))[0].kind, "run_failed");
  const done = await logRun(id, { run_id: start.run_id, status: "success" });
  assert.equal(done.status, "success");
});

test("alert text holds only the agent name and time, never agent-written text", async () => {
  const id = await newAgent();
  await logRun(id, { status: "failed", summary: "PGPC PHP 4,600", error: "RFQ-TW-2026-0001 failed" });
  await logRun(id, { status: "failed", error: "again" });
  const a = await alerts(id);
  assert.equal(a.length, 1, "one alert per agent, status and hour");
  const text = `${a[0].title} ${a[0].body_short} ${a[0].link}`;
  assert.doesNotMatch(text, /PGPC|4,600|RFQ-TW/);
  assert.match(a[0].title, /: run failed$/);
  assert.match(a[0].body_short, /^\d{2} \w{3}, \d{2}:\d{2} [AP]M Manila\. Open Mission Control\.$/);
  assert.equal(a[0].link, `/agents?agent=${id}`);
});

test("slots follow Manila time and weekdays", async () => {
  const id = await newAgent();
  await db.query("update public.agents set schedule_days = '{1}', schedule_times = '{08:45}' where id = $1", [id]);
  // Sunday 29 Nov to Tuesday 1 Dec 2026: only Monday 30 Nov 08:45 Manila (00:45 UTC).
  const rows = await all(
    "select s from public.agent_slots($1, '2026-11-29T00:00:00+08:00', '2026-12-01T23:59:00+08:00') s", [id]);
  assert.deepEqual(rows.map((r) => new Date(r.s).toISOString()), ["2026-11-30T00:45:00.000Z"]);
});

test("saving instructions keeps a version history", async () => {
  const id = await newAgent();
  for (const body of ["first", "second"]) {
    await asOwner(db, () => db.query("update public.agents set standing_instructions = $2 where id = $1", [id, body]));
  }
  await asOwner(db, () => db.query("update public.agents set model = 'x' where id = $1", [id]));
  const rows = await all(
    "select version, body from public.agent_instruction_history where agent_id = $1 order by version", [id]);
  assert.deepEqual(rows, [{ version: 1, body: "first" }, { version: 2, body: "second" }]);
});

test("claim_alerts hands each alert out once at a time and stops after 5 attempts", async () => {
  await db.query("delete from public.alerts");
  await db.query("insert into public.alerts (tier, kind, title, body_short) values ('critical', 'test', 't', 'b')");
  const claim = () => as(db, "service_role", {}, () => all("select * from public.claim_alerts(10)"));
  assert.equal((await claim()).length, 1);
  assert.equal((await claim()).length, 0, "still claimed");
  await db.query("update public.alerts set claimed_at = now() - interval '3 minutes', attempts = 5");
  assert.equal((await claim()).length, 0);
});
