import { QueryClient, QueryClientProvider, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
  useRouterState,
} from "@tanstack/react-router";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { DeskInboxSection } from "../src/components/DeskInbox";
import { accountViewOf } from "../src/account-state";
import { whoamiQueryKey, type Identity } from "../src/identity";
import { deskInboxFold, type InboxItemMeta } from "../src/inbox";
import { inboxQueryOptions } from "../src/inbox-query";

const ITEM: InboxItemMeta = {
  id: "in_1",
  url: "https://example.com/note",
  title: "Amber",
  markdown_bytes: 13,
  created_at: "2026-10-01T00:00:00.000Z",
  updated_at: "2026-10-02T00:00:00.000Z",
};

function identity(): Identity {
  return {
    tenant_id: "usr_a",
    user_id: "usr_a",
    principal: "session",
    tenant_data_plane: true,
    email: "a@example.com",
    csrf_token: "csrf-a",
  };
}

function itemBody(markdown: string) {
  return { ...ITEM, markdown, markdown_bytes: markdown.length };
}

function renderRow() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  queryClient.setQueryData(whoamiQueryKey, identity());
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: DeskRow,
  });
  const inboxRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/inbox",
    component: () => <p>All inbox</p>,
  });
  const inboxItemRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/inbox/$id",
    component: () => <p>Inbox item</p>,
  });
  const readingRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/readings/$id",
    component: OpenedReading,
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute, inboxRoute, inboxItemRoute, readingRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

function OpenedReading() {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  return <p>Opened {pathname.split("/").pop()}</p>;
}

// A stable component, as the page's DeskSection is: a new one per render would
// remount every row.
function TestSection({ title, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <ul>{children}</ul>
    </section>
  );
}

// The fold comes from the inbox read, as the Desk page's does, so an add that
// takes the item out of the inbox takes its row off the page.
function DeskRow() {
  const queryClient = useQueryClient();
  const inbox = useQuery(inboxQueryOptions(queryClient, identity()));
  return (
    <DeskInboxSection
      fold={deskInboxFold(accountViewOf({ data: inbox.data, error: inbox.error, fetchStatus: inbox.fetchStatus }))}
      onRetry={() => undefined}
      Section={TestSection}
    />
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const SECOND: InboxItemMeta = { ...ITEM, id: "in_2", title: "Birch", url: "https://example.com/birch" };

function stubPromote(status: number, body: unknown, staged: InboxItemMeta[] = [ITEM]) {
  let itemReads = 0;
  let items = staged;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (request: Request) => {
      const path = new URL(request.url).pathname;
      if (request.method === "GET" && path === "/api/inbox/in_1") {
        itemReads += 1;
        const markdown = itemReads === 1 ? "Original note" : "Restaged note";
        return new Response(JSON.stringify(itemBody(markdown)), { status: 200 });
      }
      if (request.method === "POST" && path === "/api/inbox/in_1/promote") {
        if (status === 202 || status === 200) items = items.filter((item) => item.id !== "in_1");
        return new Response(JSON.stringify(body), { status });
      }
      if (request.method === "DELETE" && path.startsWith("/api/inbox/")) {
        items = items.filter((item) => item.id !== path.split("/").pop());
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ items }), { status: 200 });
    }),
  );
  return {
    reads: () => itemReads,
  };
}

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal() {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function close(returnValue?: string) {
    if (returnValue !== undefined) this.returnValue = returnValue;
    this.open = false;
    this.dispatchEvent(new Event("close"));
  };
});

describe("desk inbox writes", () => {
  it("announces a refused add in a status region that was already on the row", async () => {
    stubPromote(429, { limit: "hourly" });
    renderRow();
    expect(await screen.findByText("Original note")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("");
    fireEvent.click(screen.getByRole("button", { name: "Add to library" }));
    expect(await screen.findByRole("status")).toHaveTextContent("You've reached the hourly reading limit.");
  });

  it("reads the item again when a refused add leaves it in the inbox", async () => {
    const fetchLog = stubPromote(429, { limit: "hourly" });
    renderRow();
    expect(await screen.findByText("Original note")).toBeVisible();
    const readsAtClick = fetchLog.reads();
    fireEvent.click(screen.getByRole("button", { name: "Add to library" }));
    expect(await screen.findByText("Restaged note")).toBeVisible();
    expect(fetchLog.reads()).toBe(readsAtClick + 1);
  });

  // Source: the captain's ask that Add to library on a Desk inbox item keeps
  // the reader on the Desk, with a line naming the reading and an Open link.
  it("stays on the Desk after an add, and names the reading with a link to it", async () => {
    stubPromote(202, { id: "rd_new" });
    renderRow();
    fireEvent.click(await screen.findByRole("button", { name: "Add to library" }));
    expect(await screen.findByText("Added Amber to your library.")).toBeVisible();
    expect(screen.getByRole("link", { name: "Open" })).toHaveAttribute("href", "/readings/rd_new");
    expect(screen.queryByRole("button", { name: "Add to library" }), "the item left the inbox").toBeNull();
    expect(screen.queryByText(/^Opened /), "no navigation to the reading").toBeNull();
  });

  it.each([
    ["ready", "Amber is already in your library."],
    ["pending", "Amber is already saved and still processing."],
  ])("says so when the URL is already a %s reading", async (status, sentence) => {
    stubPromote(200, { id: "rd_old", status, url: ITEM.url });
    renderRow();
    fireEvent.click(await screen.findByRole("button", { name: "Add to library" }));
    expect(await screen.findByText(sentence)).toBeVisible();
    expect(screen.getByRole("link", { name: "Open" })).toHaveAttribute("href", "/readings/rd_old");
  });

  it("moves focus to the next item's Add to library, else to Open", async () => {
    stubPromote(202, { id: "rd_new" }, [ITEM, SECOND]);
    renderRow();
    const adds = await screen.findAllByRole("button", { name: "Add to library" });
    fireEvent.click(adds[0]!);
    await screen.findByText("Added Amber to your library.");
    await waitFor(() => expect(screen.getByRole("button", { name: "Add to library" })).toHaveFocus());
    expect(screen.getByText("Birch")).toBeVisible();
  });

  it("keeps the line, and focuses Open, when the add empties the inbox", async () => {
    stubPromote(202, { id: "rd_new" });
    renderRow();
    fireEvent.click(await screen.findByRole("button", { name: "Add to library" }));
    await screen.findByText("Added Amber to your library.");
    await waitFor(() => expect(screen.getByRole("link", { name: "Open" })).toHaveFocus());
    expect(screen.getByRole("region", { name: "Inbox" }), "the section stays drawn").toBeVisible();
  });

  it("clears the line when the next write is a discard", async () => {
    stubPromote(202, { id: "rd_new" }, [ITEM, SECOND]);
    renderRow();
    fireEvent.click((await screen.findAllByRole("button", { name: "Add to library" }))[0]!);
    await screen.findByText("Added Amber to your library.");
    fireEvent.click(screen.getByRole("button", { name: "Discard…" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.queryByText("Added Amber to your library.")).toBeNull());
  });
});
