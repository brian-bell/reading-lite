import { z } from "zod";
import { providerIdOf, PROVIDERS, type ProviderId } from "./provider";
import { messageOf } from "./reading";
import { dateTimeOn } from "./reading-presentation";
import { WORKERS_AI_EMBEDDINGS } from "./embedding-provider";

// The refusals every capture write can meet — a save (save.ts) and a
// reprocess (reprocess.ts) — and their words, so the reading page renders a
// 429 exactly as /save does (acceptance matrix, Capture: "Request rate or
// quota", "Usage guard unavailable"). A 503's sentence names what could not be
// done, so each surface words that one itself. CaptureNotice.tsx renders them.
//
// Each is a value rather than a throw: a refusal the reader can wait out, or
// fix on the provider page, leaves the page as it was, with a way on.

export type CaptureRefusal =
  /** 429: a limit the tenant reached. `limit` is the window the backend named. */
  | { kind: "limited"; limit: string; resetAt?: string }
  /** 429 from the usage guard itself: the limits could not be checked. */
  | { kind: "guard-unavailable" }
  /** 503: the write could not be queued; `id` is the reading it got as far as. */
  | { kind: "unavailable"; id?: string }
  /**
   * 409 `provider_key_required`: readings run on the reader's own keys and
   * the one named is not active (reading-lite-gh341.11, gh341.15.6). Nothing
   * was written, and asking again gets the same answer until they fix it.
   */
  | { kind: "key-required"; provider: ProviderId };

/**
 * The 429 quota body (src/router.ts `quotaHttp`). `limit` is the window the
 * backend named, and naming one is what makes this body the quota shape: a
 * 429 without it is the guard's, or none of ours.
 *
 * `limit` is a string, not the enum of today's three windows, for the reason
 * reading.ts keeps the backend's enums open: a window added later would
 * otherwise drop the reader to the server error and lose what they typed,
 * which is the regression this refusal exists to prevent. There is a sentence
 * for a window this app does not know.
 *
 * `reset_at` is read the same way round: a reset the page cannot format is
 * worth less than the limit's name, so it is dropped rather than thrown over.
 */
const LimitedSchema = z.looseObject({
  limit: z.string().min(1),
  reset_at: z.string().min(1).optional().catch(undefined),
});

/**
 * The 503 body (src/router.ts, the `unavailable` outcome). Only `id` is
 * read, and only when it is there: a queue send that failed after the attempt
 * was written names the reading it got as far as, a missing binding names
 * nothing. An `id` of another shape reads as none rather than failing the
 * refusal it belongs to.
 */
const UnavailableSchema = z.looseObject({ id: z.string().min(1).optional().catch(undefined) });

/**
 * The usage guard's own 429 (`guard_unavailable` in src/router.ts's `toHttp`,
 * declared in src/schemas/api.ts), which names no limit at all.
 */
const GUARD_UNAVAILABLE = "usage guard unavailable";

/**
 * The 409 body src/router.ts's `toHttp` gives an intake `conflict` over an
 * attempt already running. Every capture write can meet it, and none of them
 * overrides it (the app never sends `force`).
 */
export const ACTIVE_ATTEMPT = "reading already has an active attempt";

/** The `code` src/router.ts's `toHttp` gives an intake `provider_key_required`. */
const KEY_REQUIRED_CODE = "provider_key_required";

const CodedSchema = z.looseObject({ code: z.string(), provider: z.unknown().optional() });

/** The refusal a 429, a 503, or a key-required 409 is, or undefined for any answer that is not one. */
export function captureRefusalOf(status: number, body: unknown): CaptureRefusal | undefined {
  if (status === 409) {
    const coded = CodedSchema.safeParse(body);
    return coded.success && coded.data.code === KEY_REQUIRED_CODE
      ? { kind: "key-required", provider: providerIdOf(coded.data.provider) }
      : undefined;
  }
  if (status === 429) {
    if (messageOf(body) === GUARD_UNAVAILABLE) return { kind: "guard-unavailable" };
    const parsed = LimitedSchema.safeParse(body);
    // A 429 that names neither a limit nor the guard is not a refusal a page
    // can explain, so it stays the caller's retryable server error.
    return parsed.success ? { kind: "limited", limit: parsed.data.limit, resetAt: parsed.data.reset_at } : undefined;
  }
  if (status === 503) {
    const parsed = UnavailableSchema.safeParse(body);
    return { kind: "unavailable", id: parsed.success ? parsed.data.id : undefined };
  }
  return undefined;
}

/** Which limit was reached (acceptance matrix, Capture), in the reader's terms. */
const LIMIT_REACHED: Record<string, string> = {
  request_rate: "You've reached the request rate limit.",
  hourly: "You've reached the hourly reading limit.",
  monthly: "You've reached the monthly reading limit.",
};

/** A window the backend named that this app has never heard of. */
const LIMIT_REACHED_UNKNOWN = "You've reached a limit.";

/** What the 409 over a running attempt says, on every surface that can meet it. */
export const ALREADY_PROCESSING_SENTENCE = "This reading is already processing.";

/**
 * What a refusal says, in one wording for every surface. `unavailable` is the
 * surface's own 503 sentence, which names what could not be done.
 */
export function captureRefusalSentence(refusal: CaptureRefusal, unavailable: string): string {
  switch (refusal.kind) {
    case "guard-unavailable":
      return "Limits can't be checked right now.";
    case "limited": {
      const reached = LIMIT_REACHED[refusal.limit] ?? LIMIT_REACHED_UNKNOWN;
      const resets = dateTimeOn(refusal.resetAt);
      return resets ? `${reached} It resets at ${resets}.` : reached;
    }
    case "unavailable":
      return unavailable;
    case "key-required":
      return keyRequiredSentence(refusal.provider);
  }
}

/**
 * What a key-required refusal says, and what /save says before the reader
 * has tried, naming the key the backend waits for. It waits for the Anthropic
 * or Gemini key only while that provider summarizes and the key is refused
 * (choosing one needs an active key, and removing the key chooses OpenAI), so
 * switching summaries to OpenAI is a way on as well. With Workers AI
 * embeddings any provider's key lets a new reader save.
 */
export function keyRequiredSentence(provider: ProviderId): string {
  if (provider !== "openai") {
    const { name } = PROVIDERS[provider];
    return `Replace your ${name} key first, or switch summaries to OpenAI. Summaries use ${name}, which no longer accepts your key.`;
  }
  return WORKERS_AI_EMBEDDINGS
    ? "Connect an OpenAI, Anthropic, or Gemini key first. Reading Lite summarizes each reading with your own provider key."
    : "Connect your OpenAI key first. Reading Lite processes each reading with your own provider key.";
}
