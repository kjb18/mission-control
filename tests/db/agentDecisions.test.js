import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createDb, asClient } from "./harness.js";

let db;
const agent = (fn) => asClient(db, "agent-client", fn);
const r = async (sql, params) => (await db.query(sql, params)).rows[0].r;

before(async () => {
  db = await createDb();
  await db.query("insert into public.agent_oauth_clients (client_id, label) values ('agent-client', 'Agents')");
  await db.exec("update public.agents set enabled = true where id = 'events-assistant'");
});

test("an agent sees Khalil's decisions until it marks them done, and its open proposals", async () => {
  const ids = (await db.query(`insert into public.agent_approvals (agent_id, action_type, title, proposal, status, decided_at)
    values ('events-assistant', 'calendar_event', 'PSME Convention', 'x', 'approved', now()),
           ('events-assistant', 'calendar_event', 'Old one', 'x', 'approved', now() - interval '40 days'),
           ('events-assistant', 'calendar_event', 'Waiting', 'x', 'pending', null),
           ('nudge', 'x', 'Not mine', 'x', 'approved', now()) returning id`)).rows.map((x) => x.id);
  const cfg = await agent(() => r("select public.agent_get_config('events-assistant') as r"));
  assert.deepEqual(cfg.decisions.map((d) => d.title), ["PSME Convention"]);
  assert.deepEqual(cfg.open_proposals.map((d) => d.title), ["Waiting"]);
  const done = await agent(() => r("select public.agent_mark_decision_done('events-assistant', $1, 'Added to calendar') as r", [ids[0]]));
  assert.equal(done.status, "done");
  assert.equal((await agent(() => r("select public.agent_get_config('events-assistant') as r"))).decisions.length, 0);
  const other = await agent(() => r("select public.agent_mark_decision_done('events-assistant', $1) as r", [ids[3]]));
  assert.equal(other.status, "not_found", "an agent cannot mark another agent's decision");
});
