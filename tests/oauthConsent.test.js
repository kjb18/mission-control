import { test } from "node:test";
import assert from "node:assert/strict";
import { redirectHost, consentWarnings } from "../src/lib/oauthConsent.js";

const claude = { redirect_uri: "https://claude.ai/api/mcp/auth_callback", client: { id: "c1", name: "Claude" } };

test("shows the host the sign-in will be sent back to", () => {
  assert.equal(redirectHost(claude.redirect_uri), "claude.ai");
  assert.equal(redirectHost("not a url"), "an unreadable address");
});

test("an allowed Claude client has no warnings", () => {
  assert.deepEqual(consentWarnings(claude, true), []);
});

test("warns when the client is not on the allowed list", () => {
  const [w] = consentWarnings(claude, false);
  assert.match(w, /neither your agent list nor your Barracks list/);
});

test("warns when the sign-in goes anywhere other than claude.ai over https", () => {
  for (const redirect_uri of [
    "https://claude.ai.evil.example/cb", "http://claude.ai/api/mcp/auth_callback", "http://localhost:3000/cb", "junk",
  ]) {
    const warnings = consentWarnings({ ...claude, redirect_uri }, true);
    assert.equal(warnings.length, 1, redirect_uri);
    assert.match(warnings[0], /not claude\.ai/, redirect_uri);
  }
});
