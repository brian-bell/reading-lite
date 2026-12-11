// Gemini as a reader-key summarizer (ADR 0004): the Interactions adapter's
// reading of a response, the paid fetch's price and key rules for it, and the
// key check. Bodies are shaped like the Interactions API's: usage counts are
// total_* fields, output is a model_output step, and a content-filtered answer
// is a 200 whose errors carry the reason.

import { describe, expect, it, vi } from "vitest";
import { createPaidFetch, ProviderAccountError, type SpendRpc } from "../../src/control-plane/paid-dispatch";
import { checkGeminiProviderKey } from "../../src/control-plane/provider-key-check";
import {
  buildSummarizeRequestBody,
  GEMINI_INTERACTIONS_URL,
  GEMINI_MODEL,
  GeminiBlockedError,
  GeminiIncompleteResponseError,
  GeminiOutputError,
  GeminiSourceRejectedError,
  parseInteraction,
  summarizeReading,
} from "../../src/modules/gemini";
import { recoveryAction } from "../../scripts/corpus-lib/policy";
import { reasonForFailure } from "../../scripts/corpus-lib/reason";
import { actualPaidCost, quotePaidRequest } from "../../src/modules/paid-pricing";
import { providerErrorText } from "../../src/modules/provider-error-text";

const READING = {
  title: "A title",
  tldr: "A thesis.",
  tags: ["ai"],
  keywords: ["one", "two", "three"],
  people: [],
  orgs: [],
  novelty_verdict: "novel",
  connections: [],
  summary_markdown: "The argument.",
};
const SOURCE = { url: "https://example.com/a", extractedText: "Article body.", similarReadings: [] };

function interaction(output: unknown, usage: Record<string, number> = {}): Record<string, unknown> {
  return {
    status: "completed",
    steps: [
      { type: "thought", summary: "ignored" },
      { type: "model_output", content: [{ type: "text", text: JSON.stringify(output) }] },
    ],
    usage: { total_input_tokens: 1000, total_output_tokens: 200, ...usage },
  };
}

describe("Gemini interaction parsing", () => {
  it("reads the tagged outcome and the usage, thought tokens apart from output", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      Response.json(
        interaction(
          { result: "reading_summary", reading: READING },
          { total_cached_tokens: 400, total_thought_tokens: 90 },
        ),
      ),
    );
    const result = await summarizeReading(SOURCE, { fetch: fetchImpl, apiKey: "AIzaSyTest" });
    expect(result.reading).toMatchObject({ title: "A title", tldr: "A thesis." });
    expect(result.usage).toEqual({
      input_tokens: 1000,
      cached_input_tokens: 400,
      output_tokens: 200,
      thought_tokens: 90,
    });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(GEMINI_INTERACTIONS_URL);
    expect(init?.headers).toMatchObject({ "x-goog-api-key": "AIzaSyTest", "api-revision": "2026-05-20" });
    expect(JSON.parse(String(init?.body))).toMatchObject({
      model: GEMINI_MODEL,
      store: false,
      generation_config: { thinking_level: "medium" },
    });
  });

  it("turns reject_source into a source rejection that keeps the model's reason", async () => {
    const fetchImpl = async () => Response.json(interaction({ result: "reject_source", reason: " paywall preview " }));
    await expect(summarizeReading(SOURCE, { fetch: fetchImpl })).rejects.toThrow(
      new GeminiSourceRejectedError("paywall preview"),
    );
  });

  it.each([
    ["safety"],
    ["recitation"],
    ["prohibited_content"],
    ["content_blocked"],
  ])("treats a 200 whose errors name %s as a blocked output, before reading usage", (code) => {
    expect(() => parseInteraction({ status: "failed", errors: [{ code, message: "withheld" }] })).toThrow(
      GeminiBlockedError,
    );
  });

  it("does not call another error code a block, and rejects a status that is not completed", () => {
    expect(() => parseInteraction({ status: "failed", errors: [{ code: "internal" }] })).toThrow(
      GeminiIncompleteResponseError,
    );
    expect(() => parseInteraction({ status: "in_progress", steps: [] })).toThrow(GeminiIncompleteResponseError);
  });

  it("refuses output that is not JSON or that has no model_output text", () => {
    const notJson = interaction({});
    (notJson.steps as Array<Record<string, unknown>>)[1] = {
      type: "model_output",
      content: [{ type: "text", text: "not json" }],
    };
    expect(() => parseInteraction(notJson)).toThrow(GeminiOutputError);
    expect(() => parseInteraction({ status: "completed", steps: [], usage: {} })).toThrow(GeminiOutputError);
  });
});

