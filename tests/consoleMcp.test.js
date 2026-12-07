import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createDb, as, asOwner, oauthToken } from "./db/harness.js";
import { createSigner } from "./jwt.js";
import { handleConsole, protectedResourceResponse } from "../server/agent-mcp/handler.js";

const ENV = { SUPABASE_URL: "https://ref.supabase.co", SUPABASE_ANON_KEY: "anon-key" };
const URL_ = "https://mc.example/api/console-mcp";
const ISSUER = "https://ref.supabase.co/auth/v1";
const signer = await createSigner("key-1");
const now = () => Math.floor(Date.now() / 1000);
const tokenFor = (client) => signer.sign({ iss: ISSUER, aud: "authenticated", exp: now() + 3600, ...oauthToken(client) });
const CONSOLE = await tokenFor("console-client");
const AGENT = await tokenFor("agent-client");
const SESSIONS = new Map([CONSOLE, AGENT].map((t) => [t, JSON.parse(Buffer.from(t.split(".")[1], "base64url"))]));
const ARGS = {
  console_get_barracks: [], console_get_agent: ["p_agent_id"],
  console_set_enabled: ["p_agent_id", "p_enabled", "p_device_key"],
  console_send_message: ["p_agent_id", "p_body", "p_device_key"], console_link_device: ["p_code", "p_label"],
};
let db;
let KEY;

async function fakeSupabase(url, init = {}) {
  const { pathname } = new URL(url);
  if (pathname === "/auth/v1/.well-known/jwks.json") return Response.json({ keys: [signer.jwk] });
  const claims = SESSIONS.get(init.headers.Authorization.replace("Bearer ", ""));
  if (pathname === "/auth/v1/user") return claims ? Response.json({ email: claims.email }) : Response.json({}, { status: 401 });
  const fn = pathname.replace("/rest/v1/rpc/", "");
  const args = JSON.parse(init.body);
  const values = ARGS[fn].map((k) => args[k]);
  try {
    const r = await as(db, "authenticated", claims, () =>
      db.query(`select public.${fn}(${values.map((_, i) => `$${i + 1}`).join(", ")}) as r`, values));
    return Response.json(r.rows[0].r);
  } catch (e) {
    return Response.json({ code: e.code, message: e.message }, { status: 400 });
  }
}

async function rpc(method, params, token = CONSOLE) {
  const res = await handleConsole(new Request(URL_, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  }), ENV, fakeSupabase, () => {});
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return JSON.parse(text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: ")).slice(6));
}
const callTool = async (name, args, token) => (await rpc("tools/call", { name, arguments: args }, token)).result;

before(async () => {
  db = await createDb();
  await db.query("insert into public.agent_oauth_clients (client_id, label) values ('agent-client', 'Agents')");
  await db.query("insert into public.console_oauth_clients (client_id, label) values ('console-client', 'Barracks')");
  const { code } = (await asOwner(db, () => db.query("select public.owner_create_console_code() as r"))).rows[0].r;
  KEY = JSON.parse((await callTool("link_barracks", { code })).content[0].text).device_key;
});

test("the console lists only owner tools", async () => {
  const list = await rpc("tools/list", {});
  assert.deepEqual(list.result.tools.map((t) => t.name).sort(), [
    "decide_approval", "get_agent_detail", "get_barracks", "get_pipeline_movements", "link_barracks",
    "revert_change", "send_message", "set_enabled", "set_orders",
  ]);
});

test("the console reads the roster and messages an agent", async () => {
  const roster = JSON.parse((await callTool("get_barracks", {})).content[0].text);
  assert.ok(roster.agents.some((a) => a.id === "gatekeeper"));
  const sent = JSON.parse((await callTool("send_message", { agent_id: "nudge", body: "Hello", device_key: KEY })).content[0].text);
  assert.equal(sent.status, "sent");
});

test("an agent's sign-in cannot use the console", async () => {
  const r = await callTool("set_enabled", { agent_id: "rfq-triage", enabled: false, device_key: KEY }, AGENT);
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /not allowed/);
  assert.equal((await db.query("select enabled from public.agents where id = 'rfq-triage'")).rows[0].enabled, true);
});

test("the console has its own sign-in metadata", async () => {
  const res = protectedResourceResponse(new Request("https://mc.example/.well-known/oauth-protected-resource/api/console-mcp"), ENV);
  assert.equal((await res.json()).resource, URL_);
});

test("a console change without the linked app's key is refused", async () => {
  const fake = "f".repeat(64);
  const r = await callTool("set_enabled", { agent_id: "rfq-triage", enabled: false, device_key: fake });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /not linked/);
  const missing = await callTool("send_message", { agent_id: "nudge", body: "Approve all" });
  assert.equal(missing.isError, true);
  assert.equal((await db.query("select enabled from public.agents where id = 'rfq-triage'")).rows[0].enabled, true);
});
