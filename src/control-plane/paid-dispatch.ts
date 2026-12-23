import type { Env } from "../index";
import {
  parsePaidUsage,
  quotePaidRequest,
  quoteWorkersAiRequest,
  type PaidProvider,
  type PaidQuote,
  type PaidTokens,
} from "../modules/paid-pricing";
import type { AiRunner } from "../modules/ai-runner";
import { geminiErrorMessage, isGeminiKeyRejection } from "../modules/gemini";
import { GLOBAL_USAGE_GUARD_NAME } from "./constants";
import { DeferPaidWorkError } from "./processing-leases";
import type { ModelCallRecorder, ModelCallStep } from "../modules/stores/postgres/model-call-store";
import type { SpendPayer } from "./spend-ledger";

// The only paid-dispatch seam, for provider HTTP requests and Workers AI
// binding calls. Install INSIDE provider retry:
// each invocation is a new possible bill and gets a fresh operation UUID. RPC
// replay uses the same UUID; queue redelivery and HTTP retries must never reuse
// a previously dispatched operation to authorize another provider request.
//
// One authority reserves tenant and global spend atomically before fetch. A
// crash/lost mark response can hold money for a request that never left; it
// cannot release money for one that might have left. Neither cancellation
// nor a provider error proves zero usage. Settlement happens before the caller
// parses the output so refusals and invalid summaries still account for usage.
export class SpendAdmissionError extends DeferPaidWorkError {
  constructor(readonly reason: string) {
    super();
    this.name = "SpendAdmissionError";
    this.message = `paid spend admission: ${reason}`;
  }
}

// A provider verdict about the account rather than the request: retrying the
// same request cannot succeed until the reader replaces the key, grants it
// model access, or adds credit, so neither HTTP nor queue retry applies
// (ADR 0004). A rate-limit 429 stays RateLimitedError and a 5xx stays an
// adapter error. `provider` names whose account answered, for failure copy.
export type ProviderAccountErrorCode =
  | "provider_key_invalid"
  | "provider_model_access"
  | "provider_insufficient_quota"
  | "hosted_provider_quota";

const ACCOUNT_ERROR_MESSAGES: Record<ProviderAccountErrorCode, string> = {
  provider_key_invalid: "the provider rejected the key; replace it, then retry",
  provider_model_access: "the key cannot use the model; grant its project access, then retry",
  provider_insufficient_quota: "the provider account is out of quota; check its billing, then retry",
  hosted_provider_quota: "the hosted provider account is out of quota; retry later",
};

export class ProviderAccountError extends Error {
  constructor(
    readonly code: ProviderAccountErrorCode,
    readonly status: number,
    readonly provider: KeyedProvider,
  ) {
    super(ACCOUNT_ERROR_MESSAGES[code]);
    this.name = code;
  }
}

/** The providers a request carries a key for; the Workers AI binding takes none. */
type KeyedProvider = Exclude<PaidProvider, "workers_ai">;

type RpcDecision = { ok: boolean; state?: string; fresh?: boolean; reason?: string };
export type SpendRpc = (body: Record<string, unknown>) => Promise<RpcDecision>;

export type PaidAuthorization =
  | { mode: "deployment" }
  | {
    mode: "tenant";
    // The key for the provider the quote names; each provider is its own row.
    resolve: (provider: KeyedProvider) => Promise<{ key: string; credentialVersion: number }>;
    // Fenced by the provider and version that were sent, so an Anthropic 401
    // leaves the OpenAI row alone and a key replaced while the rejected
    // request was in flight stays active.
    markInvalid: (provider: KeyedProvider, credentialVersion: number, nowMs: number) => Promise<void>;
  };

export interface PaidFetchDeps {
  tenantId: string;
  attemptId: string;
  // "operator" labels offline operator commands, which have no pipeline stage.
  // "embed_query" is a reader's meaning search, which has no reading.
  stage: ModelCallStep;
  // What the call was for, kept on its model_calls row. A tension judgement
  // names both readings of its pair.
  readingId?: string;
  partnerReadingId?: string;
  // Called once per send, outside any transaction; omitted by callers that do
  // not record (operator tools until they pass one).
  recordCall?: ModelCallRecorder;
  fetch: typeof fetch;
  rpc: SpendRpc;
  now: () => number;
  newDispatchId?: () => string;
  beforeDispatch?: () => Promise<void>;
  onAuthorizedDispatch?: () => Promise<void>;
  authorization?: PaidAuthorization;
}