describe("Gemini paid fetch", () => {
  const body = JSON.stringify(buildSummarizeRequestBody(SOURCE));
  const init = { method: "POST", headers: { "content-type": "application/json" }, body };

  it("quotes input bytes plus the output allowance at Hydrogen's rates", async () => {
    const quote = await quotePaidRequest(GEMINI_INTERACTIONS_URL, init);
    // Hundredths of a microdollar: (bytes + 1024 overhead) tokens at 150 for
    // input, 8192 max output tokens at 750, rounded up to a microdollar.
    const inputTokens = new TextEncoder().encode(body).length + 1024;
    expect(quote).toMatchObject({
      provider: "gemini",
      kind: "interactions",
      model: "gemini-4-hydrogen",
      maxMicrodollars: Math.ceil((inputTokens * 150 + 8192 * 750) / 100),
    });
  });

  it("refuses a body with a key the quote does not name", async () => {
    const extra = JSON.stringify({ ...JSON.parse(body), tools: [] });
    await expect(quotePaidRequest(GEMINI_INTERACTIONS_URL, { ...init, body: extra })).resolves.toBeNull();
    const unstored = JSON.stringify({ ...JSON.parse(body), store: true });
    await expect(quotePaidRequest(GEMINI_INTERACTIONS_URL, { ...init, body: unstored })).resolves.toBeNull();
  });

  it("charges cached input at the cached rate and thought tokens at the output rate", async () => {
    const quote = (await quotePaidRequest(GEMINI_INTERACTIONS_URL, init))!;
    const usage = {
      total_input_tokens: 10_000,
      total_cached_tokens: 4_000,
      total_output_tokens: 500,
      total_thought_tokens: 1_500,
    };
    // 6000 fresh x 150 + 4000 cached x 8 + 2000 output x 750, in hundredths.
    expect(actualPaidCost(quote, { usage })).toBe(Math.ceil((6000 * 150 + 4000 * 8 + 2000 * 750) / 100));
    expect(actualPaidCost(quote, { usage: { ...usage, total_cached_tokens: 10_001 } })).toBeNull();
    expect(actualPaidCost(quote, {})).toBeNull();
  });

  describe("dispatch", () => {
    const rpc: SpendRpc = async (request) => ({
      ok: true,
      state: request.kind === "reserve_spend" ? "reserved" : "dispatched",
      fresh: true,
    });

    function dispatch(
      response: () => Response,
      markInvalid = vi.fn(async () => {}),
      key = "AIzaSyTenant",
    ) {
      const sent: Headers[] = [];
      const wrapped = createPaidFetch({
        tenantId: "tenant",
        attemptId: "attempt",
        stage: "summarize",
        now: () => 1000,
        newDispatchId: () => "dispatch-1",
        rpc,
        authorization: { mode: "tenant", resolve: async () => ({ key, credentialVersion: 4 }), markInvalid },
        fetch: async (_url, request) => {
          sent.push(new Headers(request?.headers));
          return response();
        },
      });
      return { wrapped, sent, markInvalid };
    }

    it("sends the tenant's key in x-goog-api-key and drops a header another adapter set", async () => {
      const { wrapped, sent } = dispatch(() => Response.json(interaction({})));
      await wrapped(GEMINI_INTERACTIONS_URL, {
        ...init,
        headers: { ...init.headers, "x-goog-api-key": "AIzaSyDeployment", authorization: "Bearer sk-stale" },
      });
      expect(sent[0]!.get("x-goog-api-key")).toBe("AIzaSyTenant");
      expect(sent[0]!.get("authorization")).toBeNull();
    });

    it("marks the key invalid on an array-wrapped 400 API_KEY_INVALID, which is not a 401", async () => {
      const rejected = () =>
        Response.json(
          [{ error: { code: 400, status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] } }],
          { status: 400 },
        );
      const { wrapped, markInvalid } = dispatch(rejected);
      await expect(wrapped(GEMINI_INTERACTIONS_URL, init)).rejects.toMatchObject({
        code: "provider_key_invalid",
        provider: "gemini",
      });
      expect(markInvalid).toHaveBeenCalledWith("gemini", 4, 1000);
    });

    it("leaves the key alone on a 400 for another reason", async () => {
      const other = () =>
        Response.json({ error: { status: "INVALID_ARGUMENT", message: "bad schema" } }, { status: 400 });
      const { wrapped, markInvalid } = dispatch(other);
      const response = await wrapped(GEMINI_INTERACTIONS_URL, init);
      expect(response.status).toBe(400);
      expect(markInvalid).not.toHaveBeenCalled();
    });

    it.each([
      [403, "provider_model_access"],
      [404, "provider_model_access"],
    ])("maps a %s to %s", async (status, code) => {
      const { wrapped } = dispatch(() => Response.json({ error: { message: "no" } }, { status }));
      await expect(wrapped(GEMINI_INTERACTIONS_URL, init)).rejects.toSatisfy(
        (error) => error instanceof ProviderAccountError && error.code === code,
      );
    });

    it("counts a 429 as exhausted only when it names credits or a spend cap", async () => {
      const quota = (message: string) => () =>
        Response.json({ error: { status: "RESOURCE_EXHAUSTED", message } }, { status: 429 });
      await expect(
        dispatch(quota("Your prepayment credits are depleted.")).wrapped(GEMINI_INTERACTIONS_URL, init),
      ).rejects.toMatchObject({ code: "provider_insufficient_quota", provider: "gemini" });
      const perMinute = await dispatch(quota("Quota exceeded for requests per minute.")).wrapped(
        GEMINI_INTERACTIONS_URL,
        init,
      );
      expect(perMinute.status).toBe(429);
    });
  });
});

