// Where sign-in returns to (acceptance matrix, Return paths). A return path is
// a same-origin path on an allowlist, with only that path's own parameters;
// anything else is refused, and unknown parameters and fragments are dropped.
//
// The path is remembered in localStorage when a link is requested, because the
// emailed link opens in a new tab and never carries `next`. It is cleared when
// a later request has no safe path and whenever it is consumed. The legacy SPA
// remembered it whenever /login rendered, so a transient signed-out render
// after redemption stored it again (#369).

import { KINDS, TERM_KINDS } from "../catalog";

export const LOGIN_NEXT_STORAGE_KEY = "reading-lite.loginNext";
export const ACCOUNT_SECURITY_PATH = "/account/security";
export const ACCOUNT_PROVIDER_PATH = "/account/provider";
export const CONNECT_PATH = "/connect";

/** The step-up sign-in (email locked) that returns to `next` once the new link is opened. */
export function stepUpLoginHref(next: string = ACCOUNT_SECURITY_PATH): string {
  return `/login?step_up=1&next=${encodeURIComponent(next)}`;
}

export const STEP_UP_LOGIN_HREF = stepUpLoginHref();

const READING_PATH = /^\/readings\/[A-Za-z0-9_-]+$/;
const INBOX_ITEM_PATH = /^\/inbox\/[A-Za-z0-9_-]+$/;
const THREAD_PATH = /^\/threads\/[A-Za-z0-9_-]+$/;

// Candidates are parsed against a fixed origin: only a root-relative path
// resolves to it, so any host, scheme, or protocol-relative form is refused
// the same way on the server and in the browser.
const BASE = "https://return-path.invalid";

const LIBRARY_PARAMS = ["q", "tag", "offset"] as const;
const CARDS_PARAMS = ["card"] as const;
const CATALOG_PARAMS = ["kind", "q", "offset"] as const;
// The approve page's signed request, carried through the emailed sign-in link
// so the person lands back on the same approval.
const CONNECT_PARAMS = ["request"] as const;

function allowedParams(pathname: string): readonly string[] | undefined {
  if (pathname === "/" || pathname === "/desk") return [];
  if (pathname === "/library") return LIBRARY_PARAMS;
  if (pathname === "/cards") return CARDS_PARAMS;
  if (READING_PATH.test(pathname)) return ["view"];
  if (pathname === "/save" || pathname === "/inbox" || INBOX_ITEM_PATH.test(pathname)) return [];
  if (pathname === "/threads" || THREAD_PATH.test(pathname) || pathname === "/digest") return [];
  if (pathname === ACCOUNT_SECURITY_PATH || pathname === ACCOUNT_PROVIDER_PATH) return [];
  if (pathname === CONNECT_PATH) return CONNECT_PARAMS;
  return undefined;
}

function catalogParams(url: URL): readonly string[] {
  for (const kind of TERM_KINDS) {
    const name = KINDS[kind].param;
    if (url.searchParams.get(name)?.trim()) return [...CATALOG_PARAMS, name];
  }
  return CATALOG_PARAMS;
}

export function safeReturnPath(raw: string | null | undefined): string | undefined {
  if (raw == null) return undefined;
  const candidate = raw.trim();
  if (!candidate.startsWith("/") || candidate.startsWith("//") || candidate.includes("\\")) return undefined;
  let url: URL;
  try {
    url = new URL(candidate, BASE);
  } catch {
    return undefined;
  }
  if (url.origin !== BASE) return undefined;
  // The library's old address: `/` with its parameters is the library now.
  if (url.pathname === "/" && LIBRARY_PARAMS.some((name) => url.searchParams.get(name))) url.pathname = "/library";
  const allowed = url.pathname === "/catalog" ? catalogParams(url) : allowedParams(url.pathname);
  if (!allowed) return undefined;
  const kept = new URLSearchParams();
  for (const name of allowed) {
    const value = url.searchParams.get(name);
    if (value) kept.set(name, value);
  }
  const search = kept.toString();
  return search === "" ? url.pathname : `${url.pathname}?${search}`;
}

/** Sign-in link that returns to `current` when it is a path sign-in can return to. */
export function loginHref(current: string): string {
  const next = safeReturnPath(current);
  return next === undefined || next === "/" ? "/login" : `/login?next=${encodeURIComponent(next)}`;
}

// Storage can be unavailable (private modes, blocked site data). Sign-in still
// works; only the new-tab return falls back to the desk.
function storage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

/** On a link request: remember a safe path, or forget any earlier one. */
export function rememberReturnPath(raw: string | null | undefined): void {
  const safe = safeReturnPath(raw);
  try {
    if (safe === undefined) storage()?.removeItem(LOGIN_NEXT_STORAGE_KEY);
    else storage()?.setItem(LOGIN_NEXT_STORAGE_KEY, safe);
  } catch {
    // See storage().
  }
}

export function clearReturnPath(): void {
  try {
    storage()?.removeItem(LOGIN_NEXT_STORAGE_KEY);
  } catch {
    // See storage().
  }
}

/** After sign-in: the query path, else the stored one, else the desk. Always clears storage. */
export function consumeReturnPath(queryNext?: string | null): string {
  let stored: string | null = null;
  try {
    stored = storage()?.getItem(LOGIN_NEXT_STORAGE_KEY) ?? null;
  } catch {
    // See storage().
  }
  clearReturnPath();
  return safeReturnPath(queryNext) ?? safeReturnPath(stored) ?? "/";
}
