// A reader connects a Gemini key, chooses Gemini for summaries, and removes
// the key, in a browser against the stubbed provider routes (ADR 0004,
// Gemini tenant keys). Google is not reached: the Worker's key check is
// covered where the backend runs.

import { expect, test as base } from "@playwright/test";
import { harnessBaseUrl } from "../harness";
import { E2E_PROVIDER, serveProviderInBrowser, signIn } from "../test";

const test = base.extend({
  baseURL: async ({}, use) => {
    await use(harnessBaseUrl());
  },
});

const GEMINI_KEY = "AIzaSyE2eGeminiKey000000000000000000k3y9";

test("connects a Gemini key, chooses it for summaries, then removes it", async ({ page, baseURL }) => {
  await signIn(page.context(), baseURL!);
  const provider = await serveProviderInBrowser(page, { json: E2E_PROVIDER.connected });
  await page.goto("/account/provider");
  await page.waitForLoadState("networkidle");

  const choice = page.getByRole("group", { name: "Summaries use" });
  await expect(choice.getByRole("radio", { name: /^Gemini/ })).toBeDisabled();

  const card = page.getByRole("region", { name: "Gemini" });
  await card.getByLabel("API key").fill(GEMINI_KEY);
  await card.getByRole("button", { name: "Connect key" }).click();
  await expect(card.getByText("Connected", { exact: true })).toBeVisible();
  expect(provider.connects.map((request) => new URL(request.url()).pathname)).toEqual(["/api/auth/provider/gemini"]);
  const stored = await page.evaluate(() => JSON.stringify({ ...sessionStorage, ...localStorage }));
  expect(stored, "the key is not in browser storage").not.toContain(GEMINI_KEY);

  await choice.getByRole("radio", { name: /^Gemini/ }).click();
  await expect(choice.getByRole("radio", { name: /^Gemini/ })).toBeChecked();
  expect(provider.saves.at(-1)!.postDataJSON()).toEqual({ summarization_provider: "gemini" });
  await expect(page.getByText(/Gemini 4 Hydrogen always works at a medium thinking level/)).toBeVisible();

  await card.getByRole("button", { name: "Remove key…" }).click();
  await page.getByRole("dialog", { name: "Remove your Gemini key?" }).getByRole("button", { name: "Remove key" }).click();
  await expect(choice.getByRole("radio", { name: /^OpenAI/ })).toBeChecked();
  await expect(choice.getByRole("radio", { name: /^Gemini/ })).toBeDisabled();
  expect(provider.removes.map((request) => new URL(request.url()).pathname)).toEqual(["/api/auth/provider/gemini"]);
});

test("a Gemini key the backend refuses is not shown as connected", async ({ page, baseURL }) => {
  await signIn(page.context(), baseURL!);
  await serveProviderInBrowser(page, {
    json: E2E_PROVIDER.connected,
    connect: { status: 400, json: { error: "invalid key", code: "invalid_key" } },
  });
  await page.goto("/account/provider");
  await page.waitForLoadState("networkidle");
  const card = page.getByRole("region", { name: "Gemini" });
  await card.getByLabel("API key").fill(GEMINI_KEY);
  await card.getByRole("button", { name: "Connect key" }).click();
  await expect(card.getByText("Gemini didn't accept this key.")).toBeVisible();
  await expect(card.getByText("Not connected")).toBeVisible();
});
