import { test, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createDb, as, asOwner, asClient } from "./harness.js";

let db;
const one = async (sql, params) => (await db.query(sql, params)).rows[0];
const all = async (sql, params) => (await db.query(sql, params)).rows;
const rfq = (over = {}) => ({
  gmail_thread_id: "18fabc0001", client_name: "Example Buyer", buyer: "Ana Cruz", rfq_number: "RFQ-TW-2026-0001",
  subject: "Two valves", items: ["2 pc: valve"], closing_date: "2026-12-20", documents: "Test certificate",
  verdict: "go", reason: "In scope.", ...over,
});
const add = (payload, agent = "rfq-triage") => asClient(db, "claude-client", async () =>
  (await one("select public.agent_add_rfq($1, $2::jsonb) as r", [agent, JSON.stringify(payload)])).r);
const queue = () => all("select * from public.triage_queue order by created_at, id");

before(async () => {
  db = await createDb();
  await db.query("insert into public.agent_oauth_clients (client_id, label) values ('claude-client', 'Claude')");
});
beforeEach(() => db.exec(`delete from public.triage_queue; delete from public.rfqs; delete from public.clients;
  update public.agents set enabled = true where id = 'rfq-triage'`));

test("an RFQ arrives as a pending Triage entry and nothing else is created", async () => {
  assert.deepEqual(await add(rfq()), { status: "added" });
  const [q] = await queue();
  assert.deepEqual(
    [q.status, q.triage_source, q.from_name, q.client_name, q.rfq_number, q.claude_verdict, q.deal_id, q.processed_at],
    ["pending", "gmail_agent", "Ana Cruz", "Example Buyer", "RFQ-TW-2026-0001", "go", null, null]);
  assert.deepEqual(q.items_detected, [{ name: "2 pc: valve" }]);
  assert.equal(q.claude_reason, "In scope.\nDocuments: Test certificate");
  assert.equal((await all("select 1 from public.rfqs")).length, 0);
  assert.equal((await all("select 1 from public.deals")).length, 0);
});

test("only the optional details may be left out", async () => {
  const minimal = { gmail_thread_id: "t9", client_name: "Example Buyer", subject: "Pumps", verdict: "decline", reason: "Out of scope." };
  assert.equal((await add(minimal)).status, "added");
  assert.deepEqual((await queue())[0].items_detected, []);
});

test("a repeat is skipped, and the first entry is never changed", async () => {
  await add(rfq());
  await db.exec("update public.triage_queue set status = 'declined'");
  const repeats = [
    rfq({ verdict: "decline", subject: "Changed" }),
    rfq({ gmail_thread_id: "another", rfq_number: "rfq tw 2026/0001", client_name: "Example Buyer Tiwi" }),
    rfq({ rfq_number: null }),
    rfq({ client_name: "Spelt Another Way" }),
  ];
  for (const r of repeats) assert.deepEqual(await add(r), { status: "duplicate" });
  const rows = await queue();
  assert.deepEqual([rows.length, rows[0].status, rows[0].subject, rows[0].claude_verdict], [1, "declined", "Two valves", "go"]);
});

test("an RFQ already in Pipeline for that client is skipped", async () => {
  const client = await one("insert into public.clients (name) values ('Example Buyer Inc') returning id");
  await db.query("insert into public.rfqs (client_id, rfq_number, title) values ($1, 'RFQ-TW-2026-0001', 'Old')", [client.id]);
  assert.equal((await add(rfq())).status, "duplicate");
});

test("a second RFQ in the same email thread, or the same number from another client, is added", async () => {
  await add(rfq());
  assert.equal((await add(rfq({ rfq_number: "RFQ-TW-2026-0002" }))).status, "added");
  assert.equal((await add(rfq({ rfq_number: "RFQ-TW-2026-0002" }))).status, "duplicate");
  assert.equal((await add(rfq({ gmail_thread_id: "x2", client_name: "Other Company" }))).status, "added");
  assert.equal((await queue()).length, 3);
});

test("the off switch is enforced by the database", async () => {
  await db.exec("update public.agents set enabled = false where id = 'rfq-triage'");
  assert.deepEqual(await add(rfq()), { status: "paused" });
  assert.equal((await queue()).length, 0);
});

test("no more than 40 entries can be added in a day", async () => {
  await db.exec(`insert into public.triage_queue (gmail_thread_id, triage_source)
    select 'bulk-' || i, 'gmail_agent' from generate_series(1, 40) i`);
  assert.deepEqual(await add(rfq()), { status: "limit" });
  await db.exec("update public.triage_queue set created_at = now() - interval '25 hours'");
  assert.equal((await add(rfq())).status, "added");
});

test("only the RFQ checker can add, and only with a connected or owner sign-in", async () => {
  await assert.rejects(add(rfq(), "monitoring-test"), /not allowed/);
  const payload = JSON.stringify(rfq());
  const call = (d) => d.query("select public.agent_add_rfq('rfq-triage', $1::jsonb)", [payload]);
  await asClient(db, "unlisted", (d) => assert.rejects(call(d), /not allowed/));
  await as(db, "authenticated", { email: "x@other.test" }, (d) => assert.rejects(call(d), /not allowed/));
  await as(db, "anon", {}, (d) => assert.rejects(call(d), /permission denied/));
  assert.equal((await asOwner(db, call)).rows.length, 1);
});

test("a connector sign-in still cannot touch Triage directly", async () => {
  await add(rfq());
  await asClient(db, "claude-client", async (d) => {
    assert.equal((await d.query("select * from public.triage_queue")).rows.length, 0);
    assert.equal((await d.query("delete from public.triage_queue")).affectedRows, 0);
  });
});

test("bad or oversized values are refused and save nothing", async () => {
  const bad = [
    rfq({ gmail_thread_id: "" }), rfq({ gmail_thread_id: "a b#" }), rfq({ client_name: " " }), rfq({ subject: null }),
    rfq({ verdict: "accept" }), rfq({ reason: null }), rfq({ reason: "x".repeat(601) }), rfq({ subject: "x".repeat(301) }),
    rfq({ items: "valve" }), rfq({ items: Array(13).fill("x") }), rfq({ items: ["x".repeat(201)] }), rfq({ items: [{ a: 1 }] }),
    rfq({ closing_date: "20/12/2026" }), rfq({ closing_date: "2026-02-30" }),
  ];
  for (const [i, payload] of bad.entries()) await assert.rejects(add(payload), /invalid/, `case ${i}`);
  assert.equal((await queue()).length, 0);
});

test("extra fields cannot set the status or anything else", async () => {
  await add(rfq({ status: "accepted", triage_override: true, deal_id: "00000000-0000-0000-0000-000000000000" }));
  const [q] = await queue();
  assert.deepEqual([q.status, q.triage_override, q.deal_id], ["pending", false, null]);
});
