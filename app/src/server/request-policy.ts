import { isPublicPath } from "../public-paths";
import { strictTransportSecurity } from "./http-upgrade.ts";

export { httpsRedirect } from "./http-upgrade.ts";

// Request rules from ADR 0003 (Routing, Rendering and caching).
//
// The frontend never renders or proxies a backend path. If a misconfigured
// route delivers one here, it answers 404 so the fault is visible.
//
// Authenticated HTML is private and uncacheable. Public pages (legal notices
// and the sample library, public-paths.ts) carry no identity, so they are left
// off that cache directive and may be prerendered or cached.
// Every rendered response carries the content-security policy the Source view
// needs (design spec, Source content). Hashed static assets never reach this
// code; Workers Assets serves them with the headers in public/_headers.

export const HTML_CACHE_CONTROL = "private, no-store";

/**
 * Images: the page's own, remote `https:` ones a reader chose to load in the
 * Source view, and the `data:` SVG behind the theme's grain token
 * (styles/tokens.css) — and nothing broader. `frame-ancestors 'none'` keeps
 * the approve page (an action that creates an API key) out of any frame.
 * Beyond those two, a full
 * policy needs script nonces through the router's SSR options and Turnstile's
 * frame and script origins, which is its own change.
 */
export const CONTENT_SECURITY_POLICY = "img-src 'self' https: data:; frame-ancestors 'none'";

function hasPathPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

export function isBackendPath(pathname: string): boolean {
  return (
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname === "/health" ||
    // Mirrors the backend's `host/mcp*` route pattern, a plain prefix match.
    pathname.startsWith("/mcp") ||
    hasPathPrefix(pathname, "/.well-known/oauth-authorization-server") ||
    hasPathPrefix(pathname, "/.well-known/oauth-protected-resource") ||
    hasPathPrefix(pathname, "/.well-known/openid-configuration") ||
    hasPathPrefix(pathname, "/register") ||
    hasPathPrefix(pathname, "/authorize") ||
    hasPathPrefix(pathname, "/token") ||
    hasPathPrefix(pathname, "/sse") ||
    hasPathPrefix(pathname, "/.well-known/mcp.json") ||
    hasPathPrefix(pathname, "/.well-known/oauth-authorization-server.json")
  );
}

export function backendPathResponse(): Response {
  return new Response("Not found", {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
}

export function withResponsePolicy(response: Response, pathname = "", requestUrl = ""): Response {
  const headers = new Headers(response.headers);
  if (isPublicPath(pathname)) {
    // Do not mark public HTML private/no-store (ADR 0003). Drop a
    // framework default so a shared cache or prerender is allowed.
    headers.delete("Cache-Control");
  } else {
    headers.set("Cache-Control", HTML_CACHE_CONTROL);
  }
  headers.set("Content-Security-Policy", CONTENT_SECURITY_POLICY);
  const hsts = strictTransportSecurity(requestUrl);
  if (hsts) headers.set("Strict-Transport-Security", hsts);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
