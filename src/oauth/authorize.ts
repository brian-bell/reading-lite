// GET /authorize. Until the redirect address is trusted (a signed client and
// an address it registered) a failure shows an error and never redirects, so
// the endpoint cannot be used to bounce a person to an arbitrary address. After
// that, failures go back to the app as RFC 6749 errors carrying iss (RFC 9207).
import type { Context } from "hono";
import { readAuthRoots } from "../control-plane/auth-root";
import { jsonAuth } from "../control-plane/auth-handlers";
import type { AppBindings } from "../middleware";
import { readClientId } from "./client";
import {
  connectBaseOf,
  hasRepeated,
  issuerOf,
  REQUEST_TTL_MS,
  redirectUriMatches,
  requestedScopes,
  resourceOf,
  resourcesAccepted,
} from "./policy";
import { signRequest } from "./request";
import { redirectToApp } from "./responses";
import { MAX_SIGNED_LENGTH } from "./signed";

const STATE_MAX = 512;

function errorPage(message: string): Response {
  const html = `<!doctype html><meta charset="utf-8"><title>Cannot connect</title><p>${message}</p>`;
  return new Response(html, {
    status: 400,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

export async function handleAuthorize(c: Context<AppBindings>, nowMs: number): Promise<Response> {
  const issuer = issuerOf(c.req.url);
  if (!issuer) return jsonAuth({ error: "not found" }, 404);
  if (!c.env.AUTH_ROOT_SECRET) return jsonAuth({ error: "auth misconfigured" }, 500);
  const roots = readAuthRoots(c.env);
  const params = new URL(c.req.url).searchParams;

  // A repeated field has no single meaning, so none is trusted.
  if (hasRepeated(params, ["client_id", "redirect_uri"])) {
    return errorPage("This request repeats a field. Start the connection again from the app.");
  }
  const clientId = params.get("client_id") ?? "";
  const client = await readClientId(roots, clientId);
  if (!client) return errorPage("This app is not registered with ReadingLite. Start the connection again from the app.");
  const redirectUri = params.get("redirect_uri") ?? "";
  if (!client.redirectUris.some((registered) => redirectUriMatches(registered, redirectUri))) {
    return errorPage("This app asked to return to an address it did not register. Start the connection again from the app.");
  }

  const state = hasRepeated(params, ["state"]) ? null : params.get("state");
  const fail = (error: string, description: string) =>
    redirectToApp(redirectUri, { error, error_description: description, state, iss: issuer });

  if (hasRepeated(params, ["state", "response_type", "code_challenge", "code_challenge_method", "scope"])) {
    return fail("invalid_request", "A field is repeated");
  }
  if (state !== null && state.length > STATE_MAX) return fail("invalid_request", "state is too long");
  if (params.get("response_type") !== "code") return fail("unsupported_response_type", "response_type must be code");
  const challenge = params.get("code_challenge") ?? "";
  if (params.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
    return fail("invalid_request", "A PKCE S256 code_challenge is required");
  }
  if (!resourcesAccepted(params, resourceOf(issuer))) {
    return fail("invalid_target", `resource must be ${resourceOf(issuer)}`);
  }
  const scopes = requestedScopes(params.get("scope"));
  if (!scopes) return fail("invalid_scope", "scope names a permission this server does not offer");

  const request = await signRequest(roots.authRoot, {
    clientId,
    redirectUri,
    state,
    codeChallenge: challenge,
    scopes,
    resource: resourceOf(issuer),
    issuer,
    expiresAtMs: nowMs + REQUEST_TTL_MS,
  });
  if (request.length > MAX_SIGNED_LENGTH) return fail("invalid_request", "The request is too large to approve");
  const connect = new URL("/connect", connectBaseOf(issuer, c.env));
  connect.searchParams.set("request", request);
  return new Response(null, { status: 302, headers: { location: connect.toString(), "cache-control": "no-store" } });
}
