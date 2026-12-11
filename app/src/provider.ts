import { z } from "zod";
import type { AccountRead, AccountRefusal } from "./account-state";
import { ApiError } from "./api/errors";
import { WORKERS_AI_EMBEDDINGS } from "./embedding-provider";
import { actingTenantOf, messageOf } from "./reading";

// Provider settings from /api/auth/provider (reading-lite-gh341.8; ADR 0004):
// the reader's own OpenAI key and optional Anthropic and Gemini keys
// (gh341.15), each shown masked, which provider summarizes, the summary effort, and the daily
// spending cap, with today's charges from /api/auth/provider/usage. Fetched in
// the browser only, like the rest of the account pages (ADR 0003). The
// projections mirror ProviderSettingsResponseSchema and
// ProviderUsageResponseSchema (src/schemas/api.ts); unknown fields pass
// through, and a malformed one is the retryable "unexpected body" error rather
// than a crash in a component. No response ever carries the key itself.

export const EffortSchema = z.enum(["low", "medium", "high"]);
export type Effort = z.infer<typeof EffortSchema>;

export const ProviderIdSchema = z.enum(["openai", "anthropic", "gemini"]);
export type ProviderId = z.infer<typeof ProviderIdSchema>;

export interface ProviderFacts {
  name: string;
  /** The one model each provider summarizes with, as readers know it. */
  model: string;
  /** Where its key is connected (POST), replaced (POST), and removed (DELETE). */
  keyPath: string;
}

/**
 * The models mirror the backend's fixed ones (OPENAI_SUMMARIZATION_MODEL and
 * ANTHROPIC_MODEL in wrangler.toml, and GEMINI_MODEL in
 * src/modules/gemini; ADR 0004, one model per provider). The settings response
 * does not name them, so a model change edits this table.
 */
export const PROVIDERS: Record<ProviderId, ProviderFacts> = {
  openai: { name: "OpenAI", model: "gpt-5.6-terra", keyPath: "/api/auth/provider" },
  anthropic: { name: "Anthropic", model: "Claude Sonnet 5.5", keyPath: "/api/auth/provider/anthropic" },
  gemini: { name: "Gemini", model: "Gemini 4 Hydrogen", keyPath: "/api/auth/provider/gemini" },
};

/** A provider the backend named, read as OpenAI when it named none (an older backend). */
export function providerIdOf(value: unknown): ProviderId {
  return value === "anthropic" || value === "gemini" ? value : "openai";
}

const CredentialSchema = z.looseObject({
  provider: z.string().min(1),
  last_four: z.string(),
  status: z.enum(["active", "invalid"]),
  validated_at_ms: z.number().nullable(),
});

export interface ProviderCredential {
  provider: string;
  last_four: string;
  status: "active" | "invalid";
  validated_at_ms: number | null;
}

const Microdollars = z.number().int().positive();

export const ProviderSettingsSchema = z.looseObject({
  credential: CredentialSchema.nullable(),
  // Absent from an older backend's body, which had no Anthropic key.
  anthropic_credential: CredentialSchema.nullable().default(null),
  // Absent from a backend that predates Gemini.
  gemini_credential: CredentialSchema.nullable().default(null),
  summarization_provider: ProviderIdSchema.default("openai"),
  effort: EffortSchema,
  daily_spend_cap_microdollars: Microdollars.nullable(),
  effective_daily_spend_microdollars: Microdollars,
  operator_daily_spend_microdollars: Microdollars,
});
/** The fields this app reads; the schema lets the rest pass through. */
export interface ProviderSettings {
  /** The OpenAI key: needed to summarize with OpenAI, and for embeddings when OpenAI makes them. */
  credential: ProviderCredential | null;
  anthropic_credential: ProviderCredential | null;
  gemini_credential: ProviderCredential | null;
  /** Who writes summaries and judges connections and tensions. */
  summarization_provider: ProviderId;
  effort: Effort;
  /** The reader's own cap, or null when they have not lowered it. */
  daily_spend_cap_microdollars: number | null;
  /** The cap the spend guard admits against: the smaller of the two. */
  effective_daily_spend_microdollars: number;
  /** The hosting limit: the reader's cap may be lower, never higher. */
  operator_daily_spend_microdollars: number;
}

export const ProviderUsageSchema = z.looseObject({
  day_key: z.string().min(1),
  charged_microdollars: z.number().int().nonnegative(),
  effective_daily_spend_microdollars: Microdollars,
  reset_at_ms: z.number(),
  observed_at_ms: z.number(),
});
export interface ProviderUsage {
  day_key: string;
  /** Today's charges as the guard counts them: holds for running requests at their most. */
  charged_microdollars: number;
  effective_daily_spend_microdollars: number;
  reset_at_ms: number;
  observed_at_ms: number;
}

/** Account-scoped, so sign-in and sign-out drop them (src/auth/session.ts). */
export function providerQueryKey(userId: string): readonly unknown[] {
  return ["provider", userId];
}
export function providerUsageQueryKey(userId: string): readonly unknown[] {
  return ["provider-usage", userId];
}

