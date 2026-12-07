import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createDb, asClient } from "./harness.js";

let db;
const agent = (fn) => asClient(db, "agent-client", fn);
const call = async (sql, params) => (await db.query(sql, params)).rows[0].r;

before(async () => {
  db = await createDb();
  await db.query("insert into public.agent_oauth_clients (client_id, label) values ('agent-client', 'Agents')");
  await db.exec(`update public.agents set enabled = true where id in ('nudge','morning-brief');
    insert into public.deals (rfq_number, client_name, status, payment_terms, updated_at, stage_changed_at)
      values ('RFQ-TW-2026-0099', 'Old Client', 'quoted', '30 days', now() - interval '45 days', now() - interval '45 days'),
             ('RFQ-TW-2026-0100', 'Fresh Client', 'quoted', '30 days', now(), now());
    insert into public.work_items (title, type, due_date) values ('Call supplier', 'task', current_date - 3);
    insert into public.agent_runs (agent_id, status, summary, started_at) values ('rfq-triage', 'success', '2 new RFQs', now() - interval '2 hours');`);
});

test("list_stale finds idle deals and overdue tasks only", async () => {
  const r = await agent(() => call("select public.agent_list_stale('nudge', 30) as r"));
  assert.deepEqual(r.deals_idle.map((d) => d.client_name), ["Old Client"]);
  assert.ok(r.deals_idle[0].days_idle >= 44);
  assert.deepEqual(r.tasks_overdue.map((t) => t.title), ["Call supplier"]);
});

test("find_deals matches a reference written differently", async () => {
  const r = await agent(() => call("select public.agent_find_deals('nudge', 'rfq tw 2026 0099') as r"));
  assert.deepEqual(r.map((d) => d.client_name), ["Old Client"]);
});

test("the team report shows other agents' runs", async () => {
  const r = await agent(() => call("select public.agent_get_team_report('morning-brief') as r"));
  assert.deepEqual(r.runs.map((x) => x.summary), ["2 new RFQs"]);
});

test("an agent without the read grant is refused", async () => {
  await assert.rejects(agent(() => db.query("select public.agent_get_team_report('collections')")), /action not allowed/);
  await assert.rejects(agent(() => db.query("select public.agent_list_stale('events-assistant', 30)")), /action not allowed/);
});

test("a switched-off agent reads nothing", async () => {
  const r = await agent(() => call("select public.agent_list_stale('pipeline-health', 30) as r"));
  assert.equal(r.status, "paused");
});
