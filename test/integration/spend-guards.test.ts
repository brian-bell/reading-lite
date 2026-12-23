// Paid-work guards against the real usage guards and PostgreSQL: spend
// admission under the tenant, reader and global caps; the OperatorSpend
// entrypoint operator commands bill through; processReading's choice of key
// and its stops when a lease or guard is gone; and intake refusing work it
// cannot admit. The Node-pool paid dispatch test pins createPaidFetch's own
// refusals against a fake authority; these rows add the ledger, the tenant and
// the lease the fake cannot have.
//
// Rows that need their own counters mint a tenant. The global day counter is
// shared within an `it`, so charges are read as deltas.

import { createExecutionContext, env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GLOBAL_USAGE_GUARD_NAME } from "../../src/control-plane/constants";
import { parseProviderKeySecret } from "../../src/control-plane/crypto";
import { parseTenantId, type TenantContext } from "../../src/control-plane/ids";
import { OperatorSpend } from "../../src/control-plane/operator-spend";
import { createPaidAi, createPaidFetch, spendRpcFor, type SpendRpc } from "../../src/control-plane/paid-dispatch";
import { DeferPaidWorkError } from "../../src/control-plane/processing-leases";
import {
  deleteProviderCredential,
  deleteProviderCredentials,
  markProviderCredentialInvalid,
  readProviderCredential,
  upsertProviderCredential,
} from "../../src/control-plane/provider-credentials";
import { updateProviderPreferences } from "../../src/control-plane/provider-settings";
import type { Env } from "../../src/index";
import { PAID_PRICE_CATALOG_VERSION, quoteWorkersAiRequest } from "../../src/modules/paid-pricing";
import { WORKERS_AI_EMBEDDING_MODEL } from "../../src/modules/embeddings/models";
import { buildSummarizeRequestBody as buildAnthropicBody } from "../../src/modules/anthropic";
import { buildSummarizeRequestBody as buildGeminiBody, GEMINI_INTERACTIONS_URL } from "../../src/modules/gemini";
import { buildKeyPrefix } from "../../src/modules/stores/layout";
import { pgModelCallStoreFor } from "../../src/modules/stores/postgres/model-call-store";
import { processReading, type ProcessReadingArgs } from "../../src/process-reading";
import { processRelationshipJudge } from "../../src/relationship-judge";
import { processTensionJudge } from "../../src/tension-judge";
import { createApp } from "../../src/router";
import { GetWhoamiResponseSchema } from "../../src/schemas/api";
import type { Manifest } from "../../src/schemas/manifest";
import { mintReadingId, sha256Hex, type Services } from "../../src/services";
import { testControlPlane } from "../helpers/control-plane-db";
import { testSql } from "../helpers/pg-fixtures";
import { testReadingsFor } from "../helpers/test-readings";
import { FOUNDER_TENANT_ID, insertQuotaTenant, PUBLIC_LOOKUP, reserveReadingSlot } from "../helpers/tenant-fixtures";
import { clearBucket, embeddingAi, installQueueStub } from "./readings-harness";

// The priced call these rows bill through: a Workers AI embedding. Workers AI
// returns no usage, so every embedding holds and is charged its maximum.
const EMBED_INPUT = { documents: ["Hello"] };
const CREATED_AT = "2026-09-28T00:00:00.000Z";
const SERVICES_NOW = "2026-09-28T00:00:01.000Z";
const KEY_SECRET = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
const DEPLOYMENT_KEY = "sk-deployment-do-not-send";
const NO_RETRY_DELAY = { RETRY_MAX_ATTEMPTS: "2", RETRY_BASE_DELAY_MS: "0", RETRY_MAX_DELAY_MS: "0" };

afterEach(async () => {
  vi.restoreAllMocks();
  await clearBucket();
});

const sql = (query: string, ...params: unknown[]) => testControlPlane(env).run(query, ...params);
const tenantOf = (tenantId: string): TenantContext => ({ tenantId: parseTenantId(tenantId)! });
const newTenant = () => insertQuotaTenant(env as unknown as Env, { submissions_per_hour: 100, monthly_readings: 100 });

async function charged(tenantId: string): Promise<{ global: number; tenant: number }> {
  const ns = (env as unknown as Env).GLOBAL_USAGE_GUARD!;
  const res = await ns.get(ns.idFromName(GLOBAL_USAGE_GUARD_NAME)).fetch("https://guard/", {
    method: "POST",
    body: JSON.stringify({ kind: "spend_status", tenantId }),
  });
  const status = (await res.json()) as { globalChargedMicrodollars: number; tenantChargedMicrodollars: number };
  return { global: status.globalChargedMicrodollars, tenant: status.tenantChargedMicrodollars };
}

/** Wraps a real guard RPC so a row can see, and interfere with, each spend verb. */
/** One embedding through the paid Workers AI seam, answered by `answer`. */
function paidEmbed(
  tenantId: string,
  answer: () => Promise<unknown>,
  kinds: string[] = [],
  wrap?: (rpc: SpendRpc) => SpendRpc,
): Promise<unknown> {
  const real = spendRpcFor(env as unknown as Env);
  const rpc = wrap ? wrap(real) : real;
  const paid = createPaidAi({
    tenantId,
    attemptId: crypto.randomUUID(),
    stage: "embed_source",
    ai: { run: async () => answer() },
    now: Date.now,
    rpc: async (body) => {
      kinds.push(String(body.kind));
      return rpc(body);
    },
  });
  return paid.run(WORKERS_AI_EMBEDDING_MODEL, EMBED_INPUT);
}

/**
 * The Workers AI embedder a row runs against. A run is counted only once the
 * paid seam admits it, as a fetch was; `failFirst` makes the first run fail, so
 * the retry is a new admitted run. `beforeRun` acts on each run's number.
 */
function countingAi(options: { failFirst?: boolean; beforeRun?: (run: number) => Promise<void> } = {}) {
  const base = embeddingAi();
  let runs = 0;
  const ai = (env: Env) => {
    const runner = base(env);
    return {
      run: async (model: string, input: Record<string, unknown>) => {
        runs += 1;
        if (options.beforeRun) await options.beforeRun(runs);
        if (options.failFirst && runs === 1) throw new Error("Workers AI unavailable");
        return runner.run(model, input);
      },
    };
  };
  return { ai, runs: () => runs };
}

const READING = {
  title: "Test Article",
  tldr: "A short summary.",
  tags: ["test"],
  keywords: ["test", "article", "integration"],
  people: [],
  orgs: [],
  novelty_verdict: "novel",
  connections: [],
  summary_markdown: "summary body",
};

function summaryResponse(): Response {
  return Response.json({
    id: "resp_01",
    object: "response",
    status: "completed",
    output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(READING) }] }],
    usage: {
      input_tokens: 100,
      output_tokens: 50,
      input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 150,
    },
  });
}

