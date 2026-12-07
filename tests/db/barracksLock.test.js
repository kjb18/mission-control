import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createDb, asOwner, asClient } from "./harness.js";

let db;
const r = async (fn) => (await fn()).rows[0].r;
const consoleUser = (fn) => asClient(db, "console-client", fn);
const agent = (fn) => asClient(db, "agent-client", fn);
const newCode = async () => (await asOwner(db, () => r(() => db.query("select public.owner_create_console_code() as r")))).code;
const link = (code) => consoleUser(() => r(() => db.query("select public.console_link_device($1, 'Mac') as r", [code])));
const setEnabled = (key) => consoleUser(() => db.query("select public.console_set_enabled('nudge', false, $1)", [key]));

before(async () => {
  db = await createDb();
  await db.query("insert into public.agent_oauth_clients (client_id, label) values ('agent-client', 'Agents')");
  await db.query("insert into public.console_oauth_clients (client_id, label) values ('console-client', 'Barracks')");
});

test("only the owner's own session can create a link code", async () => {
  const code = await newCode();
  assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/);
  await assert.rejects(consoleUser(() => db.query("select public.owner_create_console_code()")), /not allowed/);
  await assert.rejects(agent(() => db.query("select public.owner_create_console_code()")), /not allowed/);
});

test("a linked app's key unlocks changes; no key, a wrong key or a revoked key does not", async () => {
  const { status, device_key } = await link(await newCode());
  assert.equal(status, "linked");
  assert.equal(device_key.length, 64);
  await assert.rejects(setEnabled(null), /not linked/);
  await assert.rejects(setEnabled("0".repeat(64)), /not linked/);
  await setEnabled(device_key);
  assert.equal((await db.query("select enabled from public.agents where id = 'nudge'")).rows[0].enabled, false);
  const stored = (await db.query("select key_hash from public.console_devices")).rows.map((x) => x.key_hash);
  assert.ok(!stored.includes(device_key), "only the hash is stored");
  await db.query("update public.console_devices set revoked_at = now()");
  await assert.rejects(setEnabled(device_key), /not linked/);
});

test("a code works once, and five wrong tries lock it", async () => {
  const code = await newCode();
  assert.equal((await link(code)).status, "linked");
  assert.equal((await link(code)).status, "no_code");
  const next = await newCode();
  for (let i = 0; i < 5; i++) assert.equal((await link("AAAAAAAA")).status, "wrong_code");
  assert.equal((await link(next)).status, "locked");
  assert.equal((await link(next)).status, "no_code");
});

test("an expired code links nothing", async () => {
  const code = await newCode();
  await db.query("update public.console_link_codes set expires_at = now() - interval '1 minute' where used_at is null");
  assert.equal((await link(code)).status, "no_code");
});

test("agents cannot link, and the old keyless write functions are gone", async () => {
  const code = await newCode();
  await assert.rejects(agent(() => db.query("select public.console_link_device($1, 'x')", [code])), /not allowed/);
  await assert.rejects(consoleUser(() => db.query("select public.console_set_enabled('nudge', true)")), /does not exist/);
});

test("the owner's own Mission Control session needs no key", async () => {
  await asOwner(db, () => db.query("select public.console_set_enabled('nudge', true, null)"));
  assert.equal((await db.query("select enabled from public.agents where id = 'nudge'")).rows[0].enabled, true);
});