describe("checkGeminiProviderKey", () => {
  const MODEL_URL = "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen";
  const keyRejected = [{ error: { status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] } }];

  it.each([
    [200, { name: "models/gemini-4-hydrogen" }, { ok: true }],
    [400, keyRejected, { ok: false, code: "invalid_key" }],
    [400, { error: { status: "INVALID_ARGUMENT" } }, { ok: false, code: "provider_unavailable" }],
    [403, {}, { ok: false, code: "model_access" }],
    [404, {}, { ok: false, code: "model_access" }],
    [500, {}, { ok: false, code: "provider_unavailable" }],
  ] as const)("classifies HTTP %s", async (status, body, expected) => {
    const calls: Array<[string, RequestInit | undefined]> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push([String(input), init]);
      return Response.json(body, { status });
    };
    await expect(
      checkGeminiProviderKey({ fetch: fetchImpl, apiKey: "AIzaSyCheck", model: "gemini-4-hydrogen" }),
    ).resolves.toEqual(expected);
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toBe(MODEL_URL);
    expect(calls[0]![1]).toMatchObject({
      method: "GET",
      redirect: "manual",
      headers: { "x-goog-api-key": "AIzaSyCheck", "api-revision": "2026-05-20" },
    });
  });

  it("classifies a network failure as provider unavailable", async () => {
    const fetchImpl: typeof fetch = async () => {
      throw new Error("connect ECONNREFUSED");
    };
    await expect(
      checkGeminiProviderKey({ fetch: fetchImpl, apiKey: "AIzaSyCheck", model: "gemini-4-hydrogen" }),
    ).resolves.toEqual({ ok: false, code: "provider_unavailable" });
  });
});

describe("provider error text", () => {
  it.each([
    ["AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q"],
    ["AQ.Ab8RN6J3k9m2x1Y4z7W0v5u8t1s4r7q0p3o6n9"],
  ])("redacts the Google key %s", (key) => {
    const text = providerErrorText(`API key ${key} not valid`, "fallback");
    expect(text).not.toContain(key);
    expect(text).toContain("[redacted key]");
  });
});

// Corpus recovery must not reprocess a source the summarizer already refused:
// that is a paid call on the reader's own key for the same answer.
describe("corpus recovery of a refused source", () => {
  it.each(["OpenAISourceRejectedError", "GeminiSourceRejectedError"])("skips %s", (code) => {
    const row = {
      category: "failed" as const,
      url: "https://example.com/a",
      short: "a",
      reading_id: "rd_X",
      key_prefix: "k",
      attempts: 1,
      code,
      reason: reasonForFailure(code, "thin", "https://example.com/a"),
    };
    expect(recoveryAction(row).action).toBe("skip");
    expect(row.reason).toMatch(/Thin extraction/);
  });
});
