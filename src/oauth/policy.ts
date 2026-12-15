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
// Browsers also let any website register a handler for web+ schemes and for the
// protocols below (registerProtocolHandler), so a key sent there could reach a
// web page rather than an installed app.
const REFUSED_SCHEMES = new Set([
  "javascript:", "data:", "vbscript:", "file:", "blob:", "about:", "ftp:", "ftps:", "sftp:", "ws:", "wss:",
  "bitcoin:", "geo:", "im:", "irc:", "ircs:", "magnet:", "mailto:", "matrix:", "mms:", "news:", "nntp:",
  "openpgp4fpr:", "sip:", "sms:", "smsto:", "ssh:", "tel:", "urn:", "webcal:", "wtai:", "xmpp:",
]);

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
  return (
    /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) && !url.protocol.startsWith("web+") && !REFUSED_SCHEMES.has(url.protocol)
  );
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

/**
 * Where a key goes, as the approve page and the key's name show it. A native
 * app is named by its scheme, never by a host that looks like a website.
 */
export function redirectLabel(uri: string): string {
  const url = parseRedirect(uri);
  if (!url) return "unknown";
  if (url.protocol === "http:" || url.protocol === "https:") return url.hostname;
  return `${url.protocol}// app`;
}

/**
 * Requested scopes in canonical order: every scope when none is requested, null
 * when any requested scope is unknown or the list is empty. An unknown request
 * is refused rather than widened to every permission.
 */
export function requestedScopes(raw: string | null): ApiScope[] | null {
  if (raw === null) return [...OAUTH_SCOPES];
  const words = raw.split(/\s+/).filter(Boolean);
  if (words.length === 0 || !words.every((w) => (OAUTH_SCOPES as readonly string[]).includes(w))) return null;
  return OAUTH_SCOPES.filter((scope) => words.includes(scope));
}

/**
 * Whether a request that arrived at requestUrl may be served for a code or
 * request issued by `issuer`: the same public origin, or any loopback origin
 * (the local frontend proxy reaches the Worker under another loopback port).
 */
export function servesIssuer(requestUrl: string, issuer: string): boolean {
  const here = issuerOf(requestUrl);
  if (!here) return false;
  if (isPublicWebOrigin(here)) return here === issuer;
  const origin = originOfUrl(issuer);
  return origin !== null && isLoopbackHost(new URL(origin).hostname);
}

/** True when any of the named fields appears more than once. */
export function hasRepeated(params: URLSearchParams, names: readonly string[]): boolean {
  return names.some((name) => params.getAll(name).length > 1);
}

/** True when every resource value names the one resource this server protects. */
export function resourcesAccepted(params: URLSearchParams, resource: string): boolean {
  return params.getAll("resource").every((value) => value === resource);
}

export function cleanClientName(raw: unknown): string {
  const text = typeof raw === "string" ? raw.replace(/[^\x20-\x7E]/g, " ").replace(/\s+/g, " ").trim() : "";
  return (text || "MCP app").slice(0, CLIENT_NAME_MAX);
}
