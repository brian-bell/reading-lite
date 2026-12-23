/**
 * The runtime price catalog is intentionally small and versioned.  It is a
 * reservation catalog, not a display-price feed: a request using a model or
 * shape outside this table has no safe upper bound and must not be dispatched.
 *
 * Rates are microdollars per token, represented as hundredths of a
 * microdollar.  Keeping the unit integral avoids a floating-point money value
 * crossing the reservation boundary.
 */
import { anthropicMessagesControls } from "../summarizer/anthropic-models";

// Changing an existing rate is a policy migration: raise this and add a
// db/migrations/ file that moves system_policy.catalog_version to match. The
// guard admits only the policy row's version, so an older checkout cannot
// reserve at superseded rates, and all paid work stops if the row stays
// behind. Adding a model changes no rate and keeps the version.
export const PAID_PRICE_CATALOG_VERSION = 2;

const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";
const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const GEMINI_INTERACTIONS_URL = "https://generativelanguage.googleapis.com/v1beta/interactions";
const RATE_DENOMINATOR = 100;
const ANTHROPIC_MAX_GEOGRAPHY_MULTIPLIER_NUMERATOR = 11;
const ANTHROPIC_MAX_GEOGRAPHY_MULTIPLIER_DENOMINATOR = 10;
// Anthropic's published tool-use overhead reaches 804 tokens (Opus 4.7).
// 1,024 covers that table plus request framing:
// https://docs.anthropic.com/en/docs/build-with-claude/tool-use#tool-use-pricing
const PROTOCOL_OVERHEAD_TOKENS = 1_024;
const OPENAI_LONG_CONTEXT_TOKENS = 272_000;

type Rate = number; // hundredths of one microdollar per token

interface OpenAIPriceTier {
  input: Rate;
  cached: Rate;
  cacheWrite: Rate;
  output: Rate;
}

interface OpenAIRates {
  standard: OpenAIPriceTier;
  longContext: OpenAIPriceTier;
}

interface AnthropicRates {
  input: Rate;
  cacheRead: Rate;
  cacheWrite: Rate;
  cacheWrite1h: Rate;
  output: Rate;
}

/** When OPENAI_RESPONSE_RATES was read from OpenAI's pricing page. */
export const OPENAI_PRICE_DATE = "2026-12-13";

// Frozen from the official provider pricing pages on 2026-12-13:
// https://developers.openai.com/api/docs/pricing
// https://docs.anthropic.com/en/docs/about-claude/pricing
// https://platform.claude.com/docs/en/api/service-tiers
//
// Dated conservative bounds. A reservation keeps the catalog version it was
// quoted under and is never repriced from a later table: actualPaidCost
// refuses it, which leaves its maximum charged.
const OPENAI_RESPONSE_RATES: Record<string, OpenAIRates> = {
  "gpt-5.6-sol": {
    standard: { input: 500, cached: 50, cacheWrite: 625, output: 3000 },
    longContext: { input: 1000, cached: 100, cacheWrite: 1250, output: 4500 },
  },
  "gpt-5.6-terra": {
    standard: { input: 200, cached: 20, cacheWrite: 250, output: 1200 },
    longContext: { input: 400, cached: 40, cacheWrite: 500, output: 1800 },
  },
  "gpt-5.6-luna": {
    standard: { input: 20, cached: 2, cacheWrite: 25, output: 120 },
    longContext: { input: 40, cached: 4, cacheWrite: 50, output: 180 },
  },
};

