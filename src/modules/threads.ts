import { z } from "zod";
import type { ActiveTensionKind, GetThreadsResponse, TensionPair, Thread, ThreadReading } from "../schemas/api";
import { TensionKindSchema, type TensionKind } from "../schemas/manifest";

// Threads (design spec, Threads and Tension pairs): the tenant's ready readings
// grouped by the connections and tensions between them, named by tag, and the
// library's tension pairs in the active voice. Derived per request from
// PgReadingStore.threadGraph, so GET /api/threads and GET /api/threads/:id
// agree, and a thread's name can depend on every other thread's without the
// browser reading the whole graph. Pure: names and order compare by code
// point, never by locale.

/** Above this many readings, a connected component is split by tag. */
export const THREAD_SPLIT_ABOVE = 12;

export const GraphReadingSchema = z.object({
  id: z.string().min(1),
  url: z.string().url(),
  title: z.string().min(1).optional(),
  tags: z.array(z.string()).optional(),
  created_at: z.string().datetime(),
});
export type GraphReading = z.infer<typeof GraphReadingSchema>;

/** A stored row between two ready readings. A connection's reason is not read: no list shows it. */
export const GraphEdgeSchema = z.discriminatedUnion("kind", [
  z.object({ source_id: z.string().min(1), target_id: z.string().min(1), kind: z.literal("connection") }).strict(),
  z
    .object({
      source_id: z.string().min(1),
      target_id: z.string().min(1),
      kind: z.literal("tension"),
      tension_kind: TensionKindSchema,
      reason: z.string(),
    })
    .strict(),
]);
export type GraphEdge = z.infer<typeof GraphEdgeSchema>;

/** The tenant's ready readings and the rows whose ends are both among them. */
export interface ThreadGraph {
  readings: GraphReading[];
  edges: GraphEdge[];
}

interface DerivedThread {
  id: string;
  name: string;
  /** Oldest first by `created_at`, then id. */
  readings: GraphReading[];
  tension_count: number;
}

interface DerivedTensionPair {
  a: GraphReading;
  b: GraphReading;
  kind: ActiveTensionKind;
  reason: string;
}

function byCodePoint(x: string, y: string): number {
  return x < y ? -1 : x > y ? 1 : 0;
}

function oldestFirst(x: GraphReading, y: GraphReading): number {
  return Date.parse(x.created_at) - Date.parse(y.created_at) || byCodePoint(x.id, y.id);
}

