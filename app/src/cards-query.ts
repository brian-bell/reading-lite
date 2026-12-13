import type { QueryClient } from "@tanstack/react-query";
import { createIsomorphicFn } from "@tanstack/react-start";
import { getCookie } from "@tanstack/react-start/server";
import { identityOf } from "./auth/guards";
import { CARD_COOKIE, locateCard, parseCardPlace, readCardCookie } from "./cards";
import { libraryQueryOptions } from "./library-query";

export const cardsHeaderCollapsed = createIsomorphicFn()
  .server(() => getCookie("rl_cards_header") === "collapsed")
  .client(() => /(?:^|;\s*)rl_cards_header=collapsed/.test(document.cookie));

/** The `rl_card` cookie as this request or document carries it. */
const cardCookie = createIsomorphicFn()
  .server(() => getCookie(CARD_COOKIE))
  .client(() => readCardCookie(document.cookie));

/**
 * The card to open when the URL names none: where the reader left off, or
 * undefined for the newest. Reads nothing when no place was saved. A page that
 * cannot be read leaves the saved number, and the page shows its own state.
 */
export async function savedCard(queryClient: QueryClient): Promise<number | undefined> {
  const saved = parseCardPlace(cardCookie());
  if (!saved) return undefined;
  const identity = await identityOf(queryClient);
  if (!identity) return undefined;
  return locateCard(saved, async (offset) => {
    const result = await queryClient.fetchQuery(libraryQueryOptions(queryClient, { offset }, identity)).catch(() => undefined);
    if (result?.state !== "ready") return undefined;
    return { offset: result.page.offset, ids: result.page.readings.map((row) => row.id), total: result.page.total };
  });
}