// Flat on purpose: no model below has a long-context tier, so there is no
// Anthropic counterpart to OPENAI_LONG_CONTEXT_TOKENS.  Verified 2026-09-19:
// https://platform.claude.com/docs/en/about-claude/pricing#long-context-pricing
// https://platform.claude.com/docs/en/build-with-claude/context-windows
// Claude 4.6 and later bill the full 1M window at standard rates with no beta
// header.  Opus 4.5 has a 200k window and rejects longer input with a 400
// rather than billing it.  The older premium above 200k input tokens applied
// to Sonnet 4 / 4.5 under the context-1m beta header, which this service never
// sends.  Re-check both pages before adding a model here.
const ANTHROPIC_MESSAGE_RATES: Record<string, AnthropicRates> = {
  // Ceiling, not the list price. Haiku 5.5 bills $0.10 in / $0.50 out up to
  // 100,000 prompt tokens and 5x that above it; this table has no tiers, so
  // these are the over-100k rates (5-minute write rounded up from 62.5).
  // https://platform.claude.com/docs/en/about-claude/pricing
  "claude-haiku-5-5": { input: 50, cacheRead: 5, cacheWrite: 63, cacheWrite1h: 100, output: 250 },
  // Cache reads bill at 0.05x input on this model, not the usual 0.1x:
  // https://platform.claude.com/docs/en/about-claude/pricing#prompt-caching
  "claude-sonnet-5-5": { input: 200, cacheRead: 10, cacheWrite: 250, cacheWrite1h: 400, output: 1000 },
  "claude-sonnet-5": { input: 200, cacheRead: 20, cacheWrite: 250, cacheWrite1h: 400, output: 1000 },
  "claude-sonnet-4-6": { input: 300, cacheRead: 30, cacheWrite: 375, cacheWrite1h: 600, output: 1500 },
  "claude-opus-5": { input: 500, cacheRead: 50, cacheWrite: 625, cacheWrite1h: 1000, output: 2500 },
  "claude-opus-4-8": { input: 500, cacheRead: 50, cacheWrite: 625, cacheWrite1h: 1000, output: 2500 },
  "claude-opus-4-7": { input: 500, cacheRead: 50, cacheWrite: 625, cacheWrite1h: 1000, output: 2500 },
  "claude-opus-4-6": { input: 500, cacheRead: 50, cacheWrite: 625, cacheWrite1h: 1000, output: 2500 },
  "claude-opus-4-5-20251101": { input: 500, cacheRead: 50, cacheWrite: 625, cacheWrite1h: 1000, output: 2500 },
};

interface GeminiRates {
  input: Rate;
  cached: Rate;
  output: Rate;
}

// Gemini 4 Hydrogen, read from https://ai.google.dev/gemini-api/docs/pricing on
// 2026-12-11: $1.50 in, $0.075 cached, $7.50 out per million tokens. The cached
// rate rounds 7.5 up to 8, as the Workers AI rate below does. Thought tokens
// bill at the output rate. Hydrogen has no long-context tier on that page;
// re-check it before adding a model here.
const GEMINI_INTERACTION_RATES: Record<string, GeminiRates> = {
  "gemini-4-hydrogen": { input: 150, cached: 8, output: 750 },
};

// Workers AI bills the operator's Cloudflare account. The list price is $0.012
// per million input tokens (1.2 here), rounded up to keep money integral:
// https://developers.cloudflare.com/workers-ai/platform/pricing/
// Verified 2026-12-11.
const WORKERS_AI_EMBEDDING_RATES: Record<string, Rate> = {
  "@cf/qwen/qwen3-embedding-0.6b": 2,
};

export type PaidProvider = "openai" | "anthropic" | "gemini" | "workers_ai";
export type PaidRequestKind = "embedding" | "responses" | "messages" | "interactions";

export interface PaidQuote {
  catalogVersion: typeof PAID_PRICE_CATALOG_VERSION;
  provider: PaidProvider;
  kind: PaidRequestKind;
  model: string;
  /** Maximum charge for this one HTTP dispatch, in integer microdollars. */
  maxMicrodollars: number;
  /** SHA-256 of the non-secret request identity, for durable dispatch records. */
  fingerprint: string;
  /** The cache-write rate selected by the validated Anthropic request shape. */
  anthropicCacheWriteRate?: Rate;
}

/**
 * Quotes exactly the provider requests this service emits.  It deliberately
 * accepts only a JSON string body: streams, form bodies, file/image inputs,
 * and unknown endpoints cannot be bounded from the data available here.
 *
 * Input tokens are bounded by one token per UTF-8 payload byte.  That is a
 * conservative encoding bound over the complete serialized request (including
 * instructions, tools, schemas, source and similar-reading context), rather
 * than the planning-only bytes/4 estimate.
 */
