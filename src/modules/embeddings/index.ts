// The one embedder: the Worker's pipeline, meaning search and the operator
// tools all turn text into vectors here, so a model's vectors and the questions
// compared against them are produced the same way.

import { z } from "zod";
import type { AiRunner } from "../ai-runner";
import { isDispatchVerdict, jitteredBackoff, RateLimitedError, type RetryDeps } from "../http-retry";
import type { EmbeddingModel } from "./models";

// Qwen3 embedding takes at most 32 texts a call.
export const INPUTS_PER_CALL = 32;
// Qwen3 embeds a query with an instruction naming the retrieval task, and
// documents without one. This is the model's own default instruction.
const QUERY_INSTRUCTION = "Given a web search query, retrieve relevant passages that answer the query";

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
  ai: AiRunner;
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
  for (let at = 0; at < inputs.length; at += INPUTS_PER_CALL) {
    const result = await embedWithWorkersAi(inputs.slice(at, at + INPUTS_PER_CALL), kind, deps);
    embeddings.push(...result.embeddings);
    tokens = tokens === null || result.tokens === null ? null : tokens + result.tokens;
  }
  return { embeddings, tokens };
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
