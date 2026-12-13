import { LIBRARY_PAGE_SIZE } from "./library-search";

// The cards page's place. `?card=N` (1-based, newest first) is the card
// shown; `rl_card` remembers `N.readingId` so opening /cards without a card
// returns to where the reader left off, even after the list has shifted. Like
// rl_visit (desk.ts) it is a first-party cookie with no identity.

export const CARD_COOKIE = "rl_card";
const ONE_YEAR_SECONDS = 60 * 60 * 24 * 365;
/** Pages searched for a reading that moved, the page its old place was on included. */
export const PLACE_SEARCH_PAGES = 5;

export interface CardPlace {
  card: number;
  id: string;
}

export function parseCardParam(raw: string | undefined): number {
  const n = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(n) && n >= 1 ? n : 1;
}

export function parseCardPlace(value: string | null | undefined): CardPlace | undefined {
  const match = /^(\d{1,6})\.([A-Za-z0-9_-]{1,64})$/.exec(value?.trim() ?? "");
  if (!match) return undefined;
  const card = Number(match[1]);
  return card >= 1 ? { card, id: match[2]! } : undefined;
}

export function readCardCookie(header: string | null | undefined): string | undefined {
  for (const part of (header ?? "").split(";")) {
    const separator = part.indexOf("=");
    if (separator !== -1 && part.slice(0, separator).trim() === CARD_COOKIE) return part.slice(separator + 1).trim();
  }
  return undefined;
}

export function serializeCardCookie(place: CardPlace, { secure }: { secure: boolean }): string {
  const cookie = `${CARD_COOKIE}=${place.card}.${place.id}; Path=/; Max-Age=${ONE_YEAR_SECONDS}; SameSite=Lax`;
  return secure ? `${cookie}; Secure` : cookie;
}

export function clearCardCookie(): void {
  if (typeof document === "undefined") return;
  document.cookie = `${CARD_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`;
}

export interface PlacePage {
  offset: number;
  ids: readonly string[];
  total?: number;
}

/**
 * The card a saved place now belongs to. The reading's own page first, then
 * the pages either side of it, up to PLACE_SEARCH_PAGES; a reading not found
 * leaves the reader at the nearest card the list still has.
 */
export async function locateCard(
  saved: CardPlace,
  readPage: (offset: number) => Promise<PlacePage | undefined>,
): Promise<number> {
  const home = Math.floor((saved.card - 1) / LIBRARY_PAGE_SIZE) * LIBRARY_PAGE_SIZE;
  let total: number | undefined;
  for (let step = 0; step < PLACE_SEARCH_PAGES; step++) {
    const offset = home + (step % 2 === 1 ? 1 : -1) * Math.ceil(step / 2) * LIBRARY_PAGE_SIZE;
    if (offset < 0 || (total !== undefined && offset >= total)) continue;
    const page = await readPage(offset);
    if (!page) return saved.card;
    total = page.total ?? total;
    const at = page.ids.indexOf(saved.id);
    if (at !== -1) return page.offset + at + 1;
  }
  return total === undefined ? saved.card : Math.max(1, Math.min(saved.card, total));
}
