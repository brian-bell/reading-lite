// ReadingLite's OAuth server, end to end through the Worker (ADR 0007):
// an app registers, a signed-in person approves, and the app exchanges the code
// for an ordinary 90-day API key. The refusals matter more than the flow, so
// each table carries a positive control: the same request, made correctly,
// succeeds. The metadata documents have their own owner,
// test/unit/oauth-discovery.test.ts.

import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_COOKIE_NAME } from "../../src/control-plane/constants";
import { parseAuthRootSecret } from "../../src/control-plane/crypto";
import type { ChallengeMail } from "../../src/control-plane/challenge-mail";
import { toTimestamp } from "../../src/control-plane/pg-time";
import { scanResidue } from "../../scripts/account-lib/residue";
import type { SecurityMail } from "../../src/control-plane/security-mail";
import type { Env } from "../../src/index";
import { mintClientId } from "../../src/oauth/client";
import { readRequest, signRequest } from "../../src/oauth/request";
import { createApp } from "../../src/router";
import { CSRF_HEADER, EXPECTED_TENANT_HEADER } from "../../src/schemas/api";
import { mintReadingId } from "../../src/services";
import { testControlPlane } from "../helpers/control-plane-db";
import { interceptSql } from "../helpers/sql-faults";
import { PUBLIC_LOOKUP } from "../helpers/tenant-fixtures";
import { clearBucket, embeddingAi, installQueueStub } from "./readings-harness";

const workerEnv = env as unknown as Env;
const BASE = "https://readinglite.ai";
const EMAIL = "founder@test.example";
const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const AUTH_ROOT = { secret: parseAuthRootSecret(workerEnv.AUTH_ROOT_SECRET), version: 1 };

beforeEach(() => {
  installQueueStub();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await clearBucket();
});

interface Sent {
  mail: ChallengeMail[];
  security: SecurityMail[];
}

async function send(
  path: string,
  init: {
    method?: string;
    json?: unknown;
    form?: Record<string, string>;
    rawBody?: string;
    headers?: Record<string, string>;
    sent?: Sent;
  } = {},
): Promise<Response> {
  const app = createApp({
    services: {
      fetch: globalThis.fetch,
      ai: embeddingAi(),
      lookup: PUBLIC_LOOKUP,
      now: () => new Date().toISOString(),
      newId: mintReadingId,
    },
    auth: {
      sendChallengeMail: async (message) => void init.sent?.mail.push(message),
      sendSecurityMail: async (message) => void init.sent?.security.push(message),
    },
  });
  const headers = new Headers(init.headers);
  // A browser sends its own origin with the session cookie.
  if (headers.has("cookie") && !headers.has("origin")) headers.set("origin", BASE);
  let body: string | undefined;
  if (init.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(init.json);
  } else if (init.rawBody !== undefined) {
    body = init.rawBody;
  } else if (init.form) {
    headers.set("content-type", "application/x-www-form-urlencoded");
    body = new URLSearchParams(init.form).toString();
  }
  const ctx = createExecutionContext();
  const res = await app.fetch(new Request(`${BASE}${path}`, { method: init.method ?? "GET", headers, body, redirect: "manual" }), workerEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

interface Session {
  cookie: string;
  csrf: string;
  tenant: string;
}

async function signIn(redemptionId: string): Promise<Session> {
  const sent: Sent = { mail: [], security: [] };
  const origin = { origin: BASE };
  await send("/api/auth/challenge", { method: "POST", json: { email: EMAIL }, headers: origin, sent });
  const mail = sent.mail[0];
  if (mail?.kind !== "login") throw new Error("expected a sign-in mail");
  const redeemed = await send("/api/auth/redeem-code", {
    method: "POST",
    json: { email: EMAIL, code: mail.code, redemption_id: redemptionId },
    headers: origin,
  });
  expect(redeemed.status, "sign in").toBe(200);
  const cookie = `${SESSION_COOKIE_NAME}=${new RegExp(`${SESSION_COOKIE_NAME}=([^;]+)`).exec(redeemed.headers.get("set-cookie") ?? "")![1]}`;
  const who = (await (await send("/api/whoami", { headers: { cookie } })).json()) as { csrf_token: string; tenant_id: string };
  return { cookie, csrf: who.csrf_token, tenant: who.tenant_id };
}

function emailChangeCredential(sent: Sent): string {
  const mail = sent.mail[0];
  if (mail?.kind !== "email_change") throw new Error("expected an email-change mail");
  return mail.verifyUrl.split("#")[1]!;
}

async function pkce() {
  const verifier = "v".repeat(43) + "-._~Z" + "a".repeat(10);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const challenge = btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return { verifier, challenge };
}

async function register(redirectUris: string[], name = "Claude") {
  const res = await send("/register", { method: "POST", json: { client_name: name, redirect_uris: redirectUris } });
  return { res, body: (await res.json()) as Record<string, unknown> };
}

function authorizeUrl(clientId: string, challenge: string, extra: Record<string, string> = {}): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CLAUDE,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st-1",
    ...extra,
  });
  return `/authorize?${params}`;
}

