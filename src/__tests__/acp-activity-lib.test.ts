import { describe, expect, it } from "vitest";

const libUrl = new URL("../../dashboard/src/lib/acp-activity.ts", import.meta.url).href;
const {
  activityBars,
  applyActivitySnapshot,
  emptyActivity,
  logRows,
  observedBars,
  observeLiveEvent,
} = await import(/* @vite-ignore */ libUrl);

describe("dashboard acp-activity helpers", () => {
  it("replaces counts from snapshot and never double-counts live events or repeated polls", () => {
    const map = new Map<string, ReturnType<typeof emptyActivity>>();
    const now = 1_700_000_000_000;
    const sec = Math.floor(now / 1000);

    const entry = emptyActivity();
    map.set("s1", entry);
    observeLiveEvent(entry, { at: now, kind: "tool", text: "Read file · in_progress" });
    expect(entry.counts).toEqual({});
    expect(entry.latest?.label).toBe("Read file · in_progress");

    const snapshot = {
      version: 1 as const,
      now,
      retentionSeconds: 900,
      coverage: [{ start: now - 60_000, end: now }],
      sessions: { s1: [[sec, 3]] as [number, number][] },
      truncated: false,
      totalSessions: 1,
      includedSessions: 1,
      omittedSessions: 0,
    };

    applyActivitySnapshot(map, snapshot);
    expect(activityBars(map.get("s1"), now, 1).reduce((a: number, b: number) => a + b, 0)).toBe(3);

    // Repeating the same snapshot and receiving more live events must not add to counts.
    observeLiveEvent(map.get("s1")!, { at: now + 100, kind: "output", text: "chunk" });
    applyActivitySnapshot(map, snapshot);
    expect(activityBars(map.get("s1"), now, 1).reduce((a: number, b: number) => a + b, 0)).toBe(3);

    // Entries omitted from subsequent snapshots are deleted so the map stays bounded.
    applyActivitySnapshot(map, { ...snapshot, sessions: { s2: [[sec, 1]] } });
    expect(map.has("s1")).toBe(false);
    expect(map.has("s2")).toBe(true);
  });

  it("groups tool events by instanceKey so reused IDs stay separate, and falls back for legacy events", () => {
    const rows = logRows("s1", [
      {
        at: 1000,
        kind: "tool",
        text: "Edit a.ts · in_progress",
        runId: "r1",
        eventId: 1,
        tool: {
          toolCallId: "call_1",
          instanceKey: "r1:call_1:1",
          title: "Edit a.ts",
          status: "in_progress",
          startedAt: 1000,
          updatedAt: 1000,
          updates: 1,
        },
      },
      {
        at: 1100,
        kind: "tool",
        text: "call_1 · completed",
        runId: "r1",
        eventId: 2,
        tool: {
          toolCallId: "call_1",
          instanceKey: "r1:call_1:1",
          title: "Edit a.ts",
          status: "completed",
          startedAt: 1000,
          updatedAt: 1100,
          completedAt: 1100,
          durationMs: 100,
          updates: 2,
        },
      },
      {
        at: 2000,
        kind: "tool",
        text: "Edit b.ts · completed",
        runId: "r1",
        eventId: 3,
        tool: {
          toolCallId: "call_1",
          instanceKey: "r1:call_1:2",
          title: "Edit b.ts",
          status: "completed",
          startedAt: 2000,
          updatedAt: 2000,
          completedAt: 2000,
          durationMs: 0,
          updates: 1,
        },
      },
      {
        at: 3000,
        kind: "tool",
        text: "call_legacy · in_progress",
        runId: "r1",
      },
      {
        at: 3100,
        kind: "tool",
        text: "call_legacy · completed",
        runId: "r1",
      },
    ]);

    expect(rows).toHaveLength(3);
    expect(rows[0].label).toBe("Edit a.ts · completed");
    expect(rows[0].events).toHaveLength(2);
    expect(rows[1].label).toBe("Edit b.ts · completed");
    expect(rows[1].events).toHaveLength(1);
    expect(rows[2].label).toBe("Unnamed tool …legacy · completed");
    expect(rows[2].events).toHaveLength(2);
  });

  it("marks coverage gaps as unknown bars", () => {
    const now = 59_999;
    const bars = observedBars(
      [
        { start: 0, end: 20_000 },
        { start: 40_000, end: 60_000 },
      ],
      now,
      1,
    );
    expect(bars.slice(0, 20).every(Boolean)).toBe(true);
    expect(bars.slice(20, 40).every((v: boolean) => !v)).toBe(true);
    expect(bars.slice(40, 60).every(Boolean)).toBe(true);
  });
});
