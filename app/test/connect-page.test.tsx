import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRoute, createRoute, createRouter, Outlet, RouterProvider } from "@tanstack/react-router";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectPage } from "../src/components/ConnectPage";
import { whoamiQueryKey, type Identity } from "../src/identity";
import { SCOPE_WORDS } from "../src/oauth";

// The real query reads identity through a server-or-client split that has no
// server in jsdom; this keeps its key and options and reads the browser path.
vi.mock("../src/identity-query", async () => {
  const { queryOptions } = await import("@tanstack/react-query");
  const { fetchIdentity } = await import("../src/api/client");
  const { whoamiQueryKey } = await import("../src/identity");
  return {
    whoamiQueryOptions: () =>
      queryOptions({ queryKey: whoamiQueryKey, queryFn: ({ signal }) => fetchIdentity(signal), staleTime: Infinity, retry: false }),
  };
});

// The OAuth approve page (ADR 0007). The backend verifies the signed
// request and issues the redirect; this page shows what it was told, sends the
// person's choice, and follows the answer. Intent: the page names the app and
// the destination, sends only ticked scopes, offers a fresh sign-in that comes
// back to this request, and never navigates anywhere the backend did not name.

const IDENTITY: Identity = {
  tenant_id: "usr_a",
  user_id: "usr_a",
  principal: "session",
  tenant_data_plane: true,
  needs_provider_key: false,
  email: "a@example.com",
  csrf_token: "csrf-a",
};

const REQUEST = "rlr1.signed.0f";
const ALL_SCOPES = ["readings:read", "readings:write", "readings:import", "readings:delete"];
const READ = {
  client_name: "ChatGPT",
  destination: "chatgpt.com",
  scopes: ALL_SCOPES,
  recent_auth: true,
  at_key_limit: false,
};
const CALLBACK = "https://chatgpt.com/connector_platform_oauth_redirect?code=abc&state=s&iss=https%3A%2F%2Freadinglite.ai";

interface Backend {
  whoamiStatus: number;
  consents: unknown[];
  assign: ReturnType<typeof vi.fn>;
}

function serve(read: { status: number; json: unknown }, consent = { status: 200, json: { redirect: CALLBACK } }): Backend {
  const backend: Backend = { whoamiStatus: 200, consents: [], assign: vi.fn() };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: Request) => {
      const request = input instanceof Request ? input : new Request(input);
      const path = new URL(request.url).pathname;
      if (path === "/api/oauth/request") return Response.json(read.json, { status: read.status });
      if (path === "/api/oauth/consent") {
        backend.consents.push(await request.json());
        return Response.json(consent.json, { status: consent.status });
      }
      if (path === "/api/whoami") return backend.whoamiStatus === 200 ? Response.json(IDENTITY) : new Response("down", { status: backend.whoamiStatus });
      return new Response("unexpected", { status: 500 });
    }),
  );
  vi.stubGlobal("location", { ...window.location, assign: backend.assign });
  return backend;
}