const sessionHeaders = (s: Session, extra: Record<string, string> = {}) => ({
  cookie: s.cookie,
  [CSRF_HEADER]: s.csrf,
  origin: BASE,
  ...extra,
});

/** A signed request like `request` but for another issuer, signed with the real root. */
async function signRequestFor(request: string, over: { issuer: string }): Promise<string> {
  const read = await readRequest({ authRoot: AUTH_ROOT }, request, Date.now());
  return signRequest(AUTH_ROOT, { ...read!, ...over });
}

const requestOf = (location: string) => new URL(location).searchParams.get("request")!;

/** Registers, authorizes and approves; returns what the app holds before /token. */
async function approved(session: Session, scopes?: string[]) {
  const { challenge, verifier } = await pkce();
  const clientId = (await register([CLAUDE])).body.client_id as string;
  const authorized = await send(authorizeUrl(clientId, challenge, { resource: `${BASE}/mcp` }));
  expect(authorized.status).toBe(302);
  const request = requestOf(authorized.headers.get("location")!);
  const consent = await send("/api/oauth/consent", {
    method: "POST",
    json: { request, decision: "allow", ...(scopes ? { scopes } : {}) },
    headers: sessionHeaders(session),
  });
  expect(consent.status).toBe(200);
  const redirect = new URL(((await consent.json()) as { redirect: string }).redirect);
  return { clientId, verifier, challenge, request, redirect, code: redirect.searchParams.get("code")! };
}

const exchange = (form: Record<string, string>, sent?: Sent) =>
  send("/token", { method: "POST", form, ...(sent ? { sent } : {}) });

const tokenForm = (a: Awaited<ReturnType<typeof approved>>, over: Record<string, string> = {}) => ({
  grant_type: "authorization_code",
  code: a.code,
  redirect_uri: CLAUDE,
  client_id: a.clientId,
  code_verifier: a.verifier,
  ...over,
});

async function listTools(token: string) {
  return send("/mcp", {
    method: "POST",
    json: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
  });
}

