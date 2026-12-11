import { describe, expect, it } from "vitest";
import {
  standingAlone,
  tensionPairs,
  threadFor,
  threadsOf,
  type GraphEdge,
  type GraphReading,
  type ThreadGraph,
} from "../../src/modules/threads";
import type { TensionKind } from "../../src/schemas/manifest";

// The thread rules of docs/design/next-direction/design-spec.md (Threads and
// Tension pairs), each case a small graph of ready readings built here. That
// a pending or failed end joins nothing is the store's to decide, and
// test/integration/publication-guards.test.ts owns it.

const day = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString();

function r(id: string, n: number, tags?: string[]): GraphReading {
  return { id, url: `https://example.com/${id}`, title: `Title ${id}`, created_at: day(n), ...(tags ? { tags } : {}) };
}
const conn = (source_id: string, target_id: string): GraphEdge => ({ source_id, target_id, kind: "connection" });
const ten = (source_id: string, target_id: string, tension_kind: TensionKind, reason = "they disagree"): GraphEdge => ({
  source_id,
  target_id,
  kind: "tension",
  tension_kind,
  reason,
});
const graph = (readings: GraphReading[], edges: GraphEdge[] = []): ThreadGraph => ({ readings, edges });

/** A chain over `readings`, so they form one component. */
const chain = (readings: GraphReading[]) => readings.slice(1).map((reading, i) => conn(reading.id, readings[i]!.id));

/** `n` readings tagged `tag`, ids `${tag}00`…, created from day `from`. */
const tagged = (tag: string, n: number, from: number, tags: string[] = [tag]) =>
  Array.from({ length: n }, (_, i) => r(`${tag}${String(i).padStart(2, "0")}`, from + i, tags));

const shape = (g: ThreadGraph) =>
  threadsOf(g).map((thread) => ({
    id: thread.id,
    name: thread.name,
    readings: thread.readings.map((x) => x.id),
    tensions: thread.tension_count,
  }));

