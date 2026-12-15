import { jsonAuth } from "../control-plane/auth-handlers";

/** RFC 6749 section 5.2 error body; every OAuth answer is uncacheable. */
export function oauthError(error: string, description: string, status = 400): Response {
  return jsonAuth({ error, error_description: description }, status, { pragma: "no-cache" });
}

/** The redirect that ends an authorization request, success or refusal (RFC 9207: iss on both). */
export function redirectToApp(redirectUri: string, params: Record<string, string | null | undefined>): Response {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value != null) url.searchParams.set(key, value);
  }
  return new Response(null, { status: 302, headers: { location: url.toString(), "cache-control": "no-store" } });
}
