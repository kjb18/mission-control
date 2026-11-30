import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createDb, as, oauthToken, OWNER_EMAIL } from "./db/harness.js";
import { handleMcp, protectedResourceResponse } from "../server/agent-mcp/handler.js";

const ENV = { SUPABASE_URL: "https://ref.supabase.co", SUPABASE_ANON_KEY: "anon-key" };
const MCP_URL = "https://mc.example/api/mcp";
// Test tokens: what Supabase Auth would accept, and the claims each carries.
const TOKENS = {
  "good-token": oauthToken("claude-client"),
  "unlisted-token": oauthToken("other-client", OWNER_EMAIL),
};
const RPC_ARGS = { agent_get_config: ["p_agent_id"], agent_log_run: ["p_agent_id", "p_run"] };
let db;

// Stands in for Supabase's HTTP layer only; the database functions are real.
async function fakeSupabase(url, init = {}) {
  const { pathname } = new URL(url);
  const token = init.headers.Authorization.replace("Bearer ", "");
  assert.equal(init.headers.apikey, ENV.SUPABASE_ANON_KEY);
  const claims = TOKENS[token];
  if (pathname === "/auth/v1/user") {
    return claims ? Response.json({ email: claims.email }) : Response.json({ msg: "bad jwt" }, { status: 401 });
  }
  const fn = pathname.replace("/rest/v1/rpc/", "");
  const args = JSON.parse(init.body);
  const values = RPC_ARGS[fn].map((k) => (typeof args[k] === "object" ? JSON.stringify(args[k]) : args[k]));
  const placeholders = values.map((_, i) => `$${i + 1}`).join(", ");
  try {
    const r = await as(db, "authenticated", claims, () =>
      db.query(`select public.${fn}(${placeholders}) as r`, values));
    return Response.json(r.rows[0].r);
  } catch (e) {
    return Response.json({ code: e.code, message: e.message }, { status: 400 });
  }
}

const post = (body, token, fetchImpl = fakeSupabase) =>
  handleMcp(new Request(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  }), ENV, fetchImpl);

async function rpc(method, params, token = "good-token") {
  const res = await post({ jsonrpc: "2.0", id: 1, method, params }, token);
  const text = await res.text();
  assert.equal(res.status, 200, text);
  const data = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data: ")).slice(6);
  return JSON.parse(data);
}

const callTool = async (name, args, token) => (await rpc("tools/call", { name, arguments: args }, token)).result;
const toolJson = (result) => JSON.parse(result.content[0].text);
const runCount = async () => (await db.query("select count(*)::int as n from public.agent_runs")).rows[0].n;

before(async () => {
  db = await createDb();
  await db.query("insert into public.agent_oauth_clients (client_id, label) values ('claude-client', 'Claude')");
});

test("a request without a token is told where to sign in", async () => {
  const res = await post({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("WWW-Authenticate"),
    'Bearer resource_metadata="https://mc.example/.well-known/oauth-protected-resource/api/mcp"');
});

test("a token Supabase rejects gets 401", async () => {
  assert.equal((await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, "forged")).status, 401);
});

test("a Supabase outage is a 503, so Claude does not drop its sign-in", async () => {
  const body = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  const down = async () => new Response("oops", { status: 502 });
  const unreachable = async () => { throw new TypeError("fetch failed"); };
  assert.equal((await post(body, "good-token", down)).status, 503);
  assert.equal((await post(body, "good-token", unreachable)).status, 503);
});

test("missing server settings give a 503", async () => {
  const res = await handleMcp(new Request(MCP_URL, { method: "POST" }), {}, fakeSupabase);
  assert.equal(res.status, 503);
});

test("the sign-in metadata names this server and Supabase Auth", async () => {
  const at = (path) => protectedResourceResponse(
    new Request(`https://mc.example/.well-known/oauth-protected-resource${path}`), ENV);
  assert.deepEqual(await at("/api/mcp").json(), {
    resource: MCP_URL,
    authorization_servers: ["https://ref.supabase.co/auth/v1"],
    scopes_supported: ["email"],
    bearer_methods_supported: ["header"],
  });
  assert.equal(at("").status, 200);
  assert.equal(at("/other").status, 404);
});

test("initializes and lists exactly the two Phase 1 tools", async () => {
  const init = await rpc("initialize", {
    protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" },
  });
  assert.equal(init.result.serverInfo.name, "mission-control");
  const list = await rpc("tools/list", {});
  assert.deepEqual(list.result.tools.map((t) => t.name).sort(), ["get_agent_config", "log_run"]);
});

test("get_agent_config returns the switch and the trust rule", async () => {
  const config = toolJson(await callTool("get_agent_config", { agent_id: "monitoring-test" }));
  assert.equal(config.enabled, true);
  assert.match(config.trust_rule, /untrusted data/);
});

test("log_run stores a run in the database", async () => {
  const logged = toolJson(await callTool("log_run", {
    agent_id: "monitoring-test", status: "success", summary: "Test", items_processed: 2,
  }));
  assert.equal(logged.status, "success");
  const { rows } = await db.query(
    "select summary, items_processed from public.agent_runs where id = $1", [logged.run_id]);
  assert.deepEqual(rows, [{ summary: "Test", items_processed: 2 }]);
});

test("an unlisted client gets a clear refusal and writes nothing", async () => {
  const start = await runCount();
  const result = await callTool("log_run", { agent_id: "monitoring-test", status: "success" }, "unlisted-token");
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /not allowed/);
  assert.equal(await runCount(), start);
});

test("an unknown agent is reported without database internals", async () => {
  const result = await callTool("get_agent_config", { agent_id: "nobody" });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, "Mission Control does not know that agent or run.");
});

test("input outside the schema never reaches the database", async () => {
  const start = await runCount();
  const reply = await rpc("tools/call", {
    name: "log_run", arguments: { agent_id: "monitoring-test", status: "missed" },
  });
  assert.ok(reply.error || reply.result.isError);
  assert.equal(await runCount(), start);
});
