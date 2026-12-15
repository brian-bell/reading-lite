// The two session-only endpoints behind the approve page. The page itself
// lives in app/ and decides nothing: it reads what to show from GET
// /api/oauth/request and sends the person's choice to POST /api/oauth/consent,
// and the signed request is the only source of the app, address and scopes.
import type { Context } from "hono";
import { z } from "zod";
import { readAuthRoots } from "../control-plane/auth-root";
import { jsonAuth, type AuthRuntime } from "../control-plane/auth-handlers";
import { logAuthEvent } from "../control-plane/auth-log";
import { KEY_CHANGE_AUTH_WINDOW_MS, MAX_ACTIVE_TOKENS, TOKEN_MAX_TTL_MS } from "../control-plane/constants";
import { deriveHmacKey, hmacHex } from "../control-plane/crypto";
import { mintSecretHex } from "../control-plane/credential";
import { fromSql, type ControlPlaneDb } from "../control-plane/db";
import { fromTimestamp, toTimestamp } from "../control-plane/pg-time";
import { isRecentAuth, principalHasRecentAuth } from "../control-plane/recent-auth";
import type { AppBindings } from "../middleware";
import { readClientId } from "./client";
import { CODE_TTL_MS, redirectLabel, redirectUriMatches, servesIssuer } from "./policy";
import { readRequest, type AuthorizationRequest } from "./request";
import { redirectToApp } from "./responses";

const INVALID_REQUEST = { error: "invalid_request", error_description: "This request is invalid or has expired." };

// Expired and used codes are kept past their expiry so that presenting a
// used code can still find and revoke its key. A key lives TOKEN_MAX_TTL_MS, so
// a row older than that plus a margin can no longer revoke anything.
const CODE_RETENTION_MS = TOKEN_MAX_TTL_MS + CODE_TTL_MS + 24 * 60 * 60 * 1000;

async function loadRequest(c: Context<AppBindings>, raw: unknown, nowMs: number) {
  if (typeof raw !== "string") return null;
  const roots = readAuthRoots(c.env);
  const request = await readRequest(roots, raw, nowMs);
  if (!request || !servesIssuer(c.req.url, request.issuer)) return null;
  // The client id is signed too, but its redirect list is what the request's
  // address must still belong to.
  const client = await readClientId(roots, request.clientId);
  if (!client || !client.redirectUris.some((registered) => redirectUriMatches(registered, request.redirectUri))) {
    return null;
  }
  return { request, client };
}

async function activeKeyCount(db: ControlPlaneDb, userId: string, nowMs: number): Promise<number> {
  const row = await db.first<{ n: number }>(
    "SELECT COUNT(*)::int AS n FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?",
    userId,
    toTimestamp(nowMs),
  );
  return row?.n ?? 0;
}

/** GET /api/oauth/request?request=… : what the approve page shows. */
export async function handleOAuthRequestPreview(c: Context<AppBindings>, nowMs: number): Promise<Response> {
  const principal = c.get("principal");
  const loaded = await loadRequest(c, c.req.query("request"), nowMs);
  if (!loaded) return jsonAuth(INVALID_REQUEST, 400);
  return jsonAuth(
    {
      client_name: loaded.client.name,
      destination: redirectLabel(loaded.request.redirectUri),
      scopes: loaded.request.scopes,
      expires_at_ms: loaded.request.expiresAtMs,
      recent_auth: principalHasRecentAuth(principal, nowMs, KEY_CHANGE_AUTH_WINDOW_MS),
      at_key_limit: (await activeKeyCount(fromSql(c.get("sql")), String(principal.userId), nowMs)) >= MAX_ACTIVE_TOKENS,
    },
    200,
  );
}

const ConsentBodySchema = z.object({
  request: z.string().min(1),
  decision: z.enum(["allow", "deny"]),
  scopes: z.array(z.string()).max(8).optional(),
});

function redirectBody(request: AuthorizationRequest, params: Record<string, string>): Response {
  const response = redirectToApp(request.redirectUri, { ...params, state: request.state, iss: request.issuer });
  return jsonAuth({ redirect: response.headers.get("location") }, 200);
}

