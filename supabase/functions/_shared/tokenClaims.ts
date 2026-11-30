// Reads claims from a JWT that Supabase Auth has ALREADY verified. This does
// not check signatures. No imports, so `node --test` can load it too.

/**
 * True only for a normal sign-in session. OAuth client tokens (agent
 * connectors) carry the owner's email plus a client_id claim, and must never
 * pass an owner check. Unreadable tokens are rejected.
 */
export function isDirectSessionToken(token: string): boolean {
  try {
    const part = token.split(".")[1] ?? "";
    const base64 = part.replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(base64.padEnd(Math.ceil(base64.length / 4) * 4, "=")), (c) => c.charCodeAt(0));
    const claims = JSON.parse(new TextDecoder().decode(bytes));
    if (!claims || typeof claims !== "object" || Array.isArray(claims)) return false;
    return claims.client_id === undefined || claims.client_id === null;
  } catch {
    return false;
  }
}