export async function quotePaidRequest(
  url: string,
  init: RequestInit,
): Promise<PaidQuote | null> {
  if (init.method?.toUpperCase() !== "POST" || !isJson(init.headers) || typeof init.body !== "string") {
    return null;
  }
  const body = parseJsonObject(init.body);
  if (!body) return null;
  const inputTokenCeiling = utf8Bytes(init.body) + PROTOCOL_OVERHEAD_TOKENS;
  if (!isSafeNonnegativeInteger(inputTokenCeiling)) return null;

  let quote: Omit<PaidQuote, "fingerprint"> | null = null;
  if (url === OPENAI_RESPONSES_URL) {
    quote = quoteOpenAIResponse(body, inputTokenCeiling);
  } else if (url === ANTHROPIC_MESSAGES_URL) {
    quote = quoteAnthropicMessage(body, inputTokenCeiling);
  } else if (url === GEMINI_INTERACTIONS_URL) {
    quote = quoteGeminiInteraction(body, inputTokenCeiling);
  }
  if (!quote) return null;

  return {
    ...quote,
    fingerprint: await sha256Hex(`${PAID_PRICE_CATALOG_VERSION}:${url}:${init.body}`),
  };
}

/**
 * Quotes a Workers AI binding call. Only embedding inputs are priced, bounded
 * like the HTTP requests by one token per byte of the serialized input.
 */
export async function quoteWorkersAiRequest(model: string, input: unknown): Promise<PaidQuote | null> {
  const rate = WORKERS_AI_EMBEDDING_RATES[model];
  if (!rate || !isRecord(input) || !isWorkersAiEmbeddingInput(input)) return null;
  const serialized = JSON.stringify(input);
  const maxMicrodollars = microdollars([{ tokens: utf8Bytes(serialized) + PROTOCOL_OVERHEAD_TOKENS, rate }]);
  if (maxMicrodollars === null) return null;
  return {
    catalogVersion: PAID_PRICE_CATALOG_VERSION,
    provider: "workers_ai",
    kind: "embedding",
    model,
    maxMicrodollars,
    fingerprint: await sha256Hex(`${PAID_PRICE_CATALOG_VERSION}:workers_ai:${model}:${serialized}`),
  };
}

function isWorkersAiEmbeddingInput(input: Record<string, unknown>): boolean {
  if (hasExactKeys(input, ["documents"])) return isEmbeddingInput(input.documents);
  return hasExactKeys(input, ["queries", "instruction"]) &&
    isEmbeddingInput(input.queries) && typeof input.instruction === "string";
}

/**
 * What a provider reply states it used, in the provider-neutral shape
 * `model_calls` stores. `input` counts all input including `cachedInput` and
 * `cacheWrite`; `output` includes `reasoning`. A provider that does not report
 * a category states 0 for it, except reasoning, which is null when the provider
 * does not report it (Anthropic).
 */
export interface PaidTokens {
  input: number;
  cachedInput: number;
  cacheWrite: number;
  output: number;
  /** Null when the provider does not report reasoning separately (Anthropic). */
  reasoning: number | null;
}

export interface PaidUsage {
  tokens: PaidTokens;
  /** The charge at the catalog price, before the quote's maximum is applied. */
  microdollars: number;
}

/**
 * The one reader of a provider usage envelope. `null` means the response is
 * missing usage, malformed, from the wrong endpoint, or the quote came from
 * another catalog version; Workers AI returns no usage at all.
 */
export function parsePaidUsage(quote: PaidQuote, json: unknown): PaidUsage | null {
  if (quote.catalogVersion !== PAID_PRICE_CATALOG_VERSION || !isRecord(json)) return null;
  switch (quote.kind) {
    case "embedding":
      return null;
    case "responses":
      return openAIResponseUsage(quote, json);
    case "messages":
      return anthropicMessageUsage(quote, json);
    case "interactions":
      return geminiInteractionUsage(quote, json);
  }
}

/**
 * Returns a reconciliable actual charge only for a fully valid provider usage
 * envelope. `null` means the reservation must remain at its maximum because
 * the usage is unreadable, or exceeds the original conservative quote.
 */
export function actualPaidCost(quote: PaidQuote, json: unknown): number | null {
  const cost = parsePaidUsage(quote, json)?.microdollars ?? null;
  return cost !== null && cost <= quote.maxMicrodollars ? cost : null;
}

