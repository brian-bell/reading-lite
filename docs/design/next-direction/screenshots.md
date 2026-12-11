# Next direction screenshot index

Source and reproduction: [handoff README](README.md#browser-evidence). Each
image is a full-page capture from the browser-evidence suite, so it is as tall
as the page. Use [walkthrough.html](walkthrough.html) for a captioned replay,
or open an individual JPEG at its native size.

Every capture is one case of `app/e2e/coverage.ts` in one Playwright project.
`cd app && npm run build && npm run test:browser` writes it to
`app/e2e/screenshots/<project>/<case>.png`; each JPEG here is that PNG saved at
quality 80. The data is the [fixture pack](../connected/fixture-pack.md), served
by `app/e2e/backend-stub.js` and the case's own browser stubs.

| Capture | Pixels | Reproduce |
| --- | --- | --- |
| [Landing · desktop](screenshots/01-landing-desktop-light.jpg) | 1440 × 1432 | `desk-signed-out`, `desktop-light`. `/` signed out: the pitch, sign-in, and the sample library. The case runs against any host, so nothing stubs the browser's sign-in options read and the form says it failed to load them; a deployed host shows the options. |
| [Desk · desktop](screenshots/02-desk-desktop-light.jpg) | 1440 × 3740 | `desk-signed-in`, `desktop-light`. `/` on the pack's first visit: Needs you, the inbox's first five, Processing, two of three on the desk, Ready since, and the Next digest and Provider tiles. |
| [Library · desktop](screenshots/03-library-desktop-light.jpg) | 1440 × 4055 | `library-signed-in`, `desktop-light`. `/library`, first page in Cards: pending, failed, and long-title rows, novelty labels, relationship counts, and desk toggles. |
| [Catalog term · desktop](screenshots/04-catalog-term-desktop-light.jpg) | 1440 × 978 | `catalog`, `desktop-light`. On `/catalog` the case runs a meaning Find, reloads, then opens the first person, Alex Rivera, and returns to the term after opening a reading. Captured on the term's page. |
| [Threads · desktop](screenshots/05-threads-desktop-light.jpg) | 1440 × 1726 | `threads-signed-in`, `desktop-light`. `/threads`: the Attention and Notes threads, two tension pairs, and four readings standing alone. |
| [Thread · desktop](screenshots/06-thread-desktop-light.jpg) | 1440 × 1742 | `thread-signed-in`, `desktop-light`. `/threads/rd_FXATTENT01`: Attention, reached from a member that is not its oldest reading. |
| [Reading · desktop](screenshots/07-reading-desktop-light.jpg) | 1440 × 1267 | `reading-ready`, `desktop-light`. `/readings/rd_FXATTENT01`, first on the desk: the session bar, the thread strip (7 of 8), connections, and a tension. The side column scrolls on its own, so the capture shows its first screenful and More like this continues below the cut. |
| [Digest · desktop](screenshots/08-digest-desktop-light.jpg) | 1440 × 932 | `digest-signed-in`, `desktop-light`. `/digest`: the three readings the next weekly mail carries, told on the reader's digest clock. |
| [Desk · dark](screenshots/09-desk-desktop-dark.jpg) | 1440 × 3740 | `desk-signed-in`, `desktop-dark`. As 02, dark theme. |
| [Reading · dark](screenshots/10-reading-desktop-dark.jpg) | 1440 × 1267 | `reading-ready`, `desktop-dark`. As 07, dark theme. |
| [Landing · phone](screenshots/11-landing-phone-light.jpg) | 390 × 2195 | `desk-signed-out`, `phone-light`. As 01 at 390 px, with the same harness-only sign-in message. |
| [Desk · phone](screenshots/12-desk-phone-light.jpg) | 390 × 5002 | `desk-signed-in`, `phone-light`. As 02, one column. The bar's five destinations drop their icons below 420 px. |
| [Reading · phone](screenshots/13-reading-phone-light.jpg) | 390 × 3065 | `reading-ready`, `phone-light`. As 07; the thread strip, connections, and More like this follow the reading. |
| [Threads · phone dark](screenshots/14-threads-phone-dark.jpg) | 390 × 2180 | `threads-signed-in`, `phone-dark`. As 05 at 390 px, dark theme. |
| [Catalog term · phone dark](screenshots/15-catalog-term-phone-dark.jpg) | 390 × 1090 | `catalog`, `phone-dark`. As 04 at 390 px, dark theme. |
| [Digest · phone](screenshots/16-digest-phone-light.jpg) | 390 × 990 | `digest-signed-in`, `phone-light`. As 08 at 390 px. |
