// Signed, stateless values for the OAuth flow: a client id (the registered
// name and redirect URIs) and an approve-page request (what /authorize
// validated). Each is `<tag>.<base64url JSON>.<hex HMAC>`, keyed from the auth
// root under its own domain, so a value minted for one purpose never verifies
// as another. The previous root is accepted so a rotation does not invalidate
// registered apps or requests in flight.
import { deriveHmacKey, hmacHex, timingSafeEqualHex, type AuthKeyDomain, type AuthRoot } from "../control-plane/crypto";

// An approve-page request nests a client id (up to five 300-character
// callbacks) beside its own callback and a 512-character state; the ceiling
// leaves room for that largest accepted request.
export const MAX_SIGNED_LENGTH = 8192;
const MAC_HEX = /^[0-9a-f]{64}$/;

export function b64urlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  const padded = text.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(text.length / 4) * 4, "=");
  try {
    return Uint8Array.from(atob(padded), (ch) => ch.charCodeAt(0));
  } catch {
    return null;
  }
}

export async function signValue(root: AuthRoot, domain: AuthKeyDomain, tag: string, value: unknown): Promise<string> {
  const body = b64urlEncode(new TextEncoder().encode(JSON.stringify(value)));
  const mac = await hmacHex(await deriveHmacKey(root, domain), `${tag}.${body}`);
  return `${tag}.${body}.${mac}`;
}

/** The signed JSON value, or null when the text is malformed or its signature does not verify. */
export async function verifyValue(
  roots: { authRoot: AuthRoot; previousAuthRoot?: AuthRoot },
  domain: AuthKeyDomain,
  tag: string,
  text: string,
): Promise<unknown | null> {
  if (text.length > MAX_SIGNED_LENGTH) return null;
  const parts = text.split(".");
  if (parts.length !== 3 || parts[0] !== tag) return null;
  const [, body, mac] = parts as [string, string, string];
  if (!MAC_HEX.test(mac)) return null;
  let verified = false;
  for (const root of [roots.authRoot, roots.previousAuthRoot]) {
    if (!root) continue;
    const expected = await hmacHex(await deriveHmacKey(root, domain), `${tag}.${body}`);
    if (timingSafeEqualHex(expected, mac)) verified = true;
  }
  if (!verified) return null;
  const bytes = b64urlDecode(body);
  if (!bytes) return null;
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
}
