import { describe, expect, it } from "vitest";
import { locateCard, parseCardParam, parseCardPlace, readCardCookie, serializeCardCookie, type PlacePage } from "../src/cards";

// The cards page's saved place: `rl_card` holds `N.readingId`, and a reading
// that moved is looked for on up to five list pages before the nearest card
// is used.

const ids = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `rd_${from + i}`);

function list(order: string[]) {
  const reads: number[] = [];
  const readPage = async (offset: number): Promise<PlacePage> => {
    reads.push(offset);
    return { offset, ids: order.slice(offset, offset + 20), total: order.length };
  };
  return { readPage, reads };
}

describe("card cookie", () => {
  it("round-trips through a cookie header", () => {
    const cookie = serializeCardCookie({ card: 42, id: "rd_AbC-1" }, { secure: true });
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Secure");
    const value = readCardCookie(`theme=dark; ${cookie.split(";")[0]}`);
    expect(parseCardPlace(value)).toEqual({ card: 42, id: "rd_AbC-1" });
  });

  it.each(["", "0.rd_1", "x.rd_1", "5.", "5.rd 1", "5.rd_1.extra", "1234567.rd_1"])("refuses %j", (value) => {
    expect(parseCardPlace(value)).toBeUndefined();
  });

  it.each([
    [undefined, 1],
    ["0", 1],
    ["-3", 1],
    ["abc", 1],
    ["7", 7],
  ])("reads the card parameter %j as %i", (raw, card) => {
    expect(parseCardParam(raw)).toBe(card);
  });
});

describe("locateCard", () => {
  const order = ids(0, 130);

  it("keeps the card when the reading is still there, reading one page", async () => {
    const { readPage, reads } = list(order);
    expect(await locateCard({ card: 45, id: "rd_44" }, readPage)).toBe(45);
    expect(reads).toEqual([40]);
  });

  it("follows a reading that moved to the next page", async () => {
    const moved = [...ids(0, 30), "rd_new1", "rd_new2", ...ids(30, 130)];
    const { readPage } = list(moved);
    expect(await locateCard({ card: 38, id: "rd_37" }, readPage)).toBe(40);
  });

  it("follows a reading that moved to the previous page", async () => {
    const moved = ids(0, 130).filter((id) => id !== "rd_5");
    const { readPage } = list(moved);
    expect(await locateCard({ card: 21, id: "rd_20" }, readPage)).toBe(20);
  });

  it("stops after five pages and takes the nearest card the list still has", async () => {
    const short = ids(0, 130).filter((id) => id !== "rd_100");
    const { readPage, reads } = list(short);
    expect(await locateCard({ card: 130, id: "rd_gone" }, readPage)).toBe(129);
    expect(reads.length).toBeLessThanOrEqual(5);
  });

  it("keeps the saved number when a page cannot be read", async () => {
    expect(await locateCard({ card: 30, id: "rd_29" }, async () => undefined)).toBe(30);
  });
});
