import type { QueryClient } from "@tanstack/react-query";
import { deskFromResponse, type DeskResult } from "../desk";
import { apiFetch } from "./client";
import { EXPECTED_TENANT_HEADER } from "./readings";

// Browser path for the desk: same-origin /api/desk with the session cookie
// (ADR 0003), pinned to the account the page was rendered for.

function pinOf(expectedTenant: string | undefined): Record<string, string> {
  return expectedTenant === undefined ? {} : { [EXPECTED_TENANT_HEADER]: expectedTenant };
}

async function bodyOf(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    // Non-JSON: the mapping decides from the status.
    return null;
  }
}

export async function fetchDesk(
  queryClient: QueryClient,
  since: string | undefined,
  expectedTenant: string | undefined,
  signal?: AbortSignal,
): Promise<DeskResult> {
  const path = since === undefined ? "/api/desk" : `/api/desk?since=${encodeURIComponent(since)}`;
  const response = await apiFetch(queryClient, path, {
    headers: pinOf(expectedTenant),
    ...(signal === undefined ? {} : { signal }),
  });
  return deskFromResponse(response.status, await bodyOf(response));
}