export type ProviderResult = AccountRead<ProviderSettings>;
export type ProviderUsageResult = AccountRead<ProviderUsage>;

export function providerFromResponse(status: number, body: unknown): ProviderResult {
  if (status === 200) return { state: "ready", value: parsedSettings(body) };
  if (status === 403) return { state: "forbidden" };
  if (status === 412) return { state: "account-changed", acting_tenant: actingTenantOf(body) };
  throw new ApiError(status, messageOf(body) ?? `provider settings returned ${status}`);
}

/**
 * Today's charges. A 503 is the guard not answering; it throws like any
 * other failure, and the page says so beside the cap rather than over it.
 */
export function usageFromResponse(status: number, body: unknown): ProviderUsageResult {
  if (status === 200) {
    const parsed = ProviderUsageSchema.safeParse(body);
    if (!parsed.success) throw new ApiError(status, "usage returned an unexpected body");
    return { state: "ready", value: parsed.data };
  }
  if (status === 403) return { state: "forbidden" };
  if (status === 412) return { state: "account-changed", acting_tenant: actingTenantOf(body) };
  throw new ApiError(status, messageOf(body) ?? `usage returned ${status}`);
}

/** Why the provider's check refused a key (ProviderKeyRejection in the control plane). */
export type KeyRejection = "invalid_key" | "model_access";

/**
 * What a key's POST answered, for either provider's route. The backend checks
 * the key with its provider before storing it: `rejected` is the provider
 * refusing it, and `provider-unavailable` is the provider not answering, so
 * nothing was stored either way. `invalid` is a body the backend refused before asking. A 403
 * or a 412 refuses the account. A 401 and anything else throw.
 */
export type KeyConnectOutcome =
  | { kind: "saved"; settings: ProviderSettings }
  | { kind: "rejected"; reason: KeyRejection }
  | { kind: "invalid" }
  | { kind: "provider-unavailable" }
  | AccountRefusal;

export function keyConnectFromResponse(status: number, body: unknown): KeyConnectOutcome {
  if (status === 200) return { kind: "saved", settings: parsedSettings(body) };
  const code = codeOf(body);
  if (status === 400) {
    return code === "invalid_key" || code === "model_access" ? { kind: "rejected", reason: code } : { kind: "invalid" };
  }
  if (status === 503 && code === "provider_unavailable") return { kind: "provider-unavailable" };
  return refusalOf(status, body) ?? throwFailure(status, body, "failed to connect the key");
}

/** What a key's DELETE answered: the settings without that key, or a refusal. */
export type KeyRemoveOutcome = { kind: "saved"; settings: ProviderSettings } | AccountRefusal;

export function keyRemoveFromResponse(status: number, body: unknown): KeyRemoveOutcome {
  if (status === 200) return { kind: "saved", settings: parsedSettings(body) };
  return refusalOf(status, body) ?? throwFailure(status, body, "failed to remove the key");
}

/**
 * POST /api/auth/provider/preferences (PostProviderPreferencesBodySchema):
 * any of the fields. A null cap puts the hosting limit back.
 */
export interface PreferencesBody {
  effort?: Effort;
  daily_spend_cap_microdollars?: number | null;
  summarization_provider?: ProviderId;
}

/**
 * What the preferences save answered. `cap-above` is a cap over the hosting
 * limit, which may have been lowered since the page loaded;
 * `key-required` is choosing Anthropic or Gemini without that provider's
 * active key, which may have been removed or refused since. Every 403 refuses
 * the account.
 */
export type PreferencesSaveOutcome =
  | { kind: "saved"; settings: ProviderSettings }
  | { kind: "cap-above" }
  | { kind: "key-required"; provider: "anthropic" | "gemini" }
  | { kind: "invalid" }
  | AccountRefusal;

const PREFERENCE_REFUSALS: Readonly<Record<string, PreferencesSaveOutcome>> = {
  cap_above_operator_default: { kind: "cap-above" },
  anthropic_key_required: { kind: "key-required", provider: "anthropic" },
  gemini_key_required: { kind: "key-required", provider: "gemini" },
};

export function preferencesSaveFromResponse(status: number, body: unknown): PreferencesSaveOutcome {
  if (status === 200) return { kind: "saved", settings: parsedSettings(body) };
  if (status === 400) return PREFERENCE_REFUSALS[codeOf(body) ?? ""] ?? { kind: "invalid" };
  if (status === 403) return { kind: "forbidden" };
  if (status === 412) return { kind: "account-changed", actingTenant: actingTenantOf(body) };
  throw new ApiError(status, messageOf(body) ?? "failed to save provider preferences");
}

/**
 * A key's state as the page names it. The backend has no removed state:
 * a removed key is no key. `removed` is a removal made on this visit, so the
 * page can say what removing it changed.
 */