function quoteOpenAIResponse(body: Record<string, unknown>, inputTokens: number): Omit<PaidQuote, "fingerprint"> | null {
  const model = stringValue(body.model);
  const rates = model ? OPENAI_RESPONSE_RATES[model] : undefined;
  const outputTokens = positiveSafeInteger(body.max_output_tokens);
  if (!model || !rates || outputTokens === null || !isHostedOpenAIResponse(body)) return null;
  // A cache write is the most expensive input category.  Reserve that category
  // for every prompt; reconciliation later uses the provider's disjoint usage
  // fields so cached and cache-write tokens are never charged twice.
  const tier = openAIPriceTier(rates, inputTokens);
  const maxInputRate = Math.max(tier.input, tier.cached, tier.cacheWrite);
  const maxMicrodollars = microdollars([
    { tokens: inputTokens, rate: maxInputRate },
    { tokens: outputTokens, rate: tier.output },
  ]);
  return maxMicrodollars === null
    ? null
    : { catalogVersion: PAID_PRICE_CATALOG_VERSION, provider: "openai", kind: "responses", model, maxMicrodollars };
}

function quoteAnthropicMessage(body: Record<string, unknown>, inputTokens: number): Omit<PaidQuote, "fingerprint"> | null {
  const model = stringValue(body.model);
  const rates = model ? ANTHROPIC_MESSAGE_RATES[model] : undefined;
  const outputTokens = positiveSafeInteger(body.max_tokens);
  if (!model || !rates || outputTokens === null || !isHostedAnthropicMessage(body)) return null;
  const cacheWriteRate = anthropicCacheWriteRate(body, rates);
  if (cacheWriteRate === null) return null;
  const maxInputRate = Math.max(rates.input, rates.cacheRead, cacheWriteRate);
  const maxMicrodollars = microdollars([
    { tokens: inputTokens, rate: maxInputRate },
    { tokens: outputTokens, rate: rates.output },
  ], ANTHROPIC_MAX_GEOGRAPHY_MULTIPLIER_NUMERATOR, ANTHROPIC_MAX_GEOGRAPHY_MULTIPLIER_DENOMINATOR);
  return maxMicrodollars === null
    ? null
    : { catalogVersion: PAID_PRICE_CATALOG_VERSION, provider: "anthropic", kind: "messages", model, maxMicrodollars, anthropicCacheWriteRate: cacheWriteRate };
}

function quoteGeminiInteraction(body: Record<string, unknown>, inputTokens: number): Omit<PaidQuote, "fingerprint"> | null {
  const model = stringValue(body.model);
  const rates = model ? GEMINI_INTERACTION_RATES[model] : undefined;
  if (!model || !rates || !isHostedGeminiInteraction(body)) return null;
  const outputTokens = positiveSafeInteger((body.generation_config as Record<string, unknown>).max_output_tokens);
  if (outputTokens === null) return null;
  // Thought tokens count toward the output allowance, so the output cap
  // bounds them too.
  const maxMicrodollars = microdollars([
    { tokens: inputTokens, rate: Math.max(rates.input, rates.cached) },
    { tokens: outputTokens, rate: rates.output },
  ]);
  return maxMicrodollars === null
    ? null
    : { catalogVersion: PAID_PRICE_CATALOG_VERSION, provider: "gemini", kind: "interactions", model, maxMicrodollars };
}

function geminiInteractionUsage(quote: PaidQuote, json: Record<string, unknown>): PaidUsage | null {
  if (quote.provider !== "gemini") return null;
  const rates = GEMINI_INTERACTION_RATES[quote.model];
  const usage = recordValue(json.usage);
  if (!rates || !usage) return null;
  const input = nonnegativeSafeInteger(usage.total_input_tokens);
  const output = nonnegativeSafeInteger(usage.total_output_tokens);
  const cached = optionalNonnegativeSafeInteger(usage.total_cached_tokens);
  const thought = optionalNonnegativeSafeInteger(usage.total_thought_tokens);
  // total_cached_tokens is part of total_input_tokens, not beside it.
  if (input === null || output === null || cached === null || thought === null || cached > input) return null;
  const cost = microdollars([
    { tokens: input - cached, rate: rates.input },
    { tokens: cached, rate: rates.cached },
    { tokens: output + thought, rate: rates.output },
  ]);
  return cost === null ? null : {
    tokens: { input, cachedInput: cached, cacheWrite: 0, output: output + thought, reasoning: thought },
    microdollars: cost,
  };
}

