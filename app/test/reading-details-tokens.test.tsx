import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import pack from "../e2e/fixtures/fixture-pack.json" with { type: "json" };
import { ReadingDetails } from "../src/components/ReadingDetails";
import { whoamiQueryKey, type Identity } from "../src/identity";
import type { Reading } from "../src/reading";

// Goal (REL-95 piece 1): Details shows a reading's token totals, asks once when it
// is first opened on a visit, so a judgement made since an earlier visit shows,
// and never asks again on toggling.

const IDENTITY: Identity = {
  tenant_id: "usr_a", user_id: "usr_a", principal: "session", tenant_data_plane: true,
  needs_provider_key: false, email: "a@example.com", csrf_token: "csrf-a",
};
const READING = { id: "rd_FXATTENT01", url: "https://fieldnotes.example/a", status: "ready" } as Reading;

const diagnosticsWith = (inputTokens: number) => ({
  ...pack.diagnostics.rd_FXATTENT01,
  model_calls: [{
    step: "summarize", provider: "openai", model: "gpt-5.6-terra", calls: 1, unreported_calls: 0,
    input_tokens: inputTokens, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 10, reasoning_tokens: 0,
    charged_microdollars: 100,
  }],
});

function newVisit(client: QueryClient) {
  return render(
    <QueryClientProvider client={client}>
      <ReadingDetails reading={READING} />
    </QueryClientProvider>,
  );
}

afterEach(() => vi.unstubAllGlobals());

describe("reading details tokens", () => {
  it("shows a total changed since the last visit on the first opening, and does not ask again on toggling", async () => {
    let total = 1_111;
    const fetchFn = vi.fn(async () => Response.json(diagnosticsWith(total)));
    vi.stubGlobal("fetch", fetchFn);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(whoamiQueryKey, IDENTITY);
    const user = userEvent.setup();

    const first = newVisit(client);
    await user.click(screen.getByText("Details"));
    expect(await screen.findByText(/1,111/)).toBeTruthy();
    first.unmount();

    // A judgement spends more tokens between visits; the cached answer is from the earlier visit.
    total = 2_222;
    newVisit(client);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    await user.click(screen.getByText("Details"));
    expect(await screen.findByText(/2,222/)).toBeTruthy();
    expect(fetchFn).toHaveBeenCalledTimes(2);

    await user.click(screen.getByText("Details"));
    await user.click(screen.getByText("Details"));
    await user.click(screen.getByText("Details"));
    await waitFor(() => expect(screen.getByText(/2,222/)).toBeTruthy());
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });
});
