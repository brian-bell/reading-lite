import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderPage } from "../src/components/ProviderPage";
import { whoamiQueryKey, type Identity } from "../src/identity";
import type { ProviderCredential, ProviderSettings } from "../src/provider";
import { categorize } from "../src/reading-failure";

// The provider page with an Anthropic key beside the OpenAI one
// (reading-lite-gh341.15.5): each card writes to its own provider's route,
// Anthropic can be chosen for summaries only while its key is active, and a
// failed reading names the provider whose key failed.

const IDENTITY: Identity = {
  tenant_id: "usr_a",
  user_id: "usr_a",
  principal: "session",
  tenant_data_plane: true,
  needs_provider_key: false,
  email: "a@example.com",
  csrf_token: "csrf-a",
};

const OPENAI_KEY: ProviderCredential = {
  provider: "openai",
  last_four: "c0de",
  status: "active",
  validated_at_ms: 1_789_000_000_000,
};
const ANTHROPIC_KEY: ProviderCredential = {
  provider: "anthropic",
  last_four: "a7c1",
  status: "active",
  validated_at_ms: 1_789_000_000_000,
};

const OPENAI_ONLY: ProviderSettings = {
  credential: OPENAI_KEY,
  anthropic_credential: null,
  gemini_credential: null,
  summarization_provider: "openai",
  effort: "high",
  daily_spend_cap_microdollars: null,
  effective_daily_spend_microdollars: 2_000_000,
  operator_daily_spend_microdollars: 2_000_000,
};
const NO_KEYS: ProviderSettings = { ...OPENAI_ONLY, credential: null };
const BOTH_KEYS: ProviderSettings = { ...OPENAI_ONLY, anthropic_credential: ANTHROPIC_KEY };

// The 30-day token read (GET /api/auth/provider/token-usage) the page makes on mount, beside USAGE.
const TOKEN_USAGE = { since_day: "2026-08-14", through_day: "2026-09-12", rows: [] };

const USAGE = {
  day_key: "2026-09-11",
  charged_microdollars: 0,
  effective_daily_spend_microdollars: 2_000_000,
  reset_at_ms: 1_789_171_200_000,
  observed_at_ms: 1_789_100_000_000,
};

interface Sent {
  method: string;
  path: string;
  body: unknown;
}

interface Backend {
  /** Every write, in order. */
  sent: Sent[];
  /** How many times the page read the settings. */
  settingsReads: number;
  /** Changes the stored row, as a write from another tab would. */
  replace(settings: ProviderSettings): void;
}

/** The backend's provider routes over one stored settings row; `answer` overrides a write. */
function serveProvider(
  initial: ProviderSettings,
  answer: (request: Sent) => Response | undefined = () => undefined,
): Backend {
  let stored = initial;
  const backend: Backend = {
    sent: [],
    settingsReads: 0,
    replace: (settings) => {
      stored = settings;
    },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: Request) => {
      const request = input instanceof Request ? input : new Request(input);
      const path = new URL(request.url).pathname;
      const text = request.method === "GET" || request.method === "DELETE" ? "" : await request.text();
      const entry = { method: request.method, path, body: text === "" ? null : JSON.parse(text) };
      if (request.method === "GET" && path === "/api/auth/provider") {
        backend.settingsReads += 1;
        return Response.json(stored);
      }
      if (request.method === "GET" && path === "/api/auth/provider/usage") return Response.json(USAGE);
      if (request.method === "GET" && path === "/api/auth/provider/token-usage") return Response.json(TOKEN_USAGE);
      if (request.method === "GET" && path === "/api/whoami") return Response.json(IDENTITY);
      backend.sent.push(entry);
      const given = answer(entry);
      if (given) return given;
      const body = entry.body as { api_key?: string; summarization_provider?: "openai" | "anthropic" } | null;
      const key = (provider: "openai" | "anthropic"): ProviderCredential => ({
        provider,
        last_four: String(body?.api_key).slice(-4),
        status: "active",
        validated_at_ms: 1_789_100_000_000,
      });
      if (request.method === "POST" && path === "/api/auth/provider") {
        stored = { ...stored, credential: key("openai") };
      } else if (request.method === "DELETE" && path === "/api/auth/provider") {
        stored = { ...stored, credential: null };
      } else if (request.method === "POST" && path === "/api/auth/provider/anthropic") {
        stored = { ...stored, anthropic_credential: key("anthropic") };
      } else if (request.method === "DELETE" && path === "/api/auth/provider/anthropic") {
        stored = { ...stored, anthropic_credential: null, summarization_provider: "openai" };
      } else if (request.method === "DELETE" && path === "/api/auth/provider/gemini") {
        stored = {
          ...stored,
          gemini_credential: null,
          summarization_provider: stored.summarization_provider === "gemini" ? "openai" : stored.summarization_provider,
        };
      } else if (request.method === "POST" && path === "/api/auth/provider/preferences") {
        stored = { ...stored, summarization_provider: body?.summarization_provider ?? stored.summarization_provider };
      } else {
        return new Response("unexpected", { status: 500 });
      }
      return Response.json(stored);
    }),
  );
  return backend;
}

