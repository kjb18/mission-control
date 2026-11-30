// Sign-in for the agent MCP server. Supabase Auth is the OAuth server; this
// side points clients to it and checks each token: locally (token.js), then
// with Supabase so that ended sessions are refused. Who may do what is decided
// in the database (migrations 0029 and 0031).
import { KeysUnavailable, verifyToken } from "./token.js";
import { clean, logLine, requestFields } from "./log.js";

const METADATA_PATH = "/.well-known/oauth-protected-resource";
export const MCP_PATH = "/api/mcp";

export const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

export const isConfigured = (env) => Boolean(env.SUPABASE_URL && env.SUPABASE_ANON_KEY);

const supabaseBase = (env) => env.SUPABASE_URL.replace(/\/+$/, "");

/** OAuth protected resource metadata (RFC 9728). */
export function protectedResourceResponse(request, env, log = logLine) {
  const res = metadata(request, env);
  log({ route: "resource-metadata", path: clean(new URL(request.url).pathname, 120), status: res.status, ...requestFields(request) });
  return res;
}

/**
 * For sign-in paths this app does not serve. Without it the single-page app
 * answers 200 with HTML, which can mislead a client that probes them.
 */
export function notFoundResponse(request, log = logLine) {
  log({ route: "not-found", path: clean(new URL(request.url).pathname, 120), status: 404, ...requestFields(request) });
  return json({ error: "Not found" }, 404);
}

function metadata(request, env) {
  const url = new URL(request.url);
  const suffix = url.pathname.slice(METADATA_PATH.length).replace(/\/+$/, "");
  if (suffix !== "" && suffix !== MCP_PATH) return json({ error: "Not found" }, 404);
  if (!isConfigured(env)) return json({ error: "Server is not configured" }, 503);
  return json({
    // Must equal the URL typed into the Claude connector.
    resource: `${url.origin}${MCP_PATH}`,
    authorization_servers: [`${supabaseBase(env)}/auth/v1`],
    scopes_supported: ["email"],
    bearer_methods_supported: ["header"],
  });
}

const signInRequired = (request) =>
  json({ error: "Sign in required" }, 401, {
    "WWW-Authenticate": `Bearer resource_metadata="${new URL(request.url).origin}${METADATA_PATH}${MCP_PATH}"`,
  });

const unavailable = () => json({ error: "Sign-in service is unavailable" }, 503);

/**
 * Returns { token, claims, reason: "ok" } for a good token, otherwise
 * { response, reason } with the reply to send and why.
 */
export async function authenticate(request, env, fetchImpl) {
  const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get("Authorization") ?? "");
  if (!match) return { response: signInRequired(request), reason: "no_token" };
  const token = match[1];
  const issuer = `${supabaseBase(env)}/auth/v1`;
  try {
    const { claims, reason } = await verifyToken(token, issuer, fetchImpl);
    if (!claims) return { response: signInRequired(request), reason };
    const res = await fetchImpl(`${issuer}/user`, {
      headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` },
    });
    if (res.ok) return { token, claims, reason: "ok" };
    // Only a real rejection is a 401: a 401 makes Claude refresh or drop its sign-in.
    return res.status === 401 || res.status === 403
      ? { response: signInRequired(request), reason: "session_rejected" }
      : { response: unavailable(), reason: "auth_unavailable" };
  } catch (e) {
    return { response: unavailable(), reason: e instanceof KeysUnavailable ? "keys_unavailable" : "auth_unavailable" };
  }
}