function anthropicSummaryResponse(): Response {
  return Response.json({
    id: "msg_01",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-5-5",
    stop_reason: "tool_use",
    content: [{ type: "tool_use", id: "toolu_01", name: "emit_reading", input: READING }],
    usage: { input_tokens: 100, output_tokens: 50, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  });
}

/** A pending Markdown reading with its slot reserved, as intake leaves it; no URL extract. */
async function seedPending(tenant: TenantContext, url: string): Promise<ProcessReadingArgs> {
  const id = mintReadingId();
  const attemptId = `at_${id}`;
  const keyPrefix = buildKeyPrefix(id, CREATED_AT);
  const urlHash = await sha256Hex(url);
  const manifest: Manifest = {
    id,
    url,
    url_hash: urlHash,
    source_type: "markdown",
    status: "pending",
    active_attempt: { id: attemptId, trigger: "submit", status: "running", stage: "queued", started_at: CREATED_AT },
    content_type: "text/markdown",
    content_status: "captured",
    content_bytes: 0,
    content_sha256: "0".repeat(64),
    created_at: CREATED_AT,
    updated_at: CREATED_AT,
  };
  await testReadingsFor(tenant).seed(manifest, { keyPrefix });
  const job: ProcessReadingArgs = {
    id,
    url,
    urlHash,
    createdAt: CREATED_AT,
    keyPrefix,
    attemptId,
    attemptStartedAt: CREATED_AT,
    trigger: "submit",
    email: false,
    source: {
      kind: "markdown",
      markdown: "# Test Article\n\nA paragraph long enough to embed and summarize without fetching a URL.",
      title: "Test Article",
    },
  };
  await reserveReadingSlot(env, tenant, job);
  return job;
}

function services(fetchFn: typeof fetch, ai: Services["ai"] = countingAi().ai): Services {
  return { fetch: fetchFn, ai, lookup: PUBLIC_LOOKUP, now: () => SERVICES_NOW, newId: mintReadingId };
}

async function storeKey(tenantId: string, plaintext: string, provider: "openai" | "anthropic" = "openai"): Promise<void> {
  await upsertProviderCredential(testControlPlane(env), {
    tenantId,
    plaintext,
    root: { secret: parseProviderKeySecret(KEY_SECRET), version: 1 },
    nowMs: Date.parse(CREATED_AT),
    validatedAtMs: Date.parse(CREATED_AT),
    provider,
  });
}

async function arrangeSelection(tenantId: string, selection: "openai" | "anthropic" | "unset"): Promise<void> {
  if (selection === "anthropic") {
    await sql("UPDATE user_settings SET summarization_provider = 'anthropic' WHERE user_id = ?", tenantId);
  } else if (selection === "unset") {
    await sql("DELETE FROM user_settings WHERE user_id = ?", tenantId);
  }
}

async function arrangeKey(
  tenantId: string,
  provider: "openai" | "anthropic",
  state: "none" | "invalid" | "active",
): Promise<void> {
  if (state === "none") return;
  await storeKey(tenantId, `sk-${provider}-gate-4242`, provider);
  if (state === "invalid") {
    await markProviderCredentialInvalid(testControlPlane(env), {
      tenantId,
      credentialVersion: 1,
      nowMs: Date.parse(CREATED_AT),
      provider,
    });
  }
}

function keysOn(): Env {
  return {
    ...env,
    ...NO_RETRY_DELAY,
    TENANT_PROVIDER_KEYS: "1",
    PROVIDER_KEY_SECRET: KEY_SECRET,
    OPENAI_API_KEY: DEPLOYMENT_KEY,
    ANTHROPIC_API_KEY: "sk-anthropic-deployment",
  } as Env;
}

/** Swaps a usage guard binding for one whose stub runs `handler` around each RPC. */
function interceptGuard(
  binding: "GLOBAL_USAGE_GUARD" | "TENANT_USAGE_GUARD",
  handler: (body: Record<string, unknown>, next: () => Promise<Response>) => Promise<Response>,
): () => void {
  const bindings = env as unknown as Record<string, DurableObjectNamespace | undefined>;
  const original = bindings[binding]!;
  bindings[binding] = {
    idFromName: original.idFromName.bind(original),
    get: (id: DurableObjectId) => {
      const stub = original.get(id);
      return {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) =>
          handler(JSON.parse(typeof init?.body === "string" ? init.body : "{}"), () => stub.fetch(input as never, init)),
      } as DurableObjectStub;
    },
  } as DurableObjectNamespace;
  return () => {
    bindings[binding] = original;
  };
}

const PROVIDER_KEY_GATE: Array<{
  name: string;
  keys: boolean;
  selection: "openai" | "anthropic" | "unset";
  openai: "none" | "invalid" | "active";
  anthropic: "none" | "invalid" | "active";
  needed: "openai" | "anthropic" | null;
}> = [
  // Goal: embeddings run on Workers AI and need no key, so the key gate asks
  // only for the summarizer's provider. An unset selection summarizes with OpenAI.
  { name: "keys on, openai, openai none, anthropic none -> openai", keys: true, selection: "openai", openai: "none", anthropic: "none", needed: "openai" },
  { name: "keys on, openai, openai none, anthropic active -> openai", keys: true, selection: "openai", openai: "none", anthropic: "active", needed: "openai" },
  { name: "keys on, openai, openai invalid, anthropic none -> openai", keys: true, selection: "openai", openai: "invalid", anthropic: "none", needed: "openai" },
  { name: "keys on, openai, openai invalid, anthropic active -> openai", keys: true, selection: "openai", openai: "invalid", anthropic: "active", needed: "openai" },
  { name: "keys on, openai, openai active, anthropic none -> null", keys: true, selection: "openai", openai: "active", anthropic: "none", needed: null },
  { name: "keys on, openai, openai active, anthropic active -> null", keys: true, selection: "openai", openai: "active", anthropic: "active", needed: null },
  { name: "keys on, anthropic, openai none, anthropic none -> anthropic", keys: true, selection: "anthropic", openai: "none", anthropic: "none", needed: "anthropic" },
  { name: "keys on, anthropic, openai none, anthropic active -> null", keys: true, selection: "anthropic", openai: "none", anthropic: "active", needed: null },
  { name: "keys on, anthropic, openai active, anthropic invalid -> anthropic", keys: true, selection: "anthropic", openai: "active", anthropic: "invalid", needed: "anthropic" },
  { name: "keys on, anthropic, openai invalid, anthropic active -> null", keys: true, selection: "anthropic", openai: "invalid", anthropic: "active", needed: null },
  { name: "keys on, unset, openai none, anthropic none -> openai", keys: true, selection: "unset", openai: "none", anthropic: "none", needed: "openai" },
  { name: "keys on, unset, openai active, anthropic none -> null", keys: true, selection: "unset", openai: "active", anthropic: "none", needed: null },
  { name: "keys off, openai, openai none, anthropic none -> null", keys: false, selection: "openai", openai: "none", anthropic: "none", needed: null },
  { name: "keys off, anthropic, openai none, anthropic none -> null", keys: false, selection: "anthropic", openai: "none", anthropic: "none", needed: null },
];

