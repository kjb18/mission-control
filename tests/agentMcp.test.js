import { test, before } from "node:test";
import assert from "node:assert/strict";
import { createDb, as, oauthToken, OWNER_EMAIL } from "./db/harness.js";
import { createSigner } from "./jwt.js";
import { handleMcp, protectedResourceResponse, notFoundResponse } from "../server/agent-mcp/handler.js";

const ENV = { SUPABASE_URL: "https://ref.supabase.co", SUPABASE_ANON_KEY: "anon-key" };
const MCP_URL = "https://mc.example/api/mcp";
const ISSUER = "https://ref.supabase.co/auth/v1";
const signer = await createSigner("key-1");
const stranger = await createSigner("key-1"); // same key id, different key
const nowSeconds = () => Math.floor(Date.now() / 1000);
const claimsFor = (extra = {}) => ({
  iss: ISSUER, aud: "authenticated", exp: nowSeconds() + 3600, ...oauthToken("claude-client"), ...extra,
});
const GOOD = await signer.sign(claimsFor());
const UNLISTED = await signer.sign(claimsFor(oauthToken("other-client", OWNER_EMAIL)));
// Signed tokens that Supabase's /user endpoint would still accept.
const SESSIONS = new Map([GOOD, UNLISTED].map((t) => [t, JSON.parse(Buffer.from(t.split(".")[1], "base64url"))]));
const RPC_ARGS = { agent_get_config: ["p_agent_id"], agent_log_run: ["p_agent_id", "p_run"], agent_add_rfq: ["p_agent_id", "p_rfq"] };
let db;

// Stands in for Supabase's HTTP layer only; the database functions are real.
async function fakeSupabase(url, init = {}) {
  const { pathname } = new URL(url);
  if (pathname === "/auth/v1/.well-known/jwks.json") return Response.json({ keys: [signer.jwk] });
  const token = init.headers.Authorization.replace("Bearer ", "");
  assert.equal(init.headers.apikey, ENV.SUPABASE_ANON_KEY);
  const claims = SESSIONS.get(token);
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

const logs = [];
const post = (body, token, fetchImpl = fakeSupabase, headers = {}) =>
  handleMcp(new Request(MCP_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  }), ENV, fetchImpl, (line) => logs.push(line));

