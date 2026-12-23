// PostgreSQL store for `model_calls` (db/migrations/0020): one row per paid
// model request, written by dispatchPaid after the send and read back as
// per-step totals. Nothing here is read by spend admission or settlement.
//
// Every query is `WHERE tenant_id = $1`; the one write needs an active account (record). The row names a reading and its
// partner by id only, with no foreign key, so a row outlives a dropped
// reading; only the account wipe deletes it.

import type { TenantContext } from "../../../control-plane/ids";
import { TokenUsageRowSchema, type TokenUsageRow } from "../../../schemas/api";
import type { PaidProvider, PaidTokens } from "../../paid-pricing";
import type { Sql, SqlQuery } from "../../db/sql";
import { pgTenantId } from "./reading-store";

export const MODEL_CALL_STEPS = [
  "embed_source", "summarize", "embed_summary", "embed_query",
  "judge_connections", "judge_tension", "operator",
] as const;
export type ModelCallStep = typeof MODEL_CALL_STEPS[number];

export interface ModelCallRecord {
  /** The paid operation id; recording the same one twice keeps the first row. */
  id: string;
  calledAtMs: number;
  step: ModelCallStep;
  readingId: string | null;
  partnerReadingId: string | null;
  attemptId: string;
  provider: PaidProvider;
  model: string;
  payer: "tenant" | "operator";
  /** Null when the reply stated no usage. */
  tokens: PaidTokens | null;
  chargedMicrodollars: number | null;
}

/** What dispatchPaid calls once per send; a failure there is logged, never thrown. */
export type ModelCallRecorder = (call: ModelCallRecord) => Promise<void>;

export function pgModelCallStoreFor(sql: Sql, tenant: TenantContext): PgModelCallStore {
  return new PgModelCallStore(sql, pgTenantId(tenant));
}

const TOTALS = `
  count(*) AS calls,
  count(*) FILTER (WHERE input_tokens IS NULL) AS unreported_calls,
  coalesce(sum(input_tokens), 0) AS input_tokens,
  coalesce(sum(cached_input_tokens), 0) AS cached_input_tokens,
  coalesce(sum(cache_write_tokens), 0) AS cache_write_tokens,
  coalesce(sum(output_tokens), 0) AS output_tokens,
  coalesce(sum(reasoning_tokens), 0) AS reasoning_tokens,
  coalesce(sum(charged_microdollars), 0) AS charged_microdollars`;

export class PgModelCallStore {
  constructor(private readonly sql: Sql, private readonly tenantId: string) {}

  /**
   * Writes nothing unless the account is active. A provider reply can arrive
   * after the account was fenced for deletion, and `model_calls` has no foreign
   * key to `users`, so the insert takes `users` FOR SHARE in its own
   * transaction as `claimUrl` and inbox stage do: teardown's FOR UPDATE then
   * waits for an insert in flight, and a later one finds no active account.
   */
  async record(call: ModelCallRecord): Promise<void> {
    const t = call.tokens;
    await this.sql.transaction(async (tx) => {
      const [user] = await tx.query<{ status: string }>("SELECT status FROM users WHERE id = $1 FOR SHARE", [this.tenantId]);
      if (user?.status !== "active") return;
      await tx.execute(
      `INSERT INTO model_calls (
         tenant_id, id, called_at, step, reading_id, partner_reading_id, attempt_id, provider, model, payer,
         input_tokens, cached_input_tokens, cache_write_tokens, output_tokens, reasoning_tokens, charged_microdollars
       ) VALUES ($1, $2, to_timestamp($3 / 1000.0), $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
       ON CONFLICT (tenant_id, id) DO NOTHING`,
      [
        this.tenantId, call.id, call.calledAtMs, call.step, call.readingId, call.partnerReadingId, call.attemptId,
        call.provider, call.model, call.payer,
        t?.input ?? null, t?.cachedInput ?? null, t?.cacheWrite ?? null, t?.output ?? null, t?.reasoning ?? null,
        call.chargedMicrodollars,
      ],
      );
    });
  }

  /** The UTC days from `sinceDay` (inclusive, YYYY-MM-DD) on, by step, provider and model. */
  async usageSince(sinceDay: string): Promise<TokenUsageRow[]> {
    const rows = await this.sql.query(
      `SELECT step, provider, model, ${TOTALS}
         FROM model_calls
        WHERE tenant_id = $1 AND called_at >= $2::date::timestamp AT TIME ZONE 'UTC'
        GROUP BY step, provider, model
        ORDER BY step, provider, model`,
      [this.tenantId, sinceDay],
    );
    return rows.map((row) => TokenUsageRowSchema.parse(row));
  }

  /** Every call made for the reading, as the first reading or the partner of a pair. */
  async usageForReading(readingId: string): Promise<TokenUsageRow[]> {
    const rows = await this.sql.query(
      `SELECT step, provider, model, ${TOTALS}
         FROM model_calls
        WHERE tenant_id = $1 AND (reading_id = $2 OR partner_reading_id = $2)
        GROUP BY step, provider, model
        ORDER BY step, provider, model`,
      [this.tenantId, readingId],
    );
    return rows.map((row) => TokenUsageRowSchema.parse(row));
  }
}

/**
 * Deletes every row the tenant owns. Shared by the account wipe's row sweep so
 * it names the same tenant predicate as the reading and inbox deletes.
 */
export async function deleteTenantModelCalls(tx: SqlQuery, tenantId: string): Promise<number> {
  return tx.execute("DELETE FROM model_calls WHERE tenant_id = $1", [tenantId]);
}
