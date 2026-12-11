// The one embedder: the Worker's pipeline, meaning search and the operator
// tools all turn text into vectors here, so a model's vectors and the questions
// compared against them are produced the same way.

import { z } from "zod";
import type { AiRunner } from "../ai-runner";
import {
  fetchWithRetry,
  isDispatchVerdict,
  jitteredBackoff,
  RateLimitedError,
  type RetryDeps,
} from "../http-retry";
import { providerErrorText } from "../provider-error-text";
import type { EmbeddingModel } from "./models";

const OPENAI_EMBEDDINGS_URL = "https://api.openai.com/v1/embeddings";
// Qwen3 embedding takes at most 32 texts a call; OpenAI's chunk keeps a batch
// of full-size readings under its per-request token limit.
export const INPUTS_PER_CALL = { workers_ai: 32, openai: 96 } as const;
// Qwen3 embeds a query with an instruction naming the retrieval task, and
// documents without one. This is the model's own default instruction.
const QUERY_INSTRUCTION = "Given a web search query, retrieve relevant passages that answer the query";

export class OpenAIError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "OpenAIError";
  }
}

export class WorkersAiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkersAiError";
  }
}

export class BadEmbeddingResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BadEmbeddingResponseError";
  }
}

export interface EmbeddingsDeps {
  model: EmbeddingModel;
  /** Carries OpenAI requests; unused by a Workers AI model. */
  fetch: typeof fetch;
  /** Carries Workers AI calls; unused by an OpenAI model. */
  ai: AiRunner;
  apiKey?: string;
  retry?: RetryDeps;
}

/** What a text is embedded as: stored for retrieval, or asked of what is stored. */
export type EmbeddingInputKind = "document" | "query";

export interface EmbeddingResult {
  /** One vector per input, in input order. */
  embeddings: number[][];
  /** Input tokens as the provider counted them; null when it does not say. */
  tokens: number | null;
}

export async function embed(
  inputs: readonly string[],
  kind: EmbeddingInputKind,
  deps: EmbeddingsDeps,
): Promise<EmbeddingResult> {
  if (inputs.length === 0 || inputs.some((input) => input.length === 0)) {
    throw new Error("embed: inputs must be non-empty strings");
  }
  const embeddings: number[][] = [];
  let tokens: number | null = 0;
  const size = INPUTS_PER_CALL[deps.model.provider];
  for (let at = 0; at < inputs.length; at += size) {
    const chunk = inputs.slice(at, at + size);
    const result = deps.model.provider === "openai"
      ? await embedWithOpenAI(chunk, deps)
      : await embedWithWorkersAi(chunk, kind, deps);
    embeddings.push(...result.embeddings);
    tokens = tokens === null || result.tokens === null ? null : tokens + result.tokens;
  }
  return { embeddings, tokens };
}

async function embedWithOpenAI(inputs: string[], deps: EmbeddingsDeps): Promise<EmbeddingResult> {
  const init: RequestInit = {
    method: "POST",
    headers: {
      ...(deps.apiKey ? { authorization: `Bearer ${deps.apiKey}` } : {}),
      "content-type": "application/json",
    },
    body: JSON.stringify({ model: deps.model.id, input: inputs.length === 1 ? inputs[0] : inputs }),
  };
  const response = deps.retry
    ? await fetchWithRetry(deps.fetch, OPENAI_EMBEDDINGS_URL, init, deps.retry)
    : await deps.fetch(OPENAI_EMBEDDINGS_URL, init);

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new OpenAIError(
      response.status,
      providerErrorText(text, `OpenAI returned ${response.status}`),
    );
  }

  const parsed = z.object({
    data: z.array(z.object({ index: z.number().int().nonnegative().optional(), embedding: vectorSchema(deps.model) }))
      .length(inputs.length),
    usage: z.object({
      prompt_tokens: z.number().int().nonnegative(),
      total_tokens: z.number().int().nonnegative(),
    }),
  }).safeParse(await response.json());
  if (!parsed.success) {
    throw new BadEmbeddingResponseError(
      `unexpected OpenAI embeddings response: ${parsed.error.message}`,
    );
  }
  const ordered = [...parsed.data.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  return { embeddings: ordered.map((row) => row.embedding), tokens: parsed.data.usage.total_tokens };
}

// The binding has no HTTP status, so fetchWithRetry cannot serve it. The same
// split applies: a capacity or rate refusal goes back to the queue, and
// anything else is tried again here. Each try is a separate dispatch, which
// the paid seam inside `ai` admits on its own.
async function embedWithWorkersAi(
  inputs: string[],
  kind: EmbeddingInputKind,
  deps: EmbeddingsDeps,
): Promise<EmbeddingResult> {
  const input = kind === "query" ? { queries: inputs, instruction: QUERY_INSTRUCTION } : { documents: inputs };
  const attempts = deps.retry?.maxAttempts ?? 1;
  let output: unknown;
  for (let attempt = 0; ; attempt += 1) {
    try {
      output = await deps.ai.run(deps.model.id, input);
      break;
    } catch (error) {
      if (isDispatchVerdict(error)) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (/\b(3040|429)\b|capacity|rate limit/i.test(message)) {
        throw new RateLimitedError(429, null, `workers-ai:${deps.model.id}`);
      }
      if (attempt + 1 >= attempts) throw new WorkersAiError(`Workers AI embedding failed: ${message}`);
      const retry = deps.retry!;
      await retry.sleep(jitteredBackoff(attempt, retry.baseDelayMs, retry.maxDelayMs, retry.random ?? Math.random));
    }
  }

  const parsed = z.object({ data: z.array(vectorSchema(deps.model)).length(inputs.length) }).safeParse(output);
  if (!parsed.success) {
    throw new BadEmbeddingResponseError(
      `unexpected Workers AI embeddings response: ${parsed.error.message}`,
    );
  }
  return { embeddings: parsed.data.data, tokens: null };
}

function vectorSchema(model: EmbeddingModel) {
  return z.array(z.number()).length(model.dimensions);
}
