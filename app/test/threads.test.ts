import { describe, expect, it } from "vitest";
import type { Reading } from "../src/reading";
import { relationshipCount, revisitPrompts } from "../src/threads";

// Worth revisiting and a library card's counts (design spec, Worth revisiting;
// Counts on list items). The threads themselves are derived in the backend
// and tested there (test/unit/threads.test.ts at the repository root).

const day = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString();

describe("revisitPrompts", () => {
  const savedAt = day(100);
  function reading(targets: Record<string, { status: Reading["status"]; created_at?: string }>): Reading {
    return {
      id: "rd_this",
      url: "https://example.com/this",
      status: "ready",
      created_at: savedAt,
      connections: Object.keys(targets).map((id) => ({ id, reason: `why ${id}` })),
      tensions: [{ id: "rd_tension", kind: "contradicts", reason: "a tension" }],
      relationship_targets: {
        ...Object.fromEntries(
          Object.entries(targets).map(([id, t]) => [id, { url: `https://example.com/${id}`, title: id, ...t }]),
        ),
        rd_tension: { url: "https://example.com/t", status: "ready", created_at: day(0) },
      },
    } as Reading;
  }

  it.each([
    ["saved 61 days before", { status: "ready" as const, created_at: day(39) }, ["rd_target"]],
    ["saved exactly 60 days before", { status: "ready" as const, created_at: day(40) }, []],
    ["saved after", { status: "ready" as const, created_at: day(120) }, []],
    ["not ready", { status: "failed" as const, created_at: day(0) }, []],
    ["with no saved time", { status: "ready" as const }, []],
  ])("a connection target %s", (_name, target, expected) => {
    expect(revisitPrompts(reading({ rd_target: target })).map((prompt) => prompt.id)).toEqual(expected);
  });
});

describe("relationshipCount", () => {
  it.each([
    [{ connection_count: 2, tension_count: 1 }, "2 connections · 1 tension"],
    [{ connection_count: 1, tension_count: 0 }, "1 connection"],
    [{ connection_count: 0, tension_count: 3 }, "3 tensions"],
    [{ connection_count: 0, tension_count: 0 }, undefined],
    [{}, undefined],
  ])("%o reads %s", (row, expected) => {
    expect(relationshipCount(row)).toBe(expected);
  });
});
