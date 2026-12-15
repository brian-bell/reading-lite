// PostgreSQL read for the desk page (reading-lite-kl7y.7): one READ ONLY
// snapshot of the groups the page lists. The on-your-desk feature is gone and
// nothing here reads or writes reading_desk.

import type { TenantContext } from "../../../control-plane/ids";
import { DESK_GROUP_LIMITS, ListIndexItemSchema, type GetDeskResponse } from "../../../schemas/api";
import type { Sql, SqlRow } from "../../db/sql";
import { applyStaleness } from "../../staleness";
import { LIST_COLUMNS, pgTenantId, present } from "./reading-store";

type DeskGroup = "needs_you" | "processing" | "ready_since";

export const NEEDS_YOU_REPROCESS_AGE_OUT_MS = 7 * 86_400_000;

// Each row's status after src/modules/staleness.ts, in its order, and whether
// its last attempt is then a failed reprocess. A batch-owned pending row is
// never stale. A running attempt started before the cutoff ($2) has failed:
// it fails a pending or failed row, and leaves a ready one ready with that
// attempt as its last. Otherwise a pending row last written before the cutoff
// has failed. A failed reprocess under a live attempt is being retried, so it
// no longer needs the reader.
const EFFECTIVE_ROWS = `base AS (
  SELECT id, created_at, updated_at, status, active_attempt, last_attempt,
         $7::timestamptz AS request_clock,
         coalesce(status = 'pending' AND active_attempt->>'id' LIKE 'batch\\_%'
           AND active_attempt->>'trigger' IN ('import', 'reprocess')
           AND active_attempt->>'status' = 'running' AND active_attempt->>'stage' = 'summarize', false) AS batch_owned,
         coalesce(active_attempt->>'status' = 'running'
           AND (active_attempt->>'started_at')::timestamptz < $2::timestamptz, false) AS expired
  FROM readings WHERE tenant_id = $1
), effective AS (
  SELECT id, created_at,
         CASE WHEN batch_owned THEN 'pending'
              WHEN expired THEN CASE WHEN status = 'ready' THEN 'ready' ELSE 'failed' END
              WHEN status = 'pending' AND coalesce(updated_at, created_at) < $2::timestamptz THEN 'failed'
              ELSE status::text END AS status,
         CASE WHEN expired THEN active_attempt->>'trigger' = 'reprocess'
              ELSE coalesce(active_attempt->>'status' IS DISTINCT FROM 'running'
                AND last_attempt->>'trigger' = 'reprocess' AND last_attempt->>'status' = 'failed', false)
         END AS reprocess_failed,
         CASE WHEN expired THEN request_clock
              ELSE (last_attempt->>'finished_at')::timestamptz
         END AS last_finished_at
  FROM base
)`;

export function pgDeskStoreFor(sql: Sql, tenant: TenantContext, clock: { now: () => string }): PgDeskStore {
  return new PgDeskStore(sql, pgTenantId(tenant), clock);
}

export class PgDeskStore {
  constructor(
    private readonly sql: Sql,
    private readonly tenantId: string,
    private readonly clock: { now: () => string },
  ) {}

  /**
   * GET /api/desk: the desk and the three groups around it, one snapshot.
   * Rows are grouped by their status after read-time staleness, which
   * EFFECTIVE_ROWS mirrors in SQL so the bounds and totals are counted in the
   * database; the returned rows then take applyStaleness itself. A ready
   * reading whose reprocess failed is in ready_since, and in needs_you until
   * that failure's finished_at is more than seven days before the request.
   */
  async read(opts: { since?: string; ttlSeconds: number }): Promise<GetDeskResponse> {
    const now = this.clock.now();
    const cutoff = new Date(Date.parse(now) - opts.ttlSeconds * 1000).toISOString();
    const needsYouCutoff = new Date(Date.parse(now) - NEEDS_YOU_REPROCESS_AGE_OUT_MS).toISOString();
    const { grouped } = await this.sql.transaction(
      async (tx) => ({
        grouped: await tx.query<SqlRow & { desk_group: DeskGroup; group_total: number }>(
          `WITH ${EFFECTIVE_ROWS}, grouped AS (
             SELECT id, created_at, 'needs_you' AS desk_group FROM effective
             WHERE status = 'failed'
                OR (status = 'ready' AND reprocess_failed
                    AND NOT coalesce(last_finished_at < $8::timestamptz, false))
             UNION ALL
             SELECT id, created_at, 'processing' FROM effective WHERE status = 'pending'
             UNION ALL
             SELECT id, created_at, 'ready_since' FROM effective
             WHERE status = 'ready' AND $3::timestamptz IS NOT NULL AND created_at > $3::timestamptz
           ), ranked AS (
             SELECT id AS ranked_id, desk_group,
                    row_number() OVER (PARTITION BY desk_group ORDER BY created_at DESC, id DESC) AS rank,
                    count(*) OVER (PARTITION BY desk_group)::int AS group_total
             FROM grouped
           )
           SELECT ${LIST_COLUMNS}, ranked.desk_group, ranked.group_total
           FROM readings JOIN ranked ON ranked.ranked_id = readings.id
           WHERE readings.tenant_id = $1
             AND ranked.rank <= CASE ranked.desk_group WHEN 'needs_you' THEN $4::int
                                  WHEN 'processing' THEN $5::int ELSE $6::int END
           ORDER BY readings.created_at DESC, readings.id DESC`,
          [
            this.tenantId,
            cutoff,
            opts.since ?? null,
            DESK_GROUP_LIMITS.needs_you,
            DESK_GROUP_LIMITS.processing,
            DESK_GROUP_LIMITS.ready_since,
            now,
            needsYouCutoff,
          ],
        ),
      }),
      { readOnly: true, repeatableRead: true },
    );
    const item = (row: SqlRow) => applyStaleness(ListIndexItemSchema.parse(present(row)), opts.ttlSeconds, now);
    const group = (name: DeskGroup) => {
      const rows = grouped.filter((row) => row.desk_group === name);
      return {
        rows: rows.map(({ desk_group: _group, group_total: _total, ...row }) => item(row)),
        total: rows[0]?.group_total ?? 0,
      };
    };
    const needsYou = group("needs_you");
    const processing = group("processing");
    const readySince = group("ready_since");
    return {
      // Kept for one release: the frontend still running while the Worker deploys requires it.
      on_desk: [],
      needs_you: needsYou.rows,
      needs_you_total: needsYou.total,
      processing: processing.rows,
      processing_total: processing.total,
      ready_since: readySince.rows,
      ready_since_total: readySince.total,
    };
  }
}
