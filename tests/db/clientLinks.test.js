import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createDb, asClient } from "./harness.js";

let db;
const agent = (fn) => asClient(db, "agent-client", fn);
const r = async (sql, params) => (await db.query(sql, params)).rows[0].r;

before(async () => {
  db = await createDb();
  await db.query("insert into public.agent_oauth_clients (client_id, label) values ('agent-client', 'Agents')");
  await db.exec("update public.agents set enabled = true where id in ('pipeline-health','rfq-triage')");
});

test("a deal that names its client links its RFQ, reusing an existing client", async () => {
  await db.exec("insert into public.clients (name) values ('PGPC')");
  const rfq = (await db.query("insert into public.rfqs (rfq_number, title) values ('RFQ-TW-1', 'x') returning id")).rows[0].id;
  await db.query("insert into public.deals (rfq_id, rfq_number, client_name) values ($1, 'RFQ-TW-1', ' pgpc ')", [rfq]);
  const row = (await db.query("select c.name from public.rfqs r join public.clients c on c.id = r.client_id where r.id = $1", [rfq])).rows[0];
  assert.equal(row.name, "PGPC");
  assert.equal((await db.query("select count(*)::int n from public.clients")).rows[0].n, 1);
});

test("Unknown or blank names never create a client", async () => {
  const rfq = (await db.query("insert into public.rfqs (title) values ('y') returning id")).rows[0].id;
  await db.query("insert into public.deals (rfq_id, client_name) values ($1, 'Unknown')", [rfq]);
  assert.equal((await db.query("select client_id from public.rfqs where id = $1", [rfq])).rows[0].client_id, null);
});

test("agents list unlinked RFQs and link them with evidence, logged", async () => {
  const rfq = (await db.query("insert into public.rfqs (rfq_number, title) values ('FMR-RIG1-26-0159', 'PGPC RFQ') returning id")).rows[0].id;
  const deal = (await db.query("insert into public.deals (rfq_id, rfq_number) values ($1, 'FMR-RIG1-26-0159') returning id", [rfq])).rows[0].id;
  const list = await agent(() => r("select public.agent_list_unlinked_rfqs('pipeline-health') as r"));
  assert.ok(list.some((x) => x.rfq_id === rfq));
  const res = await agent(() => r("select public.agent_link_rfq_client('pipeline-health', $1, 'PGPC', 'Email from pgpc.com.ph, subject FMR-RIG1-26-0159') as r", [rfq]));
  assert.deepEqual(res, { status: "linked", client: "PGPC" });
  assert.equal((await db.query("select client_name from public.deals where id = $1", [deal])).rows[0].client_name, "PGPC");
  assert.equal((await db.query("select count(*)::int n from public.activity_log where action = 'client_linked' and actor = 'pipeline-health'")).rows[0].n, 1);
  const other = await agent(() => r("select public.agent_link_rfq_client('rfq-triage', $1, 'EDC', 'Different evidence here') as r", [rfq]));
  assert.equal(other.status, "refused");
});

test("link_client is refused to an agent without the grant", async () => {
  await assert.rejects(agent(() => db.query("select public.agent_list_unlinked_rfqs('nudge')")), /not allowed/);
});
