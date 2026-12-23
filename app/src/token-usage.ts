import { z } from "zod";
import type { AccountRead } from "./account-state";
import { ApiError } from "./api/errors";
import { actingTenantOf, messageOf } from "./reading";

// Model tokens from /api/auth/provider/token-usage and a reading's
// diagnostics (src/schemas/api.ts: TokenUsageRowSchema). Read once when a page
// or section opens, never polled.

export const TokenUsageRowSchema = z.looseObject({
  step: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  calls: z.number().int().nonnegative(),
  unreported_calls: z.number().int().nonnegative(),
  input_tokens: z.number().int().nonnegative(),
  cached_input_tokens: z.number().int().nonnegative(),
  cache_write_tokens: z.number().int().nonnegative(),
  output_tokens: z.number().int().nonnegative(),
  reasoning_tokens: z.number().int().nonnegative(),
  charged_microdollars: z.number().int().nonnegative(),
});
export type TokenUsageRow = z.output<typeof TokenUsageRowSchema>;

export const TokenUsageSchema = z.looseObject({
  since_day: z.string().min(1),
  through_day: z.string().min(1),
  rows: z.array(TokenUsageRowSchema),
});
export type TokenUsage = z.output<typeof TokenUsageSchema>;

export function tokenUsageQueryKey(userId: string): readonly unknown[] {
  return ["provider-token-usage", userId];
}

export type TokenUsageResult = AccountRead<TokenUsage>;

export function tokenUsageFromResponse(status: number, body: unknown): TokenUsageResult {
  if (status === 200) {
    const parsed = TokenUsageSchema.safeParse(body);
    if (!parsed.success) throw new ApiError(status, "token usage returned an unexpected body");
    return { state: "ready", value: parsed.data };
  }
  if (status === 403) return { state: "forbidden" };
  if (status === 412) return { state: "account-changed", acting_tenant: actingTenantOf(body) };
  throw new ApiError(status, messageOf(body) ?? `token usage returned ${status}`);
}

const STEP_LABELS: Record<string, string> = {
  embed_source: "Embedding the source",
  summarize: "Summary",
  embed_summary: "Embedding the summary",
  embed_query: "Meaning search",
  judge_connections: "Judging connections",
  judge_tension: "Judging tensions",
  operator: "Operator tools",
};

export function stepLabel(step: string): string {
  return STEP_LABELS[step] ?? step;
}

export const PROVIDER_LABELS: Record<string, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  gemini: "Gemini",
  workers_ai: "Workers AI",
};

/** A token count with thousands separators, or "Not reported" for calls whose reply stated none. */
export function tokensCell(row: TokenUsageRow, tokens: number): string {
  return row.unreported_calls === row.calls ? "Not reported" : tokens.toLocaleString("en-US");
}

/** Provider, then model, as a row names them. */
export function modelLabel(row: TokenUsageRow): string {
  return `${PROVIDER_LABELS[row.provider] ?? row.provider} · ${row.model}`;
}