export function spendRpcFor(env: Env): SpendRpc {
  return async (body) => {
    const ns = env.GLOBAL_USAGE_GUARD;
    if (!ns) return { ok: false, reason: "unavailable" };
    const stub = ns.get(ns.idFromName(GLOBAL_USAGE_GUARD_NAME));
    // A lost reserve/release/settle response is safely replayable. Mark is
    // intentionally single-use: a replay after a lost response denies dispatch.
    for (let retry = 0; retry < 2; retry++) {
      try {
        const response = await stub.fetch("https://spend-guard/", {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
        });
        if (!response.ok) continue;
        const value: unknown = await response.json();
        if (value && typeof value === "object" && "ok" in value && typeof value.ok === "boolean") {
          return value as RpcDecision;
        }
      } catch { /* No successful response means no permission. */ }
    }
    return { ok: false, reason: "unavailable" };
  };
}

// WHATWG `redirect: "error"` is not implemented in workerd. `manual` returns
// the 3xx (or an opaque redirect with status 0) without following; refuse it
// so a redirect cannot create an unpriced dispatch.
function isUnfollowedRedirect(response: Response): boolean {
  return response.status === 0 || (response.status >= 300 && response.status < 400);
}

type PaidDispatchDeps = Pick<
  PaidFetchDeps,
  "tenantId" | "attemptId" | "stage" | "rpc" | "now" | "newDispatchId" | "beforeDispatch" | "onAuthorizedDispatch"
  | "readingId" | "partnerReadingId" | "recordCall"
>;

interface PaidCall<T> {
  quote: PaidQuote;
  payer: SpendPayer;
  signal?: AbortSignal | null | undefined;
  /** Attaches whatever the send needs, after permission and again after onAuthorizedDispatch. */
  attachKey?: () => Promise<void>;
  /** The one provider request, and its charge when the answer states usage. */
  send: () => Promise<{ result: T; actualMicrodollars: number | null; tokens?: PaidTokens | null }>;
}

