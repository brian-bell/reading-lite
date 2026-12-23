# AGENTS.md - reading-lite

Personal reading service on Cloudflare Workers. The TanStack Start frontend in
`app/` serves the public hosts. Intake claims a URL by committing a pending
reading, its attempt, and a job to PostgreSQL, then enqueues `READING_JOBS`.
The consumer extracts content to R2, embeds, finds related readings with
pgvector, summarizes, and publishes the reading, its relationships, and its
embedding in one transaction.

For non-trivial coding tasks, read `.cursor/skills/poteto-mode/SKILL.md` first and follow it.

Read [CONTEXT.md](CONTEXT.md) for domain names and the relevant module's header
comments before changing it. [Architecture](docs/architecture.md) contains the
module map and write-order details; [operations](docs/operations.md) contains
deployment, deletion, and corpus procedures. Work is tracked in beads (see
[Work tracking](#work-tracking)).

## Work tracking

Beads (`bd`) is the only tracker; do not open GitHub issues. Claude, Codex, and
Cursor hooks inject `bd prime` at session start and around compaction; run it
yourself when that context is missing. The [beads skill](.agents/skills/beads/SKILL.md)
covers the workflow.

```sh
bd ready                        # unblocked work
bd show <id>                    # details, parent, blockers, comments
bd update <id> --claim          # take it before starting
bd create "Title" --type task --priority 2 --parent <id>
bd dep add <id> --blocked-by <other>
bd close <id> --reason "..."
bd dolt push                    # publish to refs/dolt/data on origin
```

Beads imported from GitHub are `reading-lite-gh<N>` and link back to issue
`#<N>`; historical `#<N>` references in docs and commits mean that bead. Keep
durable notes in `bd remember` and search them with `bd memories`; Claude auto
memory is disabled for this repo. A fresh clone runs `bd bootstrap` to clone
the database, and `npm ci` points `core.hooksPath` at `.beads/hooks` when `bd`
is installed.

## Commands

```sh
npm ci
cp .dev.vars.example .dev.vars   # first setup only
docker compose up -d --wait postgres  # local/test Postgres :54329 (npm run dev starts it too)
npm run dev                     # local Postgres setup, founder bootstrap, Worker :8787
npm run seed:local              # seed the accepted-state fixture pack into local R2 and Postgres
npm run ops -- db migrate       # plan PostgreSQL migrations (db/migrations/); --execute applies
npm run fixtures:app            # regenerate app/'s browser-evidence fixture snapshot
npm run test:quiet              # preferred; same suite as npm test
npm run test:ci                 # essential Worker and Node lists; what CI runs
npm run types:check             # verify checked-in Wrangler runtime types
npm run typecheck

cd app                          # TanStack Start frontend (ADR 0003)
npm ci
npm run dev                     # :5174, proxies /api to :8787
npm run typecheck && npm test   # test/guards.test.tsx
npm run build && npm run test:smoke  # the built Worker: privacy, redirects, tenants
npm run test:browser            # Playwright: every e2e/coverage.ts route x 4 themes/viewports, onboarding, provider-gemini
npm run test:browser:ci         # two matrix projects, onboarding and provider-gemini, as CI runs
```

There is no lint script. Full Worker verification is `npm test`,
`npm run types:check`, and `npm run typecheck`; frontend verification is
`typecheck`, `test`, `build`, `test:smoke`, and `test:browser` in `app/`. CI
runs the Worker job as `npm run test:workers:ci` and the Worker node-pool job
as `npm run test:node:ci`, both on hosted runners, the `app/` checks and its
browser-evidence job, all on Node 22. The node-pool job also covers the ops
CLI: its operator guards drive every registered command. Run `npm test`
locally before shipping a Worker, migration, or operator-command change.
Every Workers- and Node-pool test file runs in CI; none is local-only.
The browser-evidence job runs `test:browser:ci`, the essential subset; run the
full `test:browser` locally before shipping a frontend change. The `app/`
suites hold only guards no other layer catches (see the
[app README](app/README.md#browser-evidence)). On pull requests each job runs only
for the paths its suite reads, as mapped in `scripts/ci-lib/changed-jobs.ts`;
update that map when a suite starts reading a new path. Unmapped paths run
everything. Pushes to main run every job, and documentation-only pushes skip
CI and deployment.

Use [reading-lite-local](.agents/skills/reading-lite-local/SKILL.md) to run the
`app/` frontend and the backend together locally. [docs/docker-compose.md](docs/docker-compose.md)
runs the same two Workers in isolated containers instead, as an alternative.

Regenerate `worker-configuration.d.ts` with `npm run types:generate` after
changing Wrangler or runtime compatibility date/flags. Commit the generated
file. Generation excludes bindings; keep the application `Env` in `src/index.ts`.

`npm run ops` and CI use Node 22; `npm run dev`, `types:generate`, and `app/`
need 22.12+. `engines.node` (`>=22.0.0`) is only the install and ops floor. See
[operator Node](docs/operations.md#operator-node).

Run the Worker suite on Node 22 (`mise.toml` pins it; `mise exec node@22 --`
works from a worktree that does not inherit it). Node 24 and 25 fail it in ways
that have nothing to do with the code under test: a pool worker aborts and the
run exits 1 with every test passing, or the run dies on an EPIPE.

## Where to work

| Area | Entry points |
|---|---|
| HTTP and MCP | `src/router.ts`, `src/middleware.ts`, `src/mcp/` |
| Frontend server reads | `src/frontend-reads.ts` (`FrontendReads` entrypoint), `app/src/server/backend-reads.ts` |
| Intake and processing | `src/intake/`, `src/process-reading.ts`, `src/attempt-ownership.ts` |
| Markdown inbox | `src/inbox/`, `src/modules/stores/postgres/inbox-store.ts` |
| Publication and purge | `src/modules/stores/postgres/reading-writer.ts`, `src/attempt-io.ts`, `src/reading-purge.ts` |
| Tenant auth, quotas, leases, spend | `src/control-plane/`, `src/modules/paid-pricing/` |
| OAuth server for `/mcp` ([ADR 0007](docs/decisions/0007-oauth-for-mcp.md)) | `src/oauth/`, `app/src/components/ConnectPage.tsx` |
| Account deletion | `src/account-wipe.ts`, control-plane `wipe-progress.ts`, `account-teardown.ts` |
| Digests | `src/digest-pipeline.ts`, control-plane digest ledger, `src/modules/digest-*` |
| Provider and extraction adapters | `src/modules/{extractor,embeddings,summarizer,openai-summarizer,anthropic,http-retry}/` |
| Reading storage ([ADR 0005](docs/decisions/0005-postgresql-storage.md)) | `src/modules/db/`, `src/modules/stores/postgres/`, `db/migrations/`, `scripts/pg-lib/` |
| R2 content and keys | `src/modules/stores/content-store.ts`, `layout.ts` |
| Operator commands | `scripts/ops.ts`, `scripts/ops-lib/registry.ts`, `scripts/ops-lib/commands/`, shared `scripts/*-lib/` |
| Operator PostgreSQL seam | `scripts/pg-lib/operator-db.ts` (bucket/database pairing, session lifetime), `scripts/pg-lib/operator-corpus.ts` |
| Contracts | `src/schemas/`, `docs/openapi.yaml` |
| Frontend Worker | `app/` ([README](app/README.md), [ADR 0003](docs/decisions/0003-frontend-worker-topology.md)) |

## Development constraints

- Test public behavior and inject `fetch`, `now`, and `newId` through
  `src/services.ts`.
- Validate at seams with zod. Always parse rows read from PostgreSQL into the
  manifest and list shapes. Keep manifest and API schemas, tests, and
  `docs/openapi.yaml` synchronized.
- Reading state and embeddings live in PostgreSQL; captured content stays in
  R2. Add no second store for reading state. Construct stores with `pgReadingStoreFor`,
  `pgReadingWriterFor`, `pgSimilarityStoreFor`, and `contentStoreFor` from a
  validated `TenantContext`; every query is scoped by `tenant_id`. Session state
  does not survive Hyperdrive, so use `SET LOCAL` inside `sql.transaction`.
  `reading_embeddings` deliberately has no HNSW index. Never edit an applied
  file in `db/migrations/`. The one exception to content in R2 is the inbox:
  `inbox_items` holds staged Markdown awaiting review in a text column, capped
  at the 128,000-byte queue envelope. It is input, not captured content, and
  has no reading, claim, attempt, job or embedding until it is promoted.
- The control plane (users, sessions, challenges, tokens, settings, limits,
  digests, refresh checkpoints, wipe progress) is PostgreSQL behind
  `ControlPlaneDb` (`fromSql`). Epoch milliseconds cross to `timestamptz` only
  in `src/control-plane/pg-time.ts`. Where D1's single writer used to serialize
  a read-then-write, lock then act in `db.transaction`: `SELECT … FOR UPDATE`,
  or `lockKey` when the row may not exist yet. The Durable Object guards read
  limits and policy through `withControlPlane`.
- Never hold a transaction across a provider call or an R2 write. Queue and
  scheduled work use one `sqlSessionFor` session, ended when the work
  finishes; it replaces a client left idle across a provider call. Never call
  a session from inside its own `transaction` callback (use `tx`). Write
  content to R2 first, then commit the row that points at it.
- Keep URL ownership eager and per tenant: one unique `reading_urls` row,
  committed with the reading, its attempt, and its job. Ready/pending owners
  return the existing reading; failed owners reprocess in place. `/lookup` must
  remain one side-effect-free read, with no claims or repairs.
- Every writer verb locks the reading row and decides ownership under the lock.
  Publication is one transaction in a fixed order (lock, attempt ownership, URL
  ownership, revision, reading, relationships, embedding, attempt). A failed
  publish rolls back and requeues (`PublishCommitError`); do not mark the
  reading failed. The missing row is the deletion fence: never recreate a row
  for a purged reading.
- Each attempt writes content under its own `revisions/{attemptId}/` prefix;
  keep stored `key_prefix` and content keys relative, spelled by `r2KeyLayout`.
  Delete an attempt's content only through `discardUnreferencedContent`, which
  refuses a prefix the reading still points at.
- Embedding dimensions, floor and closeness bands belong to the model in
  `src/modules/embeddings/models.ts`; every stored vector names its model, and
  every read filters by the environment's `EMBEDDING_MODEL`. Provider selection and model/effort validation fail closed;
  preserve Anthropic's cached system/tool prefix and its snapshot tests.
- Hosted provider fetches must retain lease checks and budget admission inside
  the HTTP retry loop. Synchronous operator clients (refresh judgements,
  evals, comparisons) take the same wrapper through `OperatorSpend`
  and `scripts/ops-lib/operator-spend.ts`, billed to `--billing-tenant`. Operator
  batches (`corpus ingest`, `corpus recover --batch`) admit their summed maximum
  before the first pending sidecar and settle from results; the sidecar carries
  the operation. See [paid spend](docs/paid-provider-spend.md).
- A successful Markdown reprocess changes `source_type`; a failed one retains
  it, and a published reading keeps its previous content, summary, and
  embedding together. Supplied Markdown takes priority over stored text. See
  [reprocessing](docs/architecture.md#reprocessing-and-recovery).
- Keep reading, digest, wipe, and export queues separate. Only the reading DLQ
  calls `markDeadLettered`, and only it marks a job `dead`; digest DLQ marks its
  ledger failed, wipe DLQ logs and acks, and export DLQ marks the export failed
  and deletes its parts.
- No tenant, including founders and staging fixtures, is exempt from deletion.
  Wipes delete the tenant's reading rows, embeddings, inbox items and model calls before its
  R2 objects, sweep rows again after, and fail closed on a database error. Teardown
  requires current wipe completion and a confirmed-empty prefix immediately
  before its final transaction, which locks the `users` and `wipe_progress`
  rows and re-checks both before deleting. Read the
  [deletion rules](docs/operations.md#account-deletion) before touching this path.
- Do not remove `nodejs_compat`. Keep bearer material out of browser storage.
  The frontend invalidates queries after writes; its only timed reads are the
  bounded status refresh in `app/src/status-refresh.ts` (reading page, library
  rows) and the export status, so add no other polling.

## Tests and local limits

`vitest.workspace.ts` separates Workers and Node pools. Integration tests run
on workerd; unit tests run in the Node pool unless they need `cloudflare:test`,
`cloudflare:workers`, or workerd semantics, in which case list them in
`WORKERS_RUNTIME_UNIT_TESTS`. The Node pool is ten files no integration
test owns: `test/unit/gemini-guards.test.ts` (the Gemini adapter, its price and
key rules, and its key check), `test/unit/operator-guards.test.ts` (operator, deploy and batch
refusals, app fixture freshness, the summary eval's OpenAI prices), `control-plane-guards.test.ts` (account
teardown, paid dispatch, provider-key binding), `pipeline-guards.test.ts`
(cached-prefix snapshots, provider config, SSRF hosts, R2 key spelling,
content sweep), `digest-schedule.test.ts` (the preview and the cron share
one next-send rule, including an open period inside the due hour and a
fallback longer than one hour), `test/unit/desk-drop-migration.test.ts` (migration
0016 keeps a saved reading's row through the `reading_desk` drop, on a scratch
database at 0015), `test/frontend-routes.test.ts` (each frontend
`host/*` route has backend routes for API, health, MCP, the OAuth
discovery paths, and the MCP auth fallback paths `/register`, `/authorize`,
`/token`, `/sse`, `/.well-known/mcp.json`, and
`/.well-known/oauth-authorization-server.json`) and
`test/unit/oauth-discovery.test.ts` (the two OAuth metadata documents' shapes,
and the paths that still answer JSON 404: `/sse`, `/.well-known/mcp.json`,
`/.well-known/oauth-authorization-server.json`, the `/mcp`-suffixed
authorization-server path and both openid-configuration paths),
`test/unit/threads.test.ts` (thread grouping, the split above 12, naming
and tension pairs) and `test/unit/changed-jobs.test.ts` (the CI path map's
jobs for paths whose route pairing it must keep). The Workers pool is five files of
guards in `test/integration/`: `tenant-guards.test.ts` (foreign equals unknown
over HTTP, MCP and FrontendReads, two-tenant save-to-ready,
session/token/account isolation, cookie CSRF and Origin, digest recipients),
`publication-guards.test.ts` (transaction order, ownership, rollback, the
deletion fence, store scoping, publish requeue), `deletion-guards.test.ts`
(wipe rows before objects, teardown replay, queue admission and DLQ routing)
`oauth-guards.test.ts` (the OAuth flow from registration to a working `/mcp` key,
and its refusals: wrong verifier, reused or expired code, unregistered redirect,
foreign resource, stale sign-in, the 10-key limit) and `spend-guards.test.ts`
(caps and ledger, `OperatorSpend`, tenant keys, leases, intake admission). `test/env.d.ts` supplies required
`cloudflare:test` Env typing. `wrangler.test.toml` has no Queue; integration
tests inject `installQueueStub()`. Similarity is pgvector.
The suite needs [local Postgres](docs/operations.md#local-postgres): globalSetup
migrates a per-checkout `reading_lite_test_<hash>` database once per run and fails fast when it is
unreachable, and tests never connect to Neon. The pool does not roll PostgreSQL
back, so each workers-pool file gets its own database, cloned from a migrated
template with `env.HYPERDRIVE` pointed at the clone
(`test/helpers/file-database.ts`); pass `env` to the Worker rather than using
`SELF`, which still sees the base database. Before each test the control-plane
tables are truncated and the founder re-bootstrapped, and the fixed tenants'
readings are cleared; the usage guards are pointed at the clone too
(`test/apply-control-plane.ts`). Store tests mint a tenant per test
(`test/helpers/pg-fixtures.ts`). Workers-pool tests read and seed the control
plane through `testControlPlane(env)` and inject database faults with
`interceptSql` (`test/helpers/sql-faults.ts`). Node-pool tests share the base
database: wrap control-plane ones in `useControlPlane()` / `useRolledBackSql()`
(`test/helpers/control-plane-pg.ts`, `pg-rollback.ts`), which roll each test back
and turn nested transactions into savepoints; that shares one client, so real
concurrency belongs in a workers-pool test. Seed and inspect reading state
through `test/helpers/test-readings.ts`. The exception is a test that needs a
database at an older migration: it creates a scratch database named with
`fileDatabaseName` (`test/helpers/file-database.ts`), and global setup drops it
on the next run, interrupted runs included.
Do not drain a queue before asserting an active pending state.

Give each behavior one test owner; don't re-assert the same case at unit and
integration, at phase and orchestrator, or at parser and every caller. Prefer
`it.each` tables over near-identical copies. Exceptions worth keeping even
when they look redundant: every ordering pin this file names as a contract
(publication transaction order, rows before objects, spend RPC order,
sidecar before create), fail-closed `not.toHaveBeenCalled` guards, and
cached-prefix snapshots. Don't add a test that can't fail (asserting a
constant equals its own literal, grepping source or docs for a string, or
exercising a plan-mode path that swallows the assertion) or a
duplicate `--tenant`-style check per command when a registry-level loop
covers all of them plus a unit test of the shared guard.

Local `wrangler dev` has no Queue, so submit/import/reprocess return 503. List,
detail, content, lookup, `q` text search, and similarity work against local
Postgres with the [seeded fixture pack](docs/design/connected/fixture-pack.md)
(`npm run seed:local`).
The example provider keys are fake; integration tests cover the pipeline.
For local login, request a sign-in code and read it from
`/api/dev/mailbox?email=…` on loopback. Never enable `LOCAL_MAIL_SINK` in deployed environments.

## Operations constraints

All supported operator workflows use `npm run ops -- <group> <command>`.
Durable changes plan by default and require `--execute`. Every `corpus` command
requires `--tenant`; production uses `/api/whoami`'s `tenant_id`.
`--tenant global` addresses retained pre-tenant R2 data, not the live corpus,
and it is R2-only: the commands that read or delete rows refuse it, because no
`readings` row can carry the pre-tenant empty key root.

Production and staging pin `TENANT_DATA_PLANE=1`. Removing the pin after tenant
writes resume requires a freeze and reverse reconciliation, or explicit
acceptance of the hidden post-cutover data. Tenant wipes never touch the
retained pre-tenant global objects; deleting them requires separate sign-off.
The legacy D1 databases, Vectorize indexes and manifest-era R2 objects were
deleted in reading-lite-gh351; the final inventory is in
[storage resources](docs/operations.md#storage-resources).
The 2026-08-31 founder migration is complete and its command is retired; do not
rerun it for releases or drills. Preserve the [cutover evidence](docs/founder-cutover.md).

Offline batch ingest/recover require `--sole-writer`, asserting that realtime
writers are paused and drained. Preserve sidecars and their resume rules; never
recreate an ambiguous batch. See [batch operations](docs/operations.md#provider-batch-apis).
An embedding now commits and cascades inside its reading's transaction, so there
is no vector to restore and `corpus backfill-vectors` is retired; see the
[operator tooling inventory](docs/operator-tooling.md#why-backfill-vectors-is-safe-to-retire).

Use [compare-summary-effort](.agents/skills/compare-summary-effort/SKILL.md) for
local comparisons on existing production readings. Plan first; only `--execute`
calls providers. Production stays GET-only. `ops eval summarizer` uses fixtures.
Reddit and full YouTube recovery use local import skills; X threads older than
seven days fail the recent-search path. See [source recovery](docs/operations.md#sources-that-need-a-local-skill).

Code merges run CI, then deploy the same commit's Worker and `app/` frontend
(`readinglite.ai` and `readinglite.app`) under a shared release lock with
stale-commit checks. Frontend rollback is `wrangler rollback` of the frontend
Worker; see [frontend rollback](docs/operations.md#frontend-rollback). Worker deployment applies pending
PostgreSQL migrations before upload, fail-closed, over the DIRECT connection
string named by the required `--database-url-env`; that name is checked against
`--env` first, so a production deploy cannot migrate staging. The workflow
checks unfinished wipes and wipe queues, reading `wipe_progress` from
PostgreSQL over the same `PRODUCTION_DATABASE_URL` secret; a direct
`ops deploy worker` invocation does not run that separate wipe check.
See [deploying](docs/operations.md#deploying) for secrets, guards, and exceptions.

Cursor cloud agents install through `.cursor/environment.json`; its secrets and
staging bootstrap are in [operations](docs/operations.md#staging-lifecycle).
