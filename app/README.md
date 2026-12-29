# app — TanStack Start frontend

The Reading Lite frontend, on its own Cloudflare Worker. It replaced the legacy
`web/` SPA, retired in reading-lite-gh335.3. Topology, approved dependencies,
caching, and rollout are in [ADR 0003](../docs/decisions/0003-frontend-worker-topology.md); the design is the
[Connected specification](../docs/design/connected/design-spec.md). Node 22.12+
is required; `npm run ops` does not build this package.

## Commands

```sh
npm ci
npm run dev          # :5174; /api proxies to the backend's `npm run dev` on :8787
npm run typecheck
npm test             # the frontend guard tests (test/guards.test.tsx)
npm run build        # dist/client (assets) and dist/server (Worker + wrangler.json)
npm run test:smoke   # runs the built Worker in workerd; build first
npm run test:browser # browser evidence: themes, viewports, axe, keyboard; build first
npm run test:browser:ci # the essential subset CI runs
```

Build a deployable environment with `CLOUDFLARE_ENV=staging` or
`CLOUDFLARE_ENV=production`. Production deploys to `readinglite.ai` and
`readinglite.app` after every production backend release (apex cutover,
reading-lite-gh340.4); staging deploys to `staging.readinglite.ai` and
`staging.readinglite.app` by manual dispatch. See
[New-frontend hosts](../docs/operations.md#new-frontend-hosts).

To sign in locally, request a code at `http://127.0.0.1:5174/login` and type
the `code` from `/api/dev/mailbox?email=…` on the backend. An email-change
mail's `verify_url` there is built from `WEB_BASE_URL`, which `wrangler.toml`
points at this dev server (`http://127.0.0.1:5174`).

## Rules this package enforces

- **Approve page.** `/connect` (`src/routes/_authed/connect.tsx`) is where the
  backend's `/authorize` sends a person connecting ChatGPT or Claude (ADR 0007).
  It reads the signed request from `GET /api/oauth/request`, shows the app and
  the destination host, and posts the choice to `POST /api/oauth/consent`; it
  decides nothing itself. Its return path is allowlisted with its `request`
  parameter, so signing in by email link returns to it.
- **Backend paths.** `/api`, `/api/*`, `/health`, `/mcp*`, the OAuth
  discovery paths (`/.well-known/oauth-authorization-server`,
  `/.well-known/oauth-protected-resource`, `/.well-known/openid-configuration`,
  and each path's `/mcp` child), and the MCP auth fallback paths
  (`/register`, `/authorize`, `/token`, `/sse`, `/.well-known/mcp.json`,
  and `/.well-known/oauth-authorization-server.json`)
  return 404 from `src/start.ts` before rendering. The backend's more specific
  routes own them; the frontend never proxies.
- **Caching and policy.** Authenticated HTML is `Cache-Control: private,
  no-store` and every rendered page carries
  `Content-Security-Policy: img-src 'self' https: data:; frame-ancestors 'none'`
  (`src/server/request-policy.ts`): the page's own images, the remote `https:`
  images a reader loads in the Source view, and the `data:` grain in
  `tokens.css`, nothing broader. Public pages (`src/public-paths.ts`: the
  legal pages `/terms`, `/privacy`, and `/dmca`, and the sample library under
  `/samples`) skip identity during the server render and are left off
  `private, no-store`, so they may be prerendered or cached (ADR 0003). Only
  `/assets/*` (content-hashed) is publicly cacheable by design, via
  `public/_headers`.
- **Service bindings.** Each environment's `BACKEND` binding in
  `wrangler.jsonc` names the backend Worker of the same environment and its
  `FrontendReads` entrypoint. Environments do not inherit bindings. Both
  deploy workflows run `node scripts/check-build.ts <env>` on the built
  `dist/server/wrangler.json`, which is what `wrangler deploy` uploads: it must
  target that environment, match `wrangler.jsonc` on name, routes, services,
  and `workers_dev`/`preview_urls`, and bind only that environment's backend
  (`config/backend-bindings.ts`).
- **Identity.** Server renders read `whoami` through `BACKEND`
  (`src/identity-query.ts`), forwarding only the incoming `Cookie` header and
  host; the browser calls same-origin `/api/whoami`. Both map the response in
  `src/identity.ts`: 401 is signed out, any other failure (403 included) shows
  neither the account menu nor the sign-in link. `getRouter()` creates the
  QueryClient, so each request has its own, and dehydrates it into that
  response only. Browser writes use `src/api/client.ts`, which takes the CSRF
  token from the caller's QueryClient, never from module state. Local
  `npm run dev` reaches the backend's `npm run dev` for both paths; the smoke
  tests bind a stub entrypoint (`smoke/backend-stub.js`).
- **Sign-in.** `/login` requests a sign-in code (Turnstile when login-options
  returns a site key; `?step_up=1` locks the signed-in email). After sending,
  the same form takes the mail's eight-digit code and signs in this window;
  the code is the only way to sign in. `/auth/verify` is the email-change
  link's page and redeems its fragment credential only on Continue; opened
  without `purpose=email_change`, as an old sign-in link would be, it strips
  the fragment and points to `/login`. Return paths go through
  `src/auth/return-path.ts`: an
  allowlist of `/`, `/library` (`q`, `tag`, `offset`), `/readings/:id`
  (`view`), `/save`, `/inbox`, `/inbox/:id`, `/threads`, `/threads/:id`,
  `/catalog` (`kind`, `q`, `offset`, and one facet), `/digest`,
  `/account/security`, and `/account/provider`, with other parameters
  dropped; a `/` with library parameters is rewritten to `/library`. The code
  is typed in the window that holds `?next=`, so nothing is stored. Pages
  under `src/routes/_authed` redirect a
  signed-out reader to `/login?next=<URL>`; signed out, the landing renders in
  place.
- **Session state.** `src/auth/session.ts` builds the request's QueryClient.
  A 401 from any query or mutation shows "Your session ended" at that URL,
  with sign-in back to it; a 403 is never a sign-out, and an identity that
  cannot be determined shows its own retryable state rather than the sign-in
  form. Sign-in and sign-out drop every account-scoped query. A failed logout
  revokes nothing, so `signOut` re-reads identity and keeps the reader signed
  in when the session survived; when that read answers as a different reader,
  the previous account's queries are dropped and the menu reports an account
  change with a reload, not a failed sign-out (acceptance matrix, Account
  changed).
  Single-use sign-in material stays in component state, never in module state,
  because these modules are loaded during server renders too. Search
  parameters stay plain strings (`src/search.ts`).
- **Account.** `/account/security` lists browser sessions from
  `GET /api/auth/sessions` in the browser (ADR 0003: account pages are not
  server-rendered). Revoke one is `DELETE /api/auth/sessions/:id`; revoke-all
  is `POST /api/auth/sessions/revoke-all` after a confirm dialog. Revoking this
  device or every session drops the account without calling logout — the
  backend already expired the cookie — and the signed-in guard sends the reader
  to sign in. 403 and 412 are the shared state pages (403 offers Back to
  library), a 401 is the shell's expired-session page, offline is a notice over
  whatever was loaded, and a 5xx is the retryable server error. The list and
  writes are pinned with `x-expected-tenant` like the library's reads. The
  backend enforces that pin on `/api/auth/sessions…` (`requireExpectedTenant`),
  so a mid-page cookie switch 412s the list instead of showing the other
  account's sessions. Notifications read `GET /api/auth/settings` (zod-parsed,
  `src/settings.ts`) and save with `POST /api/auth/settings`, pinned the same
  way. A 403 or 412 from any read or write on the page is the whole page's
  state. A failed settings read stays in the Notifications section (offline
  notice or server error). A failed save is a notice above the controls, which
  keep the reader's unsaved choice; Retry sends the save again and Discard puts
  back the stored settings. The digest schedule (`src/digest.ts`) follows the
  SPA: turning it on from off opens a draft that saves only on Save digest
  (Cancel, Off, or Discard after a failed save of it closes it); while it is
  on, each change saves at once; every digest save sends the full body,
  `notify_immediate` included, so turning it off keeps the hour, weekday, and
  time zone. Email change posts `/api/auth/email-change` (pinned; the backend
  checks the pin before recent-auth) and shows the SPA's generic "check your
  inbox". Its 401 or 403 is the recent-auth gate, so the section offers a
  fresh sign-in code (`/login?step_up=1&next=/account/security`) instead of
  the permission page; a 403 whose whoami re-read finds another account is
  the account-changed page. Offline and 5xx keep the typed address and retry
  it. The emailed link (`/auth/verify?purpose=email_change`, no `next`)
  returns to `/account/security` once confirmed.
- **Account deletion.** The last section of `/account/security` explains the
  seven-day grace and the immediate session/token revocation, then sends
  `DELETE /api/account` with `{ "confirm": "delete" }` once the reader types
  `delete` in the modal (`ConfirmDialog`'s `confirmPhrase`). The request is
  pinned with `x-expected-tenant`, which the backend checks before recent
  authentication. A step-up 403 links to a fresh sign-in code
  (`/login?step_up=1&next=/account/security`); 403 and 412 are the shared
  state pages; offline and 5xx stay in the section, where Retry reopens the
  dialog instead of resending. Success calls `closeAccount`
  (`src/auth/session.ts`): the account's queries and identity are dropped
  without a logout call and only this tab shows "Your account is being
  deleted." at the same URL. A reload is an ordinary signed-out tab, and
  sign-in is refused while the account is deleting.
- **Account section nav.** A `<nav>` lists the six sections in page order: a
  sticky rail beside them at container widths above 850 px, a row of pill
  links under the heading where the columns stack. A link scrolls to and
  focuses its section's heading through `src/components/jump-to.ts`, the
  reading page's phone jump, so the URL keeps no hash and Back leaves the
  page. Every section stays on the page; the nav only shortens the scroll.
- **Provider.** `/account/provider` (reading-lite-gh341.8, ADR 0004), linked
  from the account menu, reads `GET /api/auth/provider` and
  `GET /api/auth/provider/usage` in the browser (`src/provider.ts`,
  `src/api/provider.ts`). Three key cards, OpenAI then the optional Anthropic
  (gh341.15) and Gemini, are one component (`src/components/ProviderKey.tsx`) over the
  provider registry (`PROVIDERS`): each key is missing, connected (last four
  and when it was checked), or invalid, and a removal on this visit shows what
  stays. Connect and replace `POST` the key and remove sends `DELETE` to that
  provider's own route (`/api/auth/provider`, `.../anthropic` or `.../gemini`),
  each with CSRF and the tenant pin and no recent sign-in; the provider's
  refusal is the field's error. A key lives only in the field and the request
  body, never browser storage. Under Summaries, "Summaries use" (OpenAI, Anthropic or Gemini, the last two offered only
  while their key is active) and effort (not used by Gemini, which runs at a fixed
  medium) save as they change, and the
  daily limit may only be lowered, through `POST /api/auth/provider/preferences`;
  a refused Anthropic or Gemini choice (`anthropic_key_required`,
  `gemini_key_required`) keeps OpenAI and reads
  the keys again. Anthropic or Gemini stays chosen when its key is later refused, and the
  option says saving is paused until the key is replaced or OpenAI is chosen.
  Removing the chosen Anthropic or Gemini key puts summaries back on OpenAI; removing an unchosen one changes nothing.
  Today's charges sit beside the limit and can be unavailable on their own.
- **Desk.** (reading-lite-kl7y.7) Signed in, `/desk` reads `GET /api/desk?since=`
  during the server render through `BACKEND.desk` (`src/desk-query.ts`), and
  renders its groups in order, each omitted when empty: Needs you (a rejected
  key from the provider read, then failed readings and failed reprocesses with
  the failure's headline, `needsYouLine`), Inbox (the five newest staged
  items, read in the browser, then Show all when more are staged; a blocked
  inbox read stays in that section), Processing (stage and saved time,
  refreshed on the library's bounded schedule while any row is pending),
  Ready since the visit's start, and the Next digest and provider tiles, each read in the browser and each
  failing on its own. "Nothing needs you." with Save a
  reading (Connect a key for a reader with none) and Library shows only when
  the reading groups are empty and the inbox is empty. A keyless reader whose
  library is empty sees the three steps instead. While that read is
  still pending and the reading groups are empty, the desk withholds that
  sentence. "Ready since" comes from the
  `rl_visit` cookie (`src/desk.ts`, `visitAt`): a first-party
  `previous.latest` pair with no identity, like the theme, read on the
  server, a new visit after two hours away, seven days on a first visit and
  never more than fourteen, written by the browser after hydration. The
  loader's visit is dehydrated with the page, so the server render and
  hydration name the same date and the same "saved … ago". Signed out, `/`
  is the landing. The library's old address,
  `/?q=&tag=&offset=`, redirects to `/library` with the same parameters.
- **Library.** Signed in, `/library` reads the page `?offset=` names from `GET /api/readings`
  during the server render through `BACKEND.list` (`src/library-query.ts`), so
  it is dehydrated and hydration makes no list request; a client-side visit
  calls same-origin `/api/readings`. Both paths map the response in
  `src/library.ts` as reading detail does (403 and 412 are values, 401 and
  anything else throw) and pin the read with `x-expected-tenant`. Only `q`,
  `tag`, and `offset` cross the binding; the 20-row page size is the backend's.
  It is under `src/routes/_authed`, so signed out it redirects to sign-in. A
  Cards / Rows switch beside the heading picks a denser layout of the same
  cards, kept in localStorage (`src/library-layout.ts`); the server renders
  Cards.
  `src/library-search.ts` snaps `offset` as the legacy SPA does (parseInt,
  down to a 20-row page, the first page written without it) but keeps the
  URL's own string, so no spelling redirects. Previous and Next are links to
  the neighbouring page and are not preloaded, so a pointer remaining on Next
  after a step does not fetch the following page; an offset past the end
  offers the first page. The browser-evidence stub adds 24 generated rows
  past the fixture pack's 19 for pages two and three (`e2e/library-page.js`);
  the pack is unchanged.
  Each card is a title link (the URL when there is no title) stretched over
  the card, the summary lead clamped at three lines, the hostname, and on a
  ready card its novelty verdict and relationship counts; a
  reading that is not simply ready carries a text badge above the title
  (`src/library-card.ts`, #415): "Processing" for pending rows and running
  attempts, "Failed" with the failure category's headline, and "Reprocess
  failed" on a ready row whose last attempt was a failed reprocess. A row's
  tags are links under the hostname, raised above the stretched title link,
  each to the library filtered by that tag.
- **Cards.** `/cards?card=N` shows one reading at a time, newest first, in the
  Library's order and pages (`src/components/CardsPage.tsx`). The track is a
  native CSS scroll-snap list with a slot for every reading (the count is
  `total` from `GET /api/readings`); only the current slot and its two
  neighbours render a card, and the other slots are inert. A swipe, a trackpad
  scroll, the arrow keys and the Previous and Next buttons move one card. The
  position is read on `scrollend` (a debounced `scroll` covers Safari before
  26.2) and written to `?card=` with `replace`, and to the identity-free
  `rl_card` cookie (`N.readingId`, `src/cards.ts`). A bare `/cards` opens at
  the cookie's card, looking through up to five list pages for a reading that
  moved and then taking the nearest card (`locateCard`); sign-out clears the
  cookie. A card is the Library's row plus the reading's summary; its title
  links to the reading page, whose back link reads "Back to cards", and a card
  has no buttons. States and the processing refresh are the Library's.
  Up to 650 px the heading is a button ("Header and navigation") that shows or
  hides the shell header and its six icons, and Cards opens with them hidden.
  Only an open header is remembered: the identity-free `rl_cards_nav=open`
  cookie (one year), read on the server so a reload does not flash the header;
  collapsing deletes it. The earlier `rl_cards_header` cookie is not read.
  Opening the header and leaving through one of its links collapses it again;
  moving to another card first leaves it open. The site name in a card's meta
  line links to the reading's original page (`ExternalLink`: new tab, no
  referrer, http and https only, a 44 px tap area that stops above the title);
  the reading page's metadata line has the same link. Above 650 px the header is the side column and there is no
  button. Signed in, `/` redirects once to `/cards` (with the saved card), or
  to `/desk` for a reader with no key and no readings; the Desk lives at
  `/desk`, and sign-in and the logo lead to Cards.
- **Library filters.** `q` and `tag` (#417) are passed to the backend as the
  URL spells them (it trims and lowercases); an empty one is left out of the
  URL. The filter bar's form navigates to the trimmed draft, and each active
  filter is a chip whose link removes it; every filter change drops `offset`
    (`searchForFilters`), keeping any other parameter in place. The library
  stays mounted through a filter change, but the control used is gone once
  it lands (a chip, an empty page's link, a tag with the rows), so it records
  where focus goes: the field after a search or a clear, the chip after a
  tag. The request names the filters it navigates to and is dropped unless
  those are the filters that arrive. Tag links and chips are not preloaded;
  the tag a page is filtered by is text on its cards. An empty
  page names the filters (`libraryEmptyOf`, `libraryEmptyCopy`): "No readings
  yet." with Save a reading, "No readings match “q”" and/or "tagged T" with
  Clear search and Clear tag, and a page past the end with its number and
  First page. The browser-evidence stub answers the `reader-empty` session
  with no rows for the empty state.
- **Library states.** `src/library-state.ts` picks the acceptance matrix's
  common state from the list query (#416), and the page renders the same
  state components as reading detail (`src/components/ReadingStates.tsx`):
  403 and 412 replace the library with their own heading: 412 offers Reload,
  and 403 offers nothing, since the matrix's "Back to library" has nowhere to
  go from the library itself and a 403 never ends the session. A 401 is the
  shell's expired-session page at the library's URL, and any other failure is
  the retryable server error. A page that replaces the one on screen takes
  the focus it held (a state page for the library's, the library for a state
  page's Retry), so it is announced; `PageStateFocus` in
  `src/components/PageHeading.tsx` is that mechanism, shared with the save
  page, and the marker it renders must stay the page's immediate sibling for
  its cleanup to see the focused element. Offline is a notice with Retry above
  whatever was loaded: React Query pauses a fetch started without a network
  (`fetchStatus: "paused"`) and continues it on `online`, and a fetch that
  threw while offline (`NetworkError.offline`, recorded by `apiFetch` when it
  threw) reads the same way until the reconnect refetch answers. Loading keeps the "Library" heading
  with `aria-busy` on the content region and "Loading…" after 300 ms. The
  route's loader waits for the page on the server and only starts it in the
  browser (`loadLibraryPage`), so a page change mounts the busy page at once
  and a read that fails or cannot run shows its state there. A list that
  fails during the server render is not dehydrated, so the HTML is the busy
  library and the browser's own request shows the outcome, as for a reading.
- **Library refresh.** A page with a row being processed (`isProcessing`) is
  asked for again every 15 s (#409) on the same bounded watch as a reading
  (`src/status-refresh.ts`, `src/components/use-status-watch.ts`): paused while
  the tab is hidden, stopping at 16 minutes, after three failed checks, or once
  no row on the page is active. The watch belongs to the page's query, so
  another page or filter, or a reload, starts a new one, and a page with no
  active row makes no timed requests. A finished row's badge changes in place,
  with nothing announced and focus left where it was. A failed check keeps the
  rows; after three, a quiet "Couldn't check status." note (not a live region,
  no button) stays until another read of the page answers. A read that fails
  offline is the offline state at once, and one with no check to blame (no
  active row, or past the cap) is still the server-error state.
- **Reading detail.** `/readings/:id` reads the reading during the server
  render through `BACKEND` (`src/reading-query.ts`, the same isomorphic shape as
  identity), so it is dehydrated into the page and the browser does not ask
  again — except while the reading is being processed. Then the page checks
  its status on the bounded schedule of the [status refresh
  contract](../docs/design/connected/acceptance-matrix.md#status-refresh-contract)
  (`src/status-refresh.ts`, `src/components/use-status-watch.ts`): 3 s, then
  5 s, then 15 s, paused while the tab is hidden, stopping at 16 minutes or
  after three failed checks, with "Check status" for one more at any time. A
  failed check keeps the reading on screen and the card says so. When the
  attempt finishes, a polite live region says how, and the library's queries
  are invalidated. `src/reading.ts` maps the response for both paths: the statuses with a
  page of their own — 404, 403, and the 412 expected-tenant mismatch — are
  values, so they travel in the dehydrated cache, while 401 and anything
  unexpected throw, the first into the expired-session page and the second into
  a retryable server-error state. The read is pinned with `x-expected-tenant` to
  the account the page was rendered for, so another tab signing this browser in
  as someone else is caught rather than silently rendering their reading.
  `src/reading-failure.ts` maps a failed manifest's `error.code` and stage to
  the acceptance matrix's categories. A 200 body is parsed through the zod
  projection in `src/reading.ts`: only `id`, `url`, and `status` are required,
  every other field the app reads is optional and null-tolerant, unknown fields
  pass through, and a malformed field the app does read is the retryable
  "unexpected body" error rather than a crash in a component.
- **Source view.** `?view=source` selects the Source tab (`src/reading-view.ts`:
  any other value is Summary); the tabs (`src/components/ViewTabs.tsx`) follow
  the ARIA pattern and switch by replacing the history entry with the
  location's state kept, so Back leaves the reading and a reload keeps the view.
  Only ready readings have tabs. The extracted Markdown is fetched in the
  browser from same-origin `/api/readings/:id/content` once the view is
  selected (`src/source-query.ts`, `src/api/source.ts`), never in a loader or
  through `BACKEND`, so it is not part of the server render; a manifest whose
  `content_status` is not `captured` shows the unavailable state without a
  request, and a 404 shows it after one; a 403 and the 412 mismatch show their
  own states in the view, with no Retry. `src/components/ReadingSource.tsx`
  renders through `remark-gfm` and `rehype-sanitize` with no raw HTML, source
  headings demoted one level under the title, links opening in a new tab with
  `rel="noopener noreferrer nofollow"` and site-relative hrefs resolved against
  the reading's URL (`src/components/ExternalLink.tsx`, shared with the
  summary), and every image as its alt text and host with a "Load image"
  button offered for `https:` URLs only; a loaded image carries
  `referrerpolicy="no-referrer"` and stays loaded across a tab switch. Loading
  and failure (with Retry) stay inside the view; the novelty panel sits below
  either view at the same readable width.
- **Details.** One native `<details>` at the foot of the reading column
  (`src/components/ReadingDetails.tsx`), collapsed in the server render and
  operable from the keyboard without script. Keywords, people, organizations,
  and the similarity numbers behind the novelty verdict come from the manifest
  and are in the page from the start; a missing value is omitted, never shown
  as a dash. Diagnostics and the attempts they carry are fetched in the browser
  from same-origin `/api/readings/:id/diagnostics` only once the section is
  opened (`src/diagnostics-query.ts`, `src/api/diagnostics.ts`), pinned like
  the reading, through the loose projection in `src/reading-diagnostics.ts`;
  loading, failure with Retry, and the 403/412 states stay inside the section.
  "Open as file" fetches the extracted Markdown or the raw capture on click
  (`src/api/files.ts`) and opens it in a new tab as a blob URL, as the SPA
  does — but always as `text/plain` (`src/reading-files.ts`): a blob page runs
  in this app's origin, so a raw HTML capture opened with its stored type
  would execute the captured page's scripts against `/api/*` with the session
  cookie. The extracted file follows the Source view's `content_status` rule;
  the raw file is always offered and a 404 says so in place.
- **Connections and tensions.** Cards come from the manifest's `connections`
  and `tensions` plus the read-time `relationship_targets` map
  (`src/reading-relationships.ts`): an id absent from the map is the removed
  card, a pending or failed target links with a text badge. Following a card
  records a trail in router history state (`src/reading-trail.ts`): at most ten
  hops of previous id, title, and reason, stamped with the document load that
  wrote them. Only a trail from the current load renders, so a reload or a
  shared link keeps the reading and drops the trail, and the server never
  renders one. "Back to {title}" is history back when there is history, else a
  link carrying the trail popped by one hop. On phones the "Connections &
  tensions" jump and "Back to the reading" move focus without touching the URL,
  scrolling smoothly only under `prefers-reduced-motion: no-preference`.
- **Save.** `/save` is under `src/routes/_authed` (#431), so signed out it
  redirects to `/login?next=%2Fsave` rather than rendering. The page
  (`src/components/SavePage.tsx`) is the ARIA tabs component with one tab, URL,
  selected in local state rather than the URL, so Markdown can join it later
  without a deep link to maintain. `src/save.ts` holds both pure halves:
  `saveUrlProblem` mirrors the backend's `webUrl()` in `src/schemas/api.ts`
  (parseable, http(s) only) so an obvious typo costs no round trip, and
  `submitFromResponse` maps what `POST /api/readings` answered — 202 to the
  accepted reading (only `id` is read; the reading's own page reads its
  status), 400 to a field error in the backend's own words, a 200 manifest or a
  409 that names an id to the reading that already owns the URL, and 403 and
  412 to the shared states as values, so a 412 keeps its `acting_tenant` as the
  reads do. What a 200 says about that reading decides the notice it opens with
  (#432): ready is "Already in your library", being processed — `isProcessing`
  in `src/reading.ts`, shared with the status card and the library badge — is
  "Already saved and still processing", and a 409 names an id and no state, so
  it says nothing. A rejection from either side renders in the same place: a
  paragraph under the field, linked by `aria-describedby` with `aria-invalid`
  on the input, and focus moved back to it. Anything left throws an `ApiError`,
  so a 401 is the shell's expired-session page and the rest is the retryable
  server error. The form's submit and the offline notice's Retry are the same
  call, so a retry cannot slip past the field's rule, and Save is
  `aria-disabled` rather than `disabled` while a save runs: a disabled button
  is blurred, and the reader would lose the place the next state page is meant
  to take. A save that lands sets a polite `role="status"` message — "Saved."
  only when something was saved, "Opening the reading…" for one already in the
  library — invalidates every `["library", …]` query, and navigates to
  `/readings/:id`; the form moves no focus itself, so the route change's
  heading focus stands. Those steps run in `mutate`'s own callbacks, not the
  mutation's: query-core keeps a paused mutation after the page is gone and
  resumes it later, and a mutation-level callback would then navigate a reader
  who has moved on. The save drops that reading from the cache too, which never
  goes stale on its own, so the page cannot render a copy read before the save
  under a notice taken from the manifest the backend just answered with. That notice
  travels in router history state (`src/save-notice.ts`), never in the URL, and
  renders at the top of the reading column above the status card, in a
  `role="status"` paragraph that is always there so what lands in it is
  announced. It belongs to the history entry like the return trail, and is
  stamped with the document load the same way: Back to that entry shows it
  again, while a reload or a plain link to the reading shows none, and the
  server never renders one. Offline has the library's two shapes and they differ here:
  a save held paused is sent when the connection returns, so its notice says
  so and offers no Retry (a second submit would claim the URL twice), while a
  save that failed with the network already gone offers the Retry. A refusal
  that will pass keeps the form too (#433): `submitFromResponse` reads a 429
  that names a `limit` as `limited` (that window and the `reset_at` it can
  format) or, for the usage guard's own body, `guard-unavailable`, and any 503
  as `unavailable` with the `id` it may name. `limit` is a string, not an
  enum, for the reason `reading.ts` keeps the backend's enums open: a window
  added later gets the generic "You've reached a limit." rather than costing
  the reader the URL they typed. Each renders as an inline `InlineNotice`
  above the tabs — "You've reached the request rate limit."
  ("hourly"/"monthly" reading limit for the quotas), plus " It resets at …"
  when the reset parses; "Limits can't be checked right now."; "Saving is
  unavailable right now." with an "Open the reading" link only when the 503
  named one, and never the operator-facing error string. A 503 that names a
  reading is a failed owner the backend rewrote in place, so that reading's
  query is dropped and the library invalidated before the link is offered, as
  a 202 does. Every one offers "Try
  again", live immediately rather than counting down to a reset, which is the
  same `trySubmit` the form and the offline Retry use. The sentence is also
  set as the page's polite announcement, and the notice renders with
  `live={false}`, because the `form-status` region was already on the page and
  a region inserted with its text inside it is not announced. Pressing "Try
  again" moves focus back to the field first, since the button it belongs to
  goes with the notice, and a save the field itself refuses clears the notice
  too, so a field error is never shown beside a retry for the URL just edited.
  A 429 that names neither a limit nor the guard still throws. `src/api/save.ts` is
  the browser's POST, with the CSRF token and the tenant pin as the library's
  reads have.
- **Inbox.** `/inbox` and `/inbox/:id` (reading-lite-fy8t) are where a reader
  reviews the Markdown agents staged over MCP (`import_markdown`, which stages
  rather than imports; reading-lite-gh423). Both are under
  `src/routes/_authed` and read in the browser only (`src/inbox-query.ts`),
  as the account page's lists are, so neither is part of the server render and
  the backend's `FrontendReads` entrypoint has no inbox method. The reads are
  never stale on their own but are asked for again each time a page mounts,
  because the agent staging into the inbox is not this tab; there is no timed
  read. `src/inbox.ts` maps what `GET /api/inbox`, `GET /api/inbox/:id`,
  `POST /api/inbox/:id/promote`, and `DELETE /api/inbox/:id` answered, with
  loose zod projections, and every read and write is pinned with
  `x-expected-tenant`. The list uses the library's cards: the title (or the
  URL when the agent gave none) links to the item, over the host, the staged
  size, and when it was staged; an empty inbox says so, and 403, 412, offline,
  and 5xx are the account page's common states (`src/account-state.ts`). The
  item page renders the staged Markdown under "Preview" through the Source
  view's renderer (`SourceMarkdown` in `src/components/ReadingSource.tsx`):
  sanitized, no raw HTML, links resolved against the staged URL, images as
  placeholders. "Add to library" promotes the item. Promote answers with
  import-markdown's status and body, so the save page's `submitFromResponse`
  reads it and the page handles each outcome as `/save` does: a 202 or 200
  opens the reading (a 200 with the save notice), a 409 or 400 is a notice
  with nothing to retry, a 429 or 503 is the capture refusal notice with Try
  again, and 403 and 412 are the shared states. Promote's own 404 is the
  "This item isn't in your inbox." page, and its 413 a notice with nothing to
  retry. "Discard…" deletes the item after a confirm dialog and returns to
  the inbox; it is sent at once even offline, and a failed one's Retry opens
  the dialog again rather than resending. A discarded item, one that is gone,
  or a promote the server did not retain leaves the cached list. A row that
  stays, including a refused promote and one the server retained, reads its
  item again. Both writes invalidate the exact inbox list and the desk. The
  open item query stays mounted. A promote never sends `email`. On the Desk's
  Inbox section the same promote does not navigate: the item leaves the
  section, the reading shows under Processing, and one status line names it
  ("Added … to your library.", "… is already in your library.", or "… is
  already saved and still processing.") with an Open link. The line stays
  until the next add or discard and keeps the section drawn when the inbox
  empties; focus moves to the next item's Add to library, else to Open.
- **Threads.** `/threads` and `/threads/:id` (reading-lite-kl7y.3) group the
  library by the connections and tensions between its readings. Both are under
  `src/routes/_authed`, and their loaders read during the server render
  (`src/threads-query.ts`): `/threads` the tenant's threads, tension pairs and
  readings that stand alone (`GET /api/threads`, `FrontendReads.threads`), and
  `/threads/:id` the thread containing reading `:id` with its rows
  (`GET /api/threads/:id`, `FrontendReads.thread`), or "This reading isn't in
  a thread." The Worker derives threads (reading-lite-kl7y.12); `src/threads.ts`
  parses the two reads and keeps the revisit and count helpers. The reading
  page reads its own thread in the browser after hydration: the thread strip
  (Earlier and Later) sits above Connections & tensions once it loads, and
  takes no space before then or when the read fails. Worth revisiting, after
  the cards, comes from `relationship_targets[].created_at` alone. A finished
  attempt and a started reprocess invalidate both thread reads. Library cards
  show their `connection_count` and `tension_count`.
- **Catalog.** `/catalog` (reading-lite-kl7y.4), under `src/routes/_authed`,
  reads the terms index during the server render (`GET /api/readings/terms`,
  `FrontendReads.terms`, `src/catalog-query.ts`) and shows one tab of it:
  People, Organizations, Keywords, or Hosts (`?kind=`), each term with its
  count. A term (`?person=`, `org=`, `keyword=`, or `host=`, with `offset`)
  lists its readings through the library's list read with that facet, and
  Find's text mode (`?q=`) lists the library's text matches in place of the
  index. `src/catalog.ts` turns the search parameters into one of those views
  and back. The reading page's mentions row links each person and
  organization to its term.
- **Find by meaning and More like this.** (reading-lite-kl7y.5) Find's
  Meaning mode sends the question to `POST /api/readings/search`, which embeds
  it once on Workers AI, a paid call that needs no provider key (see
  Embeddings below).
  The question never enters the URL: it travels in the history entry that
  asked it, so Back shows the answer again from the cache and a reload drops
  both rather than spend again. Each result shows a closeness band, Close,
  Near, or Faint, never its score (`src/similar-readings.ts`); a refusal, such
  as no key connected or a spending limit, reads as the save page's refusals
  do. The reading page reads
  `GET /api/readings/:id/similar` in the browser after hydration and shows
  More like this after Worth revisiting, hidden when empty.
- **Digest preview.** `/digest` (reading-lite-kl7y.10), under
  `src/routes/_authed` with no nav item, reads `GET /api/digest/preview` in
  the browser (`src/digest-preview.ts`, `src/api/digest.ts`): the next digest
  mail as it stands now, only what the mail sends. Scheduled, it says when the
  mail goes out, told in the reader's digest time zone rather than the
  browser's, then the subject and each reading's title, host, and tl;dr. An
  empty period says nothing has arrived and no mail is sent; off links to
  account settings. The desk's Next digest tile reads the same query. It sits
  under the desk's query root, so whatever refreshes the desk refreshes it, a
  digest settings save invalidates it, and each visit reads it again, since
  the send time moves on.
- **Sample library.** `/samples` and `/samples/:id` (reading-lite-gh341.10)
  show a few readings to anyone, signed in or not, before they have a key.
  The readings are bundled: `src/samples/sample-library.json` is generated
  from the fixture pack by the repo root's `npm run fixtures:app` (curated in
  `test/fixtures/app-sample-library.ts`), addressed by slug, with
  connections and tensions kept only between samples, and parsed through the
  reading projection (`src/samples.ts`). No backend read serves them. A
  sample page is built from the reading page's parts — the Summary view, the
  novelty panel, Connections & tensions and the return trail, whose links stay
  under `/samples` — without Reprocess, the Source view, or Details, and its
  tags are labels, not library links. A call to action says the readings are
  samples and offers sign-in; it follows the shell's browser-only identity
  read and offers a signed-in reader their library instead. A slug that names
  no sample is "This sample doesn't exist."
- **Onboarding.** (reading-lite-gh341.11, kl7y.9) The signed-out `/` is the
  landing: what the service does, the sign-in form in place, and the bundled
  sample library, linked card by card and as a whole at `/samples`. Signed in,
  a reader whose `whoami` says `needs_provider_key: true` and whose library's
  first unfiltered page has no readings opens `/desk` on three steps: open
  the samples, connect a key (the provider page's OpenAI key section, with the
  Anthropic and Gemini sections beside it),
  and save. The save step is an `aria-disabled` button until the key connects,
  then a link to `/save` in the same document. The `/` route reads that page
  only for a keyless reader. A visit that opened on the steps keeps them while
  the page stays empty, including after the key connects. A new visit with a
  key and an empty library is the ordinary desk. The inbox still shows below
  the steps when it holds anything. `/save` keeps an enabled Save. When tenant
  provider keys are on and the reader lacks an active key the backend needs,
  the empty library offers "Connect a key" and `/save` asks for a key above
  its form. Both name the provider whoami's `provider_key_provider` gives:
  connect the OpenAI key, or replace the Anthropic or Gemini key or switch
  summaries to OpenAI. A save, import, reprocess, or inbox promote the backend refuses with
  409 `provider_key_required` is the capture refusal `key-required`
  (`src/capture-refusal.ts`): one sentence with a link to the provider page
  and no Try again. Connecting a key clears the flag in the cached identity.
  A removal reads identity again, since only the backend knows whether a key
  is required.
- **Embeddings.** Every environment embeds on Workers AI, through the Worker.
  The key gate, account copy, and legal pages ask for an OpenAI key only when
  the reader's summaries use OpenAI; the frontend does not choose an embedder.
- **Theme.** A `theme` cookie (`system`, `light`, `dark`; no identity) is read
  during the server render and sets `<html data-theme>`. System leaves the
  attribute off and follows `prefers-color-scheme`. Tokens in
  `src/styles/tokens.css` use `light-dark()`.

`src/routeTree.gen.ts` is generated by the router plugin during `dev` and
`build`. It is committed so `typecheck` works on a fresh checkout.

## Browser evidence

`npm run test:browser` (after `npm run build`) runs the Playwright suite in
`e2e/`. It serves the built Worker through Wrangler's test harness — the same
arrangement as `test:smoke`, so Workers Assets and the `BACKEND` service
binding are real — with `e2e/backend-stub.js` standing in for the backend. The
stub answers `whoami` for a canned session and serves reading detail, the
desk and the thread reads from `e2e/fixtures/fixture-pack.json`, the
fixture pack (#366) projected the way `GET /api/readings/:id`,
`GET /api/desk` (for a first visit), `GET /api/threads` and
`GET /api/threads/:id` project it. The browser clock is pinned to the
snapshot's `generated_at`, so the `pending` fixture stays pending and evidence
is reproducible. Import `test` from `e2e/test.ts` so `page.goto()` and
`page.reload()` wait for `networkidle` before a test interacts with
server-rendered controls. After clicking a link, wait for the destination
control to be ready when visibility alone is not enough.

Every route in `e2e/coverage.ts` — the desk signed out and signed in, the
library, the catalog, `/save`, the account and provider pages, a ready
reading, `/threads`, one thread, and the digest preview — runs at 390 px and
1440 px in light and dark, as one test per route and project: axe (WCAG 2.2
AA), layout checks that no positioned panel escapes the viewport and that the
page never scrolls sideways, and the keyboard pass (skip link first, a visible
focus indicator on every tab stop, no focus trap) fail the run. `e2e/specs/onboarding.spec.ts` (the `onboarding` project) walks a
new reader from the signed-out landing through the samples, sign-in, the
three steps, connecting a key inside those steps, and the first save, and
checks on the way that the session cookie is out of page script's reach, the
key never reaches browser storage,
and each write carries the CSRF token and the tenant pin. Screenshots go to
`e2e/screenshots/` and are attached to the HTML report, which CI uploads for
three days of review; they are not pixel-diff
baselines, because the design spec uses system fonts and wrapping differs by
machine.

CI runs the essential scope, `npm run test:browser:ci` (`e2e/scope.ts`): the
`phone-dark` and `desktop-light` matrix projects, so both viewports and both
themes are still covered, plus `onboarding` and `provider-gemini`
(`e2e/specs/provider-gemini.spec.ts`: connect, refuse, choose and remove a
Gemini key on the Provider page, backend stubbed). The full `npm run test:browser`
adds the other two matrix projects and is the local verification before a
frontend change ships.

Extending it:

- **A route:** add a case to `e2e/coverage.ts` only for a route none of the
  covered ones shares a layout with. `prepare` waits for what the load
  renders. The frontend Worker answers `/api/*` with 404 by design, so a case
  whose page reads in the browser serves those reads in `stub`, as
  `account-sessions` does (`e2e/test.ts`).
- **A behaviour only a browser shows:** add it to the onboarding walk if a new
  reader passes through it; otherwise add a spec under `e2e/specs/` and a
  project in `playwright.config.ts` that matches it, and name the project in
  `e2e/scope.ts` if CI must run it.
- **A fixture state:** add it in the repo root's `test/fixtures/local-seed.ts`,
  run `npm run fixtures:app` there, and commit the regenerated
  `e2e/fixtures/fixture-pack.json` and `src/samples/sample-library.json`.
  `test/unit/operator-guards.test.ts` fails while either is stale.
- **A viewport or theme:** add a project in `playwright.config.ts`.
- **Another host:** `E2E_BASE_URL=https://host npm run test:browser` points
  the suite at a running host instead of starting the harness. Nothing there
  answers from the stub or the fixture pack, so it runs only the matrix
  projects over the cases marked `anyHost` in `e2e/coverage.ts`: the
  signed-out shell and sign-in, and `/save` (#392). That is the deployed
  shell's rendering, axe, and keyboard evidence, not reading content, and no
  case writes. Set
  `E2E_SESSION_COOKIE` (a real session) with `E2E_SESSION_EMAIL` (its
  account's address) to add the signed-in cases; without the cookie the run is
  signed-out only. The cookie without the email, or either one without
  `E2E_BASE_URL`, stops the run before it starts.
  Mark a new case `anyHost` only if it expects nothing the stub or the pack
  supplies. For route precedence after a deploy or route change, use
  `scripts/smoke-host.sh https://host`.

The local harness runs on `http://127.0.0.1`, where a browser refuses the
`Secure`-only `__Host-session` cookie, so the signed-in state uses the plain
name the stub also accepts (`e2e/sessions.ts`); against an https host the real
name is used.