describe("spend guards", () => {
  it("paid work is admitted only under the tenant and global caps, and a lost dispatch keeps its charge", async () => {
    const quote = (await quoteWorkersAiRequest(WORKERS_AI_EMBEDDING_MODEL, EMBED_INPUT))!;
    const max = quote.maxMicrodollars;
    const actual = max;
    const ADMITTED = ["reserve_spend", "mark_spend_dispatched", "settle_spend"];
    const rows: Array<{
      name: string;
      arrange?: (tenantId: string) => Promise<unknown>;
      wrap?: (rpc: SpendRpc) => SpendRpc;
      kinds: string[];
      // Absent: admitted. Otherwise the SpendAdmissionError reason.
      denied?: string;
      charge: "none" | "max" | "actual";
    }> = [
      { name: "admitted under every cap", kinds: ADMITTED, charge: "actual" },
      {
        name: "tenant cap one below the quote",
        arrange: (tenantId) => sql("UPDATE tenant_limits SET daily_spend_microdollars = ? WHERE tenant_id = ?", max - 1, tenantId),
        kinds: ["reserve_spend"], denied: "daily_spend", charge: "none",
      },
      {
        name: "reader's own cap below the operator default",
        arrange: (tenantId) => sql("UPDATE user_settings SET daily_spend_cap_microdollars = ? WHERE user_id = ?", max - 1, tenantId),
        kinds: ["reserve_spend"], denied: "daily_spend", charge: "none",
      },
      {
        // NULL is "no budget chosen", which blocks paid work rather than meaning unlimited.
        name: "global budget unset",
        arrange: () => sql("UPDATE system_policy SET daily_spend_microdollars = NULL WHERE id = 1"),
        kinds: ["reserve_spend"], denied: "missing_limits", charge: "none",
      },
      {
        name: "paid work switched off",
        arrange: () => sql("UPDATE system_policy SET paid_work_enabled = false WHERE id = 1"),
        kinds: ["reserve_spend"], denied: "paid_work_disabled", charge: "none",
      },
      {
        name: "quote priced from another catalog version",
        arrange: () => sql("UPDATE system_policy SET catalog_version = 999 WHERE id = 1"),
        kinds: ["reserve_spend"], denied: "catalog_version", charge: "none",
      },
      {
        // A timeout does not prove the request never reached the provider, so
        // its maximum stays charged and fills this tenant's cap.
        name: "an earlier dispatch timed out at the tenant's cap",
        arrange: async (tenantId) => {
          await sql("UPDATE tenant_limits SET daily_spend_microdollars = ? WHERE tenant_id = ?", max, tenantId);
          await expect(paidEmbed(tenantId, async () => { throw new Error("timeout"); }), "timed-out dispatch").rejects.toThrow("timeout");
        },
        kinds: ["reserve_spend"], denied: "daily_spend", charge: "none",
      },
      {
        // The mark committed but its answer was lost: the request may count as
        // dispatched, so the release cannot refund it.
        name: "the dispatch mark's response is lost",
        wrap: (rpc) => async (body) => {
          const decision = await rpc(body);
          if (body.kind === "mark_spend_dispatched") throw new Error("dispatch recorded, response lost");
          return decision;
        },
        kinds: ["reserve_spend", "mark_spend_dispatched", "release_spend"], denied: "unavailable", charge: "max",
      },
      {
        name: "the kill switch flips between reserve and dispatch",
        wrap: (rpc) => async (body) => {
          if (body.kind === "mark_spend_dispatched") await sql("UPDATE system_policy SET paid_work_enabled = false WHERE id = 1");
          return rpc(body);
        },
        kinds: ["reserve_spend", "mark_spend_dispatched", "release_spend"], denied: "paid_work_disabled", charge: "none",
      },
      // Goal: reservations made under the old rates when a deploy moves the
      // policy to the next price catalog. One not yet dispatched is refunded,
      // and its retry is quoted afresh; one already sent settles what the
      // quoting Worker priced.
      {
        name: "the price catalog moves between reserve and dispatch",
        wrap: (rpc) => async (body) => {
          if (body.kind === "mark_spend_dispatched") await sql("UPDATE system_policy SET catalog_version = 999 WHERE id = 1");
          return rpc(body);
        },
        kinds: ["reserve_spend", "mark_spend_dispatched", "release_spend"], denied: "catalog_version", charge: "none",
      },
      {
        name: "the price catalog moves while the request is at the provider",
        wrap: (rpc) => async (body) => {
          if (body.kind === "settle_spend") await sql("UPDATE system_policy SET catalog_version = 999 WHERE id = 1");
          return rpc(body);
        },
        kinds: ADMITTED, charge: "actual",
      },
      {
        // Both tenants are capped at one quote, and the other has spent its
        // own: counters are per tenant, so that denies only the other.
        name: "another tenant has spent the same cap",
        arrange: async (tenantId) => {
          const other = (await newTenant()).tenantId;
          for (const id of [tenantId, other]) {
            await sql("UPDATE tenant_limits SET daily_spend_microdollars = ? WHERE tenant_id = ?", max, id);
          }
          // No usage in the answer holds the maximum.
          await expect(paidEmbed(other, async () => ({ data: [] })), "other tenant spends its cap").resolves.toEqual({ data: [] });
          await expect(paidEmbed(other, async () => ({ data: [] })), "other tenant at its cap").rejects.toMatchObject({
            reason: "daily_spend",
          });
        },
        kinds: ADMITTED, charge: "actual",
      },
    ];

    for (const row of rows) {
      const { tenantId } = await newTenant();
      try {
        await row.arrange?.(tenantId);
        const before = await charged(tenantId);
        const provider = vi.fn(async () => ({ data: [] }));
        const kinds: string[] = [];
        const outcome = await paidEmbed(tenantId, provider, kinds, row.wrap).catch((error: unknown) => error);
        if (row.denied) {
          expect(outcome, row.name).toBeInstanceOf(DeferPaidWorkError);
          expect(outcome, row.name).toMatchObject({ name: "SpendAdmissionError", reason: row.denied });
          expect(provider, row.name).not.toHaveBeenCalled();
        } else {
          expect(outcome, row.name).toEqual({ data: [] });
          expect(provider, row.name).toHaveBeenCalledOnce();
        }
        expect(kinds, row.name).toEqual(row.kinds);
        const after = await charged(tenantId);
        const delta = { none: 0, max, actual }[row.charge];
        expect({ global: after.global - before.global, tenant: after.tenant - before.tenant }, row.name).toEqual({
          global: delta,
          tenant: delta,
        });
      } finally {
        await sql(
          "UPDATE system_policy SET daily_spend_microdollars = 100000000000, catalog_version = ?, paid_work_enabled = true WHERE id = 1",
          PAID_PRICE_CATALOG_VERSION,
        );
      }
    }
  });

  it("the OperatorSpend entrypoint forwards only the four spend verbs for a real tenant", async () => {
    const operatorSpend = (bindings: Env) => new OperatorSpend(createExecutionContext(), bindings);
    const ask = async (bindings: Env, body: unknown) =>
      operatorSpend(bindings).fetch(
        new Request("https://operator/spend", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    const quote = { dayKey: new Date().toISOString().slice(0, 10), catalogVersion: 1, requestFingerprint: "f".repeat(64), maxMicrodollars: 10 };
    const identity = { tenantId: FOUNDER_TENANT_ID, opId: "operator:test:operator:1", quote };
    // Against an unbound env, so a 400 proves the request never reached a guard.
    const unbound = {} as Env;
    const rows: Array<[string, unknown, number, unknown?]> = [
      ["a lease verb", { kind: "acquire_lease", tenantId: FOUNDER_TENANT_ID, attemptId: "at_x", nowMs: 1 }, 400],
      ["a purge verb", { kind: "purge_tenant", tenantId: FOUNDER_TENANT_ID }, 400],
      ["a status verb", { kind: "spend_status" }, 400],
      // The pre-tenant storage root has no spend counter; --billing-tenant must name a user.
      ["the global tenant id", { ...identity, kind: "release_spend", tenantId: "global" }, 400],
      ["an extra field", { ...identity, kind: "release_spend", attemptId: "at_x" }, 400],
      // An operator command cannot admit work the tenant's own key pays for.
      ["a tenant-funded reserve", { ...identity, kind: "reserve_spend", nowMs: 1, payer: "tenant" }, 400],
      ["a spend verb with no authority bound", { ...identity, kind: "release_spend" }, 200, { ok: false, reason: "unavailable" }],
    ];
    for (const [name, body, status, decision] of rows) {
      const res = await ask(unbound, body);
      expect(res.status, name).toBe(status);
      if (decision) expect(await res.json(), name).toEqual(decision);
    }

    // Against the real guards: a dispatch whose usage cannot be read holds the
    // maximum, which is the whole cap here, so the next one is denied.
    const max = (await quoteWorkersAiRequest(WORKERS_AI_EMBEDDING_MODEL, EMBED_INPUT))!.maxMicrodollars;
    await sql("UPDATE tenant_limits SET daily_spend_microdollars = ? WHERE tenant_id = ?", max, FOUNDER_TENANT_ID);
    const kinds: string[] = [];
    const paid = (answer: () => Promise<unknown>) =>
      createPaidAi({
        tenantId: FOUNDER_TENANT_ID,
        attemptId: "operator:test",
        stage: "operator",
        ai: { run: async () => answer() },
        now: Date.now,
        rpc: async (body) => {
          kinds.push(String(body.kind));
          return (await ask(env as unknown as Env, body)).json();
        },
      }).run(WORKERS_AI_EMBEDDING_MODEL, EMBED_INPUT);
    await expect(paid(async () => ({ data: [] }))).resolves.toEqual({ data: [] });
    expect(kinds).toEqual(["reserve_spend", "mark_spend_dispatched", "settle_spend"]);
    const provider = vi.fn(async () => ({ data: [] }));
    await expect(paid(provider)).rejects.toMatchObject({ reason: "daily_spend" });
    expect(provider).not.toHaveBeenCalled();
  });

  it("processReading pays only with the tenant's own key", async () => {
    const logged: string[] = [];
    for (const method of ["info", "warn", "error"] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(args.map(String).join(" ")));
    }
    const bearer = (key: string) => `authorization=Bearer ${key}`;
    const xApiKey = (key: string) => `x-api-key=${key}`;
    const rows: Array<{
      name: string;
      key: string | null;
      // Stored beside `key`, with Anthropic selected as the reader's provider.
      anthropicKey?: string;
      // Answers the summary's dispatch, numbered from 1.
      provider: (input: RequestInfo | URL, tenantId: string, dispatch: number) => Promise<Response>;
      sent: string[];
      error?: Record<string, unknown>;
      after?: (tenantId: string) => Promise<void>;
    }> = [];
    // Two tenants, each through an HTTP retry: the retry re-resolves the key
    // and never falls back to the deployment's.
    for (const key of ["sk-tenant-a-aaaa", "sk-tenant-b-bbbb"]) {
      rows.push({
        name: `own key ${key} through a 500 retry`,
        key,
        provider: async (_input, _tenantId, dispatch) =>
          dispatch === 1 ? new Response("unavailable", { status: 500 }) : summaryResponse(),
        sent: Array(2).fill(bearer(key)),
      });
    }
    rows.push(
      {
        name: "no key stored",
        key: null,
        provider: async () => {
          throw new Error("summarized without a key");
        },
        sent: [],
        error: { code: "provider_key_required" },
      },
      {
        // Each dispatch resolves the key again, so removal stops the retry.
        name: "key removed after the first dispatch",
        key: "sk-tenant-removed-1111",
        provider: async (_input, tenantId, dispatch) => {
          if (dispatch > 1) throw new Error("provider called after the key was removed");
          await deleteProviderCredentials(testControlPlane(env), tenantId);
          return new Response("unavailable", { status: 500 });
        },
        sent: [bearer("sk-tenant-removed-1111")],
        error: { code: "provider_key_required" },
      },
      {
        // Each provider reads its own header; the other's never rides along.
        name: "both keys, Anthropic selected",
        key: "sk-tenant-openai-1212",
        anthropicKey: "sk-ant-tenant-3434",
        provider: async () => anthropicSummaryResponse(),
        sent: [xApiKey("sk-ant-tenant-3434")],
      },
      {
        name: "Anthropic rejects its key",
        key: "sk-tenant-openai-5656",
        anthropicKey: "sk-ant-tenant-rejected-7878",
        provider: async () =>
          new Response('{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}', { status: 401 }),
        sent: [xApiKey("sk-ant-tenant-rejected-7878")],
        error: { code: "provider_key_invalid", provider: "anthropic", stage: "summarize", http_status: 401 },
        after: async (tenantId) => {
          const db = testControlPlane(env);
          expect((await readProviderCredential(db, tenantId, "anthropic"))?.status).toBe("invalid");
          expect((await readProviderCredential(db, tenantId, "openai"))?.status).toBe("active");
        },
      },
      {
        // No deployment fallback, and no switch to OpenAI for the summary.
        name: "Anthropic key removed before the summary's retry",
        key: "sk-tenant-openai-9090",
        anthropicKey: "sk-ant-tenant-removed-2323",
        provider: async (_input, tenantId, dispatch) => {
          if (dispatch > 1) throw new Error("summarized after the Anthropic key was removed");
          await deleteProviderCredential(testControlPlane(env), { tenantId, provider: "anthropic" });
          return new Response("unavailable", { status: 500 });
        },
        sent: [xApiKey("sk-ant-tenant-removed-2323")],
        error: { code: "provider_key_required", provider: "anthropic", stage: "summarize" },
      },
    );

    const keys = [DEPLOYMENT_KEY, "sk-anthropic-deployment"];
    for (const row of rows) {
      const { tenantId } = await newTenant();
      const tenant = tenantOf(tenantId);
      if (row.key) {
        keys.push(row.key);
        await storeKey(tenantId, row.key);
      }
      if (row.anthropicKey) {
        keys.push(row.anthropicKey);
        await storeKey(tenantId, row.anthropicKey, "anthropic");
        await expect(updateProviderPreferences(testControlPlane(env), {
          userId: tenantId, nowMs: Date.parse(CREATED_AT), effort: "medium", summarizationProvider: "anthropic",
        })).resolves.toBe("ok");
      }
      const sent: string[] = [];
      let dispatches = 0;
      const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
        const headers = new Headers(init?.headers);
        const auth = headers.get("authorization");
        const apiKey = headers.get("x-api-key");
        sent.push([auth && `authorization=${auth}`, apiKey && `x-api-key=${apiKey}`].filter(Boolean).join(" "));
        dispatches += 1;
        return row.provider(input, tenantId, dispatches);
      });
      const job = await seedPending(tenant, `https://keys.example/${tenantId}`);
      await processReading(job, keysOn(), services(fetchFn), tenant);

      expect(sent, row.name).toEqual(row.sent);
      const manifest = await testReadingsFor(tenant).manifest(job.id);
      if (row.error) {
        expect(manifest, row.name).toMatchObject({ status: "failed", error: { ...row.error, retryable: false } });
      } else {
        expect(manifest?.status, row.name).toBe("ready");
      }
      await row.after?.(tenantId);
      const attempt = await testControlPlane(env).first<{ text: string; provider: string | null }>(
        `SELECT concat_ws(' ', checkpoint::text, error::text, events::text) AS text,
                checkpoint->'config'->>'provider' AS provider
         FROM reading_attempts WHERE tenant_id = ? AND id = ?`,
        tenantId,
        job.attemptId,
      );
      expect(attempt, `${row.name}: attempt row`).not.toBeNull();
      if (row.sent.length > 0) {
        expect(attempt!.provider, `${row.name}: attempt config`).toBe(row.anthropicKey ? "anthropic" : "openai");
      }
      const durable = `${attempt!.text} ${JSON.stringify(manifest)}`;
      for (const key of keys) expect(durable.includes(key), `${row.name}: attempt row holds ${key}`).toBe(false);
    }
    const log = logged.join("\n");
    for (const key of keys) expect(log.includes(key), `logs hold ${key}`).toBe(false);
  });

  it("processReading stops paid work when its lease or guard is gone, and publishes nothing", async () => {
    const plain = () => ({ ...env, ...NO_RETRY_DELAY }) as unknown as Env;
    const rows: Array<{
      name: string;
      // Installs the fault; returns its undo.
      install: (ctx: { summarySpend: string[]; embedder: ReturnType<typeof countingAi> }) => () => void;
      embed: Parameters<typeof countingAi>[0];
      embeds: number;
      summarySpend?: string[];
    }> = [
      {
        // Leases are presented inside the retry loop: the retry after a failed
        // embed is a new bill and must not leave without a live lease.
        name: "lease lost between an embed's failure and its retry",
        install: ({ embedder }) =>
          interceptGuard("GLOBAL_USAGE_GUARD", async (body, next) =>
            body.kind === "renew_lease" && embedder.runs() >= 1 ? Response.json({ ok: false, reason: "unavailable" }) : next(),
          ),
        embed: { failFirst: true },
        embeds: 1,
      },
      {
        name: "global usage guard binding absent",
        install: () => {
          const bindings = env as unknown as { GLOBAL_USAGE_GUARD?: DurableObjectNamespace };
          const original = bindings.GLOBAL_USAGE_GUARD;
          bindings.GLOBAL_USAGE_GUARD = undefined;
          return () => {
            bindings.GLOBAL_USAGE_GUARD = original;
          };
        },
        embed: {},
        embeds: 0,
      },
      {
        // The reading slot commits only once summarize holds dispatch
        // permission; a failed commit settles that permission at zero.
        name: "reading-slot commit fails at summarize",
        install: ({ summarySpend }) => {
          const restoreGlobal = interceptGuard("GLOBAL_USAGE_GUARD", async (body, next) => {
            if (String(body.opId).includes(":summarize:")) summarySpend.push(String(body.kind));
            return next();
          });
          const restoreTenant = interceptGuard("TENANT_USAGE_GUARD", async (body, next) =>
            body.kind === "commit_reading" ? Response.json({ ok: false, reason: "unavailable" }) : next(),
          );
          return () => {
            restoreTenant();
            restoreGlobal();
          };
        },
        embed: { failFirst: true },
        embeds: 2,
        summarySpend: ["reserve_spend", "mark_spend_dispatched", "settle_spend"],
      },
    ];

    for (const row of rows) {
      const { tenantId } = await newTenant();
      const tenant = tenantOf(tenantId);
      const job = await seedPending(tenant, `https://lease.example/${tenantId}`);
      const embedder = countingAi(row.embed);
      const fetchFn = vi.fn<typeof fetch>(async () => summaryResponse());
      const summarySpend: string[] = [];
      const restore = row.install({ summarySpend, embedder });
      try {
        const outcome = await processReading(job, plain(), services(fetchFn, embedder.ai), tenant).catch((error: unknown) => error);
        expect(outcome, row.name).toBeInstanceOf(DeferPaidWorkError);
      } finally {
        restore();
      }
      expect(embedder.runs(), `${row.name}: embeds`).toBe(row.embeds);
      expect(fetchFn, `${row.name}: summaries`).not.toHaveBeenCalled();
      if (row.summarySpend) expect(summarySpend, row.name).toEqual(row.summarySpend);
      await expect(testReadingsFor(tenant).manifest(job.id), row.name).resolves.toMatchObject({
        status: "pending",
        active_attempt: { id: job.attemptId },
      });
    }
  });

  // A question is embedded on Workers AI, so meaning search needs no provider
  // key whatever the reader summarizes with; the Anthropic key is the only
  // one a reader's summaries need.
  it.each<{
    name: string;
    anthropicKey: string | null;
  }>([
    { name: "meaning search with no provider key pays once under its lease, then reads above the floor", anthropicKey: null },
    { name: "meaning search with only an Anthropic key pays once under its lease, then reads above the floor", anthropicKey: "sk-ant-search-1111" },
  ])("$name", async (row) => {
    const { tenantId, token } = await newTenant();
    await sql("UPDATE user_settings SET summarization_provider = 'anthropic' WHERE user_id = ?", tenantId);
    if (row.anthropicKey) await storeKey(tenantId, row.anthropicKey, "anthropic");
    const readings = testReadingsFor(tenantOf(tenantId));
    await readings.seedListItems(["rd_near", "rd_far"].map((id) => ({
      id,
      key_prefix: buildKeyPrefix(id, CREATED_AT),
      url: `https://search.example/${id}`,
      status: "ready" as const,
      created_at: CREATED_AT,
    })));
    // One axis against the stub's uniform vector scores about 1/32.
    await readings.putEmbedding("rd_far", Array.from({ length: 1024 }, (_, i) => (i === 0 ? 1 : 0)));
    const events: string[] = [];
    const restore = interceptGuard("GLOBAL_USAGE_GUARD", async (body, next) => {
      events.push(String(body.kind));
      // Written only as the spend settles, so a read made before settlement
      // cannot find it.
      if (body.kind === "settle_spend") await readings.putEmbedding("rd_near", new Array(1024).fill(0.1));
      return next();
    });
    const fetchFn = vi.fn<typeof fetch>();
    try {
      const res = await createApp({ services: services(fetchFn) }).request(
        "/api/readings/search",
        {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ query: "why quiet tools hold attention" }),
        },
        keysOn(),
      );
      const json = (await res.json()) as { items?: { id: string }[] };
      const body = json.items ? { items: json.items.map((item) => item.id) } : json;
      expect({ status: res.status, body, events }).toEqual({
        status: 200,
        body: { items: ["rd_near"] },
        events: ["acquire_lease", "renew_lease", "reserve_spend", "mark_spend_dispatched", "settle_spend", "release_lease"],
      });
      expect(fetchFn, "no provider fetch for a question").not.toHaveBeenCalled();
      expect(await testControlPlane(env).all<Record<string, unknown>>(
        "SELECT step, reading_id, payer, input_tokens FROM model_calls WHERE tenant_id = ?", tenantId,
      )).toEqual([{ step: "embed_query", reading_id: null, payer: "operator", input_tokens: null }]);
    } finally {
      restore();
    }
  });

  // Goal: on a Workers AI environment an Anthropic-only reader saves to ready
  // with related readings and search answers, with no OpenAI key or request.
  it("an Anthropic-only reader on Workers AI embeddings saves, relates and searches within that model's vectors, billed to the operator", async () => {
    installQueueStub();
    const { tenantId, token } = await newTenant();
    await sql("UPDATE user_settings SET summarization_provider = 'anthropic' WHERE user_id = ?", tenantId);
    await storeKey(tenantId, "sk-ant-reader-4242", "anthropic");
    const readings = testReadingsFor(tenantOf(tenantId));
    await readings.seedListItems(["rd_qwen", "rd_legacy"].map((id) => ({
      id,
      key_prefix: buildKeyPrefix(id, CREATED_AT),
      url: `https://workers.example/${id}`,
      status: "ready" as const,
      created_at: CREATED_AT,
    })));
    const vector = new Array<number>(1024).fill(0.1);
    await readings.putEmbedding("rd_qwen", vector, WORKERS_AI_EMBEDDING_MODEL);
    // A vector from another model, 1536-d, must never be a neighbour of a Qwen3 reading.
    await readings.putEmbedding("rd_legacy", new Array(1536).fill(0.1), "legacy-embedding-model");

    const embedded: unknown[] = [];
    const aiServices = (fetchFn: typeof fetch): Services => ({
      ...services(fetchFn),
      ai: () => ({
        run: async (model, input) => {
          embedded.push({ model, ...input });
          const texts = (input.documents ?? input.queries) as string[];
          return { data: texts.map(() => vector), shape: [texts.length, 1024] };
        },
      }),
    });
    const fetched: string[] = [];
    const fetchFn = vi.fn<typeof fetch>(async (input) => {
      fetched.push(String(input instanceof Request ? input.url : input));
      return anthropicSummaryResponse();
    });
    const spend: Array<Record<string, any>> = [];
    const restore = interceptGuard("GLOBAL_USAGE_GUARD", async (body, next) => {
      spend.push(body);
      return next();
    });
    const runEnv: Env = { ...keysOn(), EMBEDDING_MODEL: WORKERS_AI_EMBEDDING_MODEL };
    const auth = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    try {
      const job = await seedPending(tenantOf(tenantId), "https://workers.example/new");
      await processReading(job, runEnv, aiServices(fetchFn), tenantOf(tenantId));

      const manifest = (await readings.manifest(job.id))!;
      expect(manifest.status).toBe("ready");
      expect(manifest.connections_neighbourhood_ids, "only the same model's vectors are neighbours").toEqual(["rd_qwen"]);
      expect(manifest).toMatchObject({ usage: { embedding: { model: WORKERS_AI_EMBEDDING_MODEL, tokens: null } } });
      expect(await readings.sql.query("SELECT model FROM reading_embeddings WHERE tenant_id = $1 AND reading_id = $2", [tenantId, job.id]))
        .toEqual([{ model: WORKERS_AI_EMBEDDING_MODEL }]);
      expect(fetched, "no OpenAI request").toEqual(["https://api.anthropic.com/v1/messages"]);

      const search = await createApp({ services: aiServices(fetchFn) }).request(
        "/api/readings/search",
        { method: "POST", headers: auth, body: JSON.stringify({ query: "quiet tools" }) },
        runEnv,
      );
      expect(search.status).toBe(200);
      const { items } = (await search.json()) as { items: { id: string; closeness: string }[] };
      expect(items.map((item) => [item.id, item.closeness]).sort()).toEqual([["rd_qwen", "close"], [job.id, "close"]].sort());

      // Documents are embedded bare; a question carries Qwen3's instruction.
      expect(embedded.map((call) => Object.keys(call as object).sort())).toEqual([
        ["documents", "model"],
        ["documents", "model"],
        ["instruction", "model", "queries"],
      ]);

      // Each call reserves and settles its maximum against the operator; the
      // reader's own key pays only the summary.
      const reserved = spend.filter((body) => body.kind === "reserve_spend");
      expect(reserved.map((body) => body.payer)).toEqual(["operator", "tenant", "operator", "operator"]);
      const operatorOps = new Map(reserved.filter((body) => body.payer === "operator").map((body) => [body.opId, body.quote.maxMicrodollars]));
      expect(operatorOps.size).toBe(3);
      for (const [opId, max] of operatorOps) {
        expect(spend.find((body) => body.kind === "settle_spend" && body.opId === opId)?.actualMicrodollars).toBe(max);
      }

      const retired = await createApp({ services: aiServices(fetchFn) }).request(
        "/api/readings/similar",
        { method: "POST", headers: auth, body: JSON.stringify({ query_embedding: vector }) },
        runEnv,
      );
      expect(retired.status).toBe(410);
    } finally {
      restore();
    }
  });

  it("intake refuses paid work it cannot admit and claims nothing", async () => {
    const rows: Array<{
      name: string;
      arrange: (tenantId: string) => Promise<unknown>;
      keys?: true;
      status: number;
      body: Record<string, unknown>;
      retryAfter?: RegExp;
    }> = [
      {
        name: "tenant limits missing",
        arrange: (tenantId) => sql("DELETE FROM tenant_limits WHERE tenant_id = ?", tenantId),
        status: 429,
        body: { error: "usage guard unavailable" },
      },
      {
        name: "monthly quota spent",
        arrange: async (tenantId) => {
          await sql("UPDATE tenant_limits SET monthly_readings = 1 WHERE tenant_id = ?", tenantId);
          // Intake counts the month on the injected services clock.
          const ns = (env as unknown as Env).TENANT_USAGE_GUARD!;
          const res = await ns.get(ns.idFromName(tenantId)).fetch("https://tenant-usage-guard/", {
            method: "POST",
            body: JSON.stringify({ kind: "reserve_reading", tenantId, opId: "at_earlier", nowMs: Date.parse(SERVICES_NOW) }),
          });
          expect(await res.json(), "earlier reading takes the only slot").toMatchObject({ ok: true });
        },
        status: 429,
        body: { code: "quota_exhausted", limit: "monthly" },
        retryAfter: /^[1-9][0-9]*$/,
      },
    ];

    for (const row of rows) {
      const queued = installQueueStub();
      const { tenantId, token } = await newTenant();
      await row.arrange(tenantId);
      const url = `https://intake.example/${tenantId}`;
      const res = await createApp({ services: services(vi.fn<typeof fetch>()) }).request(
        "/api/readings",
        {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ url, email: false }),
        },
        row.keys ? keysOn() : env,
      );
      expect(res.status, row.name).toBe(row.status);
      expect(await res.json(), row.name).toMatchObject(row.body);
      if (row.retryAfter) expect(res.headers.get("Retry-After"), row.name).toMatch(row.retryAfter);
      expect(queued, `${row.name}: queued`).toHaveLength(0);
      const readings = testReadingsFor(tenantOf(tenantId));
      await expect(readings.urlOwnerId(url), `${row.name}: URL claim`).resolves.toBeNull();
      const [{ n }] = await readings.sql.query<{ n: number }>("SELECT count(*)::int AS n FROM readings WHERE tenant_id = $1", [tenantId]);
      expect(n, `${row.name}: reading rows`).toBe(0);
    }
  });

  it.each(PROVIDER_KEY_GATE.map((row) => [row.name, row] as const))("%s", async (_name, row) => {
    const queued = installQueueStub();
    const { tenantId, token } = await newTenant();
    await arrangeSelection(tenantId, row.selection);
    await arrangeKey(tenantId, "openai", row.openai);
    await arrangeKey(tenantId, "anthropic", row.anthropic);
    const kinds: string[] = [];
    const restore = row.needed === null
      ? undefined
      : interceptGuard("TENANT_USAGE_GUARD", async (body, next) => {
          kinds.push(String(body.kind));
          return next();
        });
    const keyed = row.keys ? keysOn() : env;
    const app = createApp({ services: services(vi.fn<typeof fetch>()) });
    try {
      const whoami = await app.request("/api/whoami", { headers: { authorization: `Bearer ${token}` } }, keyed);
      expect(whoami.status, row.name).toBe(200);
      const identity = GetWhoamiResponseSchema.parse(await whoami.json());
      expect(identity.needs_provider_key, row.name).toBe(row.needed !== null);
      expect(identity.provider_key_provider, row.name).toBe(row.needed);

      const url = `https://intake.example/${tenantId}`;
      const res = await app.request(
        "/api/readings",
        {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ url, email: false }),
        },
        keyed,
      );
      if (row.needed === null) {
        expect(res.status, row.name).toBe(202);
        await expect(testReadingsFor(tenantOf(tenantId)).urlOwnerId(url), row.name).resolves.not.toBeNull();
      } else {
        expect(res.status, row.name).toBe(409);
        expect(await res.json(), row.name).toEqual({
          error: "connect a key, then retry",
          code: "provider_key_required",
          provider: row.needed,
        });
        expect(queued, row.name).toHaveLength(0);
        const readings = testReadingsFor(tenantOf(tenantId));
        await expect(readings.urlOwnerId(url), row.name).resolves.toBeNull();
        const [{ n }] = await readings.sql.query<{ n: number }>("SELECT count(*)::int AS n FROM readings WHERE tenant_id = $1", [tenantId]);
        expect(n, row.name).toBe(0);
        expect(kinds, row.name).toEqual(["admit_request"]);
      }
    } finally {
      restore?.();
    }
  });
});

