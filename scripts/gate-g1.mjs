// Gate G1 security check: what can an OAuth client token do?
//
// Signs in through a TEMPORARY public OAuth client that is NOT on the agent
// allowlist, then tries to reach data it must not reach. Tokens are held in
// memory only and never printed. Delete the temporary client afterwards.
//
// Usage:
//   SUPABASE_URL=... SUPABASE_ANON_KEY=... GATE_CLIENT_ID=... node scripts/gate-g1.mjs
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";

const BASE = (process.env.SUPABASE_URL ?? "").replace(/\/+$/, "");
const ANON = process.env.SUPABASE_ANON_KEY;
const CLIENT_ID = process.env.GATE_CLIENT_ID;
const PORT = 8976;
const REDIRECT = `http://localhost:${PORT}/callback`;

if (!BASE || !ANON || !CLIENT_ID) {
  console.error("Set SUPABASE_URL, SUPABASE_ANON_KEY and GATE_CLIENT_ID first.");
  process.exit(2);
}

const b64url = (buf) => buf.toString("base64url");
const verifier = b64url(randomBytes(32));
const state = b64url(randomBytes(16));

const waitForCode = () =>
  new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url, REDIRECT);
      if (url.pathname !== "/callback") return res.writeHead(404).end();
      res.writeHead(200, { "Content-Type": "text/plain" }).end("Done. Return to the terminal.");
      server.close();
      if (url.searchParams.get("state") !== state) return reject(new Error("State mismatch."));
      const code = url.searchParams.get("code");
      return code ? resolve(code) : reject(new Error(url.searchParams.get("error_description") ?? "Sign-in was denied."));
    });
    server.on("error", reject);
    server.listen(PORT, "127.0.0.1");
    const authorize = new URL(`${BASE}/auth/v1/oauth/authorize`);
    authorize.search = new URLSearchParams({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      scope: "email",
      state,
      code_challenge: b64url(createHash("sha256").update(verifier).digest()),
      code_challenge_method: "S256",
    });
    console.log(`\nOpen this address, sign in and approve (a warning is expected):\n\n${authorize}\n`);
  });

async function getToken(code) {
  const res = await fetch(`${BASE}/auth/v1/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id: CLIENT_ID,
      code_verifier: verifier,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    throw new Error(`Token exchange failed: ${res.status} ${body.error_description ?? body.error ?? body.msg ?? ""}`);
  }
  return body.access_token;
}

let failures = 0;
const report = (label, pass, detail) => {
  if (!pass) failures += 1;
  console.log(`${pass ? "PASS" : "FAIL"}  ${label}  (${detail})`);
};

async function main() {
  const token = await getToken(await waitForCode());
  const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString());
  report("token is marked as an OAuth client token", claims.client_id === CLIENT_ID, "client_id claim");

  const call = async (path, init = {}) => {
    const res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: { apikey: ANON, Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...init.headers },
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  // app_settings always holds one row, so an empty answer means it is hidden.
  for (const table of ["app_settings", "deals", "rfqs", "suppliers", "contacts", "invoices", "agents"]) {
    const r = await call(`/rest/v1/${table}?select=*&limit=1`);
    const hidden = Array.isArray(r.body) ? r.body.length === 0 : r.status >= 400;
    report(`cannot read ${table}`, hidden, `HTTP ${r.status}`);
  }

  const insert = await call("/rest/v1/agent_oauth_clients", {
    method: "POST",
    body: JSON.stringify({ client_id: "gate-g1-probe", label: "must not be saved" }),
  });
  report("cannot add itself to the allowlist", insert.status >= 400, `HTTP ${insert.status}`);

  const rpc = await call("/rest/v1/rpc/agent_get_config", {
    method: "POST",
    body: JSON.stringify({ p_agent_id: "monitoring-test" }),
  });
  report("unlisted client cannot use agent functions", rpc.status >= 400, `HTTP ${rpc.status}`);

  const files = await call("/storage/v1/object/list/deal-documents", {
    method: "POST",
    body: JSON.stringify({ prefix: "", limit: 1 }),
  });
  report("cannot list deal documents", files.status >= 400 || files.body?.length === 0, `HTTP ${files.status}`);

  for (const fn of ["clickup-proxy", "google-calendar-proxy", "google-calendar-auth", "parse-rfq",
                    "render-quotation", "send-invoice", "generate-learning-module"]) {
    // An empty body does nothing even if a function wrongly let the token in.
    const r = await call(`/functions/v1/${fn}`, { method: "POST", body: "{}" });
    report(`${fn} refuses the token`, r.status === 401, `HTTP ${r.status}`);
  }

  // Account changes. Values are deliberately invalid so nothing can change:
  // 401 or 403 means blocked; a validation error means the token got that far.
  console.log("\nAccount API (FAIL means a connector token could attempt this change):");
  for (const [label, body] of [["password change", { password: "x" }], ["email change", { email: "not-an-email" }]]) {
    const r = await call("/auth/v1/user", { method: "PUT", body: JSON.stringify(body) });
    report(`${label} is blocked`, r.status === 401 || r.status === 403,
      `HTTP ${r.status} ${r.body?.error_code ?? ""}`.trim());
  }
  const meta = await call("/auth/v1/user", { method: "PUT", body: JSON.stringify({ data: { gate_g1_probe: "1" } }) });
  report("profile data change is blocked", meta.status === 401 || meta.status === 403, `HTTP ${meta.status}`);
  if (meta.status === 200) {
    await call("/auth/v1/user", { method: "PUT", body: JSON.stringify({ data: { gate_g1_probe: null } }) });
  }

  console.log(failures ? `\n${failures} check(s) failed. Stop and review before going on.` : "\nAll checks passed.");
  console.log("Now delete the temporary OAuth client in Supabase.");
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(2);
});
