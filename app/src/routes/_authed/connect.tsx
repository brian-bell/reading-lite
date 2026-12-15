import { createFileRoute } from "@tanstack/react-router";
import { ConnectPage } from "../../components/ConnectPage";

// The approve page of ReadingLite's OAuth server (ADR 0007). An app such as
// ChatGPT or Claude sends the person here from /authorize with a signed
// request. Under the signed-in guard, so signed out goes through the email
// link and returns with the request intact (auth/return-path.ts).
export const Route = createFileRoute("/_authed/connect")({
  validateSearch: (search: Record<string, unknown>): { request?: string } => ({
    request: typeof search.request === "string" ? search.request : undefined,
  }),
  head: () => ({ meta: [{ title: "Connect an app · Reading Lite" }] }),
  component: ConnectRoute,
});

function ConnectRoute() {
  const { request } = Route.useSearch();
  return <ConnectPage request={request} />;
}
