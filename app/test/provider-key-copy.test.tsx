import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderPage } from "../src/components/ProviderPage";
import { whoamiQueryKey, type Identity } from "../src/identity";
import type { ProviderSettings } from "../src/provider";

vi.mock("../src/embedding-provider", () => ({ WORKERS_AI_EMBEDDINGS: true }));

// A reader with Anthropic and Gemini keys and no OpenAI key, on a deployment whose embeddings run on
// Workers AI (reading-lite-pa4e), saves without an OpenAI key. The Gemini card
// must not tell them to connect one or claim to write their summaries.
const IDENTITY: Identity = {
  tenant_id: "usr_a",
  user_id: "usr_a",
  principal: "session",
  tenant_data_plane: true,
  needs_provider_key: false,
  email: "a@example.com",
  csrf_token: "csrf-a",
};
const ANTHROPIC_AND_GEMINI: ProviderSettings = {
  credential: null,
  anthropic_credential: { provider: "anthropic", last_four: "a1b2", status: "active", validated_at_ms: 1 },
  gemini_credential: { provider: "gemini", last_four: "9z9z", status: "active", validated_at_ms: 1 },
  summarization_provider: "anthropic",
  effort: "high",
  daily_spend_cap_microdollars: null,
  effective_daily_spend_microdollars: 2_000_000,
  operator_daily_spend_microdollars: 2_000_000,
};

function serve(initial: ProviderSettings) {
  let stored = initial;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: Request) => {
      const request = input instanceof Request ? input : new Request(input);
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/api/whoami") return Response.json(IDENTITY);
      if (request.method === "GET" && path === "/api/auth/provider/usage") {
        return Response.json({ day_key: "2026-09-11", charged_microdollars: 0, effective_daily_spend_microdollars: 2_000_000, reset_at_ms: 1_789_171_200_000, observed_at_ms: 1_789_100_000_000 });
      }
      if (request.method === "DELETE" && path === "/api/auth/provider/gemini") stored = { ...stored, gemini_credential: null };
      if (request.method === "DELETE" && path === "/api/auth/provider") stored = { ...stored, credential: null };
      if (request.method === "DELETE" && path === "/api/auth/provider/anthropic") {
        stored = { ...stored, anthropic_credential: null, summarization_provider: "openai" };
      }
      return Response.json(stored);
    }),
  );
}

async function renderPage() {
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function close(returnValue?: string) {
    if (returnValue !== undefined) this.returnValue = returnValue;
    this.open = false;
    this.dispatchEvent(new Event("close"));
  };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  queryClient.setQueryData(whoamiQueryKey, IDENTITY);
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const pageRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: ProviderPage });
  const router = createRouter({ routeTree: rootRoute.addChildren([pageRoute]), history: createMemoryHistory({ initialEntries: ["/"] }) });
  await router.load();
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByRole("region", { name: "Gemini" });
}

afterEach(() => vi.unstubAllGlobals());

describe("key cards for a reader with Anthropic and Gemini keys but no OpenAI key with Workers AI embeddings", () => {
  it("says Anthropic, not Gemini, writes their summaries", async () => {
    serve(ANTHROPIC_AND_GEMINI);
    await renderPage();
    expect(screen.getByRole("region", { name: "Gemini" })).toHaveTextContent("Not chosen; Anthropic writes them");
  });

  it("does not ask for an OpenAI key after an unchosen Gemini key is removed", async () => {
    const user = userEvent.setup();
    serve(ANTHROPIC_AND_GEMINI);
    await renderPage();
    const card = screen.getByRole("region", { name: "Gemini" });
    await user.click(within(card).getByRole("button", { name: "Remove key…" }));
    await user.click(within(screen.getByRole("dialog", { name: "Remove your Gemini key?" })).getByRole("button", { name: "Remove key" }));
    await waitFor(() => expect(within(card).getByText(/Your Gemini key was removed/)).toBeVisible());
    expect(card).toHaveTextContent("Summaries use Anthropic.");
    expect(card).not.toHaveTextContent("Connect an OpenAI key");
  });

  // Removing the chosen key sends the reader to OpenAI, where saving needs a key,
  // but choosing the provider whose key still works resumes saving too.
  it("names the other connected provider as a way to keep saving when the chosen key is removed", async () => {
    const user = userEvent.setup();
    serve(ANTHROPIC_AND_GEMINI);
    await renderPage();
    const card = screen.getByRole("region", { name: "Anthropic" });
    await user.click(within(card).getByRole("button", { name: "Remove key…" }));
    expect(within(screen.getByRole("dialog", { name: "Remove your Anthropic key?" })).getByText(/or choose Gemini/)).toBeVisible();
    await user.click(within(screen.getByRole("dialog", { name: "Remove your Anthropic key?" })).getByRole("button", { name: "Remove key" }));
    await waitFor(() => expect(within(card).getByText(/Your Anthropic key was removed/)).toBeVisible());
    expect(card).toHaveTextContent("Connect an OpenAI key or choose Gemini to keep saving.");
  });

  it("names the connected provider in the OpenAI dialog and note when the chosen OpenAI key is removed", async () => {
    const user = userEvent.setup();
    serve({
      ...ANTHROPIC_AND_GEMINI,
      credential: { provider: "openai", last_four: "o1o1", status: "active", validated_at_ms: 1 },
      summarization_provider: "openai",
    });
    await renderPage();
    const card = screen.getByRole("region", { name: "OpenAI" });
    await user.click(within(card).getByRole("button", { name: "Remove key…" }));
    const dialog = screen.getByRole("dialog", { name: "Remove your OpenAI key?" });
    expect(dialog).toHaveTextContent("until you connect an OpenAI key again or choose Anthropic.");
    await user.click(within(dialog).getByRole("button", { name: "Remove key" }));
    await waitFor(() => expect(within(card).getByText(/Your key was removed/)).toBeVisible());
    expect(card).toHaveTextContent("until you connect a key or choose Anthropic.");
  });
});
