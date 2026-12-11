import { createFileRoute } from "@tanstack/react-router";
import { ThreadPage } from "../../components/ThreadsPage";
import { whoamiQueryKey, type Identity } from "../../identity";
import { threadQueryOptions } from "../../threads-query";

// One thread (reading-lite-kl7y.3): the thread containing reading `$id`, so a
// link by any member's id survives a change of oldest reading. Not nested
// under /threads's page, which is the list. Server-rendered from that one
// thread's read (reading-lite-kl7y.12), not the library's.
export const Route = createFileRoute("/_authed/threads_/$id")({
  loader: ({ context, params }) => {
    const identity = context.queryClient.getQueryData<Identity | null>(whoamiQueryKey);
    return context.queryClient.prefetchQuery(threadQueryOptions(context.queryClient, identity, params.id));
  },
  head: () => ({ meta: [{ title: "Thread · Reading Lite" }] }),
  component: ThreadRoute,
});

function ThreadRoute() {
  const { id } = Route.useParams();
  return <ThreadPage id={id} />;
}