async function rpc(method, params, token = GOOD) {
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
  assert.equal((await post(body, GOOD, down)).status, 503);
  assert.equal((await post(body, GOOD, unreachable)).status, 503);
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

test("initializes and lists exactly the agent tools", async () => {
  const init = await rpc("initialize", {
    protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" },
  });
  assert.equal(init.result.serverInfo.name, "mission-control");
  const list = await rpc("tools/list", {});
  assert.deepEqual(list.result.tools.map((t) => t.name).sort(), [
    "add_note", "add_task", "add_triage_rfq", "advance_status", "find_deals", "find_suppliers", "get_agent_config", "get_month_summary",
    "get_team_report", "link_rfq_client", "list_dormant_prospects", "list_receivables", "list_stale", "list_supplier_prices", "list_unlinked_rfqs", "log_run", "mark_decision_done",
    "propose_change", "record_delivery", "record_po", "report_chaser",
  ]);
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
  const result = await callTool("log_run", { agent_id: "monitoring-test", status: "success" }, UNLISTED);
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

const NEW_RFQ = {
  gmail_thread_id: "18fmcp01", client_name: "Example Buyer", subject: "Two valves", verdict: "go", reason: "In scope.",
};
const queued = async () => (await db.query("select count(*)::int as n from public.triage_queue")).rows[0].n;

test("add_triage_rfq adds one pending entry for the RFQ checker only", async () => {
  assert.deepEqual(toolJson(await callTool("add_triage_rfq", NEW_RFQ)), { status: "added" });
  assert.deepEqual(toolJson(await callTool("add_triage_rfq", NEW_RFQ)), { status: "duplicate" });
  // The tool takes no agent id, so a caller cannot choose one.
  assert.equal(await queued(), 1);
});

test("add_triage_rfq refuses an unlisted client and bad input", async () => {
  const start = await queued();
  const other = { ...NEW_RFQ, gmail_thread_id: "18fmcp02" };
  assert.match((await callTool("add_triage_rfq", other, UNLISTED)).content[0].text, /not allowed/);
  const reply = await rpc("tools/call", { name: "add_triage_rfq", arguments: { ...other, verdict: "accept" } });
  assert.ok(reply.error || reply.result.isError);
  assert.equal(await queued(), start);
});

const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list" };

test("tokens are refused unless signature, issuer, audience, expiry and client all check out", async () => {
  const flip = (t) => t.slice(0, -6) + (t.endsWith("AAAAAA") ? "BBBBBB" : "AAAAAA");
  const bad = {
    malformed: "not-a-jwt",
    bad_signature: flip(GOOD),
    wrong_key: await stranger.sign(claimsFor()),
    unsigned: `${Buffer.from('{"alg":"none"}').toString("base64url")}.${GOOD.split(".")[1]}.`,
    wrong_issuer: await signer.sign(claimsFor({ iss: "https://evil.supabase.co/auth/v1" })),
    wrong_audience: await signer.sign(claimsFor({ aud: "someone-else" })),
    expired: await signer.sign(claimsFor({ exp: nowSeconds() - 120 })),
    no_expiry: await signer.sign(claimsFor({ exp: undefined })),
    browser_session: await signer.sign(claimsFor({ client_id: undefined })),
  };
  for (const [name, token] of Object.entries(bad)) {
    // Supabase would say yes to these; the local checks must still refuse.
    const yes = (url, init) => (url.endsWith("/auth/v1/user") ? Response.json({}) : fakeSupabase(url, init));
    assert.equal((await post(LIST, token, yes)).status, 401, name);
  }
});

test("a well-signed token whose session Supabase has ended is refused", async () => {
  assert.equal((await post(LIST, await signer.sign(claimsFor({ session_id: "gone" })))).status, 401);
});

test("an unreachable key list is a 503, not a sign-out", async () => {
  const noKeys = (url, init) => (url.endsWith("jwks.json") ? new Response("x", { status: 500 }) : fakeSupabase(url, init));
  const other = { ...ENV, SUPABASE_URL: "https://other.supabase.co" };
  const res = await handleMcp(new Request(MCP_URL, { method: "POST", headers: { Authorization: `Bearer ${GOOD}` } }),
    other, noKeys, () => {});
  assert.equal(res.status, 503);
});

test("each request is logged with the reason, and never a token or tool input", async () => {
  logs.length = 0;
  await post(LIST, undefined);
  await post(LIST, await signer.sign(claimsFor({ exp: nowSeconds() - 120 })));
  await post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
    name: "log_run", arguments: { agent_id: "monitoring-test", status: "success", summary: "SECRET-SUMMARY" } } },
    GOOD, fakeSupabase, { "User-Agent": "Claude-User" });
  assert.deepEqual(logs.map((l) => [l.route, l.status, l.auth]),
    [["mcp", 401, "no_token"], ["mcp", 401, "expired"], ["mcp", 200, "ok"]]);
  assert.equal(logs[2].rpc, "tools/call");
  assert.equal(logs[2].tool, "log_run");
  assert.equal(logs[2].client, "claude-client");
  assert.equal(logs[2].userAgent, "Claude-User");
  const everything = JSON.stringify(logs);
  assert.ok(!everything.includes(GOOD.split(".")[2]));
  assert.doesNotMatch(everything, /SECRET-SUMMARY|eyJ|Bearer|owner|khalil/i);
});

test("log fields supplied by the caller are cleaned", async () => {
  logs.length = 0;
  await post({ jsonrpc: "2.0", id: 1, method: "evil\nFAKE LINE " + "x".repeat(500) }, GOOD);
  assert.doesNotMatch(logs[0].rpc, /\n| /);
  assert.ok(logs[0].rpc.length <= 60);
});

test("sign-in paths the app does not provide answer with JSON 404, not the app page", async () => {
  const lines = [];
  for (const path of ["/register", "/authorize", "/token", "/.well-known/oauth-authorization-server"]) {
    const res = notFoundResponse(new Request(`https://mc.example${path}`), (l) => lines.push(l));
    assert.equal(res.status, 404, path);
    assert.match(res.headers.get("Content-Type"), /application\/json/);
  }
  assert.equal(lines.length, 4);
});