function installDialog() {
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function close(returnValue?: string) {
    if (returnValue !== undefined) this.returnValue = returnValue;
    this.open = false;
    this.dispatchEvent(new Event("close"));
  };
}

async function renderPage() {
  installDialog();
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  queryClient.setQueryData(whoamiQueryKey, IDENTITY);
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const pageRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: ProviderPage });
  const saveRoute = createRoute({ getParentRoute: () => rootRoute, path: "/save", component: () => <p>Save</p> });
  const router = createRouter({
    routeTree: rootRoute.addChildren([pageRoute, saveRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
  await screen.findByRole("region", { name: "Anthropic" });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("provider page", () => {
  it.each([
    { name: "OpenAI", path: "/api/auth/provider", start: NO_KEYS },
    { name: "Anthropic", path: "/api/auth/provider/anthropic", start: OPENAI_ONLY },
  ])("connects, replaces, and removes the $name key on its own route", async ({ name, path, start }) => {
    const user = userEvent.setup();
    const backend = serveProvider(start);
    await renderPage();
    const card = screen.getByRole("region", { name });

    await user.type(within(card).getByLabelText("API key"), "sk-test-wxyz");
    await user.click(within(card).getByRole("button", { name: "Connect key" }));
    await within(card).findByText("wxyz");
    await user.type(within(card).getByLabelText("New API key"), "sk-test-abcd");
    await user.click(within(card).getByRole("button", { name: "Replace key" }));
    await within(card).findByText("abcd");
    await user.click(within(card).getByRole("button", { name: "Remove key…" }));
    const dialog = screen.getByRole("dialog", { name: `Remove your ${name} key?` });
    await user.click(within(dialog).getByRole("button", { name: "Remove key" }));
    await within(card).findByRole("button", { name: "Connect key" });

    expect(backend.sent).toEqual([
      { method: "POST", path, body: { api_key: "sk-test-wxyz" } },
      { method: "POST", path, body: { api_key: "sk-test-abcd" } },
      { method: "DELETE", path, body: null },
    ]);
  });

  it.each([
    { name: "OpenAI", start: NO_KEYS },
    { name: "Anthropic", start: OPENAI_ONLY },
  ])("says $name refused a key it would not accept", async ({ name, start }) => {
    const user = userEvent.setup();
    serveProvider(start, (request) =>
      request.method === "POST"
        ? Response.json({ error: "invalid key", code: "invalid_key" }, { status: 400 })
        : undefined,
    );
    await renderPage();
    const card = screen.getByRole("region", { name });

    await user.type(within(card).getByLabelText("API key"), "sk-test-wxyz");
    await user.click(within(card).getByRole("button", { name: "Connect key" }));

    const error = `${name} didn't accept this key. Check that you copied all of it, then try again.`;
    expect(await within(card).findByText(error)).toBeInTheDocument();
    expect(within(card).getByLabelText("API key")).toHaveAttribute("aria-invalid", "true");
  });

  it("offers Anthropic for summaries once its key is active, and saves the choice as it is made", async () => {
    const user = userEvent.setup();
    const backend = serveProvider(OPENAI_ONLY);
    await renderPage();
    const choice = screen.getByRole("group", { name: "Summaries use" });
    expect(within(choice).getByRole("radio", { name: /^Anthropic/ })).toBeDisabled();
    expect(within(choice).getByRole("radio", { name: /^Anthropic/ })).toHaveAccessibleDescription(
      "Claude Sonnet 5.5. Connect an Anthropic key first.",
    );

    const card = screen.getByRole("region", { name: "Anthropic" });
    await user.type(within(card).getByLabelText("API key"), "sk-ant-test-a7c1");
    await user.click(within(card).getByRole("button", { name: "Connect key" }));
    await waitFor(() => expect(within(choice).getByRole("radio", { name: /^Anthropic/ })).toBeEnabled());
    await user.click(within(choice).getByRole("radio", { name: /^Anthropic/ }));

    await waitFor(() => expect(within(choice).getByRole("radio", { name: /^Anthropic/ })).toBeChecked());
    expect(backend.sent.at(-1)).toEqual({
      method: "POST",
      path: "/api/auth/provider/preferences",
      body: { summarization_provider: "anthropic" },
    });
  });

  it("says summaries go back to OpenAI when the chosen Anthropic key is removed", async () => {
    const user = userEvent.setup();
    serveProvider({ ...BOTH_KEYS, summarization_provider: "anthropic" });
    await renderPage();
    const card = screen.getByRole("region", { name: "Anthropic" });

    await user.click(within(card).getByRole("button", { name: "Remove key…" }));
    const dialog = screen.getByRole("dialog", { name: "Remove your Anthropic key?" });
    expect(dialog).toHaveTextContent("New summaries go back to OpenAI, using your OpenAI key.");
    await user.click(within(dialog).getByRole("button", { name: "Remove key" }));

    const choice = screen.getByRole("group", { name: "Summaries use" });
    await waitFor(() => expect(within(choice).getByRole("radio", { name: /^OpenAI/ })).toBeChecked());
    expect(within(choice).getByRole("radio", { name: /^Anthropic/ })).toBeDisabled();
  });

  it("names the provider that still writes when an unchosen Gemini key is removed", async () => {
    const user = userEvent.setup();
    serveProvider({
      ...BOTH_KEYS,
      gemini_credential: { ...ANTHROPIC_KEY, provider: "gemini" },
      summarization_provider: "anthropic",
    });
    await renderPage();
    const card = screen.getByRole("region", { name: "Gemini" });

    await user.click(within(card).getByRole("button", { name: "Remove key…" }));
    const dialog = screen.getByRole("dialog", { name: "Remove your Gemini key?" });
    await user.click(within(dialog).getByRole("button", { name: "Remove key" }));

    await waitFor(() => expect(within(card).getByText(/Your Gemini key was removed/)).toBeVisible());
    expect(card).toHaveTextContent("Summaries use Anthropic.");
    expect(card).not.toHaveTextContent("Summaries use OpenAI.");
  });

  it("shows a refused Anthropic key as the choice and lets the reader switch to OpenAI", async () => {
    const user = userEvent.setup();
    const backend = serveProvider({
      ...BOTH_KEYS,
      anthropic_credential: { ...ANTHROPIC_KEY, status: "invalid" },
      gemini_credential: null,
      summarization_provider: "anthropic",
    });
    await renderPage();
    const choice = screen.getByRole("group", { name: "Summaries use" });
    const anthropic = within(choice).getByRole("radio", { name: /^Anthropic/ });
    expect(anthropic).toBeChecked();
    expect(anthropic).toBeEnabled();
    expect(anthropic).toHaveAccessibleDescription(
      "Claude Sonnet 5.5. Saving is paused until you replace your Anthropic key or choose OpenAI.",
    );

    await user.click(within(choice).getByRole("radio", { name: /^OpenAI/ }));

    await waitFor(() => expect(within(choice).getByRole("radio", { name: /^OpenAI/ })).toBeChecked());
    expect(within(choice).getByRole("radio", { name: /^Anthropic/ })).toBeDisabled();
    expect(backend.sent.at(-1)).toEqual({
      method: "POST",
      path: "/api/auth/provider/preferences",
      body: { summarization_provider: "openai" },
    });
  });

  it("keeps OpenAI chosen and reads the keys again when the backend refuses Anthropic", async () => {
    const user = userEvent.setup();
    // The Anthropic key was removed in another tab after this page read it.
    const backend = serveProvider(BOTH_KEYS, (request) => {
      if (request.path !== "/api/auth/provider/preferences") return undefined;
      backend.replace(OPENAI_ONLY);
      return Response.json({ error: "anthropic key required", code: "anthropic_key_required" }, { status: 400 });
    });
    await renderPage();
    const choice = screen.getByRole("group", { name: "Summaries use" });

    await user.click(within(choice).getByRole("radio", { name: /^Anthropic/ }));

    expect(await within(choice).findByRole("alert")).toHaveTextContent(
      "Your choice wasn't saved. Connect an Anthropic key first.",
    );
    expect(within(choice).getByRole("radio", { name: /^OpenAI/ })).toBeChecked();
    await waitFor(() => expect(within(choice).getByRole("radio", { name: /^Anthropic/ })).toBeDisabled());
    expect(backend.settingsReads).toBe(2);
  });
});

describe("failure copy", () => {
  // A failed manifest names the provider whose key failed (gh341.15.4); one
  // written before that names none, and OpenAI's was the only key there was.
  it.each([
    { provider: undefined, headline: "Your OpenAI key needs replacing." },
    { provider: "openai", headline: "Your OpenAI key needs replacing." },
    { provider: "anthropic", headline: "Your Anthropic key needs replacing." },
  ])("names the provider of a rejected key ($provider)", ({ provider, headline }) => {
    const failure = categorize({
      code: "provider_key_invalid",
      message: "the provider rejected the key; replace it, then retry",
      stage: "summarize",
      retryable: false,
      http_status: 401,
      ...(provider === undefined ? {} : { provider }),
    });

    expect({ headline: failure.headline, settings: failure.settings }).toEqual({ headline, settings: "Replace key" });
  });
});

describe("provider page token usage refusal", () => {
  // Goal (REL-95 piece 1): a refused token read takes over the page like any refused account read.
  it("shows the no-access page when the token usage read is refused after settings succeed", async () => {
    const backend = serveProvider(OPENAI_ONLY);
    const settled = vi.mocked(globalThis.fetch);
    vi.stubGlobal("fetch", vi.fn(async (input: Request) => {
      const request = input instanceof Request ? input : new Request(input);
      if (new URL(request.url).pathname === "/api/auth/provider/token-usage") {
        return Response.json({ error: "forbidden" }, { status: 403 });
      }
      return settled(input);
    }));
    installDialog();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    queryClient.setQueryData(whoamiQueryKey, IDENTITY);
    const rootRoute = createRootRoute({ component: () => <Outlet /> });
    const pageRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: ProviderPage });
    const router = createRouter({ routeTree: rootRoute.addChildren([pageRoute]), history: createMemoryHistory({ initialEntries: ["/"] }) });
    await router.load();
    render(<QueryClientProvider client={queryClient}><RouterProvider router={router} /></QueryClientProvider>);
    await waitFor(() => expect(backend.settingsReads).toBeGreaterThan(0));
    expect(await screen.findByText(/don't have access/i)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "OpenAI" })).toBeNull();
  });
});
