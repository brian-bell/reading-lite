# API and MCP

The canonical API base is `https://readinglite.ai`. The same Worker also serves
`readinglite.app`. Staging is `https://staging.readinglite.ai` and
`https://staging.readinglite.app`.
[OpenAPI](openapi.yaml) defines the full schemas. Routes and validation live in
[`src/router.ts`](../src/router.ts) and [`src/schemas/`](../src/schemas/).

## Authentication

Scripts use `Authorization: Bearer <token>`. Create scoped tokens from a signed-in
session; creation returns the secret once. The founder bootstrap imports the
legacy `READER_API_TOKEN` into PostgreSQL. Runtime authentication never falls back
to that secret when the database lookup fails.

The browser uses a host-only `__Host-session` cookie with `Secure`, `HttpOnly`,
`Path=/`, `SameSite=Lax`, and `Max-Age=7776000`. Login survives browser restarts;
the server enforces 30-day inactivity and 90-day absolute expiry. A session on one host
does not authenticate another. Bearer tokens work across the served hosts.

Cookie writes require an allowed origin and `X-CSRF-Token`, issued by
`GET /api/whoami` for session principals. A bad CSRF token returns 403 without
logging the caller out. Bearer requests are exempt from CSRF. Some account
operations require a session and recent authentication even if a bearer has
reading scopes.

