import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createDb, asClient } from "./harness.js";

let db;
const agent = (fn) => asClient(db, "agent-client", fn);
const r = async (sql, params) => (await db.query(sql, params)).rows[0].r;
let deal;

before(async () => {
  db = await createDb();
  await db.query("insert into public.agent_oauth_clients (client_id, label) values ('agent-client', 'Agents')");
  await db.exec("update public.agents set enabled = true where id in ('doc-maker', 'collections')");
});

beforeEach(async () => {
  await db.exec("delete from public.activity_log; update public.rfqs set deal_id = null; delete from public.deals; delete from public.rfqs");
  deal = (await db.query(`insert into public.deals (rfq_number, client_name, status, stage, po_number)
    values ('RFQ-MB-2026-0496', 'PGPC', 'awarded', 'awarded', 'PO40007276') returning id`)).rows[0].id;
});

test("Doc Maker finds the deal by its PO number and records the DR with the PO's terms", async () => {
  const found = await agent(() => r("select public.agent_find_deals('doc-maker', 'PO40007276') as r"));
  assert.equal(found[0].id, deal);
  const res = await agent(() => r(
    "select public.agent_record_delivery('doc-maker', $1, 'DR-0101', '2026-12-01', '30 days upon delivery') as r", [deal]));
  assert.equal(res.payment_due_date, "2026-12-31");
  const d = (await db.query("select status, payment_terms from public.deals where id = $1", [deal])).rows[0];
  assert.deepEqual(d, { status: "delivered", payment_terms: "30 days upon delivery" });
});

test("terms already on the deal win over the DR's", async () => {
  await db.query("update public.deals set payment_terms = 'Net 45' where id = $1", [deal]);
  const res = await agent(() => r(
    "select public.agent_record_delivery('doc-maker', $1, 'DR-0102', '2026-12-01', '30 days') as r", [deal]));
  assert.equal(res.payment_due_date, "2027-01-15");
});

test("receivables show the reminder due today, moved off weekends", async () => {
  const today = (await db.query("select (now() at time zone 'Asia/Manila')::date as d")).rows[0].d;
  const iso = (d) => d.toISOString().slice(0, 10);
  // Due 7 days ago on a weekday that is today minus 7: today must itself be a weekday for plus_7.
  await db.query(`update public.deals set status = 'delivered', payment_due_date = (now() at time zone 'Asia/Manila')::date
    where id = $1`, [deal]);
  const list = await agent(() => r("select public.agent_list_receivables('collections') as r"));
  assert.equal(list.receivables.length, 1);
  const dow = today.getUTCDay();
  assert.equal(list.receivables[0].reminder, dow === 0 || dow === 6 ? null : "due_today");
  await db.query("update public.deals set payment_status = 'Paid' where id = $1", [deal]);
  assert.equal((await agent(() => r("select public.agent_list_receivables('collections') as r"))).receivables.length, 0);
  assert.ok(iso(today));
});

test("next_weekday moves Saturday and Sunday to Monday", async () => {
  const nd = async (d) => (await db.query("select public.next_weekday($1::date)::text as d", [d])).rows[0].d;
  assert.equal(await nd("2026-12-05"), "2026-12-07");
  assert.equal(await nd("2026-12-06"), "2026-12-07");
  assert.equal(await nd("2026-12-08"), "2026-12-08");
});

test("an agent without the pipeline grant cannot read receivables", async () => {
  await assert.rejects(agent(() => db.query("select public.agent_list_receivables('business-advisor')")), /not allowed/);
});
