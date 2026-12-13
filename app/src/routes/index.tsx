import { createFileRoute, redirect } from "@tanstack/react-router";
import { identityOf } from "../auth/guards";
import { savedCard } from "../cards-query";
import { LandingPage } from "../components/LandingPage";
import { needsProviderKey } from "../identity";
import { libraryQueryOptions } from "../library-query";
import { hasLibraryParams } from "../library-search";
import { FIRST_LIBRARY_PAGE, libraryEmptinessOf } from "../onboarding";

export const Route = createFileRoute("/")({
  beforeLoad: async ({ context, search }) => {
    if (hasLibraryParams(search)) throw redirect({ to: "/library", search, replace: true });
    const { queryClient } = context;
    const identity = await identityOf(queryClient);
    if (identity === null) return;
    if (identity && needsProviderKey(identity)) {
      const first = await queryClient.fetchQuery(libraryQueryOptions(queryClient, FIRST_LIBRARY_PAGE, identity)).catch(() => undefined);
      if (libraryEmptinessOf(first, first === undefined) === "empty") throw redirect({ to: "/desk", replace: true });
    }
    const card = await savedCard(queryClient);
    throw redirect({ to: "/cards", search: card === undefined ? {} : { card: String(card) }, replace: true });
  },
  head: () => ({ meta: [{ title: "Reading Lite" }] }),
  component: LandingPage,
});
