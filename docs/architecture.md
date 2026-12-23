# Architecture

Reading Lite runs on one Cloudflare Worker plus PostgreSQL with pgvector
(through Hyperdrive), Durable Objects, R2, and Queues. Reading state,
embeddings and the control plane live in PostgreSQL; captured content stays in R2
([ADR 0005](decisions/0005-postgresql-storage.md)). The Worker owns `/api/*`, `/health`, `/mcp*`, the OAuth discovery paths, and the MCP auth fallback paths (`/register`, `/authorize`, `/token` and the metadata documents are live OAuth endpoints; `/sse`, `/.well-known/mcp.json`, `/.well-known/oauth-authorization-server.json` answer a JSON 404);
the TanStack Start frontend in `app/`, a separate Worker, handles the other
routes ([ADR 0003](decisions/0003-frontend-worker-topology.md)). The legacy
React SPA in `web/` was retired in reading-lite-gh335.3.
[Configuration](configuration.md) lists environment defaults, and
[operations](operations.md) covers deployment and maintenance.

## Reading lifecycle

`src/router.ts` authenticates the principal, validates input, and maps the
HTTP-free `IntakeOutcome` to a response. `src/intake/` owns `submit`,
`importMarkdown`, and `reprocess`, including URL claims and activation.

1. Resolve the URL's owner: one read of the tenant's `reading_urls` row.
   Return an existing ready/pending reading; reuse the ID of a failed one.
2. Commit the claim in one transaction: the reading, its unique URL row, the
   attempt, and a `queued` job row. A concurrent submission of the same URL
   waits on the unique key and then finds the winner, so duplicates converge on
   one reading and an owner is never half-written. An import writes its
   content under the attempt's revision keys before this transaction.
   `activateAttempt` then enqueues and marks the job `sent`; a send failure
   rolls the reading back to a retryable failure and marks the job
   `send_failed`. New work returns 202 with a poll URL.
3. `processReading` checks the reading's row, tenant, and attempt ownership
   before spending or writing. It extracts the source and stores raw and
   captured content under `{key_prefix}/revisions/{attemptId}/`.
4. Acquire tenant/global processing leases. Embed the source, query related
   readings, summarize, then embed the TL;DR. The paid checkpoint on the
   attempt row avoids repeating completed provider stages on recovery. It
   records the configuration the stages ran under (provider, summarization
   model, effort, embedding model, price catalog version; never a key), and a
   stage whose configuration changed runs again.
5. Publish in one transaction (see below). Tenant eligibility is part of it:
   the transaction locks the tenant's `users` row FOR SHARE and reads `status`
   there, so `DELETE /api/account` waits behind an in-flight publish and there
   is no window to compensate for. An ineligible tenant's reading is stored
   with no embedding, so it is never searchable; a `deleting` tenant's copy is
   removed by the account wipe, which sweeps rows again after its objects
   phase for exactly this publisher.
6. Send any eligible immediate notification after publication; mail failure
   does not fail a ready reading.

The hosted reading consumer has `max_concurrency=3` in staging and production.
Tenant/global leases also limit paid concurrency. Every actual hosted provider
attempt passes through [budget admission](paid-provider-spend.md) inside the
adapter's retry loop, including retries. A queue delay alone does not make a
request eligible for provider Batch API pricing. Only the separate operator
batch pipeline submits provider batches.

### Orphaned in-flight leases

The expiry sweep never removes an `inFlight` row: expiry alone must not let
another delivery resume paid work. Recovery is separate from normal lease
acquisition, in `src/control-plane/processing-lease-recovery.ts`. Queue
processing and the operator entrypoint both call the global guard's
`recover_leases` operation. Observations contain expiry and in-flight state,
never the holder's dispatch fence.

The global guard holds its lock while checking its row, observing the tenant
row, and asking the tenant guard to conditionally retire it. The tenant guard
checks the observed expiry under its own lock. A refusal on either side
prevents deletion of the other side; global heartbeats cannot interleave with
this decision. No tenant handler calls the global guard, so lock acquisition
has no cycle. An unavailable or malformed observation is never absence.

