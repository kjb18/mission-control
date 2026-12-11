import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createDb, asOwner } from "./harness.js";

let db;
before(async () => { db = await createDb(); });

test("a retired agent leaves the Barracks roster but keeps its record", async () => {
  const roster = await asOwner(db, async () => (await db.query("select public.console_get_barracks() as r")).rows[0].r);
  const ids = roster.agents.map((a) => a.id);
  assert.ok(!ids.includes("claude-convo"));
  assert.ok(ids.includes("nudge"));
  const row = (await db.query("select enabled, retired_at is not null as retired from public.agents where id = 'claude-convo'")).rows[0];
  assert.deepEqual(row, { enabled: false, retired: true });
});
