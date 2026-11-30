// The live database (checked 2026-11-30) had a second policy on 13 tables,
// "owner_all" using (auth.uid() is not null), that is in no repo migration.
// Policies are OR'd together, so it let ANY signed-in account in.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createDb, as, asOwner, asClient } from "./harness.js";

const LOOSE = ["clients", "contacts", "deliveries", "habits", "invoices", "okrs", "part_signatures",
  "purchase_orders", "quotations", "rfq_lines", "rfqs", "supplier_quotes", "suppliers"];
const MIGRATION = readFileSync(new URL("../../supabase/migrations/0029_agent_access.sql", import.meta.url), "utf8");
const STRANGER = { sub: "00000000-0000-0000-0000-000000000001", email: "someone@example.com" };

let db;
const supplierCount = async (d) => (await d.query("select count(*)::int as n from public.suppliers")).rows[0].n;
const policiesWithoutOwnerCheck = async (d) => (await d.query(
  `select tablename || ':' || policyname as p from pg_policies
   where schemaname in ('public', 'storage')
     and coalesce(qual, '') || ' ' || coalesce(with_check, '') not like '%is_owner()%'
   order by 1`)).rows.map((r) => r.p);

/** The schema as it was live: repo migrations up to 0028 plus the loose policies. */
async function liveBefore() {
  const live = await createDb({ skip: (f) => f >= "0029" });
  for (const t of LOOSE) {
    await live.exec(`create policy "owner_all" on public.${t} for all using (auth.uid() is not null)`);
  }
  return live;
}

before(async () => {
  db = await liveBefore();
});

test("before 0029, a stranger with an account can read and add suppliers", async () => {
  const start = await supplierCount(db);
  await as(db, "authenticated", STRANGER, async (d) => {
    assert.equal(await supplierCount(d), start);
    await d.query("insert into public.suppliers (name) values ('planted')");
  });
});

test("0029 leaves only the intake webhook rule without an owner check", async () => {
  await db.exec(MIGRATION);
  assert.deepEqual(await policiesWithoutOwnerCheck(db), ["intake_queue:webhook_can_insert"]);
});

test("after 0029, strangers and connector tokens get nothing and the owner keeps access", async () => {
  const total = await supplierCount(db);
  assert.ok(total > 0);
  for (const check of [
    () => as(db, "authenticated", STRANGER, async (d) => assert.equal(await supplierCount(d), 0)),
    () => asClient(db, "claude-client", async (d) => {
      await d.query("select set_config('request.jwt.claims', $1, false)",
        [JSON.stringify({ ...STRANGER, email: "khalil@ultrapowerindustrialinc.com", client_id: "claude-client" })]);
      assert.equal(await supplierCount(d), 0);
    }),
    () => asOwner(db, async (d) => assert.equal(await supplierCount(d), total)),
  ]) await check();
});

test("0029 can be run twice", async () => {
  await db.exec(MIGRATION);
});

test("0029 changes nothing if a table would be left without an owner rule", async () => {
  const live = await liveBefore();
  await live.exec('drop policy "owner_full_access" on public.invoices');
  await assert.rejects(live.exec(MIGRATION), /invoices has no owner-only policy/);
  await live.exec("rollback");
  assert.equal((await policiesWithoutOwnerCheck(live)).length, LOOSE.length + 1);
});