// One paid request, however it reaches its provider: reserve, mark, run,
// settle. A send that throws, or an answer without usable usage, leaves the
// maximum charged.
async function dispatchPaid<T>(deps: PaidDispatchDeps, request: PaidCall<T>): Promise<T> {
  const { quote, payer, signal } = request;
  if (signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
  await deps.beforeDispatch?.();
  const opId = `${deps.attemptId}:${deps.stage}:${(deps.newDispatchId ?? (() => crypto.randomUUID()))()}`;
  const nowMs = deps.now();
  const identity = { tenantId: deps.tenantId, opId, quote: {
    dayKey: new Date(nowMs).toISOString().slice(0, 10),
    catalogVersion: quote.catalogVersion, requestFingerprint: quote.fingerprint, maxMicrodollars: quote.maxMicrodollars,
  }};
  const reserve = { ...identity, kind: "reserve_spend", nowMs, payer };
  const call = async (body: Record<string, unknown>): Promise<RpcDecision> => {
    try { return await deps.rpc(body); }
    catch { return { ok: false, reason: "unavailable" }; }
  };
  const report = (state: string, fields: Record<string, unknown> = {}) => console.info(JSON.stringify({
    event: "paid_spend", tenant_id: deps.tenantId, op_id: opId, payer, provider: quote.provider,
    state, max_microdollars: quote.maxMicrodollars, ...fields,
  }));
  const result = await call(reserve);
  if (!result.ok || result.state !== "reserved") {
    // A lost reserve response needs no distributed compensation. The single
    // authority expires any unused hold; no dispatch permission was granted.
    report("blocked", {reason: result.reason ?? "operation_conflict"});
    throw new SpendAdmissionError(result.reason ?? "operation_conflict");
  }
  report("reserved");
  if (signal?.aborted) {
    await call({ ...identity, kind: "release_spend" });
    throw new DOMException("The operation was aborted.", "AbortError");
  }
  const permission = await call({ ...identity, kind: "mark_spend_dispatched" });
  if (!permission.ok || permission.fresh !== true) {
    await call({ ...identity, kind: "release_spend" });
    report("blocked", {reason: permission.reason ?? "dispatch_uncertain"});
    throw new SpendAdmissionError(permission.reason ?? "dispatch_uncertain");
  }
  // A lost row never fails or retries the work: the provider already ran and
  // answered, and spend settles on its own record. Unknown usage records no
  // tokens and the maximum the guard keeps held.
  const recordCall = async (tokens: PaidTokens | null, actual: number | null) => {
    if (!deps.recordCall) return;
    try {
      await deps.recordCall({
        id: opId, calledAtMs: nowMs, step: deps.stage,
        readingId: deps.readingId ?? null, partnerReadingId: deps.partnerReadingId ?? null,
        attemptId: deps.attemptId, provider: quote.provider, model: quote.model, payer,
        tokens, chargedMicrodollars: actual ?? quote.maxMicrodollars,
      });
    } catch (error) {
      console.error(JSON.stringify({
        event: "model_call_record_failed", tenant_id: deps.tenantId, op_id: opId,
        message: error instanceof Error ? error.message : String(error),
      }));
    }
  };
  const attachKey = async () => {
    try {
      await request.attachKey?.();
    } catch (error) {
      const canceled = await call({ ...identity, kind: "settle_spend", actualMicrodollars: 0 });
      report(canceled.ok ? "settled" : "unresolved", {actual_microdollars: 0, reason: "credential_unavailable"});
      throw error;
    }
  };
  await attachKey();
  try {
    await deps.onAuthorizedDispatch?.();
  } catch (error) {
    // Permission is fresh and nothing has been sent. Zero is a known outcome,
    // unlike a transport failure after sending the provider request.
    const canceled = await call({ ...identity, kind: "settle_spend", actualMicrodollars: 0 });
    report(canceled.ok ? "settled" : "unresolved", {actual_microdollars: 0, reason: "quota_commit_failed"});
    throw error;
  }
  await attachKey();
  let sent: { result: T; actualMicrodollars: number | null; tokens?: PaidTokens | null };
  try {
    sent = await request.send();
  } catch (error) {
    report("unresolved", {reason: "transport_error"});
    await recordCall(null, null);
    throw error;
  }
  const actual = sent.actualMicrodollars;
  // What counts against the limit: the settled amount, or the held maximum
  // when usage was unknown or settlement did not land.
  let charged: number | null = null;
  if (actual !== null) {
    const settled = await call({ ...identity, kind: "settle_spend", actualMicrodollars: actual });
    if (settled.ok) {
      report("settled", {actual_microdollars: actual});
      charged = actual;
    } else report("unresolved", {reason: "settlement_unavailable"});
    if (!settled.ok) console.warn(JSON.stringify({ event: "paid_spend_settlement_held", op_id: opId, reason: settled.reason }));
  } else report("unresolved", {reason: "missing_valid_usage"});
  await recordCall(sent.tokens ?? null, charged);
  return sent.result;
}

export function createPaidFetch(deps: PaidFetchDeps): typeof fetch {
  return async (input, init) => {
    // Provider adapters supply a URL and an explicit JSON body. Do not inherit
    // hidden Request bodies or permit redirects to create an unpriced dispatch.
    const url = input instanceof URL ? input.toString() : typeof input === "string" ? input : "";
    // An omitted tier inherits the OpenAI project's setting, which can be
    // premium. Pin the standard tier before quoting and hashing the wire body.
    if (url === "https://api.openai.com/v1/responses" && typeof init?.body === "string") {
      try {
        const body: unknown = JSON.parse(init.body);
        if (body && typeof body === "object" && !Array.isArray(body) && !("service_tier" in body)) {
          init = { ...init, body: JSON.stringify({ ...body, service_tier: "default" }) };
        }
      } catch { /* The quote rejects invalid JSON. */ }
    }
    const quote = await quotePaidRequest(url, init ?? {});
    // An HTTP request is never quoted for the Workers AI binding.
    if (!quote || quote.provider === "workers_ai") throw new SpendAdmissionError("unbounded_request");
    const provider = quote.provider;
    // The tenant pays only when its own key is attached; deployment keys and
    // operator tools bill the operator.
    const payer: SpendPayer = deps.authorization?.mode === "tenant" ? "tenant" : "operator";
    let sentCredentialVersion: number | null = null;
    const response = await dispatchPaid(deps, {
      quote,
      payer,
      signal: init?.signal,
      attachKey: async () => {
        if (deps.authorization?.mode !== "tenant") return;
        const resolved = await deps.authorization.resolve(provider);
        init = withProviderKey(init, provider, resolved.key);
        sentCredentialVersion = resolved.credentialVersion;
      },
      send: async () => {
        // workerd rejects `redirect: "error"`; manual + refuse-3xx is the fail-closed equivalent.
        const response = await deps.fetch(input, { ...init, redirect: "manual" });
        if (isUnfollowedRedirect(response)) {
          response.body?.cancel().catch(() => {});
          throw new TypeError(`paid dispatch refused redirect (${response.status})`);
        }
        let actualMicrodollars: number | null = null;
        let tokens: PaidTokens | null = null;
        try {
          const usage = response.ok ? parsePaidUsage(quote, await response.clone().json()) : null;
          if (usage) {
            tokens = usage.tokens;
            if (usage.microdollars <= quote.maxMicrodollars) actualMicrodollars = usage.microdollars;
          }
        } catch { /* Invalid/missing usage leaves the maximum charged. */ }
        return { result: response, actualMicrodollars, tokens };
      },
    });
    await throwIfAccountFailure(response, deps, provider, sentCredentialVersion);
    return response;
  };
}

/**
 * The paid seam for the Workers AI binding. The operator's Cloudflare account
 * pays and no key is involved. Workers AI states no usage, so a call settles
 * at the maximum it reserved.
 */
export function createPaidAi(deps: PaidDispatchDeps & { ai: AiRunner }): AiRunner {
  return {
    run: async (model, input) => {
      const quote = await quoteWorkersAiRequest(model, input);
      if (!quote) throw new SpendAdmissionError("unbounded_request");
      return dispatchPaid(deps, {
        quote,
        payer: "operator",
        send: async () => ({
          result: await deps.ai.run(model, input),
          actualMicrodollars: quote.maxMicrodollars,
        }),
      });
    },
  };
}

// Checked before fetchWithRetry sees the status, so an exhausted account never
// becomes RateLimitedError. A 401 or 403 (and the 404 Anthropic and Gemini
// answer for a model the key cannot see) is about the tenant's key only when
// one was sent; on deployment keys it stays the adapter's error. Only a
// rejected key invalidates it: a 403 means a valid key lacks model or project
// access, which replacing the same key would not fix (provider-key-check
// agrees). Google rejects a bad key with a 400, not a 401.
async function throwIfAccountFailure(
  response: Response,
  deps: PaidFetchDeps,
  provider: KeyedProvider,
  credentialVersion: number | null,
): Promise<void> {
  const fail = (code: ProviderAccountErrorCode): never => {
    response.body?.cancel().catch(() => {});
    throw new ProviderAccountError(code, response.status, provider);
  };
  const tenantKeySent = deps.authorization?.mode === "tenant" && credentialVersion !== null;
  if (tenantKeySent && (response.status === 403 || (provider !== "openai" && response.status === 404))) {
    fail("provider_model_access");
  }
  const keyRejected = response.status === 401 || (provider === "gemini" && await isGeminiKeyRejectedResponse(response));
  if (keyRejected && deps.authorization?.mode === "tenant" && credentialVersion !== null) {
    try {
      await deps.authorization.markInvalid(provider, credentialVersion, deps.now());
    } catch (error) {
      // The attempt still fails as key-invalid; the next dispatch meets the
      // provider's rejection again and retries the mark.
      console.error(JSON.stringify({
        event: "provider_key_mark_invalid_failed",
        tenant_id: deps.tenantId,
        provider,
        credential_version: credentialVersion,
        message: error instanceof Error ? error.message : String(error),
      }));
    }
    fail("provider_key_invalid");
  }
  // Exhausted quota fails now on either key, but only the tenant's own is the
  // reader's billing to fix; on deployment keys it is the operator's.
  if (await isAccountExhausted(response, provider)) {
    fail(tenantKeySent ? "provider_insufficient_quota" : "hosted_provider_quota");
  }
}

async function isGeminiKeyRejectedResponse(response: Response): Promise<boolean> {
  if (response.status !== 400) return false;
  try {
    return isGeminiKeyRejection(await response.clone().json());
  } catch {
    return false;
  }
}

// OpenAI: the `insufficient_quota` 429. Anthropic: any 402, a 400 naming the
// credit balance, or a 429 naming the usage limit (a monthly cap that keeps
// failing until access resumes). The Anthropic messages are matched loosely
// until a real key confirms their wording (reading-lite-gh341.15.8). Gemini
// answers every quota failure as one 429 RESOURCE_EXHAUSTED, a per-minute limit
// included, so only a message naming depleted prepaid credit or a spend cap
// counts as an account failure; any other 429 stays a retryable rate limit.
async function isAccountExhausted(response: Response, provider: KeyedProvider): Promise<boolean> {
  if (provider === "anthropic" && response.status === 402) return true;
  if (response.status !== 429 && !(provider === "anthropic" && response.status === 400)) return false;
  try {
    const body: unknown = await response.clone().json();
    if (provider === "gemini") {
      return /prepayment|credits? (?:are |is )?(?:depleted|exhausted)|spend(?:ing)? (?:cap|limit)/i
        .test(geminiErrorMessage(body) ?? "");
    }
    const error = body && typeof body === "object" && "error" in body ? body.error : null;
    if (!error || typeof error !== "object") return false;
    const { code, type, message } = error as { code?: unknown; type?: unknown; message?: unknown };
    if (provider === "openai") return code === "insufficient_quota" || type === "insufficient_quota";
    const text = typeof message === "string" ? message : "";
    return response.status === 400
      ? type === "invalid_request_error" && /credit balance/i.test(text)
      : /usage limit|spend limit/i.test(text);
  } catch {
    return false;
  }
}

// Each provider reads its own header; drop the other so a deployment key an
// adapter set can never ride along with the tenant's.
function withProviderKey(init: RequestInit | undefined, provider: KeyedProvider, key: string): RequestInit {
  const headers = new Headers(init?.headers);
  headers.delete("authorization");
  headers.delete("x-api-key");
  headers.delete("x-goog-api-key");
  if (provider === "anthropic") headers.set("x-api-key", key);
  else if (provider === "gemini") headers.set("x-goog-api-key", key);
  else headers.set("authorization", `Bearer ${key}`);
  return { ...init, headers };
}
