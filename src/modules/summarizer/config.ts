export type SummarizerProvider = "openai" | "anthropic";
// What a reader can pick on the Provider page. Gemini runs only on a reader's
// own key (ADR 0004), so the deployment's SUMMARIZER_PROVIDER and the operator
// tools stay on SummarizerProvider and refuse it.
export type ReaderSummarizerProvider = SummarizerProvider | "gemini";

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
