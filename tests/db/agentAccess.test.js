import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createDb, as, asOwner, asClient } from "./harness.js";

let db;
const count = async (d, table) => (await d.query(`select count(*)::int as n from ${table}`)).rows[0].n;

before(async () => {
  db = await createDb();
  await db.exec(`
    insert into public.deals (client_name) values ('Test client');
    insert into storage.objects (bucket_id, name) values ('deal-documents', 'a.pdf');
  `);
});

test("a direct owner session still reads and writes owner data", async () => {
  await asOwner(db, async (d) => {
    assert.equal(await count(d, "public.deals"), 1);
    assert.equal(await count(d, "storage.objects"), 1);
    await d.query("update public.deals set notes = 'ok'");
  });
});

test("an OAuth client token with the owner email reads no tables or files", async () => {
  await asClient(db, "claude-client", async (d) => {
    assert.equal(await count(d, "public.deals"), 0);
    assert.equal(await count(d, "public.app_settings"), 0);
    assert.equal(await count(d, "public.suppliers"), 0);
    assert.equal(await count(d, "storage.objects"), 0);
  });
});

test("an OAuth client token cannot write owner data", async () => {
  await asClient(db, "claude-client", async (d) => {
    await assert.rejects(d.query("insert into public.deals (client_name) values ('x')"), /row-level security/);
  });
});

test("another signed-in email and anon see nothing", async () => {
  await as(db, "authenticated", { email: "someone@example.com" }, async (d) => {
    assert.equal(await count(d, "public.deals"), 0);
  });
  await as(db, "anon", {}, async (d) => assert.equal(await count(d, "public.deals"), 0));
});

test("only an allowlisted client with the owner email counts as an agent client", async () => {
  await asOwner(db, (d) =>
    d.query("insert into public.agent_oauth_clients (client_id, label) values ('claude-client', 'Claude')"));
  const isAgent = async (d) => (await d.query("select public.is_agent_client() as ok")).rows[0].ok;

  await asClient(db, "claude-client", async (d) => assert.equal(await isAgent(d), true));
  await asClient(db, "unknown-client", async (d) => assert.equal(await isAgent(d), false));
  await asClient(db, "claude-client", async (d) => assert.equal(await isAgent(d), false), "someone@example.com");
  await asOwner(db, async (d) => assert.equal(await isAgent(d), false));
});

test("an agent client cannot read or extend its own allowlist", async () => {
  await asClient(db, "claude-client", async (d) => {
    assert.equal(await count(d, "public.agent_oauth_clients"), 0);
    await assert.rejects(
      d.query("insert into public.agent_oauth_clients (client_id, label) values ('evil', 'x')"),
      /row-level security/);
  });
});
