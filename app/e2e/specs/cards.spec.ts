// The cards page's gestures and its place, on a phone with touch: a swipe
// moves one card, a nudge or a vertical drag does not, keys and buttons stop
// at both ends, and a reload, a bare /cards and Back from a reading all return
// to the card the reader was on. Reading Lite's backend is the fixture pack.

import { expect, test } from "../test";
import { serveDeskInBrowser, serveLibraryInBrowser, serveReadingsInBrowser, signIn } from "../test";

test.beforeEach(async ({ page, baseURL }) => {
  await signIn(page.context(), baseURL!);
  await serveReadingsInBrowser(page);
  await serveLibraryInBrowser(page);
  await serveDeskInBrowser(page);
});

const position = (page: import("@playwright/test").Page) => page.getByRole("status").filter({ hasText: /^\d+ of \d+$/ });

async function open(page: import("@playwright/test").Page, path: string) {
  await page.goto(path);
  await expect(page.getByRole("heading", { level: 1, name: "Cards" })).toBeVisible();
  await page.waitForLoadState("networkidle");
  // Until hydration the track has only the current slot, and a swipe has nowhere to go.
  await expect(page.getByRole("list", { name: "Readings" }).getByRole("listitem")).toHaveCount(
    Number(/of (\d+)/.exec((await position(page).textContent())!)![1]),
  );
}

async function touchSwipe(page: import("@playwright/test").Page, dx: number, dy = 0, speed = 800) {
  const box = (await page.getByRole("list", { name: "Readings" }).boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Input.synthesizeScrollGesture", {
    x: Math.round(box.x + box.width / 2),
    y: Math.round(box.y + box.height / 2),
    xDistance: dx,
    yDistance: dy,
    speed,
    gestureSourceType: "touch",
  });
}

test("one swipe moves one card, and a nudge or a vertical drag moves none", async ({ page }) => {
  await open(page, "/cards");
  await expect(position(page)).toHaveText(/^1 of \d+$/);

  await touchSwipe(page, -40, 0, 200);
  await page.waitForTimeout(600);
  await expect(position(page)).toHaveText(/^1 of /);

  await touchSwipe(page, 0, -200);
  await page.waitForTimeout(600);
  await expect(position(page)).toHaveText(/^1 of /);

  await touchSwipe(page, -300, 0, 1200);
  await expect(position(page)).toHaveText(/^2 of /);
  await expect(page).toHaveURL(/[?&]card=2$/);
  const track = page.getByRole("list", { name: "Readings" });
  await expect.poll(() => track.evaluate((el) => el.scrollLeft - el.clientWidth)).toBe(0);

  await touchSwipe(page, 260);
  await expect(position(page)).toHaveText(/^1 of /);
});

test("keys and buttons move one card and stop at both ends", async ({ page }) => {
  await open(page, "/cards");
  const previous = page.getByRole("button", { name: "Previous card" });
  const next = page.getByRole("button", { name: "Next card" });
  await expect(previous).toBeDisabled();

  await page.keyboard.press("ArrowLeft");
  await expect(position(page)).toHaveText(/^1 of /);
  await page.keyboard.press("ArrowRight");
  await expect(position(page)).toHaveText(/^2 of /);
  await next.click();
  await expect(position(page)).toHaveText(/^3 of /);
  await previous.click();
  await expect(position(page)).toHaveText(/^2 of /);

  const total = Number(/of (\d+)/.exec((await position(page).textContent())!)![1]);
  await open(page, `/cards?card=${total}`);
  await expect(next).toBeDisabled();
  await page.keyboard.press("ArrowRight");
  await expect(position(page)).toHaveText(`${total} of ${total}`);
});

test("a reload, a bare /cards and Back from a reading keep the card", async ({ page }) => {
  await open(page, "/cards?card=4");
  await expect(position(page)).toHaveText(/^4 of /);
  await page.reload();
  await expect(position(page)).toHaveText(/^4 of /);

  await open(page, "/cards");
  await expect(position(page)).toHaveText(/^4 of /);
  await expect(page).toHaveURL(/[?&]card=4$/);

  await page.getByRole("button", { name: "Next card" }).click();
  await expect(position(page)).toHaveText(/^5 of /);
  await page.locator(".cards-slot:not([inert])").getByRole("link", { name: "Open reading" }).click();
  await page.getByRole("button", { name: "Back to cards" }).click();
  await expect(position(page)).toHaveText(/^5 of /);
});
