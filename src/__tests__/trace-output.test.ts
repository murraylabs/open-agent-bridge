import { describe, expect, it } from "vitest";
import { appendTraceEvent, traceOutputText } from "../../dashboard/src/lib/trace-output";
import type { TraceEvent } from "../../dashboard/src/types";

function output(text: string, overrides: Partial<TraceEvent> = {}): TraceEvent {
  return {
    id: "chunk", timestamp: "2026-12-30T12:00:00Z", agentId: "agent", agentName: "codex",
    taskId: "run", state: "working", skillId: "acp", payload: { kind: "output", text },
    ...overrides,
  };
}

describe("trace response streaming", () => {
  it("preserves Markdown whitespace and stable row identity across token chunks", () => {
    let events: TraceEvent[] = [];
    const chunks = ["## Result\n", "\n```", "ts\n", "const x = 1;", "\n```\n"];
    for (const [index, text] of chunks.entries()) {
      events = appendTraceEvent(events, output(text, { id: String(index) }), 500);
      if (index === 0) events[0].expanded = true;
    }
    expect(events).toHaveLength(1);
    expect(events[0].id).toBe("0");
    expect(events[0].expanded).toBe(true);
    expect(traceOutputText(events[0])).toBe(chunks.join(""));
  });

  it("keeps concurrent agents and runs separate while joining interleaved chunks", () => {
    let events = [output("A", { id: "original" })];
    events = appendTraceEvent(events, output("B", { agentId: "other" }), 500);
    events = appendTraceEvent(events, output("C", { taskId: "other-run" }), 500);
    events = appendTraceEvent(events, output("D"), 500);
    expect(events.map(traceOutputText)).toEqual(["C", "B", "AD"]);
    expect(events[2].id).toBe("original");
  });

  it.each(["tool", "plan", "status"])("starts a new response after %s activity", kind => {
    let events = [output("Before")];
    events = appendTraceEvent(events, output("", { payload: { kind, text: "Activity" } }), 500);
    events = appendTraceEvent(events, output("After"), 500);
    expect(events.map(traceOutputText)).toEqual(["After", undefined, "Before"]);
  });

  it("does not merge across state changes or recreate cleared/evicted responses", () => {
    const previous = output("Old");
    const events = appendTraceEvent([previous], output("New", { state: "completed" }), 1);
    expect(events).toHaveLength(1);
    expect(traceOutputText(events[0])).toBe("New");
    expect(traceOutputText(appendTraceEvent([], output("Fresh"), 500)[0])).toBe("Fresh");
    expect(traceOutputText(previous)).toBe("Old");
  });
});
