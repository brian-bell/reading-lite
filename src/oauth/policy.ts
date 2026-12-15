// What the OAuth server accepts: which host it answers on, which redirect URIs
// an app may register, and how a requested redirect matches a registered one.
// ADR 0007 records the redirect rule; widening it is a change to this file.
import type { Env } from "../index";
import { isLoopbackHost, isPublicWebOrigin, originOfUrl } from "../control-plane/origin";
import { API_SCOPES, type ApiScope } from "../control-plane/principal";

export const OAUTH_SCOPES: readonly ApiScope[] = API_SCOPES;
export const REQUEST_TTL_MS = 10 * 60 * 1000;
export const CODE_TTL_MS = 5 * 60 * 1000;
export const CLIENT_NAME_MAX = 60;
export const REDIRECT_URIS_MAX = 5;
const REDIRECT_URI_MAX_LENGTH = 300;

/**
 * The origin this server speaks for: the request's own, when it is one of the
 * configured public origins or a loopback address (local development).
 * Anything else, such as a workers.dev name, answers nothing, so the metadata
 * never advertises a host the project does not serve.
 */
export function issuerOf(requestUrl: string): string | null {
  const origin = originOfUrl(requestUrl);
  if (!origin) return null;
  if (isPublicWebOrigin(origin)) return origin;
  const url = new URL(origin);
  return isLoopbackHost(url.hostname) ? origin : null;
}

export function resourceOf(issuer: string): string {
  return `${issuer}/mcp`;
}

/**
 * The page that asks the person to approve. A public host serves it itself;
 * local development serves it from the frontend dev server, not the Worker.
 */
export function connectBaseOf(issuer: string, env: Pick<Env, "WEB_BASE_URL">): string {
  if (isPublicWebOrigin(issuer)) return issuer;
  const web = env.WEB_BASE_URL ? originOfUrl(env.WEB_BASE_URL) : null;
  return web && isLoopbackHost(new URL(web).hostname) ? web : issuer;
}

const WEB_CALLBACKS: ReadonlyArray<{ host: string; path: RegExp }> = [
  { host: "claude.ai", path: /^\/api\/mcp\/auth_callback$/ },
  { host: "claude.com", path: /^\/api\/mcp\/auth_callback$/ },
  { host: "chatgpt.com", path: /^\/connector_platform_oauth_redirect$/ },
  { host: "chatgpt.com", path: /^\/connector\/oauth\/[A-Za-z0-9_-]+$/ },
];

// Schemes that run code or reach other protocols rather than hand a result to
// an installed app.
const REFUSED_SCHEMES = new Set(["javascript:", "data:", "vbscript:", "file:", "blob:", "about:", "ftp:", "ws:", "wss:"]);

function parseRedirect(uri: string): URL | null {
  if (uri.length > REDIRECT_URI_MAX_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return null;
  }
  if (url.hash || url.username || url.password) return null;
  return url;
}

/** The listed-apps rule: Claude and ChatGPT callbacks, loopback http, and app schemes. */
export function redirectUriAllowed(uri: string): boolean {
  const url = parseRedirect(uri);
  if (!url) return false;
  if (url.protocol === "https:") {
    return !url.port && !url.search && WEB_CALLBACKS.some((cb) => cb.host === url.hostname && cb.path.test(url.pathname));
  }
  if (url.protocol === "http:") return isLoopbackHost(url.hostname);
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) && !REFUSED_SCHEMES.has(url.protocol);
}

/** Exact match, except that a loopback redirect may differ in port (RFC 8252 section 7.3). */
export function redirectUriMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  const a = parseRedirect(registered);
  const b = parseRedirect(requested);
  if (!a || !b) return false;
  if (a.protocol !== "http:" || b.protocol !== "http:") return false;
  return (
    isLoopbackHost(a.hostname) &&
    a.hostname === b.hostname &&
    a.pathname === b.pathname &&
    a.search === b.search
  );
}

/** Where a key goes, as the approve page and the key's name show it. */
export function redirectLabel(uri: string): string {
  const url = parseRedirect(uri);
  if (!url) return "unknown";
  if (url.protocol === "http:" || url.protocol === "https:") return url.hostname;
  return url.host || url.protocol;
}

/** Requested scopes the server knows, in canonical order; every scope when none is requested. */
export function requestedScopes(raw: string | null): ApiScope[] {
  if (raw === null) return [...OAUTH_SCOPES];
  const wanted = new Set(raw.split(/\s+/).filter(Boolean));
  const known = OAUTH_SCOPES.filter((scope) => wanted.has(scope));
  return known.length > 0 ? known : [...OAUTH_SCOPES];
}

export function cleanClientName(raw: unknown): string {
  const text = typeof raw === "string" ? raw.replace(/[^\x20-\x7E]/g, " ").replace(/\s+/g, " ").trim() : "";
  return (text || "MCP app").slice(0, CLIENT_NAME_MAX);
}
