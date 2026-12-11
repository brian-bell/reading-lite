import {
  normalizeSummarizerToolInput,
  ReadingSummarySchema,
  type ReadingSummary,
} from "../../schemas/reading-summary";
import { fetchWithRetry, type RetryDeps } from "../http-retry";
import {
  OPENAI_SUMMARIZE_OUTPUT_JSON_SCHEMA,
  TAGGED_OUTCOME_INSTRUCTIONS,
} from "../openai-summarizer";
import { providerErrorText } from "../provider-error-text";
import { buildSummarizeUserMessage } from "../summarizer/instructions";
import type {
  ProviderSummarizeResult,
  SummarizeReadingInput,
} from "../summarizer/types";

export const GEMINI_INTERACTIONS_URL =
  "https://generativelanguage.googleapis.com/v1beta/interactions";
export const GEMINI_MODELS_URL =
  "https://generativelanguage.googleapis.com/v1beta/models";
// Pins the Interactions wire format; an unversioned call follows Google's
// newest revision and could change the response shape under a running Worker.
export const GEMINI_API_REVISION = "2026-05-20";

// One model and one thinking level for every reader (ADR 0004). Gemini 4
// thinks at "high" when the level is omitted, so the level is always sent.
export const GEMINI_MODEL = "gemini-4-hydrogen";
export const GEMINI_THINKING_LEVEL = "medium";

export const GEMINI_SUMMARY_MAX_OUTPUT_TOKENS = 8192;
// Judgements are short, but thought tokens share the output allowance.
export const GEMINI_JUDGEMENT_MAX_OUTPUT_TOKENS = 4096;

export class GeminiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "GeminiError";
  }
}

/** The output was withheld for content policy; the same source blocks again. */
export class GeminiBlockedError extends Error {
  constructor(public readonly reason: string) {
    super(`Gemini withheld the output: ${reason}`);
    this.name = "GeminiBlockedError";
  }
}

export class GeminiSourceRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GeminiSourceRejectedError";
  }
}

export class GeminiIncompleteResponseError extends Error {
  constructor(status: string) {
    super(`Gemini interaction status was ${status}`);
    this.name = "GeminiIncompleteResponseError";
  }
}

export class GeminiOutputError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "GeminiOutputError";
  }
}

export class GeminiResponseError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "GeminiResponseError";
  }
}

export interface GeminiUsage {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  /** Billed at the output rate; reported apart from output_tokens. */
  thought_tokens: number;
}

export interface GeminiSummarizerDeps {
  fetch: typeof fetch;
  // Absent when the paid fetch attaches the reader's key.
  apiKey?: string;
  retry?: RetryDeps;
}

export type GeminiSummarizeResult = ProviderSummarizeResult<GeminiUsage>;

// Interactions answer content filtering in the 200 body's errors, one code per
// reason. Every other code is a failed interaction, not a verdict on the source.
const BLOCKED_CODES = new Set([
  "safety",
  "recitation",
  "language",
  "prohibited_content",
  "spii",
  "blocklist",
  "content_blocked",
]);

/** The body of an interaction request, with the sampling controls fixed. */
export function buildInteractionBody(options: {
  systemInstruction: string;
  input: string;
  schema: object;
  maxOutputTokens: number;
}): object {
  return {
    model: GEMINI_MODEL,
    // Keeps Google from retaining the interaction; the reading text is the
    // reader's, and a stored interaction would outlive their account.
    store: false,
    system_instruction: options.systemInstruction,
    input: options.input,
    generation_config: {
      thinking_level: GEMINI_THINKING_LEVEL,
      max_output_tokens: options.maxOutputTokens,
    },
    response_format: {
      type: "text",
      mime_type: "application/json",
      schema: options.schema,
    },
  };
}

export function buildSummarizeRequestBody(input: SummarizeReadingInput): object {
  return buildInteractionBody({
    systemInstruction: TAGGED_OUTCOME_INSTRUCTIONS,
    input: buildSummarizeUserMessage(input),
    schema: OPENAI_SUMMARIZE_OUTPUT_JSON_SCHEMA,
    maxOutputTokens: GEMINI_SUMMARY_MAX_OUTPUT_TOKENS,
  });
}

export function geminiHeaders(apiKey: string | undefined): Record<string, string> {
  return {
    ...(apiKey ? { "x-goog-api-key": apiKey } : {}),
    "api-revision": GEMINI_API_REVISION,
    "content-type": "application/json",
  };
}

/**
 * Posts one interaction and returns its parsed JSON output. Shared by the
 * summarizer and both judges, which differ only in schema and prompt.
 */
export async function runInteraction(
  fetchImpl: typeof fetch,
  body: object,
  options: { apiKey?: string; retry?: RetryDeps },
): Promise<{ output: unknown; usage: GeminiUsage }> {
  const init: RequestInit = {
    method: "POST",
    headers: geminiHeaders(options.apiKey),
    body: JSON.stringify(body),
  };
  const response = options.retry
    ? await fetchWithRetry(fetchImpl, GEMINI_INTERACTIONS_URL, init, options.retry)
    : await fetchImpl(GEMINI_INTERACTIONS_URL, init);
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new GeminiError(
      response.status,
      providerErrorText(geminiErrorText(text), `Gemini returned ${response.status}`),
    );
  }
  let value: unknown;
  try {
    value = await response.json();
  } catch (cause) {
    throw new GeminiResponseError("Gemini response body was not valid JSON", { cause });
  }
  return parseInteraction(value);
}

