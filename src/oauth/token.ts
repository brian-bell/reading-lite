// POST /token: the authorization_code grant for a public client with PKCE
// S256. The code row is locked, checked and marked used in one transaction with
// the key it mints, so two concurrent exchanges cannot both succeed. A code
// that was already used answers invalid_grant and revokes the key it minted
// (RFC 6749 section 4.1.2): whoever replays a code may hold that key.
import type { Context } from "hono";
import { readAuthRoots } from "../control-plane/auth-root";
import { jsonAuth, type AuthRuntime } from "../control-plane/auth-handlers";
import { logAuthEvent } from "../control-plane/auth-log";
import { TOKEN_MAX_TTL_MS, TOKEN_NAME_MAX } from "../control-plane/constants";
import { deriveHmacKey, hmacHex, timingSafeEqualHex } from "../control-plane/crypto";
import { fromSql } from "../control-plane/db";
import { parseUserId } from "../control-plane/ids";
import { fromTimestamp, toTimestamp } from "../control-plane/pg-time";
import { deliverSecurityMail } from "../control-plane/security-mail";
import { createApiToken } from "../control-plane/tokens";
import { sanitizeUserAgent } from "../control-plane/user-agent";
import type { AppBindings } from "../middleware";
import { readClientId } from "./client";
import { hasRepeated, redirectLabel, resourceOf, resourcesAccepted, servesIssuer, issuerOf } from "./policy";
import { oauthError } from "./responses";
import { b64urlEncode } from "./signed";

const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

interface CodeRow {
  code_hmac: string;
  user_id: string;
  client_id: string;
  client_name: string;
  redirect_uri: string;
  code_challenge: string;
  scopes: string[];
  resource: string;
  issuer: string;
  expires_at: string;
  used_at: string | null;
  token_id: string | null;
}

async function pkceChallengeOf(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return b64urlEncode(new Uint8Array(digest));
}

function grantFailure(description: string): Response {
  return oauthError("invalid_grant", description);
}

/** The key's list name: the app and where it was sent, within the 80-character limit. */
export function oauthKeyName(clientName: string, redirectUri: string): string {
  const suffix = ` (${redirectLabel(redirectUri)})`;
  return `${clientName.slice(0, Math.max(1, TOKEN_NAME_MAX - suffix.length))}${suffix}`.slice(0, TOKEN_NAME_MAX);
}

type Exchange =
  | { kind: "ok"; key: { token: string; id: string; scopes: string[]; expires_at_ms: number }; userId: string }
  | { kind: "grant"; description: string }
  | { kind: "limit" }
  | { kind: "server" };