describe("threadsOf", () => {
  const twelve = [...tagged("a", 6, 0), ...tagged("b", 6, 10)];
  const thirteen = [...tagged("x", 6, 0), ...tagged("y", 4, 10), r("z00", 20, ["z"]), r("none", 21), r("both", 22, ["y", "x"])];

  it.each([
    ["a reading with no relationship stands alone", graph([r("a", 0)]), []],
    [
      "a one-sided connection joins its two readings, oldest first, named by their shared tag",
      graph([r("b", 2, ["attention"]), r("a", 1, ["attention", "craft"])], [conn("b", "a")]),
      [{ id: "a", name: "Attention", readings: ["a", "b"], tensions: 0 }],
    ],
    [
      "a tension joins its readings too, and counts once with both ends in the thread",
      graph([r("a", 0), r("b", 1)], [ten("a", "b", "supersedes"), ten("b", "a", "superseded_by")]),
      [{ id: "a", name: "Title a", readings: ["a", "b"], tensions: 1 }],
    ],
    [
      "an untagged thread is named by its oldest reading's title; equal times fall back to id",
      graph([r("m", 5), r("k", 5), r("q", 6)], [conn("m", "k"), conn("q", "m")]),
      [{ id: "k", name: "Title k", readings: ["k", "m", "q"], tensions: 0 }],
    ],
    [
      "a tag is named as a reader writes it, with its acronyms",
      graph(
        [
          r("a", 0, ["developer-tools"]),
          r("b", 1, ["developer-tools"]),
          r("c", 2, ["ai-safety"]),
          r("d", 3, ["ai-safety"]),
          r("e", 4, ["constructor-theory"]),
          r("f", 5, ["constructor-theory"]),
        ],
        [conn("b", "a"), conn("d", "c"), conn("f", "e")],
      ),
      [
        { id: "e", name: "Constructor theory", readings: ["e", "f"], tensions: 0 },
        { id: "c", name: "AI safety", readings: ["c", "d"], tensions: 0 },
        { id: "a", name: "Developer tools", readings: ["a", "b"], tensions: 0 },
      ],
    ],
    [
      "the shared tag most particular to the thread names it, not the library's broadest",
      graph([r("a", 0, ["ai", "evaluation"]), r("b", 1, ["ai", "evaluation"]), r("c", 2, ["ai"])], [conn("b", "a")]),
      [{ id: "a", name: "Evaluation", readings: ["a", "b"], tensions: 0 }],
    ],
    [
      "a tag most of the thread shares outranks a rarer one only some share",
      graph([r("a", 0, ["ai", "evaluation"]), r("b", 1, ["ai"]), r("c", 2, ["ai"])], [conn("b", "a")]),
      [{ id: "a", name: "AI", readings: ["a", "b"], tensions: 0 }],
    ],
    [
      "threads that would share a name add their next tag",
      graph(
        [r("a", 0, ["evaluation", "agents"]), r("b", 1, ["evaluation"]), r("c", 2, ["evaluation", "benchmarks"]), r("d", 3, ["evaluation"])],
        [conn("b", "a"), conn("d", "c")],
      ),
      [
        { id: "c", name: "Evaluation · Benchmarks", readings: ["c", "d"], tensions: 0 },
        { id: "a", name: "Evaluation · Agents", readings: ["a", "b"], tensions: 0 },
      ],
    ],
    [
      "the name's tag tie goes to the alphabetically first tag",
      graph([r("a", 0, ["zebra", "apple"]), r("b", 1, ["zebra", "apple"])], [conn("a", "b")]),
      [{ id: "a", name: "Apple", readings: ["a", "b"], tensions: 0 }],
    ],
    [
      "threads are listed by their newest reading, most recent first",
      graph([r("a", 0), r("b", 9), r("c", 3), r("d", 4)], [conn("a", "b"), conn("c", "d")]),
      [
        { id: "a", name: "Title a", readings: ["a", "b"], tensions: 0 },
        { id: "c", name: "Title c", readings: ["c", "d"], tensions: 0 },
      ],
    ],
    [
      "twelve readings stay one thread, though two tags split them evenly",
      graph(twelve, chain(twelve)),
      [{ id: "a00", name: "A", readings: twelve.map((x) => x.id), tensions: 0 }],
    ],
    [
      "thirteen readings split by their component's most common tag; a group of one and the untagged join the largest",
      graph(thirteen, chain(thirteen)),
      [
        { id: "x00", name: "X", readings: ["x00", "x01", "x02", "x03", "x04", "x05", "z00", "none", "both"], tensions: 0 },
        { id: "y00", name: "Y", readings: ["y00", "y01", "y02", "y03"], tensions: 0 },
      ],
    ],
  ])("%s", (_name, g, expected) => {
    expect(shape(g)).toEqual(expected);
  });

  it("lists the readings in no thread as standing alone, newest first", () => {
    const g = graph([r("a", 0), r("b", 1), r("c", 2), r("d", 3)], [conn("a", "b")]);
    expect(standingAlone(g, threadsOf(g)).map((x) => x.id)).toEqual(["d", "c"]);
  });
});

describe("threadFor", () => {
  const g = graph([r("a", 0), r("b", 1), r("c", 2), r("lone", 3)], [conn("b", "a"), conn("c", "b")]);
  it.each([
    ["the oldest reading's id", "a", "a"],
    ["any other member's id", "c", "a"],
    ["a reading standing alone", "lone", undefined],
    ["an unknown id", "rd_unknown", undefined],
  ])("resolves %s", (_name, id, expected) => {
    expect(threadFor(threadsOf(g), id)?.id).toBe(expected);
  });
});

describe("tensionPairs", () => {
  it.each([
    [
      "both sides collapse to one pair in the active voice",
      [ten("b", "a", "superseded_by"), ten("a", "b", "supersedes")],
      [["a", "supersedes", "b"]],
    ],
    ["a passive row alone is flipped", [ten("b", "a", "qualified_by")], [["a", "qualifies", "b"]]],
    ["a symmetric kind keeps the first side's row", [ten("a", "b", "contradicts"), ten("b", "a", "contradicts")], [["a", "contradicts", "b"]]],
    [
      "pairs are newest first by the later reading",
      [ten("a", "b", "contradicts"), ten("c", "d", "contradicts")],
      [
        ["c", "contradicts", "d"],
        ["a", "contradicts", "b"],
      ],
    ],
    ["connections are not tensions", [conn("a", "b")], []],
  ])("%s", (_name, edges, expected) => {
    const g = graph([r("a", 0), r("b", 1), r("c", 2), r("d", 3)], edges);
    expect(tensionPairs(g).map((pair) => [pair.a.id, pair.kind, pair.b.id])).toEqual(expected);
  });

  it("keeps the reason of the row it flips", () => {
    const [pair] = tensionPairs(graph([r("a", 0), r("b", 1)], [ten("b", "a", "superseded_by", "newer data")]));
    expect(pair).toMatchObject({ kind: "supersedes", reason: "newer data" });
  });
});
