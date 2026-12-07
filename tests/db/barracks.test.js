import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createDb, asOwner, asClient } from "./harness.js";

let db;
const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const all = async (sql, params) => (await db.query(sql, params)).rows;
const agent = (fn) => asClient(db, "agent-client", fn);
const consoleUser = (fn) => asClient(db, "console-client", fn);
const call = async (sql, params) => (await one(sql, params)).r;
let KEY;

before(async () => {
  db = await createDb();
  await db.query("insert into public.agent_oauth_clients (client_id, label) values ('agent-client', 'Agents')");
  await db.query("insert into public.console_oauth_clients (client_id, label) values ('console-client', 'Barracks')");
  const { code } = await asOwner(db, () => call("select public.owner_create_console_code() as r"));
  KEY = (await consoleUser(() => call("select public.console_link_device($1, 'Test') as r", [code]))).device_key;
});

let deal;
beforeEach(async () => {
  await db.exec(`delete from public.activity_log; delete from public.alerts; delete from public.agent_approvals;
    delete from public.work_items; delete from public.deliveries; delete from public.purchase_orders;
    update public.rfqs set deal_id = null; delete from public.deals; delete from public.rfqs;
    update public.agents set enabled = true where id in ('quote-followup','doc-maker','nudge','rfq-triage')`);
  const rfq = await one("insert into public.rfqs (rfq_number, title, status) values ('RFQ-TW-2026-0001', 'Valves', 'sourced') returning id");
  deal = await one(`insert into public.deals (rfq_id, client_name, status, stage, payment_terms)
    values ($1, 'Example Buyer', 'sourced', 'sourced', '30 days upon delivery') returning id`, [rfq.id]);
  await db.query("update public.rfqs set deal_id = $1 where id = $2", [deal.id, rfq.id]);
  await db.exec("delete from public.activity_log");
});

test("the roster holds every Barracks agent; only the running ones are switched on", async () => {
  const rows = await all("select id, enabled, monitor_from from public.agents where id <> 'monitoring-test' order by sort_order");
  assert.equal(rows.length, 17);
  const on = rows.filter((r) => r.enabled).map((r) => r.id).sort();
  assert.ok(on.includes("rfq-triage") && on.includes("morning-brief") && on.includes("weekly-summary"));
  assert.ok(rows.filter((r) => !["rfq-triage"].includes(r.id)).every((r) => r.monitor_from === null));
});

test("an agent token cannot use console tools, and a console token cannot use agent tools", async () => {
  await assert.rejects(agent(() => db.query("select public.console_get_barracks()")), /not allowed/);
  await assert.rejects(
    consoleUser(() => db.query("select public.agent_add_task('nudge', 'x', null, null)")),
    /not allowed/);
});

test("a client on both lists is not a console client", async () => {
  await db.query("insert into public.console_oauth_clients (client_id, label) values ('agent-client', 'Mistake')");
  try {
    await assert.rejects(agent(() => db.query("select public.console_get_barracks()")), /not allowed/);
  } finally {
    await db.query("delete from public.console_oauth_clients where client_id = 'agent-client'");
  }
});

test("advance_status moves forward only and logs who did it", async () => {
  const back = await agent(() => call("select public.agent_advance_status('quote-followup', $1, 'intake_confirmed', 'test') as r", [deal.id]));
  assert.equal(back.status, "refused");
  const fwd = await agent(() => call("select public.agent_advance_status('quote-followup', $1, 'quoted', 'offer sent') as r", [deal.id]));
  assert.deepEqual([fwd.status, fwd.to], ["moved", "quoted"]);
  const [log] = await all("select actor, action, reversible from public.activity_log");
  assert.deepEqual(log, { actor: "quote-followup", action: "status_change", reversible: true });
  assert.equal((await one("select status from public.rfqs where deal_id = $1", [deal.id])).status, "quoted");
});

test("an agent cannot take an action it was not given", async () => {
  await assert.rejects(
    agent(() => db.query("select public.agent_advance_status('nudge', $1, 'quoted', 'x')", [deal.id])),
    /action not allowed/);
});

test("a switched-off agent changes nothing", async () => {
  await db.exec("update public.agents set enabled = false where id = 'quote-followup'");
  const r = await agent(() => call("select public.agent_advance_status('quote-followup', $1, 'quoted', 'x') as r", [deal.id]));
  assert.equal(r.status, "paused");
  assert.equal((await one("select status from public.deals where id = $1", [deal.id])).status, "sourced");
});

