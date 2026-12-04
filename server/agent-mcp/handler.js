// Mission Control's remote MCP server (stateless, one server per request).
import { createMcpHandler } from "@modelcontextprotocol/server";
import { authenticate, isConfigured, json } from "./auth.js";
import { buildServer } from "./tools.js";
import { buildConsoleServer } from "./console-tools.js";
import { clean, logLine, requestFields } from "./log.js";

export { protectedResourceResponse, notFoundResponse } from "./auth.js";

/** The MCP method and tool name, for the log. Tool arguments are not read out. */
async function describeCall(request) {
  if (request.method !== "POST") return {};
  try {
    const body = await request.clone().json();
    return { rpc: clean(body?.method), tool: body?.method === "tools/call" ? clean(body?.params?.name) : undefined };
  } catch {
    return {};
  }
}

export function handleMcp(request, env, fetchImpl = (url, init) => fetch(url, init), log = logLine) {
  return serve(request, env, fetchImpl, log, "mcp", buildServer);
}

/** The Barracks console: owner tools on a separate connector. */
export function handleConsole(request, env, fetchImpl = (url, init) => fetch(url, init), log = logLine) {
  return serve(request, env, fetchImpl, log, "console-mcp", buildConsoleServer);
}

async function serve(request, env, fetchImpl, log, route, build) {
  const entry = { route, ...requestFields(request) };
  const protocol = clean(request.headers.get("MCP-Protocol-Version"));
  const done = (res, extra) => {
    log({ ...entry, protocol, status: res.status, ...extra });
    return res;
  };

  if (!isConfigured(env)) return done(json({ error: "Server is not configured" }, 503), { auth: "not_configured" });
  const { token, claims, reason, response } = await authenticate(request, env, fetchImpl);
  if (response) return done(response, { auth: reason });

  // Read only after sign-in, so strangers cannot make the server parse a body.
  const call = { auth: reason, client: clean(claims.client_id), ...(await describeCall(request)) };
  try {
    const res = await createMcpHandler(() => build({ env, token, fetchImpl })).fetch(request);
    return done(res, call);
  } catch (e) {
    done({ status: 500 }, { ...call, error: clean(e?.name) });
    return json({ error: "Internal error" }, 500);
  }
}
