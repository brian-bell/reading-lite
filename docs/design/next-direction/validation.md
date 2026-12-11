# Validation record

December 11, 2026, the release gate (reading-lite-kl7y.11). The screenshots in
this package are the app in the commit that adds them. These results describe
the local capture environment, a Mac, not CI.

## Checks

| Check | Result |
| --- | --- |
| `npm run test:browser` in `app/` | 45/45 passed: the 11 cases of `e2e/coverage.ts` in each of `desktop-light`, `desktop-dark`, `phone-light` and `phone-dark`, and the onboarding walk. Each matrix case runs axe (WCAG 2.2 AA), the offscreen and sideways-scroll checks, and the keyboard pass, and saves the full-page capture this package converts |
| The matrix ten times in a row | 440/440 passed. Before the catalog case waited for hydration, 2 of 440 failed: it opened a reading before the term page hydrated and lost the way back to the catalog. Holding the page's scripts back fails that case every time without the wait and passes with it |
| Sideways-scroll check before the phone bar fix | Failed all 11 `phone-light` cases: the page was 399 px wide in a 390 px viewport. The desktop cases passed |
| Phone bar width, 320 to 650 px | After the fix, no page overflow at any of 27 widths from 320 to 650 px. The icons show from 420 px; at 399 px and above they already fit in Apple's system face |
| `docs/openapi.yaml` against `src/router.ts` | Every `/api` and `/health` route the router registers is documented, except the three the document's description names as outside its contract: the local-only development mailbox; the `/api/mcp` alias of the MCP server, which [API and MCP](../../api.md#mcp-connector) documents; and the `/api/auth/*` fallback, which answers 405 when no documented route matches |
| `docs/openapi.yaml` against `src/schemas/api.ts` | The desk, digest preview, threads, terms, meaning search, More like this, list and detail schemas were converted from zod to JSON Schema and compared field by field: the same properties, required fields, enums, nullability and closure. The only differences are string length floors the document leaves out throughout, and request bodies documented as closed where the server drops unknown fields, as every other body in the document is |
| Statuses | The documented statuses of each new endpoint match the router's: 404 for an unknown reading or one in no thread, 409 `desk_full`, `not_ready` and the provider-key refusals, 429 for spend limits, 503 when the provider does not answer |
| Screenshot package | 16 JPEGs from the run above; each inspected; sizes and SHA-256 hashes recomputed into `capture-manifest.json`, with `walkthrough.html` scene data generated from it |
| Reproduction | A second full run from a clean build reproduced 13 of the 16 JPEGs byte for byte. The three desk captures differ only in the Processing rows' pulsing dot, caught at another frame |
| Walkthrough | Opened in headless Chromium: all 16 scenes load at their native width, Next stops at the last scene, the scene picker selects, Play advances after five seconds, and no console errors |

## The phone bar

The browser-evidence matrix caught no sideways scroll before this gate, because
its layout check covers positioned panels only, and the in-flow bar is not one.
At 390 px, the most common phone width, the five destinations with their icons
ran nine pixels past the edge in Apple's system face, so every page scrolled
sideways and Save was cut off. The icons now go below 420 px rather than below
390 px. The matrix fails any case whose page is wider than its viewport, the
Connected spec's "no page-level horizontal scroll".

## Capture notes

The captures are full-page screenshots: each image is as tall as the page at
1440 px or 390 px wide. The reading page's side column scrolls on its own on
desktop, so its capture shows that column's first screenful. The landing's
"failed to load sign-in options" is the harness: the case runs against any
host, so nothing stubs that browser read. No UI font is bundled, so the bar and
controls render in the platform's face; these show Apple's. Sample names and
text are the fixture pack's authored content. No native phone, Safari, or
Firefox was tested.