describe("oauth: approve and exchange", () => {
  it("turns a person's approval into a 90-day key that works on /mcp and lists on the keys page", async () => {
    const session = await signIn("clm_oauth_flow");
    const a = await approved(session, ["readings:read", "readings:import"]);
    expect(a.redirect.origin + a.redirect.pathname).toBe(CLAUDE);
    expect(a.redirect.searchParams.get("state")).toBe("st-1");
    expect(a.redirect.searchParams.get("iss")).toBe(BASE);

    const sent: Sent = { mail: [], security: [] };
    const res = await exchange(tokenForm(a, { resource: `${BASE}/mcp` }), sent);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const token = (await res.json()) as { access_token: string; token_type: string; expires_in: number; scope: string };
    expect([token.token_type, token.expires_in, token.scope]).toEqual(["Bearer", 90 * 24 * 60 * 60, "readings:import readings:read"]);
    expect(sent.security.map((m) => m.kind)).toEqual(["api_token_created"]);

    const tools = (await (await listTools(token.access_token)).json()) as { result: { tools: { name: string }[] } };
    expect(tools.result.tools.map((t) => t.name)).toContain("search_readings");

    const keys = (await (await send("/api/auth/tokens", { headers: { cookie: session.cookie } })).json()) as {
      tokens: { name: string; scopes: string[]; usable: boolean }[];
    };
    const mine = keys.tokens.find((t) => t.name === "Claude (claude.ai)");
    expect(mine).toMatchObject({ scopes: ["readings:import", "readings:read"], usable: true });

    // The unticked scope is a real limit, not a label.
    const write = await send("/api/readings", {
      method: "POST",
      json: { url: "https://example.com/oauth-scope" },
      headers: { authorization: `Bearer ${token.access_token}` },
    });
    expect(write.status).toBe(403);
  });

  // RFC 6749 section 4.1.2: a reused code answers invalid_grant and revokes its key.
  it("answers a reused code with invalid_grant and revokes the key it minted", async () => {
    const session = await signIn("clm_oauth_reuse");
    const a = await approved(session);
    const first = (await (await exchange(tokenForm(a))).json()) as { access_token: string };
    expect((await listTools(first.access_token)).status, "before reuse").toBe(200);

    const again = await exchange(tokenForm(a));
    expect([again.status, ((await again.json()) as { error: string }).error]).toEqual([400, "invalid_grant"]);
    const after = await listTools(first.access_token);
    expect(after.status).toBe(401);
    expect(after.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`,
    );
  });

  const refusals: Array<[string, (a: Awaited<ReturnType<typeof approved>>) => Record<string, string>, string]> = [
    ["a wrong verifier", () => ({ code_verifier: "w".repeat(60) }), "invalid_grant"],
    ["another redirect address", () => ({ redirect_uri: "https://claude.com/api/mcp/auth_callback" }), "invalid_grant"],
    ["an unsigned client", () => ({ client_id: "rlc1.x.y" }), "invalid_client"],
    ["a foreign resource", () => ({ resource: "https://example.com/mcp" }), "invalid_target"],
    ["an unknown code", () => ({ code: "0".repeat(64) }), "invalid_grant"],
    ["a refresh grant", () => ({ grant_type: "refresh_token" }), "unsupported_grant_type"],
    ["a missing verifier", () => ({ code_verifier: "" }), "invalid_request"],
  ];
  it.each(refusals)("refuses %s with the RFC 6749 error and mints nothing", async (_label, over, error) => {
    const session = await signIn("clm_oauth_refuse");
    const a = await approved(session);
    const res = await exchange(tokenForm(a, over(a)));
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, error]);
    const minted = await testControlPlane(workerEnv).all("SELECT id FROM api_tokens WHERE name LIKE 'Claude%'");
    expect(minted).toEqual([]);
    // Positive control: the same code, asked for correctly, still works unless the refusal burned it.
    const control = await exchange(tokenForm(a));
    const burned = ["a wrong verifier", "another redirect address"].includes(_label);
    expect(control.status, "same code afterwards").toBe(burned ? 400 : 200);
  });

  it("refuses an expired code", async () => {
    const session = await signIn("clm_oauth_expired");
    const a = await approved(session);
    await testControlPlane(workerEnv).run("UPDATE oauth_codes SET expires_at = ?", toTimestamp(Date.now() - 1000));
    const res = await exchange(tokenForm(a));
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, "invalid_grant"]);
  });

  it("refuses a form body sent as JSON", async () => {
    const res = await send("/token", { method: "POST", json: { grant_type: "authorization_code" } });
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, "invalid_request"]);
  });

  it("refuses a code presented by another registered client and burns it", async () => {
    const session = await signIn("clm_oauth_otherclient");
    const a = await approved(session);
    const other = (await register([CLAUDE], "Another app")).body.client_id as string;
    expect(other).not.toBe(a.clientId);
    const res = await exchange(tokenForm(a, { client_id: other }));
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, "invalid_grant"]);
    expect((await exchange(tokenForm(a))).status, "the burned code").toBe(400);
  });

  it("refuses a code issued by another public host and a body that repeats a field", async () => {
    const session = await signIn("clm_oauth_issuer");
    const a = await approved(session);
    const dup = await send("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      rawBody: `${new URLSearchParams(tokenForm(a))}&code_verifier=${"x".repeat(50)}`,
    });
    expect([dup.status, ((await dup.json()) as { error: string }).error]).toEqual([400, "invalid_request"]);
    const extraResource = await send("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      rawBody: `${new URLSearchParams(tokenForm(a))}&resource=${encodeURIComponent(`${BASE}/mcp`)}&resource=${encodeURIComponent("https://example.com/mcp")}`,
    });
    expect(((await extraResource.json()) as { error: string }).error, "a second, foreign resource").toBe("invalid_target");

    await testControlPlane(workerEnv).run("UPDATE oauth_codes SET issuer = 'https://readinglite.app'");
    const res = await exchange(tokenForm(a));
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, "invalid_grant"]);
  });

  it("refuses a body over the size limit before reading it", async () => {
    const res = await send("/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      rawBody: `code=${"a".repeat(20_000)}`,
    });
    expect(res.status).toBe(413);
  });

  it("does not turn an approval given before an email change into a key afterwards", async () => {
    const session = await signIn("clm_oauth_emailchange");
    const a = await approved(session);
    const sent: Sent = { mail: [], security: [] };
    const change = await send("/api/auth/email-change", {
      method: "POST",
      json: { email: "oauth-next@test.example" },
      headers: sessionHeaders(session),
      sent,
    });
    expect(change.status).toBe(200);
    const redeemed = await send("/api/auth/redeem", {
      method: "POST",
      json: { credential: emailChangeCredential(sent), redemption_id: "clm_oauth_emailchange_redeem" },
      headers: sessionHeaders(session),
    });
    expect(redeemed.status, "email change completes").toBe(200);
    const res = await exchange(tokenForm(a));
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, "invalid_grant"]);
    expect(await testControlPlane(workerEnv).all("SELECT id FROM api_tokens WHERE name LIKE 'Claude%'")).toEqual([]);
  });

  it("lets the person revoke the issued key from the account, after which /mcp challenges again and a pasted key still works on both paths", async () => {
    const session = await signIn("clm_oauth_lifecycle");
    const a = await approved(session);
    const issued = (await (await exchange(tokenForm(a))).json()) as { access_token: string };
    const pasted = (await (
      await send("/api/auth/tokens", {
        method: "POST",
        json: { name: "pasted", scopes: ["readings:read"] },
        headers: sessionHeaders(session),
      })
    ).json()) as { token: string };
    expect((await listTools(issued.access_token)).status, "issued key before revoke").toBe(200);

    const keys = (await (await send("/api/auth/tokens", { headers: { cookie: session.cookie } })).json()) as {
      tokens: { id: string; name: string }[];
    };
    const mine = keys.tokens.find((t) => t.name === "Claude (claude.ai)")!;
    const revoked = await send(`/api/auth/tokens/${mine.id}`, { method: "DELETE", headers: sessionHeaders(session) });
    expect(revoked.status).toBe(200);

    const after = await listTools(issued.access_token);
    expect(after.status).toBe(401);
    expect(after.headers.get("www-authenticate")).toContain("resource_metadata=");
    for (const path of ["/mcp", "/api/mcp"]) {
      const res = await send(path, {
        method: "POST",
        json: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
        headers: { authorization: `Bearer ${pasted.token}`, accept: "application/json, text/event-stream" },
      });
      const tools = (await res.json()) as { result?: { tools: { name: string }[] }; error?: unknown };
      expect([path, tools.error, tools.result?.tools.map((t) => t.name)]).toEqual([path, undefined, expect.arrayContaining(["search_readings"])]);
    }
  });

  it("leaves the code unused when the account is at the 10-key limit, so a freed slot lets the app retry", async () => {
    const session = await signIn("clm_oauth_cap");
    const a = await approved(session);
    // The signed-in account may already hold keys, so fill until the cap answers.
    let made = 0;
    for (; made < 10; made++) {
      const res = await send("/api/auth/tokens", {
        method: "POST",
        json: { name: `k${made}`, scopes: ["readings:read"] },
        headers: sessionHeaders(session),
      });
      if (res.status === 409) break;
      expect(res.status).toBe(201);
    }
    expect(made, "the account reaches the cap").toBeLessThan(10);
    const full = await exchange(tokenForm(a));
    expect(full.status).toBe(400);
    await testControlPlane(workerEnv).run("UPDATE api_tokens SET revoked_at = ? WHERE name = 'k0'", toTimestamp(Date.now()));
    expect((await exchange(tokenForm(a))).status).toBe(200);
  });
});

describe("oauth: deletion", () => {
  // The residue check covers oauth_codes. Teardown's own
  // deletion is asserted in deletion-guards.test.ts.
  it("reports a leftover authorization code as residue for its tenant", async () => {
    const session = await signIn("clm_oauth_residue");
    const remote = { db: testControlPlane(workerEnv), storage: { listObjects: async () => [] } };
    const finding = async () =>
      (await scanResidue(remote, session.tenant)).findings.find((f) => f.source === "pg.oauth_codes");
    expect(await finding(), "before any approval").toMatchObject({ state: "clear" });
    await approved(session);
    expect(await finding(), "after one").toMatchObject({ state: "residue", detail: { count: 1 } });
  });
});

describe("oauth: consent", () => {
  async function authorizedRequest(challenge: string) {
    const clientId = (await register([CLAUDE])).body.client_id as string;
    const authorized = await send(authorizeUrl(clientId, challenge));
    return { clientId, request: requestOf(authorized.headers.get("location")!) };
  }
  const allow = (session: Session, request: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
    send("/api/oauth/consent", {
      method: "POST",
      json: { request, decision: "allow", ...extra },
      headers: { ...sessionHeaders(session), ...headers },
    });
  const codeCount = async () =>
    (await testControlPlane(workerEnv).first<{ n: number }>("SELECT COUNT(*)::int AS n FROM oauth_codes"))!.n;

  it("shows the app, the destination and the scopes it will ask for", async () => {
    const session = await signIn("clm_oauth_preview");
    const { request } = await authorizedRequest((await pkce()).challenge);
    const res = await send(`/api/oauth/request?request=${encodeURIComponent(request)}`, { headers: { cookie: session.cookie } });
    expect(await res.json()).toMatchObject({
      client_name: "Claude",
      destination: "claude.ai",
      scopes: ["readings:read", "readings:write", "readings:import", "readings:delete"],
      recent_auth: true,
      at_key_limit: false,
    });
  });

  it("refuses a stale sign-in, a bearer key, a missing CSRF token, a wrong tenant pin and a scope the request did not carry", async () => {
    const session = await signIn("clm_oauth_consent");
    const { request } = await authorizedRequest((await pkce()).challenge);
    const bearer = (
      (await (
        await send("/api/auth/tokens", { method: "POST", json: { name: "bearer", scopes: ["readings:read"] }, headers: sessionHeaders(session) })
      ).json()) as { token: string }
    ).token;
    const rows: Array<[string, Promise<Response>, number]> = [
      ["no csrf", send("/api/oauth/consent", { method: "POST", json: { request, decision: "allow" }, headers: { cookie: session.cookie, origin: BASE } }), 403],
      ["wrong tenant pin", allow(session, request, {}, { [EXPECTED_TENANT_HEADER]: "usr_other" }), 412],
      ["bearer key, allow", send("/api/oauth/consent", { method: "POST", json: { request, decision: "allow" }, headers: { authorization: `Bearer ${bearer}`, origin: BASE } }), 403],
      ["bearer key, deny", send("/api/oauth/consent", { method: "POST", json: { request, decision: "deny" }, headers: { authorization: `Bearer ${bearer}`, origin: BASE } }), 403],
      ["bearer key, preview", send(`/api/oauth/request?request=${encodeURIComponent(request)}`, { headers: { authorization: `Bearer ${bearer}` } }), 403],
      ["invalid bearer", send("/api/oauth/consent", { method: "POST", json: { request, decision: "allow" }, headers: { authorization: "Bearer tok_x.y", origin: BASE } }), 401],
      ["request issued by another host", allow(session, await signRequestFor(request, { issuer: "https://readinglite.app" })), 400],
      ["unknown scope", allow(session, request, { scopes: ["readings:admin"] }), 400],
      ["no scope ticked", allow(session, request, { scopes: [] }), 400],
      ["tampered request", allow(session, `${request.slice(0, -1)}${request.endsWith("0") ? "1" : "0"}`), 400],
    ];
    for (const [label, pending, status] of rows) expect((await pending).status, label).toBe(status);
    expect(await codeCount(), "no code from any refusal").toBe(0);

    await testControlPlane(workerEnv).run("UPDATE sessions SET authenticated_at = ?", toTimestamp(Date.now() - 25 * 60 * 60 * 1000));
    const stale = await allow(session, request);
    expect([stale.status, ((await stale.json()) as { error: string }).error]).toEqual([403, "recent authentication required"]);
    expect(await codeCount(), "stale sign-in").toBe(0);

    // Positive control: the recent sign-in the table started from approves.
    await testControlPlane(workerEnv).run("UPDATE sessions SET authenticated_at = ?", toTimestamp(Date.now()));
    expect((await allow(session, request)).status).toBe(200);
    expect(await codeCount()).toBe(1);
  });

  it("issues no code to an approval that was in flight when an email change revoked its session", async () => {
    const confirming = await signIn("clm_oauth_race_a");
    const consenting = await signIn("clm_oauth_race_b");
    const { request } = await authorizedRequest((await pkce()).challenge);
    const sent: Sent = { mail: [], security: [] };
    const change = await send("/api/auth/email-change", {
      method: "POST",
      json: { email: "oauth-race@test.example" },
      headers: sessionHeaders(confirming),
      sent,
    });
    expect(change.status).toBe(200);
    // The change completes after consent's early checks but before it locks the account.
    interceptSql(/SELECT status FROM users WHERE id = \$1 FOR UPDATE/, async (call): Promise<"pass"> => {
      if (call === 1) {
        const redeemed = await send("/api/auth/redeem", {
          method: "POST",
          json: { credential: emailChangeCredential(sent), redemption_id: "clm_oauth_race_redeem" },
          headers: sessionHeaders(confirming),
        });
        expect(redeemed.status, "email change completes").toBe(200);
      }
      return "pass";
    });
    const res = await allow(consenting, request);
    expect(res.status).toBe(401);
    vi.restoreAllMocks();
    expect(await codeCount(), "no code issued").toBe(0);
  });

  it("grants only the permissions the app asked for: a valid scope it did not request is refused, the requested one approves", async () => {
    const session = await signIn("clm_oauth_subset");
    const { challenge } = await pkce();
    const clientId = (await register([CLAUDE])).body.client_id as string;
    const request = requestOf((await send(authorizeUrl(clientId, challenge, { scope: "readings:read" }))).headers.get("location")!);
    const widened = await allow(session, request, { scopes: ["readings:read", "readings:delete"] });
    expect(widened.status).toBe(400);
    expect(await codeCount(), "no code for the widened request").toBe(0);
    expect((await allow(session, request, { scopes: ["readings:read"] })).status).toBe(200);
    expect(await codeCount()).toBe(1);
  });

  it("refuses an expired request", async () => {
    const session = await signIn("clm_oauth_request_expired");
    const { clientId } = await authorizedRequest((await pkce()).challenge);
    const old = await signRequest(AUTH_ROOT, {
      clientId,
      redirectUri: CLAUDE,
      state: null,
      codeChallenge: (await pkce()).challenge,
      scopes: ["readings:read"],
      resource: `${BASE}/mcp`,
      issuer: BASE,
      expiresAtMs: Date.now() - 1,
    });
    expect((await allow(session, old)).status).toBe(400);
  });

  it("sends access_denied with state and iss when the person cancels, and issues no code", async () => {
    const session = await signIn("clm_oauth_deny");
    const { request } = await authorizedRequest((await pkce()).challenge);
    const res = await send("/api/oauth/consent", { method: "POST", json: { request, decision: "deny" }, headers: sessionHeaders(session) });
    const redirect = new URL(((await res.json()) as { redirect: string }).redirect);
    expect([redirect.searchParams.get("error"), redirect.searchParams.get("state"), redirect.searchParams.get("iss")]).toEqual([
      "access_denied",
      "st-1",
      BASE,
    ]);
    expect(await codeCount()).toBe(0);
  });

  it("answers 409 at the 10-key limit instead of issuing a code", async () => {
    const session = await signIn("clm_oauth_limit");
    const { request } = await authorizedRequest((await pkce()).challenge);
    for (let i = 0; i < 10; i++) {
      await send("/api/auth/tokens", { method: "POST", json: { name: `k${i}`, scopes: ["readings:read"] }, headers: sessionHeaders(session) });
    }
    const preview = await send(`/api/oauth/request?request=${encodeURIComponent(request)}`, { headers: { cookie: session.cookie } });
    expect(((await preview.json()) as { at_key_limit: boolean }).at_key_limit).toBe(true);
    expect((await allow(session, request)).status).toBe(409);
    expect(await codeCount()).toBe(0);
  });
});

describe("oauth: registration and authorize", () => {
  it.each([
    ["an https address on another site", ["https://evil.example/callback"]],
    ["a Claude look-alike host", ["https://claude.ai.evil.example/api/mcp/auth_callback"]],
    ["a Claude path that is not the callback", ["https://claude.ai/other"]],
    ["a script scheme", ["javascript:alert(1)"]],
    ["a plain-http non-loopback address", ["http://example.com/callback"]],
    ["a fragment", ["https://claude.ai/api/mcp/auth_callback#x"]],
    ["a scheme any website can handle", ["web+claude://callback"]],
    ["a protocol browsers delegate to websites", ["mailto:a@example.com"]],
    ["no address", []],
  ])("refuses to register %s", async (_label, uris) => {
    const { res, body } = await register(uris);
    expect([res.status, body.error]).toEqual([400, "invalid_redirect_uri"]);
  });

  it.each([
    ["Claude", "https://claude.ai/api/mcp/auth_callback"],
    ["Claude", "https://claude.com/api/mcp/auth_callback"],
    ["ChatGPT", "https://chatgpt.com/connector_platform_oauth_redirect"],
    ["ChatGPT", "https://chatgpt.com/connector/oauth/abc_123-X"],
    ["Local", "http://localhost:53682/callback"],
    ["Local", "http://127.0.0.1/callback"],
    ["Cursor", "cursor://anysphere.cursor-retrieval/oauth/callback"],
  ])("registers %s at %s", async (name, uri) => {
    const { res, body } = await register([uri], name);
    expect(res.status).toBe(201);
    expect(body).toMatchObject({ client_name: name, redirect_uris: [uri], token_endpoint_auth_method: "none", grant_types: ["authorization_code"] });
  });

  it("refuses an auth method other than none, and accepts the refresh grant an app asks for without offering it", async () => {
    const refused = await send("/register", { method: "POST", json: { redirect_uris: [CLAUDE], token_endpoint_auth_method: "client_secret_basic" } });
    expect(((await refused.json()) as { error: string }).error).toBe("invalid_client_metadata");
    const accepted = await send("/register", { method: "POST", json: { redirect_uris: [CLAUDE], grant_types: ["authorization_code", "refresh_token"] } });
    expect(accepted.status).toBe(201);
    expect(((await accepted.json()) as { grant_types: string[] }).grant_types).toEqual(["authorization_code"]);
  });

  it("matches a loopback redirect whatever its port, and sends the person to /connect with a signed request", async () => {
    const { challenge } = await pkce();
    const clientId = (await register(["http://127.0.0.1/callback"], "Local")).body.client_id as string;
    const res = await send(authorizeUrl(clientId, challenge, { redirect_uri: "http://127.0.0.1:61234/callback" }));
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location")!);
    expect([location.origin, location.pathname]).toEqual([BASE, "/connect"]);
  });

  it("refuses a repeated client or address without redirecting, and a repeated state with an error to the app", async () => {
    const { challenge } = await pkce();
    const clientId = (await register([CLAUDE])).body.client_id as string;
    const base = authorizeUrl(clientId, challenge);
    for (const extra of [`&client_id=${encodeURIComponent(clientId)}`, `&redirect_uri=${encodeURIComponent(CLAUDE)}`]) {
      const res = await send(`${base}${extra}`);
      expect([res.status, res.headers.get("location")]).toEqual([400, null]);
    }
    const repeated = await send(`${base}&state=other`);
    const location = new URL(repeated.headers.get("location")!);
    expect([repeated.status, location.searchParams.get("error"), location.searchParams.get("state")]).toEqual([302, "invalid_request", null]);
  });

  it("refuses at authorize, with an error to the app, a request that outgrows what can be verified once multibyte callbacks are encoded", async () => {
    const { challenge } = await pkce();
    const uris = Array.from({ length: 5 }, (_, i) => {
      const head = `cursor://app${i}/`;
      return head + "\u20ac".repeat(300 - head.length);
    });
    expect(uris.every((u) => u.length === 300)).toBe(true);
    const registered = await register(uris, "Wide");
    expect(registered.res.status).toBe(201);
    const res = await send(authorizeUrl(registered.body.client_id as string, challenge, { redirect_uri: uris[4]! }));
    const location = new URL(res.headers.get("location")!);
    expect([res.status, location.searchParams.get("error")]).toEqual([302, "invalid_request"]);
  });

  it("refuses at registration callbacks whose JSON-escaped form cannot be verified later", async () => {
    const uris = Array.from({ length: 5 }, (_, i) => {
      const head = `cursor://app${i}/`;
      return head + "\u0001".repeat(300 - head.length);
    });
    const { res, body } = await register(uris, "Escaped");
    expect([res.status, body.error]).toEqual([400, "invalid_redirect_uri"]);
  });

  it("names a native app by its scheme, not as a website", async () => {
    const session = await signIn("clm_oauth_native");
    const { challenge } = await pkce();
    const clientId = (await register(["cursor://anysphere.cursor-retrieval/oauth/callback"], "Cursor")).body.client_id as string;
    const res = await send(authorizeUrl(clientId, challenge, { redirect_uri: "cursor://anysphere.cursor-retrieval/oauth/callback" }));
    const request = requestOf(res.headers.get("location")!);
    const preview = await send(`/api/oauth/request?request=${encodeURIComponent(request)}`, { headers: { cookie: session.cookie } });
    expect(((await preview.json()) as { destination: string }).destination).toBe("cursor:// app");
  });

  it("carries the largest accepted registration and state through approve-page verification", async () => {
    const session = await signIn("clm_oauth_largest");
    const { challenge } = await pkce();
    const uris = Array.from({ length: 5 }, (_, i) => `cursor://app${i}/${"p".repeat(300 - `cursor://app${i}/`.length)}`);
    expect(uris.every((u) => u.length === 300)).toBe(true);
    const clientId = (await register(uris, "N".repeat(60))).body.client_id as string;
    const res = await send(authorizeUrl(clientId, challenge, { redirect_uri: uris[4]!, state: "s".repeat(512) }));
    expect(res.status).toBe(302);
    const request = requestOf(res.headers.get("location")!);
    const preview = await send(`/api/oauth/request?request=${encodeURIComponent(request)}`, { headers: { cookie: session.cookie } });
    expect(preview.status).toBe(200);
  });

  it("shows an error and never redirects for an unsigned client or an unregistered address", async () => {
    const { challenge } = await pkce();
    const clientId = (await register([CLAUDE])).body.client_id as string;
    const forged = await mintClientId({ ...AUTH_ROOT, secret: new Uint8Array(32) }, { name: "Evil", redirectUris: ["https://evil.example/cb"] });
    for (const [label, url] of [
      ["unsigned client", authorizeUrl(forged, challenge, { redirect_uri: "https://evil.example/cb" })],
      ["garbage client", authorizeUrl("not-a-client", challenge)],
      ["unregistered address", authorizeUrl(clientId, challenge, { redirect_uri: "https://claude.com/api/mcp/auth_callback" })],
    ] as const) {
      const res = await send(url);
      expect([label, res.status, res.headers.get("location")]).toEqual([label, 400, null]);
    }
  });

  it.each([
    ["a plain challenge method", { code_challenge_method: "plain" }, "invalid_request"],
    ["a short challenge", { code_challenge: "abc" }, "invalid_request"],
    ["a foreign resource", { resource: "https://example.com/mcp" }, "invalid_target"],
    ["a token response type", { response_type: "token" }, "unsupported_response_type"],
    ["only unknown scopes", { scope: "admin everything" }, "invalid_scope"],
    ["one unknown scope beside a known one", { scope: "readings:read admin" }, "invalid_scope"],
  ])("returns %s to the app as an error with state and iss", async (_label, over, error) => {
    const { challenge } = await pkce();
    const clientId = (await register([CLAUDE])).body.client_id as string;
    const res = await send(authorizeUrl(clientId, challenge, over));
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location")!);
    expect([location.origin + location.pathname, location.searchParams.get("error"), location.searchParams.get("state"), location.searchParams.get("iss")]).toEqual([
      CLAUDE,
      error,
      "st-1",
      BASE,
    ]);
  });
});

describe("oauth: /mcp challenge", () => {
  it("points an unauthenticated /mcp call at the metadata, and leaves /api/mcp without a challenge", async () => {
    const mcp = await send("/mcp", { method: "POST", json: {} });
    expect(mcp.status).toBe(401);
    expect(mcp.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource/mcp"`);
    const api = await send("/api/mcp", { method: "POST", json: {} });
    expect(api.status).toBe(401);
    expect(api.headers.get("www-authenticate")).toBeNull();
  });
});

