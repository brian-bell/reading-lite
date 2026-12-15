// RFC 7591 Dynamic Client Registration, stateless: the answer is a signed copy
// of the request. Apps often list grant types this server does not offer
// (refresh_token is the usual one); those are ignored and the answer states
// what is supported. A token_endpoint_auth_method other than none is refused.
import type { Context } from "hono";
import { readAuthRoots } from "../control-plane/auth-root";
import { jsonAuth } from "../control-plane/auth-handlers";
import type { AppBindings } from "../middleware";
import { mintClientId } from "./client";
import { cleanClientName, issuerOf, redirectUriAllowed, REDIRECT_URIS_MAX } from "./policy";
import { oauthError } from "./responses";
import { MAX_SIGNED_LENGTH } from "./signed";

export async function handleRegister(c: Context<AppBindings>): Promise<Response> {
  if (!issuerOf(c.req.url)) return jsonAuth({ error: "not found" }, 404);
  if (!c.env.AUTH_ROOT_SECRET) return jsonAuth({ error: "auth misconfigured" }, 500);
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return oauthError("invalid_client_metadata", "The body must be a JSON object.");
  }
  const meta = body as Record<string, unknown>;
  const uris = meta.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > REDIRECT_URIS_MAX || !uris.every((u) => typeof u === "string")) {
    return oauthError("invalid_redirect_uri", `redirect_uris must list 1 to ${REDIRECT_URIS_MAX} addresses.`);
  }
  const redirectUris = [...new Set(uris as string[])];
  if (!redirectUris.every(redirectUriAllowed)) {
    return oauthError("invalid_redirect_uri", "A redirect address is not one this server sends a key to.");
  }
  const method = meta.token_endpoint_auth_method;
  if (method !== undefined && method !== "none") {
    return oauthError("invalid_client_metadata", "Only token_endpoint_auth_method none is supported.");
  }
  const name = cleanClientName(meta.client_name);
  const clientId = await mintClientId(readAuthRoots(c.env).authRoot, { name, redirectUris });
  // Characters JSON escapes to six bytes (control characters, lone
  // surrogates) can push five callbacks past what the verifier reads back,
  // which would make every later request from this client unverifiable.
  if (clientId.length > MAX_SIGNED_LENGTH) {
    return oauthError("invalid_redirect_uri", "The redirect addresses are too long once encoded.");
  }
  return jsonAuth(
    {
      client_id: clientId,
      client_name: name,
      redirect_uris: redirectUris,
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    201,
    { pragma: "no-cache" },
  );
}
