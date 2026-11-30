// Mission Control's remote MCP server (stateless, one server per request).
import { createMcpHandler } from "@modelcontextprotocol/server";
import { authenticate, isConfigured, json } from "./auth.js";
import { buildServer } from "./tools.js";

export { protectedResourceResponse } from "./auth.js";

export async function handleMcp(request, env, fetchImpl = (url, init) => fetch(url, init)) {
  if (!isConfigured(env)) return json({ error: "Server is not configured" }, 503);
  const { token, response } = await authenticate(request, env, fetchImpl);
  if (response) return response;
  return createMcpHandler(() => buildServer({ env, token, fetchImpl })).fetch(request);
}