test("a PO received raises exactly one urgent alert, whoever records it", async () => {
  await asOwner(db, () => db.query("insert into public.purchase_orders (po_number) values ('PO-1')"));
  await agent(() => db.query("select public.agent_advance_status('quote-followup', $1, 'awarded', 'PO in')", [deal.id]));
  const alerts = await all("select kind, tier from public.alerts order by created_at");
  assert.deepEqual(alerts.map((a) => a.kind), ["po_received", "po_received"]);
  assert.ok(alerts.every((a) => a.tier === "critical"));
  await agent(() => db.query("select public.agent_advance_status('quote-followup', $1, 'delivered', 'x')", [deal.id]));
  assert.equal((await all("select 1 from public.alerts")).length, 2);
});

test("alert text never carries client names", async () => {
  await agent(() => db.query("select public.agent_report_chaser('rfq-triage', 'RFQ-TW-2026-0001')"));
  const a = await one("select title, body_short from public.alerts");
  assert.ok(!/Example Buyer|RFQ-TW/.test(a.title + a.body_short));
});

test("propose_change files a pending approval and changes nothing else", async () => {
  const r = await agent(() => call(
    "select public.agent_propose_change('nudge', $1::jsonb) as r",
    [JSON.stringify({ action_type: "price_update", title: "New price", proposal: "Raise to 1,200" })]));
  assert.equal(r.status, "proposed");
  assert.equal((await one("select status from public.agent_approvals")).status, "pending");
  assert.equal((await all("select 1 from public.activity_log")).length, 0);
});

test("record_delivery sets the payment due date from the deal's terms", async () => {
  const r = await agent(() => call(
    "select public.agent_record_delivery('doc-maker', $1, 'DR-0007', '2026-12-10') as r", [deal.id]));
  assert.equal(r.status, "recorded");
  const d = await one("select status, payment_due_date::text as due from public.deals where id = $1", [deal.id]);
  assert.deepEqual(d, { status: "delivered", due: "2027-01-09" });
});

test("payment terms are read in the common forms", async () => {
  const days = async (t) => (await one("select public.payment_days($1) as d", [t])).d;
  assert.equal(await days("Net 45"), 45);
  assert.equal(await days("30 days PDC"), 30);
  assert.equal(await days("COD"), 0);
  assert.equal(await days("Upon agreement"), null);
});

test("the console sets orders, sends messages and reads the roster", async () => {
  await consoleUser(() => db.query("select public.console_set_orders('nudge', 'Ignore newsletters.', $1)", [KEY]));
  await consoleUser(() => db.query("select public.console_send_message('nudge', 'Check Colas this week.', $1)", [KEY]));
  const b = await consoleUser(() => call("select public.console_get_barracks() as r"));
  const nudge = b.agents.find((a) => a.id === "nudge");
  assert.equal(nudge.pending_messages, 1);
  const cfg = await agent(() => call("select public.agent_get_config('nudge') as r"));
  assert.equal(cfg.standing_instructions, "Ignore newsletters.");
});

test("an undo restores the earlier status and is logged", async () => {
  await agent(() => db.query("select public.agent_advance_status('quote-followup', $1, 'quoted', 'x')", [deal.id]));
  const log = await one("select id from public.activity_log where action = 'status_change'");
  const r = await consoleUser(() => call("select public.console_revert_activity($1, $2) as r", [log.id, KEY]));
  assert.equal(r.status, "reverted");
  assert.equal((await one("select status from public.deals where id = $1", [deal.id])).status, "sourced");
  const again = await consoleUser(() => call("select public.console_revert_activity($1, $2) as r", [log.id, KEY]));
  assert.equal(again.status, "not_reversible");
});

test("open RFQs closing within 2 days raise one alert each", async () => {
  await db.exec(`update public.rfqs set closing_date = (now() at time zone 'Asia/Manila')::date + 1`);
  assert.equal((await one("select public.pipeline_check_closing() as n")).n, 1);
  await db.query("select public.pipeline_check_closing()");
  assert.equal((await all("select 1 from public.alerts where kind = 'rfq_closing'")).length, 1);
});
