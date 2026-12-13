import { createFileRoute } from "@tanstack/react-router";
import { DeskHome } from "../../components/DeskPage";
import { loadDeskPage } from "../../desk-query";

export const Route = createFileRoute("/_authed/desk")({
  loader: ({ context }) => loadDeskPage(context.queryClient),
  head: () => ({ meta: [{ title: "Desk · Reading Lite" }] }),
  component: DeskRoute,
});

function DeskRoute() {
  return <DeskHome visit={Route.useLoaderData()} />;
}
