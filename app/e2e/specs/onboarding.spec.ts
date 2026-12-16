// The magic link itself is mail, so the spec requests one and then holds the
// session the link would have started: the stub's new reader, whose library is
// empty and who has no key. Every write after that is answered in the browser.
// Requests and the path through the pages, so one viewport and theme. On the
// way it checks what only a browser can: the session cookie is out of page
// script's reach, the connected key never lands in browser storage, and every
// write carries the CSRF token and the tenant pin.

import { expect, test as base } from "@playwright/test";
import { harnessBaseUrl } from "../harness";
import { NEW_READER_SESSION } from "../sessions";
import {
  E2E_CONNECT_REQUEST,
  E2E_PROVIDER_API_KEY,
  serveConnectInBrowser,
  serveProviderInBrowser,
  serveInboxInBrowser,
  serveReadingsInBrowser,
  serveSaveInBrowser,
  signIn,
} from "../test";

const test = base.extend({
  baseURL: async ({}, use) => {
    await use(harnessBaseUrl());
  },
});

const PENDING = "rd_FXPENDNG01";
const FIRST_URL = "https://fieldnotes.example/making-room-for-slow-work";

test("goes from the front door through the samples and a key to the first save", async ({ page, baseURL }) => {
  // Signed out: the frontend Worker answers /api/* with 404 (ADR 0003), so
  // the browser's own reads are answered as the backend would.
  await page.route("**/api/whoami", (route) => route.fulfill({ status: 401, json: { error: "unauthorized" } }));
  await page.route("**/api/auth/login-options", (route) => route.fulfill({ json: { turnstile_site_key: null } }));
  const challenges: string[] = [];
  await page.route("**/api/auth/challenge", async (route) => {
    challenges.push((route.request().postDataJSON() as { email: string }).email);
    await route.fulfill({ json: { ok: true } });
  });

  await page.goto("/");
  await expect(
    page.getByRole("heading", {
      level: 1,
      name: "Reading Lite summarizes what you save and connects it to what you have already read.",
    }),
  ).toBeVisible();
  await page.waitForLoadState("networkidle");
  await page.getByRole("region", { name: "Sample library" }).getByRole("link", { name: "Browse samples" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Sample library" })).toBeVisible();
  await page.getByRole("link", { name: "A quieter internet is a choice we can make" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "A quieter internet is a choice we can make" })).toBeVisible();

  await page.getByRole("complementary", { name: "About the samples" }).getByRole("link", { name: "Sign in" }).click();
  await expect(page).toHaveURL(/\/login$/);
  await page.getByRole("textbox", { name: "Email" }).fill("new-reader@example.com");
  await page.getByRole("button", { name: "Email me a link" }).click();
  await expect(page.getByRole("status").filter({ hasText: "we sent a short-lived link" })).toBeVisible();
  expect(challenges).toEqual(["new-reader@example.com"]);

  await page.unroute("**/api/whoami");
  await signIn(page.context(), baseURL!, NEW_READER_SESSION);
  const saves = await serveSaveInBrowser(page, {
    status: 202,
    json: { id: PENDING, status: "pending", poll: `/api/readings/${PENDING}`, attempt_id: "att_FX0001" },
  });
  await serveReadingsInBrowser(page);
  const provider = await serveProviderInBrowser(page);
  await serveInboxInBrowser(page, []);
  await page.goto("/library");
  await expect(page.getByText("No readings yet. Connect an OpenAI, Anthropic, or Gemini key, then save your first reading.")).toBeVisible();

  await page.goto("/");
  const steps = page.getByRole("region", { name: "Three steps to your first reading" });
  await expect(steps.getByRole("link", { name: "Open the samples" })).toHaveAttribute("href", "/samples");
  await expect(steps.getByRole("button", { name: "Save a reading" })).toHaveAttribute("aria-disabled", "true");
  await expect(page.getByRole("region", { name: "Provider" }), "the steps replace the tiles").toHaveCount(0);
  await page.waitForLoadState("networkidle");

  const key = steps.getByRole("region", { name: "OpenAI" });
  await expect(key.getByLabel("API key")).toBeVisible();
  await key.getByLabel("API key").fill(E2E_PROVIDER_API_KEY);
  await key.getByRole("button", { name: "Connect key" }).click();
  await expect(key.getByText("Connected", { exact: true })).toBeVisible();
  expect(provider.connects).toHaveLength(1);
  expect(await page.evaluate(() => document.cookie), "the session cookie is HttpOnly").not.toMatch(/session=/);
  const stored = await page.evaluate(() => JSON.stringify({ ...sessionStorage, ...localStorage }));
  expect(stored, "the key is not in browser storage").not.toContain(E2E_PROVIDER_API_KEY);

  await steps.getByRole("link", { name: "Save a reading" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Save reading" })).toBeVisible();
  // The key is connected, so /save no longer asks for one.
  await expect(page.getByRole("link", { name: "Connect a key" })).toHaveCount(0);
  await page.getByRole("textbox", { name: "URL" }).fill(FIRST_URL);
  await page.getByRole("button", { name: "Save" }).click();

  await expect(page).toHaveURL(new RegExp(`/readings/${PENDING}$`));
  await expect(page.getByText("This reading is still being processed.")).toBeVisible();
  expect(saves.map((save) => save.postDataJSON())).toEqual([{ url: FIRST_URL }]);
  for (const [name, write] of [
    ["connect", provider.connects[0]!],
    ["save", saves[0]!],
  ] as const) {
    const headers = await write.allHeaders();
    expect(headers["x-csrf-token"], `${name} carries the CSRF token`).toBeTruthy();
    expect(headers["x-expected-tenant"], `${name} carries the tenant pin`).toBeTruthy();
  }
});

// Signing in from a window inside another app (ADR 0001): the emailed link
// opens in a different browser, so the person types the mail's code here and
// must land back on the approval this window was opened for.
test("signs in with the emailed code and returns to the app approval", async ({ page, baseURL }) => {
  // The browser's identity read, which turns signed in once the code is accepted.
  let signedIn = false;
  await page.route("**/api/whoami", (route) =>
    route.fulfill(
      signedIn
        ? {
            json: {
              tenant_id: "usr_aaaaaaaa",
              user_id: "usr_aaaaaaaa",
              principal: "session",
              tenant_data_plane: true,
              email: "reader-a@example.com",
              csrf_token: "csrf-token-for-a",
            },
          }
        : { status: 401, json: { error: "unauthorized" } },
    ),
  );
  await page.route("**/api/auth/login-options", (route) => route.fulfill({ json: { turnstile_site_key: null } }));
  await page.route("**/api/auth/challenge", (route) => route.fulfill({ json: { ok: true } }));
  const typed: unknown[] = [];
  await page.route("**/api/auth/redeem-code", async (route) => {
    typed.push(route.request().postDataJSON());
    if (typed.length === 1) {
      await route.fulfill({ status: 401, json: { error: "unauthorized" } });
      return;
    }
    await signIn(page.context(), baseURL!);
    signedIn = true;
    await route.fulfill({ json: { email: "reader-a@example.com" } });
  });
  await serveConnectInBrowser(page);

  await page.goto(`/login?next=${encodeURIComponent(`/connect?request=${E2E_CONNECT_REQUEST}`)}`);
  await page.waitForLoadState("networkidle");
  await page.getByRole("textbox", { name: "Email" }).fill("reader-a@example.com");
  await page.getByRole("button", { name: "Email me a link" }).click();

  const code = page.getByRole("textbox", { name: "Code from the email" });
  await code.fill("1111 1111");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("That code didn’t work.");

  await code.fill("2468 1357");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Connect ChatGPT to Reading Lite" })).toBeVisible();
  expect(typed.at(-1)).toMatchObject({ email: "reader-a@example.com", code: "24681357" });
});