function openAIResponseUsage(quote: PaidQuote, json: Record<string, unknown>): PaidUsage | null {
  if (quote.provider !== "openai" || !responseModelMatches(quote, json)) return null;
  const rates = OPENAI_RESPONSE_RATES[quote.model];
  const usage = recordValue(json.usage);
  if (!rates || !usage || !responseServiceTierMatches(json)) return null;
  const input = nonnegativeSafeInteger(usage.input_tokens);
  const output = nonnegativeSafeInteger(usage.output_tokens);
  const rawInputDetails = usage.input_tokens_details;
  const inputDetails = recordValue(rawInputDetails);
  if (rawInputDetails !== undefined && inputDetails === null) return null;
  const cached = inputDetails ? optionalNonnegativeSafeInteger(inputDetails.cached_tokens) : 0;
  const cacheWrite = inputDetails ? optionalNonnegativeSafeInteger(inputDetails.cache_write_tokens) : 0;
  if (input === null || output === null || cached === null || cacheWrite === null || cached + cacheWrite > input) return null;
  if (usage.total_tokens !== undefined && nonnegativeSafeInteger(usage.total_tokens) !== input + output) return null;
  const tier = openAIPriceTier(rates, input);
  const cost = microdollars([
    { tokens: input - cached - cacheWrite, rate: tier.input },
    { tokens: cached, rate: tier.cached },
    { tokens: cacheWrite, rate: tier.cacheWrite },
    // Reasoning tokens are included in output_tokens by the Responses API.
    { tokens: output, rate: tier.output },
  ]);
  if (cost === null) return null;
  // Reasoning is informational: a reply that omits or garbles it still settles.
  const reasoningRaw = recordValue(usage.output_tokens_details)?.reasoning_tokens;
  const reasoning = reasoningRaw === undefined ? 0 : nonnegativeSafeInteger(reasoningRaw);
  return {
    tokens: { input, cachedInput: cached, cacheWrite, output, reasoning: reasoning !== null && reasoning <= output ? reasoning : 0 },
    microdollars: cost,
  };
}

function anthropicMessageUsage(quote: PaidQuote, json: Record<string, unknown>): PaidUsage | null {
  if (quote.provider !== "anthropic" || !responseModelMatches(quote, json)) return null;
  const rates = ANTHROPIC_MESSAGE_RATES[quote.model];
  const usage = recordValue(json.usage);
  if (!rates || !usage) return null;
  const input = nonnegativeSafeInteger(usage.input_tokens);
  const output = nonnegativeSafeInteger(usage.output_tokens);
  const cacheRead = optionalNonnegativeSafeInteger(usage.cache_read_input_tokens);
  const cacheWrite = optionalNonnegativeSafeInteger(usage.cache_creation_input_tokens);
  if (input === null || output === null || cacheRead === null || cacheWrite === null) return null;
  // Anthropic reports the cache buckets separately from input_tokens.
  // Omitted inference_geo inherits the workspace default.  Do not send an
  // override: reserve and settle at the documented maximum US multiplier.
  const cost = microdollars([
    { tokens: input, rate: rates.input },
    { tokens: cacheRead, rate: rates.cacheRead },
    { tokens: cacheWrite, rate: quote.anthropicCacheWriteRate ?? rates.cacheWrite },
    { tokens: output, rate: rates.output },
  ], ANTHROPIC_MAX_GEOGRAPHY_MULTIPLIER_NUMERATOR, ANTHROPIC_MAX_GEOGRAPHY_MULTIPLIER_DENOMINATOR);
  // input_tokens excludes the cache buckets; the stored input includes them.
  return cost === null ? null : {
    tokens: { input: input + cacheRead + cacheWrite, cachedInput: cacheRead, cacheWrite, output, reasoning: null },
    microdollars: cost,
  };
}

function microdollars(
  terms: Array<{ tokens: number; rate: Rate }>,
  multiplierNumerator = 1,
  multiplierDenominator = 1,
): number | null {
  if (!isSafeNonnegativeInteger(multiplierNumerator) || !isSafeNonnegativeInteger(multiplierDenominator) || multiplierDenominator === 0) return null;
  let hundredths = 0;
  for (const { tokens, rate } of terms) {
    if (!isSafeNonnegativeInteger(tokens) || !isSafeNonnegativeInteger(rate)) return null;
    const value = tokens * rate;
    if (!Number.isSafeInteger(value) || !Number.isSafeInteger(hundredths + value)) return null;
    hundredths += value;
  }
  const scaled = hundredths * multiplierNumerator;
  if (!Number.isSafeInteger(scaled)) return null;
  const denominator = RATE_DENOMINATOR * multiplierDenominator;
  if (!Number.isSafeInteger(denominator)) return null;
  const result = Math.ceil(scaled / denominator);
  return Number.isSafeInteger(result) ? result : null;
}