Apps that speak OAuth (ChatGPT, Claude) get the same kind of token without
anyone pasting it; see [OAuth for MCP apps](#oauth-for-mcp-apps).

`/health`, login options, challenge, and redeem-code are public entry points with
their own guards. The local-only `/api/dev/mailbox?email=` also requires no
principal, but only runs with the local mail sink on loopback. Logout and redeem
handle their own session/CSRF checks. Other application routes require authentication.

### Account routes

| Method and path | Behavior |
|---|---|
| `GET /health` | 200 `ok` |
| `GET /api/whoami` | Tenant/user identity, principal type, tenant data-plane flag, email; session principals also receive `csrf_token` |
| `GET /api/auth/login-options` | Same-origin, `no-store`; returns a Turnstile site key only for configured open signup, otherwise `null`; accepts origin-less same-origin GET through `Sec-Fetch-Site` |
| `POST /api/auth/challenge` | `{ email, turnstile_token? }`; eligible mail contains a 15-minute, newest-only eight-digit sign-in code and no link. Open signup requires Turnstile on staging/production; eligibility and Turnstile no-send outcomes use `{ ok: true }` |
| `POST /api/auth/redeem` | `{ credential, redemption_id }`; confirms an email change from its emailed link. Session cookie and CSRF required (401 without a cookie, 403 for a dead session or bad CSRF). It refuses a login challenge with 401, so a sign-in link mailed before the code became the only sign-in does nothing |
| `POST /api/auth/redeem-code` | `{ email, code, redemption_id }`; the only way to sign in. Sets the session cookie in the window that types the mail's code; a live same-user session refreshes recent-auth time instead. One use; the fifth wrong code stops it, and a new request replaces it. Every refusal is the same 401; 429 past the per-network request limit |
| `POST /api/auth/logout` | Revokes the session and clears its cookie; cookie CSRF required |
| `GET /api/auth/sessions` | Lists caller sessions, marks current and usable states, and warns at the 10-session cap; expired rows remain visible |
| `DELETE /api/auth/sessions/:id` | Revokes one session; clearing the current session also clears its cookie. No security mail |
| `POST /api/auth/sessions/revoke-all` | Revokes all sessions, logs out, and sends security mail; no recent-auth requirement |
| `POST /api/auth/email-change` | `{ email }`; session and a sign-in from the last 10 minutes required. Mails a 15-minute confirmation link to the new address, confirmed through redeem in the signed-in browser |
| `POST /api/auth/tokens` | Session and a sign-in from the last 24 hours required; `{ name, scopes, expires_at_ms? }`. Returns 201 with the token once; defaults to 90-day expiry; 409 at 10 active tokens, including the founder legacy token. Sends security mail |
| `GET /api/auth/tokens` | Session-only token metadata, including usable state; never returns secrets |
| `DELETE /api/auth/tokens/:id` | Session-only soft revoke; 404 if not owned; no recent-auth requirement or security mail |
| `GET /api/auth/settings` | Session-only full settings row; 404 when missing |
| `POST /api/auth/settings` | Session-only `{ notify_immediate }` plus optional `digest_cadence`, `time_zone`, `digest_hour_local`, `digest_weekday`; returns full settings. Cadence `off` disables digests |
| `POST /api/auth/provider/anthropic` | Session and CSRF; no recent-auth requirement. Body `{ api_key }`. Proves the key with a free `GET https://api.anthropic.com/v1/models/{ANTHROPIC_MODEL}` (`x-api-key`, `anthropic-version: 2023-06-01`, redirect manual; a non-200 body is discarded unread). 200 stores the encrypted key, sends security mail, and returns masked settings only. Anthropic 401 is 400 `invalid_key`; 403 or 404 is 400 `model_access`; anything else, including a timeout or network failure, is 503 `provider_unavailable`. A failed check stores nothing. The write locks the user row and answers 403 with nothing stored when the user is missing or not active. Bearer 403. The key is never returned |
| `POST /api/auth/provider/gemini` | Session and CSRF; no recent-auth requirement. Body `{ api_key }`. Proves the key with a free `GET https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen` (`x-goog-api-key`, `api-revision: 2026-05-20`, redirect manual). 200 stores the encrypted key, sends security mail, and returns masked settings only. A bad key is a 400 with `API_KEY_INVALID` or `API_KEY_EXPIRED` in an array-wrapped error body, not a 401, and answers 400 `invalid_key`; 403 or 404 is 400 `model_access`; anything else is 503 `provider_unavailable`. A failed check stores nothing. Bearer 403. The key is never returned |
| `DELETE /api/auth/provider/anthropic` | Session and CSRF; no recent-auth requirement or security mail. Removes the Anthropic key and, when summarization was set to Anthropic, resets `summarization_provider` to `openai` in the same transaction. Returns masked settings. Bearer 403. Selecting Anthropic again without an active key is 400 `anthropic_key_required` from `POST /api/auth/provider/preferences` |
| `DELETE /api/auth/provider/gemini` | Session and CSRF; no recent-auth requirement or security mail. Removes the Gemini key and, when summarization was set to Gemini, resets `summarization_provider` to `openai` in the same transaction. Returns masked settings. Bearer 403. Selecting Gemini again without an active key is 400 `gemini_key_required` from `POST /api/auth/provider/preferences` |
| `DELETE /api/account` | Session, CSRF, and a sign-in from the last 10 minutes required; `{ confirm: "delete" }`. Marks deleting, revokes sessions/tokens, sends security mail, and clears the cookie. Deferred wipe and cron teardown follow the [deletion rules](operations.md#account-deletion) |

## Reading routes

New submit/import requests return 202 `{ id, status: "pending", poll }`.
Poll `GET /api/readings/:id` until ready or failed. The app itself does not
poll. Ready/pending URL owners return 200 with the existing manifest; failed
owners reprocess under the same ID. Tenant rate/quota denials return 429 with
`Retry-After` and `reset_at`.

| Method and path | Behavior |
|---|---|
| `POST /api/readings` | `{ url, email? }`; notification defaults to true and goes to the current verified account address |
| `POST /api/readings/import-markdown` | `{ source_url, markdown, title?, email? }`; uses the URL for ownership and supplied Markdown for content. Email defaults to false; send-time import is always silent |
| `GET /api/readings` | Newest-first list; `q` matches title/TLDR/URL/keywords by case-insensitive substring; `tag` is an exact case-insensitive tag. `person`, `org`, `keyword`, and `host` each match one term exactly and case-insensitively. At most one of those four may be non-blank, and two or more is 400. A blank value is ignored. `offset` defaults to 0, `limit` to 20 with range 1 to 100. Returns `{ readings, limit, offset, total, has_more }`, where `total` counts every reading the query and filters match for the caller, across pages |
| `GET /api/readings/terms` | Ready readings only, one read, no query. Returns `{ people, orgs, keywords, hosts }`, each an array of `{ term, count }` |
| `GET /api/readings/lookup?url=` | 200 `{ id }` for a valid owner, including pending/failed, otherwise 404. No claims, repair writes, or scans |
| `GET /api/readings/:id` | Full manifest with pending/ready/failed status, plus read-time `relationship_targets` |
| `PATCH /api/readings/:id` | `{ title }`, trimmed, 1 to 1000 UTF-16 code units, well-formed Unicode, no control characters. Requires `readings:write`. Returns the same body as GET. Keeps the id, connections, tensions, captured content, embedding, and `updated_at`. 404 for an unknown id, including another tenant's. A later successful publish still sets the title from the new summary |
| `GET /api/readings/:id/diagnostics` | Manifest, list row, URL ownership (reported in the `pointers` shape), the R2 objects under its key prefix, and up to 20 recent attempt records |
| `GET /api/readings/:id/similar` | More like this: `{ items }`, at most 5 readings scoring at or above the embedding model's similarity floor against this reading's stored embedding. The reading and its connection and tension targets are excluded before the limit. No provider call. Empty when the reading has no embedding; 404 for an unknown ID |
| `POST /api/readings/:id/reprocess` | Fresh attempt on the same ID; optional `force` bypasses an active-attempt conflict, and optional `source: { kind: "markdown", markdown, title? }` supplies replacement text |
| `GET /api/readings/:id/content` | Streams the extracted Markdown; 404 if content is not captured |
| `GET /api/readings/:id/content/raw` | Raw bytes with their stored content type |
| `DELETE /api/readings/:id` | Requires `readings:delete`; 409 while a non-stale attempt runs, 404 for unknown ID. Returns `{ id, vector_delete_requested, list_row_removed, by_url_released, objects_deleted }` |
| `POST /api/readings/similar` | Retired: 410. Use `POST /api/readings/search` or `GET /api/readings/:id/similar` |
| `POST /api/readings/search` | Meaning search: `{ query }`, trimmed, 1 to 500 characters. Embeds the question with one paid request to the embedding model's provider and returns `{ items }`, at most 10 readings at or above the model's floor, each with `closeness` `close`, `near`, or `faint`. With an OpenAI model, 409 `provider_key_required` with `provider`, or another `provider_*` code, when the reader's OpenAI key must change. 429 with `code` `SpendAdmissionError`, `hosted_provider_quota`, or `DeferPaidWorkError`, and no `Retry-After`. 503 when the provider did not answer. See [meaning search spend](paid-provider-spend.md#meaning-search) |

Read routes require `readings:read`; submit, reprocess, and search
require `readings:write`, and Markdown import requires `readings:import`.
List filtering is one query over the tenant's `readings` rows in PostgreSQL;
`q` text search does not use embeddings.

Supplied Markdown reprocessing takes precedence over stored text. Only success
changes `source_type` to `markdown`, enabling later source-less reuse. Each
attempt writes under its own revision prefix, so a failed attempt leaves a
previously ready reading's content, summary, and embedding intact; see
[reprocessing](architecture.md#reprocessing-and-recovery).
Markdown must fit the 128 KB queue-message limit; an oversized envelope rolls
activation back and returns 503.

Single-reading purge deletes the reading's row in one transaction (its URL
ownership, revisions, relationships, embedding, attempts, and jobs cascade),
then deletes its R2 prefix. `by_url_released` is false when another reading
owns the URL; `vector_delete_requested` and `list_row_removed` are always true,
because the embedding and list row are the reading's own rows. A retried DELETE
is a 404. Other readings can retain inbound connections that return 404
until [purge-connections](operations.md#purging-connections-to-a-deleted-reading)
runs.

The manifest includes source/content metadata, summary and entities, novelty,
connections, similarity, provider usage, and active/last attempts. Offline tension
refresh adds directional `tensions` and `tensions_judged`. Use
[the manifest schema](../src/schemas/manifest.ts) for exact optional fields;
[diagnostics](operations.md#diagnosing-a-single-reading) explains recovery.

The detail response also carries `relationship_targets`, a map from each
connection and tension target id to `{ url, title?, status, created_at }`,
resolved at read time from the same tenant's reading rows. It is never stored on
the manifest, and an id absent from the map is removed or unavailable. MCP
`get_reading` omits it.

Each list row carries `connection_count` and `tension_count`: the reading's own
connections and tensions whose target still exists. Archive `index.json` items
do not carry them.

## Thread routes

Threads are derived at read time from the tenant's ready readings and the
relationships between them; nothing about a thread is stored. Both reads
require `readings:read`, make no provider call and are not paged.

| Method and path | Behavior |
|---|---|
| `GET /api/threads` | `{ threads, tensions, standing_alone }` for the Threads list. Carries no relationship rows |
| `GET /api/threads/:id` | The thread containing reading `:id`, whichever member it is, plus `relationships`. 404 when the reading is unknown, not ready, or in no thread, including another tenant's |

A thread is a group of at least two ready readings linked by connections or
tensions, ignoring direction, as `{ id, name, readings, tension_count }`.
`readings` are oldest first, each `{ id, url, title?, created_at }`, and `id`
is the oldest reading's. A group of more than 12 is split by its most common
tag. `name` is one or two tags; [the design spec](design/next-direction/design-spec.md#threads)
gives the naming rule. A link by any member's id keeps working when an older
reading joins.

`threads` is ordered by each thread's newest reading, newest first.
`tensions` holds every tension between two ready readings as
`{ a, b, kind, reason }`, read in the active voice: a stored `superseded_by` or
`qualified_by` row is reported from its target as `supersedes` or `qualifies`,
and two rows for the same pair are one entry. `standing_alone` lists the ready
readings in no thread, newest first.

`GET /api/threads/:id` adds `relationships`: every stored row between two of
the thread's readings, ordered by `source_id`, kind, then position, each as
`{ source_id, kind, target_id, tension_kind?, reason }`; `tension_kind` appears
only on tensions. Pending and failed readings, and rows reaching them, are in
neither read. The graph behind both reads is one statement, so a thread's
members and name come from one snapshot.

## Desk routes

`GET /api/desk?since=<ISO>` (`readings:read`, reading-lite-kl7y.7) is the desk
page's one read: a READ ONLY snapshot whose rows are list items after read-time
staleness, grouped by the status staleness leaves them with.

| Group | Rows | Order and bound |
|---|---|---|
| `needs_you` | Failed, or ready with a failed reprocess as `last_attempt` and no attempt running. A ready reading leaves when that reprocess `finished_at` is more than 7 days before the request | Newest first; 20, plus `needs_you_total` |
| `processing` | Pending | Newest first; 20, plus `processing_total` |
| `ready_since` | Ready, `created_at` after `since` | Newest first; 10, plus `ready_since_total` |

Without `since`, `ready_since` is empty and its total 0; a `since` that is not
an ISO date-time is 400. A ready reading leaves `needs_you` when its failed
reprocess `finished_at` is more than 7 days before the request, and it can
still be in `ready_since`. Exactly 7 days stays, a missing `finished_at`
stays, a running reprocess that has only passed the pending TTL stays, and
`status: failed` is not aged. The frontend's server render reads it through
`FrontendReads.desk`, with `since` from the reader's `rl_visit` cookie.

## Digest preview

`GET /api/digest/preview` (`readings:read`, reading-lite-kl7y.10) answers what
the next digest mail would carry if it went out now. It reads the caller's
digest settings, finds the next send the cron would make (`nextDigestSendAt`,
which tests each candidate with the cron's own `digestDueAt` and the same
none, pending, or closed period state the ledger uses), and selects
from that send's window, cut off at now, with the mail's own
`selectDigestReadings`. The answer is `{ cadence, time_zone, next_send_at,
window: { start, end }, subject, items: [{ id, title, tldr, url }] }`, newest
first. `start` is exclusive. With the digest off, `next_send_at`, `window` and
`subject` are null and `items` is empty. A reading reprocessed in the window
appears again, because selection uses `updated_at`. An empty window sends no
mail. There is no paid call.

## Inbox routes

Markdown staged for review before it becomes a reading (reading-lite-gh423).
Staging writes only the inbox row: no reading, URL claim, attempt, job,
embedding or queue message, and no reading quota; it is charged one request
against the request rate. Inbox items never appear in the reading list, search,
similarity or `/lookup` until they are promoted.

| Method and path | Behavior |
|---|---|
| `POST /api/inbox` | `{ source_url, markdown, title? }` (title at most 1000 characters); requires `readings:import`. 201 `{ inbox_item_id, replaced: false }` for a new item; 200 `{ inbox_item_id, replaced: true }` when it overwrites the URL's item (same id; an omitted title clears it). A ready or pending reading that owns the URL returns 200 `{ existing: true, reading }`, stages nothing, and discards any item staged for the URL earlier; a failed owner adds `corpus_reading: { id, status }`. 413 `markdown_too_large` when the JSON of `source_url`, `title` and `markdown` exceeds 126,976 bytes (the 128,000-byte promote message less its envelope; an untitled item for a failed owner counts the owner's title, which promote keeps), or for a body too large to hold an item, with or without Content-Length; 429 `inbox_full` for a new URL at 200 items (an overwrite is allowed); 429 request rate; 403 for an account no longer active |
| `GET /api/inbox` | `{ items }`: every item's metadata (`id`, `url`, `title`, `markdown_bytes`, `created_at`, `updated_at`), most recently staged first; requires `readings:read` |
| `GET /api/inbox/:id` | One item with its `markdown`; 404 for an unknown id; requires `readings:read` |
| `POST /api/inbox/:id/promote` | Optional `{ email? }` (default `false`); requires `readings:import`. Imports the item's Markdown, URL and title exactly as `POST /api/readings/import-markdown` would, and answers with that route's status and body plus `inbox_item_id`: 202 for a new URL or an in-place re-import of a failed owner, 200 with the manifest for a ready or pending owner, and 409, 429, 503 or 403 as import-markdown gives them. The item is deleted only on 202 or 200; if it was re-staged while the import ran, the newer item is kept and the body adds `inbox_item_retained: true`. Every other outcome keeps the item. 413 `markdown_too_large` when the promote message would exceed 126,976 bytes, which happens only when an untitled item's failed owner lends a title stage did not count. 404 for an unknown id. The request rate and reading quota are charged here, not at stage |
| `DELETE /api/inbox/:id` | Discards the item (204); 404 for an unknown id; requires `readings:import` |

## MCP connector

`POST /mcp` is a stateless Streamable HTTP MCP server. Tools dispatch internally
through the authenticated HTTP API using the caller's bearer token, either a
pasted API key or one issued by [OAuth](#oauth-for-mcp-apps). There is no
network re-fetch of the public host.

| Tools | Result or action |
|---|---|
| `list_readings`, `search_readings` | Metadata, with pagination/filtering |
| `get_reading`, `get_reading_content` | Manifest or opt-in extracted Markdown by ID |
| `get_diagnostics` | URL-ownership/content/attempt diagnostics |
| `submit_url`, `reprocess_reading` | Corpus writes subject to the caller's scopes. `reprocess_reading` refuses a Markdown source without dispatching |
| `update_reading_title` | Renames one reading through `PATCH /api/readings/:id` (`{ id, title }`, requires `readings:write`) and returns the reading. A 400 or 404 from that route is a tool error with `http_status` and `error` |
| `delete_reading` | Deletes one reading through `DELETE /api/readings/:id` (requires `readings:delete`) and returns the purge report. A 404 or 409 from that route is a tool error with `http_status` and `error` |
| `import_markdown` | Stages Markdown through `POST /api/inbox`: `{ inbox_item_id, replaced, corpus_reading? }`, never a `public_url`. A ready or pending owner returns `{ existing: true, reading, public_url }` and stages nothing |
| `list_inbox`, `get_inbox_item`, `discard_inbox_item` | The caller's inbox: metadata, one item's Markdown (chunked like `get_reading_content`), or a discard |

There is no promote tool: agent-supplied Markdown reaches the library only when
a person promotes it with `POST /api/inbox/:id/promote`, which the web app's
Inbox page does with "Add to library". Results that name a
reading include `public_url` and `public_markdown_link` when
`WEB_BASE_URL` is configured. Production uses `https://readinglite.ai/`.
Use the [README connector example](../README.md#api-and-mcp) with your client's
remote-connector configuration. Never commit the bearer token.

`/api/mcp` is an alias covered by `/api/*`. It advertises no OAuth discovery
and sends no OAuth challenge, but it accepts any valid API key, including one
an OAuth approval created; it is useful when the dedicated `/mcp*`
route has not been attached. Both paths exist on the two production public
hosts and the two staging public hosts.
Local MCP is `http://127.0.0.1:8787/mcp`. Stdio-only clients can use
`npx mcp-remote https://readinglite.ai/mcp` with their bridge's authentication
configuration. [Operator MCP notes](operations.md#mcp-connector) cover origins,
route permissions, and handshake checks.

## OAuth for MCP apps

A minimal OAuth 2.1 authorization server whose only product is an API key
([ADR 0007](decisions/0007-oauth-for-mcp.md)). The issuer and resource are the
request's own host, which must be one of the four public hosts (or loopback
locally); any other host answers a JSON 404. Only `/mcp` is a protected
resource. There are no refresh tokens and no Client ID Metadata Documents.

| Method and path | Behavior |
|---|---|
| `POST /mcp` without a valid key | 401 with `WWW-Authenticate: Bearer resource_metadata="https://<host>/.well-known/oauth-protected-resource/mcp"`. `/api/mcp` answers 401 without the header. The linked path is `GET /.well-known/oauth-protected-resource/mcp` |
| `GET /.well-known/oauth-protected-resource` and `/mcp` | RFC 9728: `resource` (`https://<host>/mcp`), `authorization_servers`, `scopes_supported`, `bearer_methods_supported: ["header"]` |
| `GET /.well-known/oauth-authorization-server` | RFC 8414: endpoints, `response_types_supported: ["code"]`, `grant_types_supported: ["authorization_code"]`, `code_challenge_methods_supported: ["S256"]`, `token_endpoint_auth_methods_supported: ["none"]`, `authorization_response_iss_parameter_supported: true` |
| `POST /register` | JSON, RFC 7591. `{ client_name?, redirect_uris }` returns 201 with a `client_id` that is a signed copy of the name and redirect URIs; nothing is stored. Refuses with 400 `invalid_redirect_uri` any https address other than Claude's or ChatGPT's callbacks, and any non-loopback `http`; allows loopback and custom app schemes. A `token_endpoint_auth_method` other than `none` is 400 `invalid_client_metadata`; other grant types are ignored |
| `GET /authorize` | Needs a registered `client_id` and an address it registered (a loopback address may differ in port), `response_type=code`, `code_challenge` with `code_challenge_method=S256`, and a `resource` equal to `https://<host>/mcp` when sent. Until the address is trusted a failure is an error page, never a redirect. Success redirects to `/connect?request=…`, a signed request valid for 10 minutes. Later failures redirect to the app with an RFC 6749 `error`, `state` and `iss` |
| `GET /api/oauth/request?request=…` | Session-only (bearer 403), tenant pin. Verifies the signed request and returns `client_name`, `destination` (the host, or `<scheme>:// app` for a native app), `scopes`, `recent_auth` and `at_key_limit` for the approve page; 400 `invalid_request` when forged or expired |
| `POST /api/oauth/consent` | Session, `X-CSRF-Token`, tenant pin, bodies up to 16 KiB (413 beyond). `{ request, decision: "allow" \| "deny", scopes? }`. Allow needs a sign-in from the last 24 hours (403 `recent authentication required`), a subset of the requested scopes, and fewer than 10 active keys (409). It stores a single-use code valid for 5 minutes and returns `{ redirect }` carrying `code`, `state` and `iss`. Deny returns a redirect with `error=access_denied` |
| `POST /token` | `application/x-www-form-urlencoded`: `grant_type=authorization_code`, `code`, `redirect_uri`, `client_id`, `code_verifier`, optional `resource`. Mints a 90-day key (`createApiToken`, named for the app and redirect host) and sends the "API key created" email. Returns `access_token`, `token_type: "Bearer"`, `expires_in`, `scope` with `Cache-Control: no-store`. Errors use the RFC 6749 codes. A wrong verifier, redirect address, client or issuing host, or a resource that does not match the code, burns the code; an unsigned client, a resource other than this host's `/mcp` (repeated values included), a repeated field or an unsupported grant fails before the code is looked up and leaves it usable; bodies over 16 KiB are 413; a reused code answers `invalid_grant` and revokes the key it minted; at 10 active keys the code stays unused |

The key shows on the account's API keys list and is revoked there like any
other. After revocation the next `/mcp` call is 401 with the metadata link.