export async function handleToken(c: Context<AppBindings>, nowMs: number, runtime: AuthRuntime): Promise<Response> {
  const issuer = issuerOf(c.req.url);
  if (!issuer) return jsonAuth({ error: "not found" }, 404);
  if (!c.env.AUTH_ROOT_SECRET) return jsonAuth({ error: "auth misconfigured" }, 500);
  if (!(c.req.header("content-type") ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) {
    return oauthError("invalid_request", "The body must be application/x-www-form-urlencoded.");
  }
  const text = await c.req.text();
  const form = new URLSearchParams(text);
  if (hasRepeated(form, ["grant_type", "code", "code_verifier", "redirect_uri", "client_id"])) {
    return oauthError("invalid_request", "A field is repeated.");
  }
  if (!resourcesAccepted(form, resourceOf(issuer))) return oauthError("invalid_target", `resource must be ${resourceOf(issuer)}`);

  if (form.get("grant_type") !== "authorization_code") {
    return oauthError("unsupported_grant_type", "Only authorization_code is supported.");
  }
  const code = form.get("code") ?? "";
  const verifier = form.get("code_verifier") ?? "";
  const redirectUri = form.get("redirect_uri") ?? "";
  const clientId = form.get("client_id") ?? "";
  if (!/^[0-9a-f]{64}$/.test(code) || !redirectUri || !clientId) {
    return oauthError("invalid_request", "code, redirect_uri and client_id are required.");
  }
  if (!VERIFIER.test(verifier)) return oauthError("invalid_request", "A PKCE code_verifier is required.");

  const roots = readAuthRoots(c.env);
  if (!(await readClientId(roots, clientId))) return oauthError("invalid_client", "Unknown client.");

  const hmacs = [roots.authRoot, roots.previousAuthRoot].flatMap((root) => (root ? [root] : []));
  const codeHmacs = await Promise.all(hmacs.map(async (root) => hmacHex(await deriveHmacKey(root, "oauth_code"), code)));
  const challenge = await pkceChallengeOf(verifier);
  const db = fromSql(c.get("sql"));

  const exchange = await db.transaction(async (tx): Promise<Exchange> => {
    // Lock the account before its code, the order email change, consent and
    // teardown use, so a concurrent reset cannot deadlock with this exchange.
    const owner = await tx.first<{ user_id: string }>("SELECT user_id FROM oauth_codes WHERE code_hmac = ANY (?::text[])", codeHmacs);
    if (owner) await tx.first("SELECT id FROM users WHERE id = ? FOR UPDATE", owner.user_id);
    const row = await tx.first<CodeRow>("SELECT * FROM oauth_codes WHERE code_hmac = ANY (?::text[]) FOR UPDATE", codeHmacs);
    if (!row) return { kind: "grant", description: "The code is not valid." };

    if (row.used_at !== null) {
      if (row.token_id) {
        await tx.run("UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", toTimestamp(nowMs), row.token_id);
        logAuthEvent("oauth_code_reused", { id: row.token_id });
      }
      return { kind: "grant", description: "The code was already used." };
    }
    if (fromTimestamp(row.expires_at) <= nowMs) return { kind: "grant", description: "The code has expired." };

    // Any other mismatch burns the code, so a stolen code cannot be retried
    // with other verifiers or addresses.
    const burn = async (description: string): Promise<Exchange> => {
      await tx.run("UPDATE oauth_codes SET used_at = ? WHERE code_hmac = ?", toTimestamp(nowMs), row.code_hmac);
      return { kind: "grant", description };
    };
    if (row.client_id !== clientId) return burn("The code was issued to another client.");
    if (row.redirect_uri !== redirectUri) return burn("redirect_uri does not match the authorization request.");
    if (!timingSafeEqualHex(challenge, row.code_challenge)) {
      return burn("The code_verifier does not match the code_challenge.");
    }
    if (!servesIssuer(c.req.url, row.issuer)) return burn("The code was issued by another host.");
    if (!resourcesAccepted(form, row.resource)) return burn("resource does not match the authorization request.");

    const userId = parseUserId(row.user_id);
    const user = userId
      ? await tx.first<{ status: string }>("SELECT status FROM users WHERE id = ? FOR UPDATE", userId)
      : null;
    if (!userId || user?.status !== "active") return burn("The account cannot connect apps.");

    const created = await createApiToken(tx, {
      userId,
      name: oauthKeyName(row.client_name, row.redirect_uri),
      scopes: row.scopes,
      expiresAtMs: nowMs + TOKEN_MAX_TTL_MS,
      nowMs,
      authRoot: roots.authRoot,
      userAgentLabel: sanitizeUserAgent(c.req.header("user-agent")),
      randomBytes: runtime.randomBytes,
      newUuid: runtime.newUuid,
    });
    // A full key list leaves the code unused: the person can free a slot and
    // the app can ask again.
    if (created.kind === "cap") return { kind: "limit" };
    if (created.kind !== "ok") return { kind: "server" };
    await tx.run(
      "UPDATE oauth_codes SET used_at = ?, token_id = ? WHERE code_hmac = ?",
      toTimestamp(nowMs),
      created.created.id,
      row.code_hmac,
    );
    return {
      kind: "ok",
      userId,
      key: {
        token: created.created.token,
        id: created.created.id,
        scopes: created.created.scopes,
        expires_at_ms: created.created.expires_at_ms,
      },
    };
  });

  if (exchange.kind === "grant") return grantFailure(exchange.description);
  if (exchange.kind === "limit") return oauthError("invalid_request", "The account already has 10 active API keys.");
  if (exchange.kind === "server") return oauthError("server_error", "The key could not be created.", 500);

  logAuthEvent("api_token_created", { id: exchange.key.id, user_id: exchange.userId, via: "oauth" });
  const user = await db.first<{ email_canonical: string; email_display: string }>(
    "SELECT email_canonical, email_display FROM users WHERE id = ?",
    exchange.userId,
  );
  if (user) {
    await deliverSecurityMail(c.env, {
      emailCanonical: user.email_canonical,
      emailDisplay: user.email_display,
      kind: "api_token_created",
      nowMs,
      sendSecurityMail: runtime.sendSecurityMail,
    });
  }
  return jsonAuth(
    {
      access_token: exchange.key.token,
      token_type: "Bearer",
      expires_in: Math.floor((exchange.key.expires_at_ms - nowMs) / 1000),
      scope: exchange.key.scopes.join(" "),
    },
    200,
    { pragma: "no-cache" },
  );
}
