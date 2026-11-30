import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createDb, asOwner, asClient } from "./harness.js";

const TABLES = ["agents", "agent_runs", "agent_instruction_history", "agent_messages", "agent_approvals", "alerts"];
let db;

before(async () => { db = await createDb(); });

test("every new table has RLS with the owner policy", async () => {
  const { rows } = await db.query(
    `select c.relname, c.relrowsecurity, p.qual from pg_class c
     join pg_policies p on p.tablename = c.relname and p.policyname = 'owner_all'
     where c.relname = any($1)`, [TABLES]);
  assert.equal(rows.length, TABLES.length);
  for (const r of rows) {
    assert.equal(r.relrowsecurity, true, r.relname);
    assert.match(r.qual, /is_owner\(\)/, r.relname);
  }
});

test("every new table is published to Realtime", async () => {
  const { rows } = await db.query("select tablename from pg_publication_tables where pubname = 'supabase_realtime'");
  for (const t of TABLES) assert.ok(rows.some((r) => r.tablename === t), t);
});

test("the owner can add an agent; an agent client cannot see or change it", async () => {
  await asOwner(db, (d) => d.query("insert into public.agents (id, name, runner) values ('t-agent', 'T', 'manual')"));
  await asClient(db, "claude-client", async (d) => {
    assert.equal((await d.query("select * from public.agents")).rows.length, 0);
    assert.equal((await d.query("update public.agents set enabled = true")).affectedRows, 0);
    await assert.rejects(
      d.query("insert into public.agent_runs (agent_id, status) values ('t-agent', 'success')"),
      /row-level security/);
  });
});

test("run status accepts paused and rejects unknown values", async () => {
  await db.query("insert into public.agent_runs (agent_id, status) values ('t-agent', 'paused')");
  await assert.rejects(db.query("insert into public.agent_runs (agent_id, status) values ('t-agent', 'done')"), /check/);
});

test("only one missed row can exist per agent and slot", async () => {
  const add = () => db.query(
    "insert into public.agent_runs (agent_id, status, scheduled_for) values ('t-agent', 'missed', '2026-12-01T08:45:00+08:00')");
  await add();
  await assert.rejects(add(), /duplicate key/);
});

test("alert routing defaults to ntfy and ClickUp for critical only", async () => {
  const { rows } = await db.query("select alert_channel_map as m from public.app_settings");
  assert.deepEqual(rows[0].m.critical, ["ntfy", "clickup"]);
  assert.deepEqual(rows[0].m.important, []);
});
