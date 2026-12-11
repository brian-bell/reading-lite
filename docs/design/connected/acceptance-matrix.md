# Connected acceptance matrix

Phase 2 draft for [issue #337](https://github.com/brian-bell/reading-lite/issues/337),
September 10, 2026. Use with the [design specification](design-spec.md). This
matrix maps current behavior on `main` (4031711) to the new TanStack Start
frontend, lists the states each screen must handle, and records the approved
status refresh contract. Brian accepted the core screens on September 10, 2026.

Row outcomes:

- **Preserve**: same URL and behavior, restyled.
- **Relocate**: same behavior in a different place.
- **New, approved**: backend already supports it and [#335](https://github.com/brian-bell/reading-lite/issues/335)
  or the [product scope](../../product/reading-lite-scope.md) asks for it in the UI.
- **Not in UI**: stays an API, MCP, or operator workflow.
- **Deferred**: designed in a later phase.

## Decisions recorded September 10, 2026

- Relationship targets are enriched at read time by the backend (see
  [relationship targets](design-spec.md#relationship-targets)).
- The new frontend has no reading-deletion control. Deletion stays in the API
  (`readings:delete` scope) and operator tooling.
- The status refresh numbers below are approved.
- The core screens are accepted as captured, with no further prototype changes
  for Phase 2, and the proposed contrast palette is adopted.
- This matrix is accepted. URL capture lives only on `/save` (no inline form on
  the library). Only ready readings ask for confirmation before reprocessing. A
  URL already in the library opens that reading with a notice. Failure
  categories come from a frontend mapping pinned by a test; the backend does not
  add a category field.

## Routes

Evidence: routes in `web/src/App.tsx` on current main.

| Current route | Current behavior | New frontend | Outcome |
| --- | --- | --- | --- |
| `/` | Signed in: library with submit form. Signed out: sign-in form rendered in place, no redirect | Library; signed-out behavior unchanged | Preserve |
| `/?q=&tag=&offset=` | `q` substring search, exact `tag`, `offset` snapped to a 20-row page, 20 per page | Same parameters, same snapping, same page size | Preserve |
| `/readings/:id` | Detail, or redirect to `/login?next=/readings/:id` when signed out | Detail including pending, failed, and watch states; same redirect | Preserve |
| `/readings/:id?view=source` | Not present | Source view; absent or any other value means Summary | New, approved |
| `/save` | Not present; submit lives on the library | URL and Markdown capture page, reached from navigation | Relocate (URL form); New, approved (Markdown) |
| `/login`, `?next=`, `?step_up=1` | Magic-link request, Turnstile when configured, return path, recent-auth step-up | Unchanged behavior | Preserve |
| `/login/verify`, `/auth/verify` | Link redemption, cross-tab continuation, return to stored path | Both entrypoints kept | Preserve |
| `/account/security` | Sessions, email change, immediate email, digest schedule, API tokens | Same sections, plus archive export and account deletion | Preserve; export and deletion are New, approved |
| `/terms`, `/privacy`, `/dmca` | Public legal pages, footer links | Unchanged, public, no SSR identity | Preserve |
| Any other path | `Navigate` to `/` with replace | Same | Preserve |
| `/account/provider` | Not present | OpenAI key, effort, and daily cap (reading-lite-gh341.8); Anthropic key and summarization provider added by reading-lite-gh341.15.5. See [provider settings](#provider-settings) | New, approved |

### Return paths

`safeAppReturnPath` in `web/src/login-return-path.ts` accepts only
`/readings/:id` and `/account/security`, and rejects any `?` or `#`. The new
frontend extends the allowlist to same-origin `/` with only `q`, `tag`, and
`offset`, `/readings/:id` with only `view`, and `/save` with no parameters
(`/account/security` stays). The inbox (reading-lite-fy8t) adds `/inbox` and
`/inbox/:id`, with no parameters. Parse candidates with `URL`
against the app origin and drop unknown parameters. Clear the stored return
path once it is consumed. The two login-return failures in the current SPA
tests are this defect; the new tests must cover it.

## Actions

| Action | Endpoint | Current placement | New placement | Outcome |
| --- | --- | --- | --- | --- |
| Search | `GET /api/readings?q=` | Library form | Library filter bar; empty results name the search and tag | Preserve |
| Filter by tag | `GET /api/readings?tag=` | Tag chips on rows; clear chip | Tag buttons on cards and detail; clear control | Preserve |
| Paginate | `offset`, `has_more` | Previous/Next with page number | Same | Preserve |
| Open a reading | — | Row title link | Card title link, stretched over the card; tag buttons stay separate targets | Preserve |
| Submit URL | `POST /api/readings` | Library form | `/save`, URL tab only; no inline library form | Relocate |
| Import Markdown | `POST /api/readings/import-markdown` | None | `/save`, Markdown tab: source URL (required), title (optional), Markdown (required) | New, approved |
| Reprocess | `POST /api/readings/:id/reprocess` | Detail button, no confirmation | Detail action; confirm on ready readings, none on failed | Preserve with confirmation |
| Reprocess from Markdown | same, `source.kind = "markdown"` | None | "Import a copy" on failed readings and unavailable source | New, approved |
| Force reprocess | same, `force: true` | Never sent | Never sent | Not in UI |
| Open extracted Markdown | `GET …/content` | Blob in new tab | Source view; "Open as file" in Details | Preserve |
| Open raw capture | `GET …/content/raw` | Blob in new tab | Details | Preserve |
| Diagnostics | `GET …/diagnostics` | Panel at bottom of detail | Details disclosure, collapsed | Preserve |
| Delete a reading | `DELETE /api/readings/:id` | None | None (Brian, September 10) | Not in UI |
| Look up by URL, similar readings | `GET …/lookup`, `POST …/similar` | None | None | Not in UI |
| Sign out | `POST /api/auth/logout` | Identity bar | Navigation account menu | Preserve |
| Sessions: list, revoke one, revoke all | `/api/auth/sessions…` | Security page | Account page | Preserve |
| Change email | `POST /api/auth/email-change` | Security page | Account page | Preserve |
| Immediate email and digest schedule | `GET`/`POST /api/auth/settings` | Security page | Account page | Preserve |
| API tokens: create (scopes, expiry, 10-token cap), revoke | `/api/auth/tokens…` | Security page | Account page; one-time token display unchanged | Preserve |
| Export your archive | `POST /api/exports`, `GET /api/exports/latest`, `GET /api/exports/:id/download` | None | Account page, between API tokens and deletion; see [archive export](#archive-export) | New, approved (reading-lite-mxwx) |
| Delete account | `DELETE /api/account` | None | Account page; see [account deletion](#account-deletion) | New, approved (#335 story 5) |
| Theme | — | None | System, Light, Dark in navigation | New, approved (#335 scope) |
| Provider keys: connect, replace, remove each key; select the summarization provider | `GET`/`POST`/`DELETE /api/auth/provider`, `POST`/`DELETE /api/auth/provider/anthropic`, `POST /api/auth/provider/preferences` | None | `/account/provider`; see [provider settings](#provider-settings) | New, approved (reading-lite-gh341.8, gh341.15) |

Keep the current boot-time removal of the legacy
`reading-lite.bearerToken` localStorage entry until the old SPA is retired.
Bearer material never enters browser storage.

## States

Each row names the backend signal, what the reader sees, and the actions offered.
"Common states" apply to every authenticated screen.

### Common states

| State | Signal | Presentation | Actions |
| --- | --- | --- | --- |
| Loading | Query pending | Page frame and heading render; content region `aria-busy`; text "Loading…" after 300 ms, no spinner-only state | None |
| Expired session | 401 from any request | "Your session ended." Keep the current URL | "Sign in" to `/login?next=` with the current path |
| Permission denied | 403 | "You don't have access to this." Never treated as sign-out; the session stays | Back to library (none on the library itself) |
| Account changed | 412 expected-tenant mismatch | "This tab is signed in to a different account than the page expects." | Reload |
| Account closing | Only the tab that started deletion, from a successful `DELETE /api/account` | Signed-out page explaining the account is being deleted. Sign-in during the grace period is refused (redemption requires an active account), so the page says so and offers no undo | None |
| Offline | Fetch throws while `navigator.onLine` is false | Inline banner; keep form input and loaded content | Retry; refetch active queries on `online` |
| Server error | 5xx or unparseable body | "Something went wrong on our side." plus the error text | Retry |

### Library

| State | Signal | Presentation | Actions |
| --- | --- | --- | --- |
| No readings | Empty result, no `q` or `tag` | "No readings yet." | Save a reading |
| No readings, no key | As no readings, with whoami `needs_provider_key: true` | "No readings yet. Connect your OpenAI key, then save your first reading." When whoami `provider_key_provider` is `anthropic`: "No readings yet. Replace your Anthropic key, or switch summaries to OpenAI, then save your first reading." | Connect a key; browse samples |
| No results | Empty result with filters | "No readings match “q”" and/or "tagged T" | Clear search, clear tag |
| Offset past end | Empty result, `offset > 0` | As no results, with page number | First page; clear search, clear tag when filtered |
| Pending or failed row | `status`, `active_attempt`, `last_attempt` | Status badge with text; failed shows the error message | Open reading |
| Reprocess failed on a ready reading | `last_attempt.trigger = reprocess`, `failed` | Ready card with "Reprocess failed" badge | Open reading |
| Long title | Any | Wraps; never truncated in the title; summary clamps at three lines | — |

### Reading detail

| State | Signal | Presentation | Actions |
| --- | --- | --- | --- |
| Not found | 404 | "This reading isn't in your library." | Back to library |
| Pending | `status = pending` or running attempt | Status card at the top, watch running; prior ready content stays visible below when reprocessing | Check status |
| Failed | `status = failed` | Failure category, message, stage; diagnostics collapsed | Retry; Import a copy |
| Ready | `status = ready` | Summary view by default | Reprocess; view Source |
| Sparse archive | `similarity.count = 0` or no connections | Novelty says nothing close existed when processed; no invented comparisons | — |
| Old manifest | No `similarity`, `connections_computed_at`, or verdict | Omit the missing line; never show "unclassified" as a verdict | — |
| Source unavailable | `content_status` not `captured`, or `/content` 404 | Source view says the source wasn't captured; summary, novelty, relationships stay usable | Import a copy |
| Degraded YouTube | `enrichment_degradation` present | Muted notice naming what was missing (watch page or transcript) | — |
| Imported Markdown | `source_type = markdown` | Metadata line says "Imported Markdown" | — |
| Removed target | Relationship id absent from targets | Dashed card, "Reading removed", reason kept, no link | — |
| Non-ready target | Target `status` pending or failed | Card links, with a text status badge | Follow |
| Arrived from a removed target | 404 after following a relationship | Not-found page shows the originating reason from the trail | Back to the previous reading |
| Long or rich source | Any | See [source content](design-spec.md#source-content) | — |

### Capture

| State | Signal | Presentation | Actions |
| --- | --- | --- | --- |
| Invalid input | Client field check (URL; Markdown source URL and text), or 400 | Field-level error, focus the first invalid field | Correct |
| Already saved, ready | 200 with a ready manifest | Navigate to that reading with an "Already in your library" notice at the top | — |
| Already saved, processing | 200 with a pending manifest (or a running attempt) | Navigate to that reading with an "Already saved and still processing" notice; the status watch starts | — |
| Accepted | 202 | Navigate to `/readings/:id`; watch starts | — |
| Already processing | 409 active attempt. A reprocess meets it over its own reading; URL and Markdown capture only when an attempt is running over a failed owner (a pending owner returns 200), and the body names no reading | "This reading is already processing." | Open reading (reprocess only) |
| Request rate or quota | 429 `rate_limited` or `quota_exhausted`, `limit`, `reset_at` | Names the limit (request rate, hourly, monthly) and when it resets | Try again after reset |
| Usage guard unavailable | 429 `usage guard unavailable` | "Limits can't be checked right now." | Try again |
| Saving unavailable | 503; optional `id` | "Saving is unavailable right now." ("Importing …" for a Markdown import). Includes a link when `id` is present | Try again |
| Key required | whoami `needs_provider_key: true` before a save; 409 `provider_key_required` from save, import, reprocess, or promote | "Connect your OpenAI key first. Reading Lite processes each reading with your own provider key." When the provider named is `anthropic`: "Replace your Anthropic key first, or switch summaries to OpenAI. Summaries use Anthropic, which no longer accepts your key." Above /save's form before a save; the refusal notice after one | Connect a key (no Try again) |
| Markdown too large | Client check of the serialized request against the 128 KB queue limit, before sending; the backend's own 503 is indistinguishable from "Saving unavailable" | Field-level error on the Markdown naming the 128 KB limit; the text stays | Shorten |

### Failure categories

Failed manifests carry `error.code` (the backend error class name, or
`stale_pending` / `stale_active_attempt`), `error.stage`, and `error.retryable`.
The frontend maps them to categories in one module, with an unknown fallback.
These names are not a published contract, so Phase 4 pins the mapping with a
test that fails when the backend adds or renames a class.

| Category | Examples | Reader copy | Recovery |
| --- | --- | --- | --- |
| Source unreachable | `fetch_source` stage: `BadStatusError` (4xx), `BlockedHostError`, `FetchTimeoutError`, `TooManyRedirectsError`, `DestinationResolutionError` | The page couldn't be fetched | Retry; Import a copy |
| Source incomplete | `SourceRejectedError`, `OpenAISourceRejectedError`, `GeminiSourceRejectedError`; X and Reddit import errors | The page didn't contain the full article | Import a copy |
| Provider limit | Provider 429, `RateLimitedError` | The AI provider is rate limiting requests; wait a few minutes, then retry | Retry later |
| Provider error | Other provider errors at `summarize` or `embed_*`, including a 401 or 403 to the hosted key, which the reader cannot fix | The AI provider returned an error | Retry |
| Key missing | `provider_key_required` | No OpenAI key is connected; connect your key, then retry | Connect key (provider settings); Retry |
| Key invalid | `provider_key_invalid` (the provider's 401 to the reader's key), `provider_key_undecryptable` | Your OpenAI key needs replacing; replace it, then retry | Replace key (provider settings); Retry |
| Model access | `provider_model_access` (a 403 to the reader's key) | The key can't use the models Reading Lite needs; allow them for its project in OpenAI, or connect another key | Provider settings; Retry |
| Billing | `provider_insufficient_quota` | Your OpenAI account is out of credit; add credit in OpenAI, then retry | Provider settings; Retry |
| Hosting limit | `SpendAdmissionError`, `ProcessingDeferExpiredError`, `ReadingReservationExpiredError`, `hosted_provider_quota` (the deployment key's `insufficient_quota`) | Reading Lite's processing limit was reached; retry once it resets | Retry later |
| Stopped | `stale_pending`, `stale_active_attempt`, `QueueRetriesExhaustedError` | Processing stopped before finishing | Retry |
| Unknown | Anything else | The error message, unchanged | Retry; Details |

Retry on a failed reading is a reprocess; it never repeats automatically.
The provider-account codes ([ADR 0004](../../decisions/0004-tenant-provider-credentials.md),
Queued work and provider errors) decide before the stage does, and their
messages are the backend's own recovery sentences, so the card shows the
category's next step instead. Their provider settings link comes before Retry,
and they offer no Import a copy: a copy is summarized with the same key.

The reader copy above names OpenAI. When `error.provider` is `anthropic`, the
four provider-account categories name Anthropic instead (for example "Your
Anthropic key needs replacing"), and Model access says the key can't use
Claude Sonnet 5.5. A failure with no `provider` (older manifests) keeps the
OpenAI copy. The codes are the same for both providers
([ADR 0004](../../decisions/0004-tenant-provider-credentials.md), amended
2026-10-03).

### Provider settings

Placement: `/account/provider`. Contract:
[ADR 0004](../../decisions/0004-tenant-provider-credentials.md) ("Settings
API" and "Anthropic tenant keys"). The OpenAI key card, effort, and daily cap
are unchanged. The Anthropic card and the provider selector are added beside
them; each key connects, replaces, and removes on its own. No
key write needs a recent sign-in; a stored key sends security mail.

Gemini (amended 2026-12-11) is a third card and a third choice that behave
exactly as the Anthropic rows below with the names swapped: `gemini_credential`,
`DELETE /api/auth/provider/gemini`, `gemini_key_required`, and "Key rejected by
Gemini". Wherever this page names Anthropic for `anthropic`, it names Gemini for
`gemini`. Its model is Gemini 4 Hydrogen at a fixed medium thinking level, so
choosing it replaces the effort control with a note that effort does not apply.
A bad Gemini key is rejected by a 400 with `API_KEY_INVALID`, not a 401, and is
still `invalid_key` on connect.

| State | Signal | Presentation | Actions |
| --- | --- | --- | --- |
| No Anthropic key | `anthropic_credential: null` | Optional: "Summarize with Claude Sonnet 5.5 using your own Anthropic key. Embeddings still use your OpenAI key." | Connect Anthropic key |
| Anthropic key connected | `anthropic_credential.status = active` | Last four and validated time | Replace; Remove |
| Anthropic key invalid | `anthropic_credential.status = invalid` | "Anthropic no longer accepts the key ending in …. Replace it to keep summarizing with Anthropic." When Anthropic is selected: "Replace it to keep summarizing. Saving is paused until the key is replaced." The desk's Needs you and provider tile say "Key rejected by Anthropic" while Anthropic is selected | Replace; Remove |
| Anthropic key rejected on connect | `POST` 400 `invalid_key` or `model_access` | Field error: the key was refused, or it can't use Claude Sonnet 5.5. Nothing was stored | Correct and retry |
| Anthropic unavailable on connect | `POST` 503 `provider_unavailable` | "We couldn't reach Anthropic to check your key, so it wasn't saved. Try again in a moment." | Try again |
| Removing with Anthropic selected | `DELETE /api/auth/provider/anthropic` 200 | Confirm first ("Remove your Anthropic key?"): "New summaries go back to OpenAI, using your OpenAI key." After it, the selector shows OpenAI | — |
| Removing with OpenAI selected | `DELETE /api/auth/provider/anthropic` 200 | Confirm first: "Summaries already use OpenAI, so nothing else changes." | — |
| Provider selector | `summarization_provider` | "Summaries use" radio group under Summaries: OpenAI `gpt-5.6-terra` (default) or Anthropic Claude Sonnet 5.5, saved as it is chosen. The section says the choice writes summaries and decides connections and disagreements, and effort names the selected provider | Select |
| Anthropic not selectable | No `active` Anthropic key | The Anthropic option is disabled with "Connect an Anthropic key first" ("Replace your Anthropic key first" when it is invalid); a 400 `anthropic_key_required` from preferences says "Your choice wasn't saved. Connect an Anthropic key first.", keeps OpenAI, and reads the keys again | Connect Anthropic key |
| Anthropic selected, key refused | `summarization_provider: anthropic` with `anthropic_credential.status = invalid` | The Anthropic option stays checked and enabled: "Saving is paused until you replace your Anthropic key or choose OpenAI." Choosing OpenAI saves and disables Anthropic until its key is active again | Replace Anthropic key; choose OpenAI |
| No OpenAI key | `credential: null` | The OpenAI card's existing state. The Anthropic card stays usable, but saving still needs the OpenAI key, which pays for embeddings | Connect OpenAI key |

Capture and the library use the same whoami `needs_provider_key` signal for
either provider, and name the provider from whoami `provider_key_provider`
before a save, or from the 409 `provider_key_required` body's `provider` after
one. When it is `anthropic`, the key-required copy names Anthropic and links to
this page. Without the field (an older backend), the copy names OpenAI.

### Archive export

Placement: account page, after API tokens and before account deletion.
Contract: [ADR 0004](../../decisions/0004-tenant-provider-credentials.md)
("Archive export"); the zip is [the archive format](../../archive-export.md).

| State | Signal | Presentation | Actions |
| --- | --- | --- | --- |
| None yet | `export: null` | "You haven't exported your library yet." | Request export |
| Queued | `status = queued` | Requested time; the page updates as it goes | None while it runs |
| Building | `status = building` | "Building your archive." The API gives no progress counts, so none are shown | None while it runs |
| Ready | `status = ready` | Ready, with the download's expiry (seven days) | Download archive; Request a new export once `next_allowed_at` passes |
| Failed | `status = failed` | Failed; `zip_limit` says the library is too large for one archive | Request export (a failure frees the day's slot) |
| Expired | `status = expired` | When it expired | Request export |
| Cancelled | `status = cancelled` | Cancelled (account deletion cancels an unfinished export) | Request export |
| One active | `POST` 409 | "Only one can run at a time," while the other export runs | Wait |
| Daily limit | `POST` 429 `{limit: "daily_export", reset_at}` | The limit and the time the next request is allowed | Wait |
| Queue unavailable | `POST` 503 | Exports can't be started right now | Retry |

- State the limits with the section: one export in progress and one request
  a day. It is a hosting limit and works without a provider key.
- Read the status every 10 seconds only while queued or building
  (`refetchInterval`), and read it again after a request. This is a deliberate
  exception to the rule that readings poll only on the bounded
  [status refresh contract](#status-refresh-contract). The status line is a
  live region.
- Download through a plain same-origin `<a href="/api/exports/:id/download">`,
  never a blob fetch: the archive can be large. The backend's
  `Content-Disposition: attachment` makes it a download.
- Refusals (403, 412) are the page's shared states; a failed read or request
  stays in the section, as for tokens.

### Account deletion

Placement: last section of the account page.

- Explain the seven-day grace before data is wiped, and that sessions and tokens
  are revoked immediately. Point at the archive export above it, and say that
  deletion cancels an export that hasn't finished.
- Require typing `delete` (the API's `{ "confirm": "delete" }`) in a modal dialog.
- A recent sign-in (10 minutes) is required. On that 403, show the existing
  step-up message and link (`/login?step_up=1&next=/account/security`).
- On success, clear identity caches and show a signed-out confirmation page.
- Only this tab shows the deletion page. Other open tabs cannot tell deletion
  from an ordinary sign-out: the backend answers them with the same 401 (revoked
  session) or 403 (inactive account) as any other case. They show the ordinary
  expired-session or permission state; a cross-tab deletion signal would need a
  separate backend decision.

## Status refresh contract

Approved September 10, 2026. Implemented with TanStack Query `refetchInterval`
on the reading query and the library page's query. It reports backend state only and never invents progress.

**Admission.** Watch a reading while `status = pending` or
`active_attempt.status = running`. A watch belongs to one attempt id; a new
attempt (reprocess, retry, import) starts a new watch.

**Schedule.** Elapsed time is measured from when the page started watching that
attempt:

| Elapsed | Interval |
| --- | --- |
| 0–30 s | 3 s |
| 30 s–2 min | 5 s |
| 2–16 min | 15 s |

**Cap.** Stop automatic checks at 16 minutes. `PENDING_TTL_SECONDS` is 900 in
every `wrangler.toml` environment, and the backend reports older pending
attempts as failed at read time, so for ordinary attempts the cap covers the
whole attempt lifetime plus a minute.

The exception is offline batch work: `isBatchOwnedPending` in
`src/modules/staleness.ts` exempts `batch_*` import and reprocess attempts at the
`summarize` stage, which can stay pending well past the TTL. The frontend does
not assume these become terminal at the cap. They reach the "Still processing"
state and rely on the manual check, like any watch that hits the cap.

**Stop conditions.**

- Terminal: `ready`, or `failed` with no running attempt. Announce the outcome in
  a polite live region and invalidate the library queries. Do not move focus.
- 401: expired-session state. 403: permission state. 404: not-found state.
  412: account-changed state.
- Unmount or navigation away.

**Hidden tab.** Pause while `document.visibilityState = hidden`. On becoming
visible, check immediately, then resume the schedule. Hidden time counts toward
the cap.

**Network failure.** On a thrown fetch or 5xx, double the interval, up to 30 s.
After three consecutive failures, stop and show "Couldn't check status". A
success resets the count.

**Manual fallback.** "Check status" is always available while a reading is
active. It performs one request. After the cap or a network stop, the card
reads "Still processing" or "Couldn't check status" with the same button.
Manual checks do not restart automatic refresh; a new attempt or a reload does.

**Stage label.** While running, show a coarse label from `active_attempt.stage`
when present: Fetching (`queued` through `write_extracted`), Analyzing
(`embed_source` through `embed_summary`), Publishing (`upsert_vector` through
`send_email`). Otherwise "Processing". No percentages.

**Library.** Refresh the visible page every 15 s only while it contains an
active row, with the same cap, hidden-tab, failure, and stop rules. A row
reaching a terminal state updates its badge in place, with no announcement or
focus movement. After the failure stop the page shows a quiet "Couldn't check
status." note with no button: the manual fallback belongs to the reading page,
and a manual check would not restart automatic refresh anyway. Another page or
filter, or a reload, starts a new watch.

### Acceptance checks

Automated with fake timers and a stubbed `fetch`:

1. A pending reading is requested at 3, 6, … s, then every 5 s after 30 s, then
   every 15 s after 2 min.
2. No request is made after 16 minutes; the manual button remains and works once.
3. A `ready` response stops requests and announces completion once.
4. A `failed` response stops requests and renders the failure category.
5. 401, 403, 404, and 412 each stop requests and render their state.
6. While hidden, no requests occur. Becoming visible triggers one immediate request.
7. Three consecutive network failures stop requests; one success before the third resets the count.
8. Unmounting cancels the pending timer and in-flight request.
9. A reprocess started from the page starts a new watch for the new attempt id.
10. The library refreshes only while its visible page has an active row.
11. A ready reading, and a reading whose attempt has finished, make no refresh requests.
12. A batch-owned pending reading still pending at 16 minutes shows "Still
    processing" with the manual check, and no further automatic requests.