Retirement writes `retired-lease:<attemptId>` before deleting tenant capacity,
then the global guard deletes its row. This small credential-free marker blocks
acquire, renew, and pause for the retired attempt, even if recovery crashes
before `processReading` writes the terminal manifest. Retried recovery inspects
both sides independently, including a global-only leftover. Markers occupy no
capacity, survive expiry sweeps, and are removed by tenant teardown. A user
retry receives a new attempt ID. Normal successful attempts need no marker.

Reading policy decides when to request recovery:

- A terminal manifest without `active_attempt`, or a purged target, permits
  cleanup without waiting for expiry. A ready/failed reprocess with an active
  attempt is not terminal. Purge cannot cancel a provider request already sent;
  retiring its lease prevents subsequent dispatches at the next fence check.
- An incomplete attempt must reach the 24-hour defer ceiling and have overdue
  in-flight rows on both sides (or confirmed absence). The guards use their
  own clocks. A heartbeat after observation makes the tenant CAS refuse; a
  fresh global row refuses before the tenant is touched. Recovery never grants
  another delivery permission to resume the retired attempt.
- A previously retired attempt finishes cleanup and terminalization on its
  next delivery, without acquiring a work hold.

Any unconfirmed cleanup defers, including terminal/purged deliveries and
attempts past the age ceiling. Only confirmed cleanup logs
`processing_lease_orphan_released`. Operator diagnostics expose tenant,
attempt, expiry and heartbeat-overdue age. The plan-first operator command
uses the same authority with explicit observed expiries and always requires
overdue rows; see [operations](operations.md#orphaned-in-flight-processing-leases).

### Publication and failure ordering

`PgReadingWriter.publish` (`src/modules/stores/postgres/reading-writer.ts`) is
one transaction, and its order is the contract: lock the tenant's `users` row
FOR SHARE, lock the reading row, verify attempt ownership
(`src/attempt-ownership.ts`), settle URL ownership, then write the revision,
the reading, its relationships, the embedding, and the attempt and job rows.
Nothing is written before ownership is settled, and a reader never sees a
summary without its content keys or a vector for a reading that is not ready.
Only the URL's owner is searchable: a duplicate that does not own its URL is
stored without an embedding. `test/integration/publication-guards.test.ts`
pins the statement order, lost ownership, rollback, the fence, per-tenant URL
ownership, and the requeue-and-republish retry.

There is no cross-service sequence and no compensation path. A publish
transaction that fails rolls back whole and throws `PublishCommitError`; the
consumer requeues rather than marking the reading failed, because the summary
is paid for and checkpointed and the reading is still owned by the attempt.

An upstream 429 raises `RateLimitedError`; queue retry leaves the attempt
pending. `createPaidFetch` sees a provider response first and fails the
attempt now, with no HTTP or queue retry, when the account is the problem: an
OpenAI `insufficient_quota` 429 (`provider_insufficient_quota`, or
`hosted_provider_quota` on a deployment key), a 403 to the
tenant's own key (`provider_model_access`), or a 401 to it
(`provider_key_invalid`), which also marks that credential version invalid. Paid-work denial or stale processing leases defer the same attempt,
with checkpoints and the configured defer-age bound. Other processing failures
write a failed result through `PgReadingWriter.fail`. Exhausted reading
retries reach the reading DLQ, which calls `markDeadLettered`, the only path
that marks a job `dead`. If that write fails, the handler logs and acks;
read-time staleness annotation remains the fallback.

The consumer and the scheduled jobs use `sqlSessionFor`: one client reused
while it keeps being used, replaced after 10 seconds idle (a provider call) or
after any error, and ended when the work finishes. A client per statement
would also be correct but floods the connection path where nothing pools.
HTTP routes share one client per request (`src/modules/db/request-sql.ts`).
Attempt journals and paid checkpoints are `reading_attempts` rows; durable job
intent is `reading_jobs`.

## Reprocessing and recovery

Supplied Markdown takes precedence over stored text and avoids fetching the
source URL. Successful processing changes `source_type` to `markdown`; later
source-less reprocesses reuse the stored Markdown, found through the reading's
own content keys. Failure keeps the previous source type.

Every attempt writes its content under its own immutable revision prefix, so a
reprocess can never overwrite what the published revision points at. A ready
reading stays `ready` while it reprocesses. If the attempt fails, only the
attempt summaries change: the previous content, summary, relationships, and
embedding stay intact together (reading-lite-psu; the
[193-v2.1 handoff](193-v2.1-handoff.md) records the case this rules out).

Content a failed or superseded attempt captured is deleted once nothing
references it. `AttemptIo.discardUnreferencedContent` checks the reading's
current keys first, because a redelivered message for an attempt that already
published reaches the same "may not write" exits with the live prefix. A
reading keeps one revision: `publish` deletes the row of the revision it
replaces in the same transaction and hands its keys back, and the consumer
deletes those objects after the commit (rows first, objects second, as purge
does). A revision prefix goes whole; an imported reading's legacy-spelled content
(`raw.{ext}` and `extracted.md` directly under `key_prefix`) shares that prefix
with its other objects, so only the keys the row named go. An import writes its
content to R2 before the row that points at it commits; a content write that
fails claims nothing.

A never-published reading serves its latest capturing attempt's content. An
imported reading that no attempt has touched serves the legacy spelling under
its stored `key_prefix`, so imported content keys stay readable and
reprocessable.

`src/reading-purge.ts` deletes the reading's row in one transaction, which
cascades to its URL ownership, revisions, relationships, embedding, attempts,
and jobs, then deletes the R2 prefix twice. The active-attempt guard runs
under the row lock, so a purge and an activation cannot both win. The missing
row is the deletion fence: a late consumer's publish, failure, or attempt-log
write finds no row and writes nothing, and it deletes what it captured itself.
A purge that dies between the rows and the objects leaves unreachable bytes;
the re-issued DELETE is a 404, and the account wipe removes the tenant's
prefix. Inbound connections from other readings remain until an explicit
corpus sweep.

## Tenant storage

Hosted stores derive their scope from a validated `TenantContext`, and every
PostgreSQL query is `WHERE tenant_id = $1`. Paths are under `src/modules/`:

| Module | Responsibility |
|---|---|
| `stores/postgres/reading-store.ts` | List, detail, relationship targets, thread graph and rows, URL owner, content keys |
| `stores/postgres/reading-writer.ts` | Claims, attempts, publication, failure, purge (one transaction each) |
| `stores/postgres/similarity-store.ts` | Exact cosine scan over one tenant's embeddings |
| `stores/postgres/manifest-rows.ts` | The manifest-to-rows mapping, shared with seeding |
| `stores/postgres/inbox-store.ts` | Staged Markdown awaiting review (`inbox_items`): stage, list, get, discard, delete-if-unchanged for promote |
| `stores/postgres/model-call-store.ts` | One row per paid model request (`model_calls`): the recorder `dispatchPaid` calls after each send, and the per-step token totals read by `GET /api/auth/provider/token-usage` and reading diagnostics |
| `stores/postgres/desk-store.ts` | The desk page's grouped read (`GET /api/desk`) |
| `stores/content-store.ts` | R2 bytes by relative key under the tenant root |
| `stores/layout.ts` | Key constants, `buildKeyPrefix`, `r2KeyLayout`, and the revision key family |
| `threads.ts` | Threads and tension pairs derived from the thread graph for `GET /api/threads` and `GET /api/threads/:id` |
| `staleness.ts` | Read-time stale-attempt annotation |
| `manifest-drafting.ts` | Pure pending, rollback, and terminal manifest constructors |

With `TENANT_DATA_PLANE=1`, R2 keys live under `u/{tenantId}/`; stored
`key_prefix` values and content keys stay relative, such as
`readings/YYYY/MM/<timestamp>-<id>/revisions/<attemptId>/raw.html`.

Beside the PostgreSQL stores, three storage-free modules in `stores/` hold what
the Worker, the operator scripts and the batch pipeline share: `tenant-root.ts`
(`tenantKeyRoot`, the gate), `list-items.ts` (the list query shapes and the URL
ownership ranking) and `similarity.ts` (top-K, the similarity floor and the
snapshot). An embedding is a row that deletes with its reading, so the
account wipe is rows (readings, inbox items and model calls), then objects. Inbox items are
the one store whose Markdown sits in PostgreSQL rather than R2: it is input
awaiting review, capped at the queue envelope, not captured content. The superseded D1 databases, Vectorize
indexes and manifest-era R2 objects were deleted in reading-lite-gh351.

Staging and production pin the tenant gate. The completed founder cutover
copied data and retained the global R2 objects, which tenant operations,
including account wipe, do not reach. The founder migration
command is retired; see the [historical cutover](founder-cutover.md).

## Authentication and background jobs

PostgreSQL stores users, credentials, sessions, settings, limits, and deletion
records ([ADR 0005](decisions/0005-postgresql-storage.md)). Each HTTP request
shares one client between authentication and its handler. Each read-then-write
locks, then acts, in one transaction (`SELECT … FOR UPDATE`, or `lockKey` for a
row that may not exist yet): sign-in code and email-change issue (advisory locks per address and
user), redeem (the challenge row), session issue and token creation (the user row), founder bootstrap, and
teardown.
`src/control-plane/` handles branded IDs, HKDF/HMAC credentials, eligibility,
CSRF, recent auth, and guard RPCs. `TenantUsageGuard` uses `idFromName(tenantId)`
for request limits, hourly/monthly reading slots, and processing leases.
`GlobalUsageGuard` owns global leases and the shared tenant/global spend ledger.
Both read their policy rows through a fresh PostgreSQL client per RPC; a guard
instance may reuse a tenant's limits row or the global concurrency limit for
`GUARD_POLICY_CACHE_MS` (`src/control-plane/policy-cache.ts`, set on staging
and production, unset in tests). The reads that carry the account-deletion
fence and the paid-work switch are never cached.
Runtime auth looks up the imported founder bearer in PostgreSQL; it never falls back
to the `READER_API_TOKEN` secret. See the [API guide](api.md).

`src/oauth/` makes the Worker an OAuth 2.1 authorization server for `/mcp`
([ADR 0007](decisions/0007-oauth-for-mcp.md)): metadata, stateless
registration, `/authorize`, the approve page's two session endpoints, and
`/token`. The only table is `oauth_codes` (single-use codes, stored as an HMAC);
the credential it issues is an ordinary `api_tokens` row from `createApiToken`,
so key checking and revocation are unchanged. Client ids and the approve-page
request are HMAC-signed values (`src/oauth/signed.ts`), keyed from the auth root
under their own domains. Token exchange locks the code row and mints the key in
one transaction. Account teardown deletes `oauth_codes` first, because it names
both `api_tokens` and `users`. The approve page is `app/`'s `/connect` route.

`FrontendReads` (`src/frontend-reads.ts`) is a named `WorkerEntrypoint` for the
`app/` frontend's server renders, reachable only through a service binding
([ADR 0003](decisions/0003-frontend-worker-topology.md)). Its RPC methods,
`whoami`, `reading`, and `list` (the library's `q`, `tag`, and `offset`, never
a page size), rebuild a GET from the browser's Cookie header and
host and dispatch it through the Worker's own Hono app, so auth, tenant
resolution, `x-expected-tenant`, and handlers match the HTTP API. The rebuilt
`Request` object is registered in `control-plane/frontend-read-trust.ts`;
`requirePrincipal` accepts its cookie as same-origin instead of requiring
`Origin` or `Sec-Fetch-Site`, and nothing on the wire can reach that set. Results
are `{ status, body }` with no headers, so the entrypoint never sets cookies.
Session auth still refreshes `last_seen_at`, as on any authenticated GET.
Every prototype method is RPC-callable, so add one only for an allowlisted read.

`src/index.ts` dispatches fetch, queue, and scheduled events. Cron runs every
15 minutes on production and once a day on staging for digest, wipe, stalled-export, and export-expiry work, with a separate gated weekly relationship
scan at Sunday 03:07 UTC. The job families have separate queues and DLQs:

| Job | Consumer and completion |
|---|---|
| `READING_JOBS` | `processReading`; reading DLQ marks a reading failed |
| `DIGEST_JOBS` | `digest-pipeline.ts`; digest DLQ only marks `digest_deliveries` failed |
| `ACCOUNT_WIPE_JOBS` | `account-wipe.ts`; wipe DLQ logs and acks |
| `ARCHIVE_EXPORT_JOBS` | `archive-export.ts`; one zip segment per delivery, then a self-send; cancelled by account deletion; export DLQ marks the export failed and deletes its parts |
| `RELATIONSHIP_REFRESH_JOBS` | `relationship-refresh.ts`; full scan shards, then capped connection judges and capped tension pairs; `relationship-judge.ts` publishes relationship-only patches, `tension-judge.ts` writes a pair's tensions to both readings in one transaction; `tension-repair.ts` applies free one-sided repairs first; DLQ logs and acks |

Digest send re-reads cadence and the current verified account address. Empty
windows close without mail. Resend 429 retains pending state for retry;
fan-out redrives pending deliveries only after 15 minutes. Each send uses
`digestDeliveryKeyId` as its idempotency key. Digest delivery ignores `EMAIL_TO`
and `LOCAL_MAIL_SINK`. See [mail configuration](operations.md#secrets).
The [digest preview](api.md#digest-preview) runs the same due rule and
selection over the next send's window up to now, so it shows what that mail
would carry.

Account deletion first suppresses access and revokes credentials. Wipe starts
after seven days, or with an explicit forced job, and deletes the tenant's
reading rows and embeddings before its R2 objects. `wipe_progress` owns the
phase (`rows`, `objects`, `done`), the object cursor, the lease sequence, and
current/first completion records. Cron runs `account-teardown.ts` after
completion and an empty-prefix check. Its audit row survives the account. Read the
[complete deletion rules](operations.md#account-deletion) before changing any
of these modules.

## Extraction and provider adapters

`src/modules/extractor/` converts HTML with linkedom, Readability, and Turndown.
Its header documents raw-DOM salvage and parser quirks. Each fetch hop checks
scheme, DNS/private addresses, redirects, time, and response size. Defaults are
20 seconds and 10 MiB. X threads, Reddit failures, and YouTube metadata have
specific paths; see [source recovery](operations.md#sources-that-need-a-local-skill).
The local extract-agent tries anonymous Reddit thread JSON once per manifest
version, with `raw_json=1&limit=20&sort=top`, then records challenges as manual.

DNS validation is a preflight, not connection pinning. Hosted and operator
static fetches validate an address, then fetch resolves the hostname again.
A DNS answer change can bypass the earlier check. The Workers adapter also
cannot distinguish some single-family failures from absent records,
`ENOTFOUND`. The operator headless browser instead uses a validating proxy that
connects to vetted IPs directly. Tests cover the implemented checks and these
limits; they do not prove DNS rebinding impossible.

`embeddings` uses the model `EMBEDDING_MODEL` names, Qwen3 on the Workers AI
binding ([ADR 0006](decisions/0006-workers-ai-embeddings.md)).
The Worker pipeline, meaning search, and the operator tools share it.
`summarizer`
selects and normalizes provider results; `openai-summarizer` uses Responses with
strict structured output, and `anthropic` uses strict `emit_reading` /
`reject_source` tools. `gemini` (reader keys only, fixed `gemini-4-hydrogen` at
`medium`) uses the Interactions API with the OpenAI adapter's tagged-outcome
schema and instructions, and both judges reuse their OpenAI schemas. Strict tool use cannot express string length bounds,
`maxItems`, or `minItems` above 1. An over-cap title, tag list, or keyword
list is trimmed to those bounds before zod parses the tool input. Zod still
rejects a call that misses a minimum or another constraint, and the realtime
path calls once more when a tool call misses one or skips the tool.
The relationship and tension judges also send strict tools; their Anthropic
schemas drop `minLength` and spell the nullable tension `side` as `anyOf`, and
zod enforces the rest. Preserve the Anthropic system/tool cache prefix. `http-retry` retries
network/5xx failures with bounded exponential backoff and jitter; 429 exits to
the caller. Invalid provider, credentials, or effort fail closed.

## Operator code and frontend

`scripts/ops.ts` and `ops-lib/` provide the typed command registry, dispatcher,
and native `run(argv, deps)` commands. Shared libraries live in `scripts/*-lib/`.
Registry coverage tests require supported workflows to have a native command,
safety classification, and help path. Normal CLI exits are 0 for success, 2 for
usage, and 1 for operational failure; neighbour refresh also uses 3 for readings
that need repair.

Operators reach PostgreSQL directly with node-postgres over a DIRECT
connection string, never Hyperdrive, through `scripts/pg-lib/`:

| Module | Responsibility |
|---|---|
| `operator-db.ts` | The bucket → database pairing (`reading-lite` → `PRODUCTION_DATABASE_URL` / `NEON_MAIN_DATABASE_URL`, `reading-lite-staging` → `STAGING_DATABASE_URL` / `NEON_REHEARSAL_DATABASE_URL`), refusing a bare `DATABASE_URL` or another environment's name, and session open/close |
| `operator-corpus.ts` | The corpus commands' reads and deletes, delegating to the Worker's `PgReadingStore` and writer so the two cannot disagree about a reading |
| `migrate.ts`, `migrate-runner.ts` | The forward-only runner over `db/migrations/` and the plan/apply body shared by `db migrate`, `deploy worker` and `staging setup` |
| `local-postgres.ts`, `local-seed-rows.ts`, `manifest-rows.ts` | Local dev and `seed:local` |

Every `corpus` command resolves `--tenant` and scopes each query by it; the
commands that read or delete rows refuse `--tenant global`. Which command
survived, moved, or retired, and why, is the
[operator tooling inventory](operator-tooling.md).

The offline batch pipeline in `scripts/corpus-lib/batch/` shares manifest
constructors with hosted processing. `run.ts` documents phase ordering;
`prepare.ts`, `extract-phase.ts`, and `activation-phase.ts` handle recovery;
`prepare-fresh-markdown.ts` and `run-fresh-markdown.ts` handle new Markdown.
`postgres.ts` binds it to the runtime reading store and writer, so a batch
publishes through the same tenant-scoped transactions as the queue consumer
and R2 holds only the captured bytes.
The sidecar records provider/model and progress so resume does not create a
second batch, and `spend.ts` bounds, admits, and settles each batch as one
spend operation that the sidecar carries. See
[batch operations](operations.md#provider-batch-apis).

`OperatorStatus` exposes private accounting and quota inspection through a
service binding, with no public admin route. `OperatorSpend` is the paid
operator commands' equivalent for the four spend verbs, reached through
`scripts/system-lib/wrangler-spend.toml` and wrapped by
`ops-lib/operator-spend.ts`. `system policy` uses the tested
`ops-lib/policy-contract.ts`. `staging prepare-context` reads production and
staging PostgreSQL through the operator database pairing. Each database supplies
a read-only repeatable snapshot; only the current resolved R2 content is read.
Its v2 local fixture packet contains tenant-rewritten reading/revision/ownership/
relationship/embedding payloads, content blobs, source fingerprints and staging
absence preconditions. Historical attempts are omitted; application revalidates all evidence
and publishes rows atomically after creating content. Preparation never applies
the packet remotely. Their guides are
[paid spend](paid-provider-spend.md) and [context preparation](staging-context-copy.md).

The `app/` frontend uses cookie sessions, TanStack Query invalidation, and
routed views for the library, readings, capture, and account security. It
stores no bearer material in localStorage or sessionStorage. Change Worker
contracts in `src/schemas/` and [OpenAPI](openapi.yaml) together; the frontend's
own checks are in [app/README.md](../app/README.md).
