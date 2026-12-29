// The cards page's gestures and its place, on a phone with touch: a swipe
// moves one card, a nudge or a vertical drag does not, keys and buttons stop
// at both ends, and a reload, a bare /cards and Back from a reading all return
// to the card the reader was on. Reading Lite's backend is the fixture pack.

import { setTimeout as delay } from "node:timers/promises";
import { expect, serveDeskInBrowser, serveLibraryInBrowser, serveReadingsInBrowser, signIn, test } from "../test";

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
  // Until hydration the track has only the current slot, and a swipe has nowhere to go.
  await expect(page.locator(".cards-slot")).toHaveCount(
    Number(/of (\d+)/.exec((await position(page).textContent())!)![1]),
  );
}

// Where a finger lifted: the track is left at `fraction` of a card width and
// the browser's own scroll snapping decides the rest. Real touch and wheel
// gestures were not reliable on the CI runner, and the snap, not the gesture
// recogniser, is what the page owns.
async function releaseAt(page: import("@playwright/test").Page, fraction: number) {
  await page.getByRole("list", { name: "Readings" }).evaluate((el, f) => {
    el.scrollTo({ left: el.clientWidth * f, behavior: "instant" });
  }, fraction);
}

const trackOffset = (page: import("@playwright/test").Page) =>
  page.getByRole("list", { name: "Readings" }).evaluate((el) => el.scrollLeft / el.clientWidth);

test("a swipe past halfway moves one card, and a nudge or a vertical scroll moves none", async ({ page }) => {
  await open(page, "/cards");
  await expect(position(page)).toHaveText(/^1 of \d+$/);

  await releaseAt(page, 0.3);
  await expect.poll(() => trackOffset(page)).toBe(0);
  await expect(position(page)).toHaveText(/^1 of /);

  await page.locator(".cards-slot:not([inert]) .cards-scroll").evaluate((el) => {
    el.scrollTop = 200;
  });
  await page.waitForTimeout(400);
  await expect(position(page)).toHaveText(/^1 of /);

  await releaseAt(page, 0.7);
  await expect.poll(() => trackOffset(page)).toBe(1);
  await expect(position(page)).toHaveText(/^2 of /);
  await expect(page).toHaveURL(/[?&]card=2$/);

  await releaseAt(page, 1.3);
  await expect.poll(() => trackOffset(page)).toBe(1);
  await expect(position(page)).toHaveText(/^2 of /);
  await releaseAt(page, 0.3);
  await expect.poll(() => trackOffset(page)).toBe(0);
  await expect(position(page)).toHaveText(/^1 of /);
});

test("a hard flick moves one card, not the several its distance would cross", async ({ page }) => {
  await open(page, "/cards");
  await releaseAt(page, 3.3);
  await expect(position(page)).toHaveText(/^2 of /);
  await expect.poll(() => trackOffset(page)).toBe(1);
  await page.getByRole("button", { name: "Newest" }).click();
  await expect(position(page)).toHaveText(/^1 of /);
});

test("at 320 px the heading row fits", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await open(page, "/cards?card=12");
  const head = page.locator(".cards-head");
  expect(await head.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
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
  await page.locator(".cards-slot:not([inert])").locator(".cards-title a").click();
  await page.getByRole("button", { name: "Back to cards" }).click();
  await expect(position(page)).toHaveText(/^5 of /);
});

test("Cards opens with the header collapsed; the arrow opens it, the choice survives cards and reloads, and an open header left through a link collapses again", async ({ page }) => {
  await open(page, "/cards");
  const toggle = page.getByRole("button", { name: "Header and navigation" });
  const nav = page.locator("#shell-nav");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(nav).toBeHidden();
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(nav).toBeVisible();
  await expect(toggle).toBeFocused();

  await page.getByRole("button", { name: "Next card" }).click();
  await expect(position(page)).toHaveText(/^2 of /);
  await expect(nav).toBeVisible();
  await page.reload();
  await expect(nav).toBeVisible();

  await toggle.focus();
  await page.keyboard.press("Space");
  await expect(nav).toBeHidden();

  // reading-lite-nx1h: slow the scripts so a rendered header can precede its handlers.
  await page.route("**/assets/*.js", async (route) => {
    await delay(700);
    await route.continue();
  });
  await page.reload();
  await expect(nav).toBeHidden();
  await toggle.focus();
  await page.keyboard.press("Enter");
  await expect(nav).toBeVisible();

  await nav.getByRole("link", { name: "Library" }).click();
  await expect(page).toHaveURL(/\/library/);
  await page.goto("/cards");
  await expect(page.locator("#shell-nav")).toBeHidden();
});

test("the earlier rl_cards_header=open cookie no longer opens the header", async ({ page, baseURL }) => {
  await page.context().addCookies([{ name: "rl_cards_header", value: "open", url: baseURL! }]);
  await open(page, "/cards");
  await expect(page.locator("#shell-nav")).toBeHidden();
});

test("an open header stays open once the reader moves to another card", async ({ page }) => {
  await open(page, "/cards");
  await page.getByRole("button", { name: "Header and navigation" }).click();
  await page.getByRole("button", { name: "Next card" }).click();
  await expect(position(page)).toHaveText(/^2 of /);
  await expect(page.locator("#shell-nav")).toBeVisible();
});

test("signed in, the root address goes to Cards and /desk shows the Desk", async ({ page }) => {
  await page.goto("/");
  await expect(page).toHaveURL(/\/cards(\?|$)/);
  await page.goto("/desk");
  await expect(page.getByRole("heading", { level: 1, name: "Desk" })).toBeVisible();
});

test("above 650 px there is no arrow and the side column shows", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await open(page, "/cards");
  await expect(page.getByRole("button", { name: "Header and navigation" })).toBeHidden();
  await expect(page.locator("#shell-nav")).toBeVisible();
});

test("a card has no buttons, its title opens the reading and Back to cards returns", async ({ page }) => {
  await open(page, "/cards?card=3");
  const slot = page.locator(".cards-slot:not([inert])");
  await expect(slot.getByRole("button")).toHaveCount(0);
  await slot.locator(".cards-title a").click();
  await page.getByRole("button", { name: "Back to cards" }).click();
  await expect(position(page)).toHaveText(/^3 of /);
});

test("the site name links to the original page in a new tab with no referrer, and the title still opens the reading", async ({ page, context }) => {
  await open(page, "/cards?card=3");
  const slot = page.locator(".cards-slot:not([inert])");
  const source = slot.locator(".cards-source");
  await expect(source).toHaveAccessibleName(/original page$/);
  await expect(source).toHaveAttribute("target", "_blank");
  await expect(source).toHaveAttribute("rel", "noopener noreferrer nofollow");
  const href = (await source.getAttribute("href"))!;
  expect(href).toMatch(/^https?:\/\//);
  await expect(source.locator("svg")).toHaveAttribute("aria-hidden", "true");
  await context.route("**/*", (route) => (route.request().url() === href ? route.fulfill({ body: "ok" }) : route.fallback()));
  const [tab] = await Promise.all([context.waitForEvent("page"), source.click()]);
  await tab.waitForLoadState();
  expect(tab.url()).toBe(href);
  expect(await tab.evaluate(() => document.referrer)).toBe("");
  expect(await tab.evaluate(() => window.opener)).toBeNull();
  await tab.close();
  await expect(page).toHaveURL(/card=3/);
  await slot.locator(".cards-title a").click();
  await expect(page).toHaveURL(/\/readings\//);
});
