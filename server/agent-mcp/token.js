// Local checks on a Supabase access token: signature against the project's
// published keys (JWKS), issuer, audience, expiry, and that it was issued to an
// OAuth client. This does not see revoked sessions, so auth.js also asks
// Supabase. Uses only Web Crypto, so it runs on Cloudflare and in node tests.
//
// Supabase puts aud="authenticated" in its tokens. It does not bind them to the
// MCP URL (the OAuth "resource" parameter), so that cannot be checked here.
// The database allowlist decides which clients may use the tools.

const AUDIENCE = "authenticated";
const CLOCK_SKEW_SECONDS = 30;
const KEY_TTL_MS = 10 * 60 * 1000;
// Limits how often an unknown key id can force a fresh download.
const REFETCH_AFTER_MS = 60 * 1000;

const keyCache = new Map();

/** The key list could not be fetched: a server problem, not a bad token. */
export class KeysUnavailable extends Error {}

const fromBase64Url = (text) => {
  const base64 = text.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
};
const decodeJson = (text) => JSON.parse(new TextDecoder().decode(fromBase64Url(text)));

async function findKey(issuer, kid, fetchImpl, now) {
  const cached = keyCache.get(issuer);
  const hit = cached?.keys.find((k) => k.kid === kid);
  if (hit && now - cached.at < KEY_TTL_MS) return hit;
  if (cached && !hit && now - cached.at < REFETCH_AFTER_MS) return null;
  let keys;
  try {
    const res = await fetchImpl(`${issuer}/.well-known/jwks.json`, { headers: {} });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    keys = (await res.json()).keys;
    if (!Array.isArray(keys)) throw new Error("no keys");
  } catch {
    throw new KeysUnavailable();
  }
  keyCache.set(issuer, { keys, at: now });
  return keys.find((k) => k.kid === kid) ?? null;
}

/** Returns { claims } when every check passes, otherwise { reason }. */
export async function verifyToken(token, issuer, fetchImpl, now = Date.now()) {
  const parts = token.split(".");
  let header, claims, signature;
  try {
    if (parts.length !== 3) throw new Error("shape");
    header = decodeJson(parts[0]);
    claims = decodeJson(parts[1]);
    signature = fromBase64Url(parts[2]);
  } catch {
    return { reason: "malformed" };
  }
  // Only the asymmetric algorithm this project signs with; never "none" or HMAC.
  if (header?.alg !== "ES256") return { reason: "bad_algorithm" };

  const jwk = await findKey(issuer, header.kid, fetchImpl, now);
  if (!jwk) return { reason: "unknown_key" };
  let valid = false;
  try {
    const key = await crypto.subtle.importKey(
      "jwk", { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    valid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" }, key, signature, new TextEncoder().encode(`${parts[0]}.${parts[1]}`));
  } catch {
    valid = false;
  }
  if (!valid) return { reason: "bad_signature" };

  if (claims?.iss !== issuer) return { reason: "wrong_issuer" };
  if (![].concat(claims.aud ?? []).includes(AUDIENCE)) return { reason: "wrong_audience" };
  if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_SECONDS < now / 1000) return { reason: "expired" };
  if (!claims.client_id) return { reason: "not_oauth_client" };
  return { claims };
}