export function parseInteraction(value: unknown): { output: unknown; usage: GeminiUsage } {
  if (!isRecord(value)) {
    throw new GeminiResponseError("Gemini response was not a JSON object");
  }
  const blocked = errorCodes(value.errors).find((code) => BLOCKED_CODES.has(code));
  if (blocked) throw new GeminiBlockedError(blocked);
  if (value.status !== "completed") {
    throw new GeminiIncompleteResponseError(
      typeof value.status === "string" ? value.status : "missing",
    );
  }
  const texts = (Array.isArray(value.steps) ? value.steps : [])
    .filter((step): step is Record<string, unknown> => isRecord(step) && step.type === "model_output")
    .flatMap((step) => (Array.isArray(step.content) ? step.content : []))
    .filter((part): part is { text: string } =>
      isRecord(part) && part.type === "text" && typeof part.text === "string",
    )
    .map((part) => part.text);
  if (texts.length === 0) {
    throw new GeminiOutputError("Gemini response had no model_output text");
  }
  const usage = readUsage(value.usage);
  try {
    return { output: JSON.parse(texts.join("")), usage };
  } catch (cause) {
    throw new GeminiOutputError("Gemini model_output was not valid JSON", { cause });
  }
}

export async function summarizeReading(
  input: SummarizeReadingInput,
  deps: GeminiSummarizerDeps,
): Promise<GeminiSummarizeResult> {
  if (input.extractedText.length === 0) {
    throw new Error("summarizeReading: extractedText must be non-empty");
  }
  const { output, usage } = await runInteraction(
    deps.fetch,
    buildSummarizeRequestBody(input),
    { apiKey: deps.apiKey, retry: deps.retry },
  );
  if (isRecord(output) && output.result === "reject_source") {
    throw new GeminiSourceRejectedError(
      typeof output.reason === "string" && output.reason.trim().length > 0
        ? output.reason.trim()
        : "extracted source is empty, junk, or not the article or transcript",
    );
  }
  let reading: ReadingSummary;
  try {
    reading = ReadingSummarySchema.parse(
      normalizeSummarizerToolInput(isRecord(output) ? output.reading : undefined),
    );
  } catch (cause) {
    throw new GeminiOutputError("Gemini output was not a valid reading summary", { cause });
  }
  return { reading, usage };
}

/**
 * The reason Google gave for a failed request. A bad key answers 400 with the
 * legacy error shape wrapped in an array, `[{"error":{"status":
 * "INVALID_ARGUMENT","details":[{"reason":"API_KEY_INVALID"}]}}]`, rather
 * than a 401, and other errors answer a plain object.
 */
export function geminiErrorReason(body: unknown): string | undefined {
  const error = errorOf(body);
  if (!error) return undefined;
  const detail = (Array.isArray(error.details) ? error.details : [])
    .find((item) => isRecord(item) && typeof item.reason === "string");
  if (isRecord(detail) && typeof detail.reason === "string") return detail.reason;
  return typeof error.status === "string" ? error.status : undefined;
}

/**
 * Google rejects a bad key with a 400 naming one of these reasons, not a 401.
 * Any other 400 is the request failing, not the key.
 */
export function isGeminiKeyRejection(body: unknown): boolean {
  const reason = geminiErrorReason(body);
  return reason === "API_KEY_INVALID" || reason === "API_KEY_EXPIRED";
}

export function geminiErrorMessage(body: unknown): string | undefined {
  const message = errorOf(body)?.message;
  return typeof message === "string" && message ? message : undefined;
}

function geminiErrorText(raw: string): string {
  try {
    const message = geminiErrorMessage(JSON.parse(raw));
    if (message) return JSON.stringify({ error: { message } });
  } catch {
    // Not JSON: providerErrorText keeps the raw body.
  }
  return raw;
}

function errorOf(body: unknown): Record<string, unknown> | undefined {
  const first = Array.isArray(body) ? body[0] : body;
  const error = isRecord(first) ? first.error : undefined;
  return isRecord(error) ? error : undefined;
}

function errorCodes(value: unknown): string[] {
  return (Array.isArray(value) ? value : [])
    .map((item) => (isRecord(item) && typeof item.code === "string" ? item.code : "unknown"));
}

function readUsage(value: unknown): GeminiUsage {
  if (!isRecord(value)) throw new GeminiResponseError("Gemini response had no usage");
  const count = (field: string, optional = false): number => {
    const n = value[field];
    if (n === undefined && optional) return 0;
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) {
      throw new GeminiResponseError(`Gemini usage.${field} was not a token count`);
    }
    return n;
  };
  return {
    input_tokens: count("total_input_tokens"),
    cached_input_tokens: count("total_cached_tokens", true),
    output_tokens: count("total_output_tokens"),
    thought_tokens: count("total_thought_tokens", true),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
