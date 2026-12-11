export type SummarizerProvider = "openai" | "anthropic";
// The deployment's SUMMARIZER_PROVIDER and the operator tools. Gemini runs
// only on a reader's own key (ADR 0004), so it is SummarizationProvider in
// src/schemas/api.ts, not here.

export class SummarizerConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SummarizerConfigError";
  }
}

export function parseSummarizerProvider(
  value: string | undefined,
): SummarizerProvider {
  const provider = value ?? "openai";
  if (provider === "openai" || provider === "anthropic") return provider;
  throw new SummarizerConfigError(`invalid SUMMARIZER_PROVIDER: ${provider}`);
}