export type KeyState =
  | { kind: "missing" }
  | { kind: "removed" }
  | { kind: "connected"; lastFour: string; validatedAtMs: number | null }
  | { kind: "invalid"; lastFour: string };

export function credentialOf(settings: ProviderSettings, provider: ProviderId): ProviderCredential | null {
  switch (provider) {
    case "openai":
      return settings.credential;
    case "anthropic":
      return settings.anthropic_credential;
    case "gemini":
      return settings.gemini_credential;
  }
}

export function keyStateOf(settings: ProviderSettings, provider: ProviderId, removedHere: boolean): KeyState {
  const credential = credentialOf(settings, provider);
  if (credential === null) return removedHere ? { kind: "removed" } : { kind: "missing" };
  if (credential.status === "invalid") return { kind: "invalid", lastFour: credential.last_four };
  return { kind: "connected", lastFour: credential.last_four, validatedAtMs: credential.validated_at_ms };
}

/**
 * The key a save waits for, by the backend's rule (providerKeyNeeded in
 * src/control-plane/tenant-provider-keys.ts): the OpenAI key first while
 * OpenAI makes the embeddings, then the summarizing provider's key. Null when
 * nothing is missing. It applies only while the backend requires reader keys,
 * which whoami's `needs_provider_key` says.
 */
export function keyGateOf(settings: ProviderSettings): ProviderId | null {
  if (!WORKERS_AI_EMBEDDINGS && settings.credential?.status !== "active") return "openai";
  const summarizer = settings.summarization_provider;
  return credentialOf(settings, summarizer)?.status === "active" ? null : summarizer;
}

/**
 * The key the backend refuses work for and the reader has to replace: one the
 * save gate would name, refused by its provider. A refused key that does no
 * work pauses nothing.
 */
export function rejectedKeyOf(settings: ProviderSettings): ProviderId | null {
  const openAiWorks = !WORKERS_AI_EMBEDDINGS || settings.summarization_provider === "openai";
  if (openAiWorks && settings.credential?.status === "invalid") return "openai";
  const summarizer = settings.summarization_provider;
  return summarizer !== "openai" && credentialOf(settings, summarizer)?.status === "invalid" ? summarizer : null;
}

/** The backend's key bounds (PostProviderKeyBodySchema): 4 to 256 characters, no whitespace. */
const KEY_MIN = 4;
const KEY_MAX = 256;

/** The field's value checked before any request; the key sent is the trimmed value. */
export function keyInputError(value: string): "empty" | "malformed" | null {
  const key = value.trim();
  if (key === "") return "empty";
  if (key.length < KEY_MIN || key.length > KEY_MAX || /\s/.test(key)) return "malformed";
  return null;
}

const MICRODOLLARS_PER_DOLLAR = 1_000_000;
const CENT = 10_000;

const USD = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

/** Dollars and cents; a charge under a cent says so rather than rounding to nothing. */
export function formatUsd(microdollars: number): string {
  if (microdollars > 0 && microdollars < CENT) return "less than $0.01";
  return USD.format(microdollars / MICRODOLLARS_PER_DOLLAR);
}

/** A cap as the field's value: plain dollars and cents, no symbol. */
export function dollarsOf(microdollars: number): string {
  return (microdollars / MICRODOLLARS_PER_DOLLAR).toFixed(2);
}

/**
 * The cap field read as a new cap. Dollars with up to two decimal places, an
 * optional leading `$`; more than zero, and no more than the hosting limit,
 * since the reader may only lower it.
 */
export type CapInput =
  | { kind: "cap"; microdollars: number }
  | { kind: "empty" }
  | { kind: "zero" }
  | { kind: "invalid" }
  | { kind: "above" };

export function capFromDollars(value: string, operatorMicrodollars: number): CapInput {
  const text = value.trim().replace(/^\$\s*/, "");
  if (text === "") return { kind: "empty" };
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) return { kind: "invalid" };
  const cents = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  const microdollars = cents * CENT;
  if (!Number.isSafeInteger(microdollars)) return { kind: "invalid" };
  if (microdollars === 0) return { kind: "zero" };
  if (microdollars > operatorMicrodollars) return { kind: "above" };
  return { kind: "cap", microdollars };
}

function parsedSettings(body: unknown): ProviderSettings {
  const parsed = ProviderSettingsSchema.safeParse(body);
  if (!parsed.success) throw new ApiError(200, "provider settings returned an unexpected body");
  return parsed.data;
}

function codeOf(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const code = (body as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

/** A key write's account refusal, 403 or 412; undefined for anything else. */
function refusalOf(status: number, body: unknown): AccountRefusal | undefined {
  if (status === 403) return { kind: "forbidden" };
  if (status === 412) return { kind: "account-changed", actingTenant: actingTenantOf(body) };
  return undefined;
}

function throwFailure(status: number, body: unknown, fallback: string): never {
  throw new ApiError(status, messageOf(body) ?? fallback);
}
