import { expect, it } from "vitest";
import { toolDetails } from "../acp/tool-details.js";
const { logRows } = await import(new URL("../../dashboard/src/lib/acp-activity.ts", import.meta.url).href);
const { workLogEntry } = await import(new URL("../../dashboard/src/lib/acp-work-log.ts", import.meta.url).href);

it("extracts display fields without saving arbitrary tool input", () => {
  const details = toolDetails({ rawInput: { command: "pnpm test", cwd: "/project", env: { TOKEN: "not-copied" } }, locations: [{ path: "/project/a.ts", line: 4 }], content: [{ type: "content", content: { type: "text", text: "200 passed" } }] });
  expect(details).toEqual({ command: "pnpm test", cwd: "/project", locations: [{ path: "/project/a.ts", line: 4 }], output: "200 passed", truncated: false });
  expect(toolDetails({ status: "completed" }, details)).toEqual(details);
});
it("replaces output on content updates, bounds text and skips binary content", () => {
  const first = toolDetails({ content: [{ type: "content", content: { type: "text", text: "a".repeat(100_000) } }, { type: "content", content: { type: "image", data: "binary" } }] });
  expect(first?.output?.length).toBe(32_768);
  expect(first?.truncated).toBe(true);
  expect(toolDetails({ rawOutput: { stdout: "done", stderr: "warning" } }, first)?.output).toBe("done\n\nwarning");
  expect(toolDetails({ content: [] }, first)?.output).toBe("");
});
it("retains text resources and reported diffs", () => {
  expect(toolDetails({ content: [{ type: "content", content: { type: "resource", resource: { text: "resource text" } } }, { type: "diff", path: "a.ts", oldText: "old", newText: "new" }] })?.output).toContain("Diff: a.ts\n\nBefore:\n\nold\n\nAfter:\n\nnew");
});
it("merges sparse details into one work-log action without changing legacy rows", () => {
  const tool = { toolCallId: "a", instanceKey: "run:a", title: "Tests", kind: "execute", startedAt: 1, updatedAt: 1, updates: 1 };
  const rows = logRows("s", [
    { at: 1, kind: "tool", text: "Tests", tool: { ...tool, status: "in_progress", details: { command: "pnpm test", cwd: "/project" } } },
    { at: 2, kind: "tool", text: "complete", tool: { ...tool, updatedAt: 2, updates: 2, status: "completed" } },
    { at: 3, kind: "session", text: "Created ACP session" },
  ]);
  expect(rows).toHaveLength(2);
  expect(rows[0].tool?.details?.command).toBe("pnpm test");
  expect(workLogEntry(rows[0])).toMatchObject({ action: "Run", title: "pnpm test", status: "Completed", symbol: "✓" });
  expect(workLogEntry(rows[1]).title).toBe("Created ACP session");
});

it("interleaves commentary with tools and marks legacy response timing", async () => {
  const { conversationFeed } = await import(new URL("../../dashboard/src/lib/acp-work-log.ts", import.meta.url).href);
  const rows = logRows("s", [{ at: 30, kind: "tool", text: "Read a.ts", tool: { toolCallId: "a", instanceKey: "a", title: "File a.ts", kind: "read", status: "completed", startedAt: 30, updatedAt: 35, updates: 1 } }]);
  const feed = conversationFeed(rows, [{ id: "run", prompt: "Check", response: "BeforeAfter", createdAt: 10, updatedAt: 50, responseSegments: [{ start: 0, end: 6, at: 20 }, { start: 6, end: 11, at: 40 }] }]);
  expect(feed.map((item: any) => item.type)).toEqual(["task", "message", "tool", "message"]);
  expect(feed[1].text).toBe("Before");
  expect(conversationFeed([], [{ id: "old", prompt: "Check", response: "Old response", createdAt: 1, updatedAt: 2 }])[1].legacy).toBe(true);
});


it("orders same-millisecond messages relative to recorded tool events", async () => {
  const { conversationFeed } = await import(new URL("../../dashboard/src/lib/acp-work-log.ts", import.meta.url).href);
  const rows = logRows("s", [{ at: 10, eventId: 2, kind: "tool", text: "Read", tool: { toolCallId: "a", instanceKey: "a", startedAt: 10, updatedAt: 10, updates: 1 } }]);
  const feed = conversationFeed(rows, [{ id: "r", prompt: "Task", response: "AB", createdAt: 1, updatedAt: 10, responseSegments: [{ start: 0, end: 1, at: 10, afterEventId: 1 }, { start: 1, end: 2, at: 10, afterEventId: 2 }] }]);
  expect(feed.map((item: any) => item.type)).toEqual(["task", "message", "tool", "message"]);
});