// Goal (REL-95 piece 1): every paid send leaves one model_calls row stating the
// tokens its reply reported, so a reader can see where their usage went. The
// recorder never fails or retries the work it describes.
describe("model call records", () => {
  const modelCalls = async (tenantId: string) =>
    (await testControlPlane(env).all<Record<string, unknown>>(
      `SELECT step, provider, model, payer, reading_id, attempt_id, input_tokens, cached_input_tokens,
              cache_write_tokens, output_tokens, reasoning_tokens, charged_microdollars
         FROM model_calls WHERE tenant_id = ? ORDER BY called_at, step`,
      tenantId,
    ));

  it("records a null row for each Workers AI embedding and each error reply, and tokens for each usable one", async () => {
    const { tenantId } = await newTenant();
    const tenant = tenantOf(tenantId);
    await storeKey(tenantId, "sk-tenant-openai-1111");
    let dispatches = 0;
    const fetchFn = vi.fn<typeof fetch>(async () =>
      ++dispatches === 1 ? new Response("unavailable", { status: 500 }) : summaryResponse(),
    );
    const job = await seedPending(tenant, `https://models.example/${tenantId}`);
    await processReading(job, keysOn(), services(fetchFn), tenant);

    const rows = await modelCalls(tenantId);
    const summaries = rows.filter((row) => row.step === "summarize");
    expect(summaries).toHaveLength(2);
    // The 500 states no usage; the retry's reply states 100 input and 50 output tokens.
    const failed = summaries.find((row) => row.input_tokens === null);
    expect(failed).toMatchObject({
      provider: "openai", payer: "tenant", reading_id: job.id, attempt_id: job.attemptId, output_tokens: null,
    });
    expect(failed!.charged_microdollars).toBeGreaterThan(0);
    expect(summaries.find((row) => row.input_tokens !== null)).toMatchObject({
      provider: "openai", payer: "tenant", reading_id: job.id,
      input_tokens: 100, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 50, reasoning_tokens: 0,
    });
    for (const step of ["embed_source", "embed_summary"]) {
      const embeds = rows.filter((row) => row.step === step);
      expect(embeds, step).toHaveLength(1);
      expect(embeds[0], step).toMatchObject({
        provider: "workers_ai", model: WORKERS_AI_EMBEDDING_MODEL, payer: "operator", reading_id: job.id,
        input_tokens: null, output_tokens: null,
      });
      expect(embeds[0]!.charged_microdollars, step).toBeGreaterThan(0);
    }
    expect(rows).toHaveLength(4);
    // The rows state what the guard counted against the tenant, no more and no less.
    expect(rows.reduce((sum, row) => sum + Number(row.charged_microdollars), 0)).toBe((await charged(tenantId)).tenant);
  });

  it("records the held maximum, not the smaller actual cost, when the guard's settlement does not land", async () => {
    const { tenantId } = await newTenant();
    const real = spendRpcFor(env as unknown as Env);
    const paid = createPaidFetch({
      tenantId, attemptId: crypto.randomUUID(), stage: "summarize", readingId: "rd_hold",
      fetch: async () => Response.json({ model: "claude-sonnet-5-5", usage: { input_tokens: 100, output_tokens: 50 } }), now: Date.now,
      rpc: async (body) => (body.kind === "settle_spend" ? ({ ok: false, reason: "guard_unavailable" } as never) : real(body)),
      recordCall: (call) => pgModelCallStoreFor(testSql(), tenantOf(tenantId)).record(call),
    });
    const source = { url: "https://example.com", extractedText: "An article.", similarReadings: [] };
    const res = await paid("https://api.anthropic.com/v1/messages", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(buildAnthropicBody(source, "claude-sonnet-5-5", "medium")),
    });
    expect(res.ok).toBe(true);
    const [row] = await modelCalls(tenantId);
    // The reply stated usage, so the actual cost is far below the hold the guard keeps.
    expect(row).toMatchObject({ input_tokens: 100, output_tokens: 50, provider: "anthropic" });
    const held = (await charged(tenantId)).tenant;
    expect(held).toBeGreaterThan(0);
    expect(Number(row!.charged_microdollars)).toBe(held);
  });

  it("records Anthropic and Gemini usage in the provider-neutral columns", async () => {
    const { tenantId } = await newTenant();
    const send = async (provider: "anthropic" | "gemini", url: string, body: object, reply: object) => {
      const wrapped = createPaidFetch({
        tenantId, attemptId: `attempt-${provider}`, stage: "summarize", readingId: "rd_test", fetch: async () => Response.json(reply),
        now: Date.now, rpc: spendRpcFor(env as unknown as Env),
        recordCall: (call) => pgModelCallStoreFor(testSql(), tenantOf(tenantId)).record(call),
      });
      const res = await wrapped(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      expect(res.ok, provider).toBe(true);
    };
    const source = { url: "https://example.com", extractedText: "An article.", similarReadings: [] };
    await send("anthropic", "https://api.anthropic.com/v1/messages", buildAnthropicBody(source, "claude-sonnet-5-5", "medium"), {
      model: "claude-sonnet-5-5",
      usage: { input_tokens: 500, output_tokens: 600, cache_read_input_tokens: 2_000, cache_creation_input_tokens: 300 },
    });
    await send("gemini", GEMINI_INTERACTIONS_URL, buildGeminiBody(source), {
      status: "completed",
      usage: { total_input_tokens: 10_000, total_cached_tokens: 4_000, total_output_tokens: 500, total_thought_tokens: 1_500 },
    });
    const rows = await modelCalls(tenantId);
    // Anthropic's input excludes its cache buckets; the stored input adds them back. It reports
    // no reasoning count, so the column stays null rather than claiming zero.
    expect(rows.find((row) => row.provider === "anthropic")).toMatchObject({
      input_tokens: 2_800, cached_input_tokens: 2_000, cache_write_tokens: 300, output_tokens: 600, reasoning_tokens: null,
    });
    // Gemini's output beside its thought tokens is stored whole; thought tokens are the reasoning part.
    expect(rows.find((row) => row.provider === "gemini")).toMatchObject({
      input_tokens: 10_000, cached_input_tokens: 4_000, cache_write_tokens: 0, output_tokens: 2_000, reasoning_tokens: 1_500,
    });
  });

  it("never fails the send when the recorder fails, and logs model_call_record_failed", async () => {
    const { tenantId } = await newTenant();
    const errors: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => void errors.push(String(line)));
    const paid = createPaidAi({
      tenantId, attemptId: crypto.randomUUID(), stage: "embed_query",
      ai: { run: async () => ({ data: [[0.1]], shape: [1, 1] }) },
      now: Date.now, rpc: spendRpcFor(env as unknown as Env),
      recordCall: async () => { throw new Error("database unavailable"); },
    });
    await expect(paid.run(WORKERS_AI_EMBEDDING_MODEL, EMBED_INPUT)).resolves.toEqual({ data: [[0.1]], shape: [1, 1] });
    expect(errors.map((line) => JSON.parse(line)).filter((entry) => entry.event === "model_call_record_failed"))
      .toEqual([expect.objectContaining({ tenant_id: tenantId, message: "database unavailable" })]);
  });
  describe("hosted judges", () => {
    const judgeEnv = (): Env => ({ ...keysOn(), RELATIONSHIP_REFRESH: "1" }) as Env;
    const founder = { tenantId: parseTenantId(FOUNDER_TENANT_ID)! };
    const RUN_AT = "2026-09-28T00:00:02.000Z";
    const reply = (value: unknown) =>
      Response.json({
        id: "resp_judge", object: "response", status: "completed",
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(value) }] }],
        usage: { input_tokens: 700, output_tokens: 90, input_tokens_details: { cached_tokens: 128 }, output_tokens_details: { reasoning_tokens: 30 } },
      });
    beforeEach(() => storeKey(FOUNDER_TENANT_ID, "sk-founder-judge-1111"));
    const seedReady = async (id: string, extra: Record<string, unknown> = {}) => {
      const readings = testReadingsFor(founder);
      const url = `https://judge.example/${id}`;
      const keyPrefix = await readings.seed({
        id, url, url_hash: await sha256Hex(url), source_type: "url", status: "ready",
        content_type: "text/html", content_status: "captured", content_bytes: 0, content_sha256: "0".repeat(64),
        created_at: CREATED_AT, updated_at: CREATED_AT, title: `Reading ${id}`, tldr: `About ${id}.`,
        summary_markdown: `Summary of ${id}.`, tags: ["quiet"], keywords: ["quiet", "tools", "attention"],
        people: ["Ada Lovelace"], orgs: [], connections: [], ...extra,
      } as Manifest);
      await readings.putEmbedding(id, new Array(1024).fill(0.1));
      return keyPrefix;
    };
    const idsInRows = async () =>
      (await testControlPlane(env).all<Record<string, unknown>>(
        "SELECT step, reading_id, partner_reading_id, payer, input_tokens, cached_input_tokens, output_tokens, reasoning_tokens FROM model_calls WHERE tenant_id = ?",
        FOUNDER_TENANT_ID,
      ));

    it("records a judge_connections call against the judged reading", async () => {
      const aPrefix = await seedReady("rd_judge_a");
      await seedReady("rd_judge_b");
      const fetchFn = vi.fn<typeof fetch>(async () => reply({ novelty_verdict: "novel", connections: [{ id: "rd_judge_b", reason: "Both are about quiet tools." }] }));
      await processRelationshipJudge(
        { version: 1, kind: "judge", tenantId: FOUNDER_TENANT_ID, runAt: RUN_AT, readingId: "rd_judge_a", keyPrefix: aPrefix },
        judgeEnv(), services(fetchFn),
      );
      expect(fetchFn).toHaveBeenCalledOnce();
      expect(await idsInRows()).toEqual([
        expect.objectContaining({
          step: "judge_connections", reading_id: "rd_judge_a", partner_reading_id: null,
          input_tokens: 700, cached_input_tokens: 128, output_tokens: 90, reasoning_tokens: 30,
        }),
      ]);
    });

    it("records a judge_tension call against both readings of the pair", async () => {
      const aPrefix = await seedReady("rd_tension_a");
      const bPrefix = await seedReady("rd_tension_b");
      const fetchFn = vi.fn<typeof fetch>(async () => reply({ verdict: "none", side: null, reason: "They agree." }));
      await processTensionJudge(
        {
          version: 1, kind: "tension", tenantId: FOUNDER_TENANT_ID, runAt: RUN_AT,
          a: { id: "rd_tension_a", key_prefix: aPrefix }, b: { id: "rd_tension_b", key_prefix: bPrefix },
        },
        judgeEnv(), services(fetchFn),
      );
      expect(fetchFn).toHaveBeenCalledOnce();
      expect(await idsInRows()).toEqual([
        expect.objectContaining({
          step: "judge_tension", reading_id: "rd_tension_a", partner_reading_id: "rd_tension_b", input_tokens: 700, output_tokens: 90,
        }),
      ]);
      const store = pgModelCallStoreFor(testSql(), founder);
      for (const id of ["rd_tension_a", "rd_tension_b"]) {
        expect(await store.usageForReading(id), id).toMatchObject([{ step: "judge_tension", calls: 1, input_tokens: 700 }]);
      }
    });
  });
});
