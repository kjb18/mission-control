// Signs ES256 test tokens the way Supabase Auth does, with a throwaway key.
import { webcrypto } from "node:crypto";

const b64 = (value) => Buffer.from(value).toString("base64url");

export async function createSigner(kid) {
  const { publicKey, privateKey } = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = { ...(await webcrypto.subtle.exportKey("jwk", publicKey)), kid, alg: "ES256", use: "sig" };
  async function sign(claims) {
    const input = `${b64(JSON.stringify({ alg: "ES256", kid, typ: "JWT" }))}.${b64(JSON.stringify(claims))}`;
    const signature = await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, Buffer.from(input));
    return `${input}.${b64(signature)}`;
  }
  return { jwk, sign };
}