/** POST /api/oauth/consent. Allow issues a single-use code; deny sends access_denied. */
export async function handleOAuthConsent(c: Context<AppBindings>, nowMs: number, runtime: AuthRuntime): Promise<Response> {
  const principal = c.get("principal");
  const parsed = ConsentBodySchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return jsonAuth({ error: "invalid body" }, 400);
  const loaded = await loadRequest(c, parsed.data.request, nowMs);
  if (!loaded) return jsonAuth(INVALID_REQUEST, 400);
  const { request, client } = loaded;

  if (parsed.data.decision === "deny") {
    return redirectBody(request, { error: "access_denied" });
  }

  // Connecting an app creates an API key, so it keeps the 24-hour sign-in
  // rule of creating one on the security page.
  if (!principalHasRecentAuth(principal, nowMs, KEY_CHANGE_AUTH_WINDOW_MS)) {
    return jsonAuth({ error: "recent authentication required" }, 403);
  }
  // The person may untick scopes but never add one the request did not carry.
  const chosen = [...new Set(parsed.data.scopes ?? request.scopes)];
  if (chosen.length === 0 || !chosen.every((scope) => request.scopes.includes(scope))) {
    return jsonAuth({ error: "invalid scopes" }, 400);
  }
  const userId = String(principal.userId);
  if (principal.kind !== "session") return jsonAuth({ error: "forbidden" }, 403);

  const roots = readAuthRoots(c.env);
  const code = mintSecretHex(runtime.randomBytes);
  const codeHmac = await hmacHex(await deriveHmacKey(roots.authRoot, "oauth_code"), code);
  const db = fromSql(c.get("sql"));
  // The checks above ran before this transaction, so an email change or a
  // sign-out in between must not still mint a code: the account is locked (the
  // same order as email change and teardown) and the session, its freshness and
  // the key count are read again before the row goes in.
  const outcome = await db.transaction(async (tx): Promise<"ok" | "signed-out" | "stale" | "limit"> => {
    const user = await tx.first<{ status: string }>("SELECT status FROM users WHERE id = ? FOR UPDATE", userId);
    const session = await tx.first<{ authenticated_at: string }>(
      `SELECT authenticated_at FROM sessions
       WHERE id = ? AND user_id = ? AND revoked_at IS NULL AND idle_expires_at > ? AND absolute_expires_at > ?`,
      principal.sessionId,
      userId,
      toTimestamp(nowMs),
      toTimestamp(nowMs),
    );
    if (user?.status !== "active" || !session) return "signed-out";
    if (!isRecentAuth(fromTimestamp(session.authenticated_at), nowMs, KEY_CHANGE_AUTH_WINDOW_MS)) return "stale";
    if ((await activeKeyCount(tx, userId, nowMs)) >= MAX_ACTIVE_TOKENS) return "limit";
    await tx.run(
      "DELETE FROM oauth_codes WHERE user_id = ? AND expires_at < ?",
      userId,
      toTimestamp(nowMs - CODE_RETENTION_MS),
    );
    await tx.run(
      `INSERT INTO oauth_codes (
         code_hmac, user_id, client_id, client_name, redirect_uri, code_challenge,
         scopes, resource, issuer, created_at, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?::text[], ?, ?, ?, ?)`,
      codeHmac,
      userId,
      request.clientId,
      client.name,
      request.redirectUri,
      request.codeChallenge,
      chosen,
      request.resource,
      request.issuer,
      toTimestamp(nowMs),
      toTimestamp(nowMs + CODE_TTL_MS),
    );
    return "ok";
  });
  if (outcome === "signed-out") return jsonAuth({ error: "unauthorized" }, 401);
  if (outcome === "stale") return jsonAuth({ error: "recent authentication required" }, 403);
  if (outcome === "limit") return jsonAuth({ error: "too many active tokens" }, 409);
  logAuthEvent("oauth_code_issued", { user_id: userId });
  return redirectBody(request, { code });
}
