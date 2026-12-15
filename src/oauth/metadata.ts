import type { Context } from "hono";
import { jsonAuth } from "../control-plane/auth-handlers";
import type { AppBindings } from "../middleware";
import { issuerOf, OAUTH_SCOPES, resourceOf } from "./policy";

function notFound(): Response {
  return jsonAuth({ error: "not found" }, 404);
}

// Metadata is public and identical for every caller, so unlike the rest of
// the auth surface it may be cached briefly.
function publicJson(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "public, max-age=300" },
  });
}

/** RFC 9728. The same document answers /.well-known/oauth-protected-resource and its /mcp variant. */
export function handleProtectedResourceMetadata(c: Context<AppBindings>): Response {
  const issuer = issuerOf(c.req.url);
  if (!issuer) return notFound();
  return publicJson({
    resource: resourceOf(issuer),
    authorization_servers: [issuer],
    scopes_supported: [...OAUTH_SCOPES],
    bearer_methods_supported: ["header"],
    resource_name: "ReadingLite",
  });
}

/** RFC 8414, with RFC 9207's iss parameter advertised. */
export function handleAuthorizationServerMetadata(c: Context<AppBindings>): Response {
  const issuer = issuerOf(c.req.url);
  if (!issuer) return notFound();
  return publicJson({
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [...OAUTH_SCOPES],
    authorization_response_iss_parameter_supported: true,
  });
}

/** The challenge a 401 on /mcp carries, so an app can find the metadata. */
export function mcpChallengeFor(requestUrl: string): string | null {
  const issuer = issuerOf(requestUrl);
  return issuer ? `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource/mcp"` : null;
}
