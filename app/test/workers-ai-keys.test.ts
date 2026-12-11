import { describe, expect, it, vi } from "vitest";
import { keyGateOf, rejectedKeyOf, type ProviderSettings } from "../src/provider";

vi.mock("../src/embedding-provider", () => ({ WORKERS_AI_EMBEDDINGS: true }));

// reading-lite-pa4e: with Workers AI embeddings a reader who summarizes with
// Anthropic needs no OpenAI key, so the app must not hold their saves for one.
// The backend's side of the rule is in test/integration/spend-guards.test.ts.
const ANTHROPIC_ONLY: ProviderSettings = {
  credential: null,
  anthropic_credential: { provider: "anthropic", last_four: "a1b2", status: "active", validated_at_ms: 1 },
  gemini_credential: null,
  summarization_provider: "anthropic",
  effort: "high",
  daily_spend_cap_microdollars: null,
  effective_daily_spend_microdollars: 2_000_000,
  operator_daily_spend_microdollars: 2_000_000,
};

describe("the key gate with Workers AI embeddings", () => {
  it("waits for no key from an Anthropic-only reader", () => {
    expect(keyGateOf(ANTHROPIC_ONLY)).toBeNull();
  });

  it("is not paused by a refused OpenAI key that summarizes nothing", () => {
    const settings: ProviderSettings = {
      ...ANTHROPIC_ONLY,
      credential: { provider: "openai", last_four: "c0de", status: "invalid", validated_at_ms: 1 },
    };
    expect(rejectedKeyOf(settings)).toBeNull();
  });
});
