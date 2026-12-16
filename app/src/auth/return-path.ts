// Where sign-in returns to (acceptance matrix, Return paths). A return path is
// a same-origin path on an allowlist, with only that path's own parameters;
// anything else is refused, and unknown parameters and fragments are dropped.
// The emailed code is typed in the window that asked for it, so `next` is
// always on hand and nothing is remembered between tabs.

import { KINDS, TERM_KINDS } from "../catalog";

export const ACCOUNT_SECURITY_PATH = "/account/security";
export const ACCOUNT_PROVIDER_PATH = "/account/provider";
export const CONNECT_PATH = "/connect";

/** The step-up sign-in (email locked) that returns to `next` once the new code is typed. */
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
// The approve page's signed request, carried through sign-in so the person
// lands back on the same approval.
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

/** The sign-in page's address, returning to `current` when it is a path sign-in can return to. */
export function loginHref(current: string): string {
  const next = safeReturnPath(current);
  return next === undefined || next === "/" ? "/login" : `/login?next=${encodeURIComponent(next)}`;
}
