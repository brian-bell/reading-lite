import type { QueryClient } from "@tanstack/react-query";
import { consentFromResponse, connectReadFromResponse, type ConnectReadOutcome, type ConsentOutcome } from "../oauth";
import { apiFetch, forbiddenOrSwitched } from "./client";
import { EXPECTED_TENANT_HEADER } from "./readings";

// Same-origin /api/oauth/* with the session cookie, pinned to the account the
// page was rendered for, as the token routes are (api/tokens.ts). Both routes
// are session-only; a write's 403 is read twice because CSRF is checked before
// the tenant pin.

function pin(expectedTenant: string | undefined): HeadersInit {
  return expectedTenant === undefined ? {} : { [EXPECTED_TENANT_HEADER]: expectedTenant };
}

async function jsonOrNull(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export async function fetchConnectRequest(
  queryClient: QueryClient,
  request: string,
  expectedTenant: string | undefined,
): Promise<ConnectReadOutcome> {
  const response = await apiFetch(queryClient, `/api/oauth/request?request=${encodeURIComponent(request)}`, {
    headers: pin(expectedTenant),
  });
  return connectReadFromResponse(response.status, await jsonOrNull(response));
}

export async function sendConsent(
  queryClient: QueryClient,
  body: { request: string; decision: "allow" | "deny"; scopes?: string[] },
  expectedTenant: string | undefined,
): Promise<ConsentOutcome> {
  const response = await apiFetch(queryClient, "/api/oauth/consent", {
    method: "POST",
    headers: { "content-type": "application/json", ...pin(expectedTenant) },
    body: JSON.stringify(body),
  });
  const outcome = consentFromResponse(response.status, await jsonOrNull(response));
  return outcome.kind === "forbidden" ? forbiddenOrSwitched(queryClient) : outcome;
}
