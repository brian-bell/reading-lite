import { z } from "zod";
import type { AccountRead } from "./account-state";
import { ApiError } from "./api/errors";
import { absent, actingTenantOf, messageOf, type Declared, type Reading } from "./reading";
import { forwardedFrom, type BackendReads } from "./server/backend-reads";

// The tenant's threads (design spec, Threads and Tension pairs), derived in
// the backend (src/modules/threads.ts) and read two ways (reading-lite-kl7y.12):
// GET /api/threads lists every thread, the library's tension pairs and the
// readings standing alone, for /threads; GET /api/threads/:id is the thread
// containing one reading, with the reasons between its readings, for
// /threads/$id and the reading page's strip, so no page is sent the whole library.
// Each is read through the backend entrypoint during a server render and from
// same-origin /api/threads in the browser; both paths map the response here.
// Also here: Worth revisiting and a library card's counts, which read the
// reading itself.

/** A connection saved this long before the reading is worth revisiting. A product rule. */
export const REVISIT_AFTER_MS = 60 * 86_400_000;

export const ThreadReadingSchema = z.looseObject({
  id: z.string(),
  url: z.string(),
  title: absent(z.string()),
  created_at: z.string(),
});
export type ThreadReading = Declared<z.output<typeof ThreadReadingSchema>>;

const ThreadShape = {
  id: z.string(),
  name: z.string(),
  /** Oldest first. */
  readings: z.array(ThreadReadingSchema).min(1),
  tension_count: z.number(),
};
export const ThreadSchema = z.looseObject(ThreadShape);
export type Thread = Declared<z.output<typeof ThreadSchema>>;

/**
 * One tension, in the active voice: `a` supersedes or qualifies `b`, or
 * contradicts it. `kind` is a closed enum in the backend, open here so a kind
 * added later still lists rather than failing the page.
 */
export const TensionPairSchema = z.looseObject({
  a: ThreadReadingSchema,
  b: ThreadReadingSchema,
  kind: z.string(),
  reason: z.string(),
});
export type TensionPair = Declared<z.output<typeof TensionPairSchema>>;

export const ThreadsListSchema = z.looseObject({
  threads: z.array(ThreadSchema),
  tensions: z.array(TensionPairSchema),
  standing_alone: z.array(ThreadReadingSchema),
});
export interface ThreadsList {
  threads: Thread[];
  tensions: TensionPair[];
  standing_alone: ThreadReading[];
}

/** One stored row between two of the thread's readings, from its source's side. */
export const ThreadRowSchema = z.looseObject({
  source_id: z.string(),
  target_id: z.string(),
  kind: z.string(),
  tension_kind: absent(z.string()),
  reason: z.string(),
});
export type ThreadRow = Declared<z.output<typeof ThreadRowSchema>>;

export const ThreadDetailSchema = z.looseObject({ ...ThreadShape, relationships: z.array(ThreadRowSchema) });
export interface ThreadDetail extends Thread {
  relationships: ThreadRow[];
}

/** Account-scoped like the reading's key, so sign-in and sign-out drop them (src/auth/session.ts). */
export const THREADS_QUERY_ROOT = ["threads"] as const;
export const threadsListQueryKey = [...THREADS_QUERY_ROOT, "list"] as const;
export function threadQueryKey(readingId: string): readonly unknown[] {
  return [...THREADS_QUERY_ROOT, "reading", readingId];
}

/** As an account read: the statuses with a page of their own are values; a 401 and anything unexpected throw. */
export type ThreadsResult = AccountRead<ThreadsList>;
/** `null`: the reading is in no thread, or unknown (404). */
export type ThreadResult = AccountRead<ThreadDetail | null>;

function refusalOf(status: number, body: unknown): Exclude<AccountRead<never>, { state: "ready" }> | undefined {
  if (status === 403) return { state: "forbidden" };
  if (status === 412) return { state: "account-changed", acting_tenant: actingTenantOf(body) };
  return undefined;
}

export function threadsFromResponse(status: number, body: unknown): ThreadsResult {
  if (status === 200) {
    const parsed = ThreadsListSchema.safeParse(body);
    if (!parsed.success) throw new ApiError(status, "threads returned an unexpected body");
    return { state: "ready", value: parsed.data };
  }
  const refused = refusalOf(status, body);
  if (refused) return refused;
  throw new ApiError(status, messageOf(body) ?? `threads returned ${status}`);
}

export function threadFromResponse(status: number, body: unknown): ThreadResult {
  if (status === 200) {
    const parsed = ThreadDetailSchema.safeParse(body);
    if (!parsed.success) throw new ApiError(status, "thread returned an unexpected body");
    return { state: "ready", value: parsed.data };
  }
  if (status === 404) return { state: "ready", value: null };
  const refused = refusalOf(status, body);
  if (refused) return refused;
  throw new ApiError(status, messageOf(body) ?? `thread returned ${status}`);
}

/** Server renders: forward the incoming Cookie header and host, pinned to this render's identity. */
export async function readThreadsFromBackend(
  backend: BackendReads,
  request: Request,
  expectedTenant: string | undefined,
): Promise<ThreadsResult> {
  let result;
  try {
    result = await backend.threads({
      ...forwardedFrom(request),
      ...(expectedTenant === undefined ? {} : { expectedTenant }),
    });
  } catch (err) {
    throw new ApiError(0, `backend entrypoint failed: ${String(err)}`);
  }
  return threadsFromResponse(result.status, result.body);
}

export async function readThreadFromBackend(
  backend: BackendReads,
  request: Request,
  id: string,
  expectedTenant: string | undefined,
): Promise<ThreadResult> {
  let result;
  try {
    result = await backend.thread({
      ...forwardedFrom(request),
      id,
      ...(expectedTenant === undefined ? {} : { expectedTenant }),
    });
  } catch (err) {
    throw new ApiError(0, `backend entrypoint failed: ${String(err)}`);
  }
  return threadFromResponse(result.status, result.body);
}

export interface RevisitPrompt {
  id: string;
  title: string;
  url: string;
  reason: string;
  createdAt: string;
}

/**
 * Connections whose ready target was saved more than REVISIT_AFTER_MS before
 * this reading, from `relationship_targets[].created_at`, so the reading page
 * needs no tenant-wide read for them.
 */
export function revisitPrompts(reading: Reading): RevisitPrompt[] {
  if (reading.created_at === undefined) return [];
  const before = Date.parse(reading.created_at) - REVISIT_AFTER_MS;
  const prompts: RevisitPrompt[] = [];
  for (const connection of reading.connections ?? []) {
    const target = reading.relationship_targets?.[connection.id];
    if (target?.status !== "ready" || target.created_at === undefined) continue;
    if (Date.parse(target.created_at) >= before) continue;
    prompts.push({ id: connection.id, title: target.title ?? target.url, url: target.url, reason: connection.reason, createdAt: target.created_at });
  }
  return prompts;
}

/** "2 connections · 1 tension" for a library card; nothing when both are zero. */
export function relationshipCount(row: { connection_count?: number; tension_count?: number }): string | undefined {
  const parts = [counted(row.connection_count ?? 0, "connection"), counted(row.tension_count ?? 0, "tension")].filter(
    (part) => part !== undefined,
  );
  return parts.length === 0 ? undefined : parts.join(" · ");
}

function counted(n: number, noun: string): string | undefined {
  return n === 0 ? undefined : `${n} ${noun}${n === 1 ? "" : "s"}`;
}