async function renderPage(request: string | null = REQUEST, { identityKnown = true } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  if (identityKnown) queryClient.setQueryData(whoamiQueryKey, IDENTITY);
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const pageRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: () => <ConnectPage request={request ?? undefined} /> });
  const router = createRouter({
    routeTree: rootRoute.addChildren([pageRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("connect page", () => {
  it("names the app and the destination and sends only the ticked scopes", async () => {
    const user = userEvent.setup();
    const backend = serve({ status: 200, json: READ });
    await renderPage();
    await screen.findByRole("heading", { name: "Connect ChatGPT to Reading Lite" });
    expect(screen.getByText("chatgpt.com").tagName).toBe("STRONG");
    expect(screen.getAllByRole("checkbox").every((box) => (box as HTMLInputElement).checked)).toBe(true);

    await user.click(screen.getByRole("checkbox", { name: "Delete readings" }));
    await user.click(screen.getByRole("button", { name: "Allow" }));
    await waitFor(() => expect(backend.assign).toHaveBeenCalledWith(CALLBACK));
    expect(backend.consents).toEqual([
      { request: REQUEST, decision: "allow", scopes: ["readings:read", "readings:write", "readings:import"] },
    ]);
  });

  it("offers a retry when identity cannot be read, then shows the same request", async () => {
    const user = userEvent.setup();
    const backend = serve({ status: 200, json: READ });
    backend.whoamiStatus = 500;
    await renderPage(REQUEST, { identityKnown: false });
    expect(await screen.findByText("We couldn’t check whether you’re signed in.")).toBeTruthy();
    backend.whoamiStatus = 200;
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByRole("heading", { name: "Connect ChatGPT to Reading Lite" });
  });

  it("sends a reader who turns out to be signed out to sign-in, back to the same request", async () => {
    const user = userEvent.setup();
    const backend = serve({ status: 200, json: READ });
    backend.whoamiStatus = 500;
    await renderPage(REQUEST, { identityKnown: false });
    await screen.findByText("We couldn’t check whether you’re signed in.");
    backend.whoamiStatus = 401;
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() =>
      expect(backend.assign).toHaveBeenCalledWith(`/login?next=${encodeURIComponent(`/connect?request=${REQUEST}`)}`),
    );
  });

  it("discloses the key's account access whatever permissions were asked for", async () => {
    serve({ status: 200, json: { ...READ, scopes: ["readings:delete"] } });
    await renderPage();
    expect(await screen.findByText(/it can also read your account email and list or revoke your browser sign-ins/)).toBeTruthy();
  });

  it("names a native app by what the backend sent, not as a website", async () => {
    serve({ status: 200, json: { ...READ, client_name: "Cursor", destination: "cursor:// app" } });
    await renderPage();
    expect((await screen.findByText("cursor:// app")).tagName).toBe("STRONG");
  });

  it("cancels with a deny the backend turns into access_denied", async () => {
    const user = userEvent.setup();
    const denied = "https://chatgpt.com/connector_platform_oauth_redirect?error=access_denied&state=s";
    const backend = serve({ status: 200, json: READ }, { status: 200, json: { redirect: denied } });
    await renderPage();
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(backend.assign).toHaveBeenCalledWith(denied));
    expect(backend.consents).toEqual([{ request: REQUEST, decision: "deny" }]);
  });

  it("asks for no approval with nothing ticked", async () => {
    const user = userEvent.setup();
    const backend = serve({ status: 200, json: { ...READ, scopes: ["readings:read"] } });
    await renderPage();
    await user.click(await screen.findByRole("checkbox", { name: SCOPE_WORDS["readings:read"] }));
    await user.click(screen.getByRole("button", { name: "Allow" }));
    expect(await screen.findByText("Tick at least one permission, or cancel.")).toBeTruthy();
    expect(backend.consents).toEqual([]);
  });

  it("offers a fresh sign-in that returns to this request when the sign-in is older than 24 hours", async () => {
    const backend = serve({ status: 200, json: { ...READ, recent_auth: false } });
    await renderPage();
    const link = await screen.findByRole("link", { name: "Request a fresh sign-in link" });
    expect(link.getAttribute("href")).toBe(`/login?step_up=1&next=${encodeURIComponent(`/connect?request=${REQUEST}`)}`);
    expect((screen.getByRole("button", { name: "Allow" }) as HTMLButtonElement).disabled).toBe(true);
    expect(backend.consents).toEqual([]);
  });

  it("sends the person to the keys list instead of failing silently at 10 active keys", async () => {
    serve({ status: 200, json: { ...READ, at_key_limit: true } });
    await renderPage();
    const link = await screen.findByRole("link", { name: "Revoke one on your account page" });
    expect(link.getAttribute("href")).toBe("/account/security");
    expect((screen.getByRole("button", { name: "Allow" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it.each([
    ["a forged or expired request", { status: 400, json: { error: "invalid_request" } }],
  ])("shows %s as a request that cannot be approved", async (_label, read) => {
    serve(read);
    await renderPage();
    expect(await screen.findByRole("heading", { name: "This connection can't be approved." })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
  });

  it("shows the same page when the link carries no request", async () => {
    serve({ status: 200, json: READ });
    await renderPage(null);
    expect(await screen.findByRole("heading", { name: "This connection can't be approved." })).toBeTruthy();
  });
});