/** Each tag once per reading, counted over `readings`, most common first, ties by code point. */
function tagsByCount(readings: readonly GraphReading[]): [tag: string, count: number][] {
  const counts = new Map<string, number>();
  for (const reading of readings) {
    for (const tag of new Set(reading.tags ?? [])) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  return [...counts].sort((x, y) => y[1] - x[1] || byCodePoint(x[0], y[0]));
}

/** Undirected components: every connection and tension joins its two ends. */
function components(graph: ThreadGraph): GraphReading[][] {
  const parent = new Map(graph.readings.map((reading) => [reading.id, reading.id]));
  const root = (id: string): string => {
    let at = id;
    while (parent.get(at) !== at) at = parent.get(at)!;
    parent.set(id, at);
    return at;
  };
  for (const edge of graph.edges) {
    if (!parent.has(edge.source_id) || !parent.has(edge.target_id)) continue;
    parent.set(root(edge.source_id), root(edge.target_id));
  }
  const groups = new Map<string, GraphReading[]>();
  for (const reading of graph.readings) {
    const at = root(reading.id);
    const group = groups.get(at);
    if (group === undefined) groups.set(at, [reading]);
    else group.push(reading);
  }
  return [...groups.values()];
}

/**
 * A component of more than THREAD_SPLIT_ABOVE readings, split by tag: each
 * reading joins the group of its own tag that is most common in the
 * component. A reading with no tags, and every group of one, joins the
 * largest group. Groups are not split again.
 */
function splitByTag(component: GraphReading[]): GraphReading[][] {
  const counts = new Map(tagsByCount(component));
  const groups = new Map<string, GraphReading[]>();
  const untagged: GraphReading[] = [];
  for (const reading of component) {
    const [tag] = [...new Set(reading.tags ?? [])].sort((x, y) => counts.get(y)! - counts.get(x)! || byCodePoint(x, y));
    if (tag === undefined) untagged.push(reading);
    else if (groups.has(tag)) groups.get(tag)!.push(reading);
    else groups.set(tag, [reading]);
  }
  const ranked = [...groups].sort((x, y) => y[1].length - x[1].length || byCodePoint(x[0], y[0]));
  if (ranked.length === 0) return [component];
  const [[, largest], ...rest] = ranked as [[string, GraphReading[]], ...[string, GraphReading[]][]];
  const kept = [largest];
  for (const [, members] of rest) {
    if (members.length === 1) largest.push(...members);
    else kept.push(members);
  }
  largest.push(...untagged);
  return kept;
}

/** Tag words whose written form is not lowercase. A Map, so "constructor" is not read off Object.prototype. */
const TAG_WORDS = new Map<string, string>([
  ["agi", "AGI"],
  ["ai", "AI"],
  ["api", "API"],
  ["apis", "APIs"],
  ["cli", "CLI"],
  ["cpu", "CPU"],
  ["css", "CSS"],
  ["gpu", "GPU"],
  ["html", "HTML"],
  ["http", "HTTP"],
  ["ios", "iOS"],
  ["javascript", "JavaScript"],
  ["llm", "LLM"],
  ["llms", "LLMs"],
  ["macos", "macOS"],
  ["ml", "ML"],
  ["nlp", "NLP"],
  ["rag", "RAG"],
  ["sql", "SQL"],
  ["typescript", "TypeScript"],
  ["ui", "UI"],
  ["ux", "UX"],
]);

/** A canonical tag as a reader would write it: "developer-tools" is "Developer tools", "ai-safety" is "AI safety". */
function tagLabel(tag: string): string {
  return tag
    .toLowerCase()
    .split(/[-\s]+/)
    .filter((word) => word !== "")
    .map((word, i) => TAG_WORDS.get(word) ?? (i === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word))
    .join(" ");
}

/**
 * The thread's tags, best name first. A tag that more than half its readings
 * share comes first; then the tag most particular to the thread, the one with
 * the largest share of its library readings inside the thread, so a broad tag
 * such as "ai" does not name every thread. Shares compare by cross-multiplying
 * integers, so no rounding decides a name.
 */
function namingTags(readings: readonly GraphReading[], libraryCounts: ReadonlyMap<string, number>): string[] {
  const majority = (count: number) => (count * 2 > readings.length ? 1 : 0);
  return tagsByCount(readings)
    .sort(
      ([xt, xc], [yt, yc]) =>
        majority(yc) - majority(xc) ||
        yc * libraryCounts.get(xt)! - xc * libraryCounts.get(yt)! ||
        yc - xc ||
        byCodePoint(xt, yt),
    )
    .map(([tag]) => tag);
}

/**
 * The library's threads, most recently extended first: components of two or
 * more readings, split by tag above THREAD_SPLIT_ABOVE. A reading in no
 * thread stands alone (see `standingAlone`).
 */
export function threadsOf(graph: ThreadGraph): DerivedThread[] {
  const pairs = tensionPairs(graph);
  const libraryCounts = new Map(tagsByCount(graph.readings));
  const threads: (DerivedThread & { tags: string[] })[] = [];
  for (const component of components(graph)) {
    if (component.length < 2) continue;
    const groups = component.length > THREAD_SPLIT_ABOVE ? splitByTag(component) : [component];
    for (const group of groups) {
      const readings = [...group].sort(oldestFirst);
      const ids = new Set(readings.map((reading) => reading.id));
      const tags = namingTags(readings, libraryCounts);
      threads.push({
        id: readings[0]!.id,
        name: tags[0] === undefined ? (readings[0]!.title ?? readings[0]!.url) : tagLabel(tags[0]),
        tags,
        readings,
        tension_count: pairs.filter((pair) => ids.has(pair.a.id) && ids.has(pair.b.id)).length,
      });
    }
  }
  // Threads that share a name take their next tag too: "AI · Evaluation" and "AI · Agents".
  const named = new Map<string, number>();
  for (const thread of threads) named.set(thread.name, (named.get(thread.name) ?? 0) + 1);
  const result = threads.map(({ tags, ...thread }) =>
    named.get(thread.name)! > 1 && tags[1] !== undefined ? { ...thread, name: `${thread.name} · ${tagLabel(tags[1])}` } : thread,
  );
  const newest = (thread: DerivedThread) => Date.parse(thread.readings.at(-1)!.created_at);
  return result.sort((x, y) => newest(y) - newest(x) || byCodePoint(x.id, y.id));
}

/** Readings in no thread, newest first. */
export function standingAlone(graph: ThreadGraph, threads: readonly DerivedThread[]): GraphReading[] {
  const inThread = new Set(threads.flatMap((thread) => thread.readings.map((reading) => reading.id)));
  return graph.readings.filter((reading) => !inThread.has(reading.id)).sort((x, y) => oldestFirst(y, x));
}

/** The thread containing `readingId`, so a link by any member's id outlives a change of oldest reading. */
export function threadFor<T extends DerivedThread>(threads: readonly T[], readingId: string): T | undefined {
  return threads.find((thread) => thread.readings.some((reading) => reading.id === readingId));
}

const ACTIVE_VOICE: Partial<Record<TensionKind, ActiveTensionKind>> = {
  superseded_by: "supersedes",
  qualified_by: "qualifies",
};

/**
 * One pair per unordered {a, b}, from whichever side's row reads in the
 * active voice, newest first by the later of the two readings. Tensions are
 * stored on both sides with inverse kinds and the same reason.
 */
export function tensionPairs(graph: ThreadGraph): DerivedTensionPair[] {
  const byId = new Map(graph.readings.map((reading) => [reading.id, reading]));
  const pairs = new Map<string, DerivedTensionPair>();
  const flippedKeys = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.kind !== "tension") continue;
    const source = byId.get(edge.source_id);
    const target = byId.get(edge.target_id);
    if (source === undefined || target === undefined) continue;
    const key = [source.id, target.id].sort(byCodePoint).join("|");
    const flipped = ACTIVE_VOICE[edge.tension_kind];
    // A row already in the active voice wins; otherwise the first row stands.
    if (pairs.has(key) && (flipped !== undefined || !flippedKeys.has(key))) continue;
    const [a, b] = flipped === undefined ? [source, target] : [target, source];
    pairs.set(key, { a, b, kind: flipped ?? (edge.tension_kind as ActiveTensionKind), reason: edge.reason });
    if (flipped === undefined) flippedKeys.delete(key);
    else flippedKeys.add(key);
  }
  const later = (pair: DerivedTensionPair) => Math.max(Date.parse(pair.a.created_at), Date.parse(pair.b.created_at));
  return [...pairs.entries()]
    .sort(([kx, x], [ky, y]) => later(y) - later(x) || byCodePoint(kx, ky))
    .map(([, pair]) => pair);
}

/** A reading as the thread reads carry it: no tags, which only naming and splitting use. */
function threadReading({ id, url, title, created_at }: GraphReading): ThreadReading {
  return title === undefined ? { id, url, created_at } : { id, url, title, created_at };
}

export function presentThread(thread: DerivedThread): Thread {
  return { ...thread, readings: thread.readings.map(threadReading) };
}

/** GET /api/threads. */
export function threadsResponse(graph: ThreadGraph): GetThreadsResponse {
  const threads = threadsOf(graph);
  return {
    threads: threads.map(presentThread),
    tensions: tensionPairs(graph).map(
      (pair): TensionPair => ({ a: threadReading(pair.a), b: threadReading(pair.b), kind: pair.kind, reason: pair.reason }),
    ),
    standing_alone: standingAlone(graph, threads).map(threadReading),
  };
}
