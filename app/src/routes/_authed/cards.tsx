import { createFileRoute, redirect } from "@tanstack/react-router";
import { CardsPage } from "../../components/CardsPage";
import { parseCardParam } from "../../cards";
import { cardsHeaderCollapsed, savedCard } from "../../cards-query";
import { loadLibraryPage } from "../../library-query";
import { snapOffset } from "../../library-search";

export const Route = createFileRoute("/_authed/cards")({
  validateSearch: (s: Record<string, unknown>): { card?: string } => (typeof s.card === "string" ? { card: s.card } : {}),
  beforeLoad: () => ({ headerCollapsed: cardsHeaderCollapsed() }),
  loaderDeps: ({ search }) => ({ card: search.card }),
  loader: async ({ context, deps }) => {
    // A bare /cards opens where the reader left off.
    if (deps.card === undefined) {
      const card = await savedCard(context.queryClient);
      if (card !== undefined) throw redirect({ to: "/cards", search: { card: String(card) }, replace: true });
    }
    return loadLibraryPage(context.queryClient, { offset: snapOffset(String(parseCardParam(deps.card) - 1)) });
  },
  head: () => ({ meta: [{ title: "Cards · Reading Lite" }] }),
  component: () => <CardsPage search={Route.useSearch()} headerCollapsed={Route.useRouteContext().headerCollapsed} />,
});
