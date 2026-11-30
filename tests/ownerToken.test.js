import { test } from "node:test";
import assert from "node:assert/strict";
import { isDirectSessionToken } from "../supabase/functions/_shared/tokenClaims.ts";

const jwt = (claims) => `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.y`;

test("a normal sign-in token is a direct session", () => {
  assert.equal(isDirectSessionToken(jwt({ email: "a@b.c", sub: "1" })), true);
});

test("an OAuth client token is not a direct session", () => {
  assert.equal(isDirectSessionToken(jwt({ email: "a@b.c", client_id: "claude-client" })), false);
});

test("an empty client_id still counts as an OAuth client token", () => {
  assert.equal(isDirectSessionToken(jwt({ client_id: "" })), false);
});

test("an unreadable token is rejected", () => {
  for (const bad of ["", "abc", "a.!!!.c", `x.${Buffer.from("[1]").toString("base64url")}.y`, "x.bnVsbA.y"]) {
    assert.equal(isDirectSessionToken(bad), false, bad);
  }
});

test("payloads with non-ASCII text decode", () => {
  assert.equal(isDirectSessionToken(jwt({ name: "Peña ñ 🚀" })), true);
});
