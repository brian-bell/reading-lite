import { z } from "zod";
import { GEMINI_API_REVISION, GEMINI_MODELS_URL, geminiErrorReason } from "../modules/gemini";

// A redirect would carry the bearer token off this host.
const MODELS_URL = "https://api.openai.com/v1/models";
const ANTHROPIC_MODEL_URL = "https://api.anthropic.com/v1/models/";
const ANTHROPIC_VERSION = "2023-06-01";
const MODEL_LIST_TIMEOUT_MS = 10_000;

const ModelsPageSchema = z.object({
  data: z.array(z.object({ id: z.string() })),
});

export type ProviderKeyRejection = "invalid_key" | "model_access" | "provider_unavailable";

export type ProviderKeyCheck =
  | { ok: true }
  | { ok: false; code: ProviderKeyRejection };

/** A non-200 body is discarded unread. OpenAI's 401 text echoes key material. */
export async function checkOpenAIProviderKey(input: {
  fetch: typeof fetch;
  apiKey: string;
  summarizationModel: string;
  /** Absent when embeddings do not run on this key. */
  embeddingModel?: string;
  timeoutMs?: number;
}): Promise<ProviderKeyCheck> {
  const signal = AbortSignal.timeout(input.timeoutMs ?? MODEL_LIST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await input.fetch(MODELS_URL, {
      method: "GET",
      redirect: "manual",
      cache: "no-store",
      headers: { authorization: `Bearer ${input.apiKey}` },
      signal,
    });
  } catch {
    return { ok: false, code: "provider_unavailable" };
  }

  if (response.status === 401) {
    await discard(response);
    return { ok: false, code: "invalid_key" };
  }
  if (response.status === 403) {
    await discard(response);
    return { ok: false, code: "model_access" };
  }
  if (response.status !== 200) {
    await discard(response);
    return { ok: false, code: "provider_unavailable" };
  }

  const json = await readJson(response, signal);
  const parsed = ModelsPageSchema.safeParse(json);
  if (!parsed.success) return { ok: false, code: "provider_unavailable" };
  const ids = new Set(parsed.data.data.map((model) => model.id));
  if (!ids.has(input.summarizationModel) || (input.embeddingModel !== undefined && !ids.has(input.embeddingModel))) {
    return { ok: false, code: "model_access" };
  }
  return { ok: true };
}

/**
 * A non-200 body is discarded unread. Anthropic's 401 text can echo key
 * material, the same way OpenAI's does. A 200 from the configured model's
 * own URL is the access check; the body only has to finish before the timeout.
 */
export async function checkAnthropicProviderKey(input: {
  fetch: typeof fetch;
  apiKey: string;
  model: string;
  timeoutMs?: number;
}): Promise<ProviderKeyCheck> {
  const signal = AbortSignal.timeout(input.timeoutMs ?? MODEL_LIST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await input.fetch(`${ANTHROPIC_MODEL_URL}${encodeURIComponent(input.model)}`, {
      method: "GET",
      redirect: "manual",
      cache: "no-store",
      headers: {
        "x-api-key": input.apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
      },
      signal,
    });
  } catch {
    return { ok: false, code: "provider_unavailable" };
  }

  if (response.status === 401) {
    await discard(response);
    return { ok: false, code: "invalid_key" };
  }
  if (response.status === 403 || response.status === 404) {
    await discard(response);
    return { ok: false, code: "model_access" };
  }
  if (response.status !== 200) {
    await discard(response);
    return { ok: false, code: "provider_unavailable" };
  }

  await readJson(response, signal);
  if (signal.aborted) return { ok: false, code: "provider_unavailable" };
  return { ok: true };
}

// Google rejects a bad key with a 400 naming API_KEY_INVALID, not a 401, and
// its error body does not echo the key, so this is the one check that reads a
// non-200 body. Any other 400 (an unsupported location, say) is the provider
// failing, not the key.
const GEMINI_REJECTED_KEY_REASONS = new Set(["API_KEY_INVALID", "API_KEY_EXPIRED"]);

/** A 200 from the Hydrogen model's own URL is the access check. */
export async function checkGeminiProviderKey(input: {
  fetch: typeof fetch;
  apiKey: string;
  model: string;
  timeoutMs?: number;
}): Promise<ProviderKeyCheck> {
  const signal = AbortSignal.timeout(input.timeoutMs ?? MODEL_LIST_TIMEOUT_MS);
  let response: Response;
  try {
    response = await input.fetch(`${GEMINI_MODELS_URL}/${encodeURIComponent(input.model)}`, {
      method: "GET",
      redirect: "manual",
      cache: "no-store",
      headers: { "x-goog-api-key": input.apiKey, "api-revision": GEMINI_API_REVISION },
      signal,
    });
  } catch {
    return { ok: false, code: "provider_unavailable" };
  }

  if (response.status === 400) {
    const reason = geminiErrorReason(await readJson(response, signal));
    return reason !== undefined && GEMINI_REJECTED_KEY_REASONS.has(reason)
      ? { ok: false, code: "invalid_key" }
      : { ok: false, code: "provider_unavailable" };
  }
  if (response.status === 403 || response.status === 404) {
    await discard(response);
    return { ok: false, code: "model_access" };
  }
  if (response.status !== 200) {
    await discard(response);
    return { ok: false, code: "provider_unavailable" };
  }

  await readJson(response, signal);
  if (signal.aborted) return { ok: false, code: "provider_unavailable" };
  return { ok: true };
}

async function readJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (signal.aborted) {
    await discard(response);
    return null;
  }
  return new Promise((resolve) => {
    const finish = (value: unknown) => {
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    const onAbort = () => {
      void discard(response);
      finish(null);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    void response.json().then(finish, () => finish(null));
  });
}

async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}
