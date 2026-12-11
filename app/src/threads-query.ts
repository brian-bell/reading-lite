import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { createIsomorphicFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { fetchThread, fetchThreads } from "./api/threads";
import type { Identity } from "./identity";
import { expectedLayoutOf } from "./reading";
import {
  readThreadFromBackend,
  readThreadsFromBackend,
  threadQueryKey,
  threadsListQueryKey,
  type ThreadResult,
  type ThreadsResult,
} from "./threads";

// The thread queries, isomorphic like library-query.ts: on the server they
// read the backend entrypoint with this request's cookie, in the browser they
// call same-origin /api/threads. The Threads routes prefetch theirs in their
// loaders, so it is part of their server render; the reading page only
// observes its reading's thread, so there it is read in the browser after
// hydration and the reading's own render stays bounded.

const loadThreads = createIsomorphicFn()
  .server(async (_queryClient: QueryClient, expectedTenant: string | undefined, _signal?: AbortSignal) => {
    const { env } = await import("cloudflare:workers");
    return readThreadsFromBackend(env.BACKEND, getRequest(), expectedTenant);
  })
  .client((queryClient: QueryClient, expectedTenant: string | undefined, signal?: AbortSignal) =>
    fetchThreads(queryClient, expectedTenant, signal),
  );

const loadThread = createIsomorphicFn()
  .server(async (_queryClient: QueryClient, id: string, expectedTenant: string | undefined, _signal?: AbortSignal) => {
    const { env } = await import("cloudflare:workers");
    return readThreadFromBackend(env.BACKEND, getRequest(), id, expectedTenant);
  })
  .client((queryClient: QueryClient, id: string, expectedTenant: string | undefined, signal?: AbortSignal) =>
    fetchThread(queryClient, id, expectedTenant, signal),
  );

// Dehydrated with the Threads pages, so hydration asks nothing again. A
// finished attempt, on the reading page, the desk or a library row, and a
// started reprocess invalidate both (THREADS_QUERY_ROOT).

export function threadsQueryOptions(queryClient: QueryClient, identity: Identity | null | undefined) {
  const expectedTenant = expectedLayoutOf(identity);
  return queryOptions({
    queryKey: threadsListQueryKey,
    queryFn: ({ signal }): Promise<ThreadsResult> => loadThreads(queryClient, expectedTenant, signal),
    enabled: identity != null,
    staleTime: Infinity,
    retry: false,
  });
}

/** The thread containing reading `id`, whichever member it is. */
export function threadQueryOptions(queryClient: QueryClient, identity: Identity | null | undefined, id: string) {
  const expectedTenant = expectedLayoutOf(identity);
  return queryOptions({
    queryKey: threadQueryKey(id),
    queryFn: ({ signal }): Promise<ThreadResult> => loadThread(queryClient, id, expectedTenant, signal),
    enabled: identity != null,
    staleTime: Infinity,
    retry: false,
  });
}
