// Sign-in for the agent MCP server. Supabase Auth is the OAuth server; this
// side only points clients to it and asks it whether a token is genuine.
// Who may do what is decided in the database (migrations 0029 and 0031).

const METADATA_PATH = "/.well-known/oauth-protected-resource";
export const MCP_PATH = "/api/mcp";

export const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

export const isConfigured = (env) => Boolean(env.SUPABASE_URL && env.SUPABASE_ANON_KEY);

const supabaseBase = (env) => env.SUPABASE_URL.replace(/\/+$/, "");

/** OAuth protected resource metadata (RFC 9728). */
export function protectedResourceResponse(request, env) {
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

/** Returns { token } for a genuine token, otherwise { response } to send back. */
export async function authenticate(request, env, fetchImpl) {
  const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get("Authorization") ?? "");
  if (!match) return { response: signInRequired(request) };
  const token = match[1];
  let res;
  try {
    res = await fetchImpl(`${supabaseBase(env)}/auth/v1/user`, {
      headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` },
    });
  } catch {
    return { response: unavailable() };
  }
  if (res.ok) return { token };
  // Only a real rejection is a 401: a 401 makes Claude refresh or drop its sign-in.
  return { response: res.status === 401 || res.status === 403 ? signInRequired(request) : unavailable() };
}
