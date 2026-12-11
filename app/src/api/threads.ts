import type { QueryClient } from "@tanstack/react-query";
import { threadFromResponse, threadsFromResponse, type ThreadResult, type ThreadsResult } from "../threads";
import { apiFetch } from "./client";
import { EXPECTED_TENANT_HEADER } from "./readings";

// Browser path for the thread reads: same-origin GET /api/threads and
// GET /api/threads/:id with the session cookie (ADR 0003). Server renders
// read the same endpoints through the backend entrypoint, and both map the
// response with threads.ts.

async function getJson(
  queryClient: QueryClient,
  path: string,
  expectedTenant: string | undefined,
  signal?: AbortSignal,
): Promise<{ status: number; body: unknown }> {
  const response = await apiFetch(queryClient, path, {
    headers: expectedTenant === undefined ? {} : { [EXPECTED_TENANT_HEADER]: expectedTenant },
    ...(signal === undefined ? {} : { signal }),
  });
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // Non-JSON: the mapping decides from the status.
  }
  return { status: response.status, body };
}

export async function fetchThreads(
  queryClient: QueryClient,
  expectedTenant: string | undefined,
  signal?: AbortSignal,
): Promise<ThreadsResult> {
  const { status, body } = await getJson(queryClient, "/api/threads", expectedTenant, signal);
  return threadsFromResponse(status, body);
}

export async function fetchThread(
  queryClient: QueryClient,
  id: string,
  expectedTenant: string | undefined,
  signal?: AbortSignal,
): Promise<ThreadResult> {
  const { status, body } = await getJson(queryClient, `/api/threads/${encodeURIComponent(id)}`, expectedTenant, signal);
  return threadFromResponse(status, body);
}
