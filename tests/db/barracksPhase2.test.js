import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createDb, asClient } from "./harness.js";

let db;
const agent = (fn) => asClient(db, "agent-client", fn);
const r = async (sql, params) => (await db.query(sql, params)).rows[0].r;

before(async () => {
  db = await createDb();
  await db.query("insert into public.agent_oauth_clients (client_id, label) values ('agent-client', 'Agents')");
  await db.exec(`update public.agents set enabled = true
    where id in ('rfq-triage','pipeline-health','sourcing','supplier-price','month-end-close','business-advisor')`);
});

test("a client PO moves the deal to awarded, records it and raises the PO alert", async () => {
  const deal = (await db.query(`insert into public.deals (rfq_number, client_name, status, stage)
    values ('RFQ-TW-2026-0554', 'PGPC', 'quoted', 'quoted') returning id`)).rows[0].id;
  const res = await agent(() => r(
    "select public.agent_record_po('rfq-triage', $1, 'PO40007500', '2026-12-07', '30 days upon delivery') as r", [deal]));
  assert.equal(res.status, "recorded");
  const d = (await db.query("select status, po_number, payment_terms from public.deals where id = $1", [deal])).rows[0];
  assert.deepEqual(d, { status: "awarded", po_number: "PO40007500", payment_terms: "30 days upon delivery" });
  assert.equal((await db.query("select count(*)::int n from public.alerts where kind = 'po_received'")).rows[0].n, 1);
  const again = await agent(() => r("select public.agent_record_po('rfq-triage', $1, 'PO40009999', '2026-12-07') as r", [deal]));
  assert.equal(again.status, "refused");
});

test("record_po is refused to an agent without the grant", async () => {
  const deal = (await db.query("insert into public.deals (client_name, status) values ('X', 'quoted') returning id")).rows[0].id;
  await assert.rejects(agent(() => db.query("select public.agent_record_po('nudge', $1, 'PO1', '2026-12-07')", [deal])), /not allowed/);
});

test("dormant prospects exclude clients and recent touchpoints", async () => {
  await db.exec(`insert into public.companies (name, types, last_touchpoint_date, created_at) values
    ('Old Prospect', '{Prospect}', current_date - 200, now() - interval '300 days'),
    ('Fresh Prospect', '{Prospect}', current_date - 5, now() - interval '300 days'),
    ('Client Too', '{Prospect,Client}', current_date - 200, now() - interval '300 days')`);
  const list = await agent(() => r("select public.agent_list_dormant_prospects('pipeline-health', 90) as r"));
  assert.deepEqual(list.map((x) => x.name), ["Old Prospect"]);
});

test("suppliers and their prices, with age", async () => {
  const s = (await db.query("insert into public.suppliers (name, category, rating) values ('Belven', 'Valves', 5) returning id")).rows[0].id;
  const rfq = (await db.query("insert into public.rfqs (title) values ('x') returning id")).rows[0].id;
  const line = (await db.query("insert into public.rfq_lines (rfq_id, description) values ($1, 'Ball valve 2in') returning id", [rfq])).rows[0].id;
  await db.query("insert into public.supplier_quotes (rfq_line_id, supplier_id, unit_price, quoted_at) values ($1, $2, 100, current_date - 120), ($1, $2, 110, current_date - 10)", [line, s]);
  const found = await agent(() => r("select public.agent_find_suppliers('sourcing', 'valve') as r"));
  assert.equal(found[0].name, "Belven");
  const all = await agent(() => r("select public.agent_list_supplier_prices('supplier-price', 0, 'ball') as r"));
  assert.equal(Number(all[0].unit_price), 110);
  const stale = await agent(() => r("select public.agent_list_supplier_prices('supplier-price', 90) as r"));
  assert.equal(stale.length, 0, "the latest price is recent, so nothing is stale");
});

test("the month summary counts RFQs and POs in the month", async () => {
  await db.exec(`insert into public.deals (client_name, status, received_date, po_date, po_number)
    values ('EDC', 'awarded', '2026-11-03', '2026-11-20', 'PO-9'), ('EDC', 'declined', '2026-11-04', null, null)`);
  const m = await agent(() => r("select public.agent_month_summary('month-end-close', '2026-11-01') as r"));
  assert.equal(m.month, "2026-11");
  assert.equal(m.rfqs_received, 2);
  assert.equal(m.pos_received.length, 1);
  assert.equal(m.awarded_of_quoted.awarded, 1);
});