function isJson(headers: HeadersInit | undefined): boolean {
  const contentType = new Headers(headers).get("content-type");
  return contentType?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isEmbeddingInput(value: unknown): boolean {
  return typeof value === "string" || (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string"));
}

function isHostedOpenAIResponse(body: Record<string, unknown>): boolean {
  const required = [
    "model", "store", "reasoning", "max_output_tokens", "instructions", "input", "text", "prompt_cache_options",
  ];
  if (!hasAllAndOnlyKeys(body, required, ["service_tier"])) return false;
  if (body.service_tier !== undefined && body.service_tier !== "default") return false;
  if (body.store !== false || typeof body.instructions !== "string" || !isOpenAITextInput(body.input)) return false;
  if (!isExactRecord(body.reasoning, ["effort"]) || typeof body.reasoning.effort !== "string") return false;
  if (!isExactRecord(body.prompt_cache_options, ["mode"]) || body.prompt_cache_options.mode !== "explicit") return false;
  const text = recordValue(body.text);
  return text !== null && hasExactKeys(text, ["format"]) && isOpenAIJsonSchemaFormat(text.format);
}

function isHostedGeminiInteraction(body: Record<string, unknown>): boolean {
  if (!hasExactKeys(body, ["model", "store", "system_instruction", "input", "generation_config", "response_format"])) return false;
  if (body.store !== false || typeof body.system_instruction !== "string" || typeof body.input !== "string") return false;
  const config = body.generation_config;
  if (!isExactRecord(config, ["thinking_level", "max_output_tokens"]) || typeof config.thinking_level !== "string") return false;
  const format = body.response_format;
  return isExactRecord(format, ["type", "mime_type", "schema"])
    && format.type === "text" && format.mime_type === "application/json" && isRecord(format.schema);
}

function isOpenAIJsonSchemaFormat(value: unknown): boolean {
  if (!isExactRecord(value, ["type", "name", "strict", "schema"])) return false;
  return value.type === "json_schema" && typeof value.name === "string" && value.name.length > 0 && value.strict === true && isRecord(value.schema);
}

function isOpenAITextInput(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0 && value.every((message) => {
    if (!isExactRecord(message, ["role", "content"]) || typeof message.role !== "string" || !Array.isArray(message.content)) return false;
    return message.content.every((part) => isExactRecord(part, ["type", "text"]) && part.type === "input_text" && typeof part.text === "string");
  });
}

function isHostedAnthropicMessage(body: Record<string, unknown>): boolean {
  if (!hasExactKeys(body, ["model", "max_tokens", "thinking", "output_config", "system", "tools", "tool_choice", "messages"])) return false;
  if (!isExactRecord(body.output_config, ["effort"]) || typeof body.output_config.effort !== "string") return false;
  if (!Array.isArray(body.tools) || body.tools.length === 0 || !body.tools.every(isHostedAnthropicTool)) return false;
  if (!hostedControlsMatch(stringValue(body.model) ?? "", body.thinking, body.tool_choice, body.tools)) return false;
  if (!Array.isArray(body.messages) || body.messages.length !== 1) return false;
  const system = body.system;
  if (!(typeof system === "string" || isHostedSystemBlocks(system))) return false;
  return body.messages.every((message) =>
    isExactRecord(message, ["role", "content"]) && message.role === "user" && (typeof message.content === "string" || isTextBlocks(message.content)),
  );
}

function isHostedAnthropicTool(value: unknown): boolean {
  return isRecord(value) && hasAllAndOnlyKeys(value, ["name", "description", "input_schema"], ["strict"])
    && (value.strict === undefined || value.strict === true)
    && typeof value.name === "string" && value.name.length > 0 && typeof value.description === "string" && isRecord(value.input_schema);
}

function hostedControlsMatch(
  model: string,
  thinking: unknown,
  toolChoice: unknown,
  tools: unknown[],
): boolean {
  const controls = anthropicMessagesControls(model);
  if (!isExactRecord(thinking, ["type"]) || thinking.type !== controls.thinking.type) return false;
  if (!controls.forceTool) {
    return isExactRecord(toolChoice, ["type"]) && toolChoice.type === "auto";
  }
  return isHostedToolChoice(toolChoice, tools);
}

function isHostedToolChoice(value: unknown, tools: unknown[]): boolean {
  if (isExactRecord(value, ["type"]) && value.type === "any") return true;
  return isExactRecord(value, ["type", "name"]) && value.type === "tool" && typeof value.name === "string" && tools.some((tool) => isRecord(tool) && tool.name === value.name);
}

function isHostedSystemBlocks(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0 && value.every((part) => {
    if (!isRecord(part) || part.type !== "text" || typeof part.text !== "string") return false;
    const cache = part.cache_control;
    return hasExactKeys(part, cache === undefined ? ["type", "text"] : ["type", "text", "cache_control"])
      && (cache === undefined || isCacheControl(cache));
  });
}

function isCacheControl(value: unknown): boolean {
  if (!isRecord(value) || value.type !== "ephemeral") return false;
  return hasExactKeys(value, value.ttl === undefined ? ["type"] : ["type", "ttl"])
    && (value.ttl === undefined || value.ttl === "5m" || value.ttl === "1h");
}

function anthropicCacheWriteRate(body: Record<string, unknown>, rates: AnthropicRates): Rate | null {
  if (!Array.isArray(body.system)) return rates.cacheWrite;
  for (const part of body.system) {
    if (!isRecord(part) || !isRecord(part.cache_control)) continue;
    if (part.cache_control.ttl === "1h") return rates.cacheWrite1h;
    if (part.cache_control.ttl !== undefined && part.cache_control.ttl !== "5m") return null;
  }
  return rates.cacheWrite;
}

function isTextBlocks(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0 && value.every(
    (part) => isExactRecord(part, ["type", "text"]) && part.type === "text" && typeof part.text === "string",
  );
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function recordValue(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isExactRecord(value: unknown, keys: string[]): value is Record<string, unknown> {
  return isRecord(value) && hasExactKeys(value, keys);
}

function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  const actual = Object.keys(value);
  return actual.length === keys.length && actual.every((key) => keys.includes(key));
}

function hasAllAndOnlyKeys(value: Record<string, unknown>, required: string[], optional: string[]): boolean {
  const actual = Object.keys(value);
  return required.every((key) => key in value)
    && actual.every((key) => required.includes(key) || optional.includes(key));
}

function responseModelMatches(quote: PaidQuote, json: Record<string, unknown>): boolean {
  return !("model" in json) || (typeof json.model === "string" && json.model === quote.model);
}

function responseServiceTierMatches(json: Record<string, unknown>): boolean {
  return !("service_tier" in json) || json.service_tier === "default";
}

/**
 * USD per million tokens for a request of `inputTokens`, for the operator
 * tools' cost estimates. Only OpenAI's rows are exact list prices. The other
 * providers' rows include ceilings (Haiku 5.5's over-100k rates, Gemini's
 * rounded cached rate) that would overstate an estimate.
 */
export function openAIUsdPerMillionTokens(
  model: string,
  inputTokens: number,
): { input: number; cached: number; cacheWrite: number; output: number } | null {
  const rates = OPENAI_RESPONSE_RATES[model];
  if (!rates) return null;
  const tier = openAIPriceTier(rates, inputTokens);
  return {
    input: tier.input / RATE_DENOMINATOR,
    cached: tier.cached / RATE_DENOMINATOR,
    cacheWrite: tier.cacheWrite / RATE_DENOMINATOR,
    output: tier.output / RATE_DENOMINATOR,
  };
}

function openAIPriceTier(rates: OpenAIRates, inputTokens: number): OpenAIPriceTier {
  return inputTokens > OPENAI_LONG_CONTEXT_TOKENS ? rates.longContext : rates.standard;
}

function positiveSafeInteger(value: unknown): number | null {
  return isSafeNonnegativeInteger(value) && value > 0 ? value : null;
}

function nonnegativeSafeInteger(value: unknown): number | null {
  return isSafeNonnegativeInteger(value) ? value : null;
}

function optionalNonnegativeSafeInteger(value: unknown): number | null {
  return value === undefined ? 0 : nonnegativeSafeInteger(value);
}

function isSafeNonnegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).byteLength;
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
