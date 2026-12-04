import type { LogRow } from "./acp-activity";

const kinds: Record<string, string> = { read: "Read", edit: "Edit", delete: "Delete", move: "Move", search: "Search", execute: "Run", think: "Think", fetch: "Fetch", switch_mode: "Mode", other: "Tool" };
const statuses: Record<string, string> = { pending: "Queued", in_progress: "Running", completed: "Completed", failed: "Failed", unknown: "Status unknown" };
export function workLogEntry(row: LogRow) {
  const tool = row.tool;
  const kind = tool?.kind;
  const action = kind ? kinds[kind] ?? kind : tool ? "Tool" : row.events[0]?.kind ?? "Event";
  const status = tool?.status;
  let title = tool?.title || row.label;
  if (tool?.details?.command) title = tool.details.command;
  else if (kind === "read" && title.startsWith("File ")) title = title.slice(5);
  // Keep provider wording; do not infer outcomes from command text.
  if (tool && !tool.title && !tool.details?.command) title = "Agent tool";
  return {
    action, title,
    status: status ? statuses[status] ?? status : "",
    symbol: status === "completed" ? "✓" : status === "failed" ? "×" : status === "in_progress" ? "▶" : status === "pending" ? "◇" : "·",
    state: status ?? "event",
  };
}


interface FeedRun {
  id: string; prompt: string; response: string; createdAt: number; updatedAt: number;
  responseSegments?: { start: number; end: number; at: number; afterEventId?: number }[];
}
export type FeedItem = { key: string; at: number; order?: number } & (
  { type: "task" | "message"; text: string; legacy?: boolean } |
  { type: "tool" | "event"; row: LogRow }
);
export function conversationFeed(rows: LogRow[], runs: FeedRun[]): FeedItem[] {
  const items: FeedItem[] = rows.filter(row => row.tool || row.events[0]?.kind === "tool" || ["plan", "error", "permission"].includes(row.events[0]?.kind))
    .map(row => ({ key: row.key, at: row.at, order: row.events[0]?.eventId ?? 0, type: row.tool || row.events[0]?.kind === "tool" ? "tool" as const : "event" as const, row }));
  for (const run of runs) {
    items.push({ key: `task:${run.id}`, at: run.createdAt, type: "task", text: run.prompt });
    if (run.responseSegments?.length) {
      for (const segment of run.responseSegments) items.push({ key: `message:${run.id}:${segment.start}`, at: segment.at, order: (segment.afterEventId ?? 0) + 0.5, type: "message", text: run.response.slice(segment.start, segment.end) });
    } else if (run.response) {
      items.push({ key: `response:${run.id}`, at: run.updatedAt, type: "message", text: run.response, legacy: true });
    }
  }
  return items.sort((a, b) => a.at - b.at || (a.order ?? -1) - (b.order ?? -1));
}
export function toolSentence(row: LogRow): string {
  const entry = workLogEntry(row);
  const live = entry.state === "in_progress";
  const verbs: Record<string, [string, string]> = { read: ["Reading", "Read"], edit: ["Editing", "Edited"], search: ["Searching", "Searched"], execute: ["Running", "Ran"], fetch: ["Fetching", "Fetched"] };
  const verb = row.tool?.kind ? verbs[row.tool.kind] : undefined;
  const title = entry.title;
  if (entry.state === "failed") return `${title} — failed`;
  if (entry.state === "pending") return `${title} — queued`;
  if (!verb || !["in_progress", "completed"].includes(entry.state)) return title;
  if (row.tool?.details?.command) return `${live ? "Running" : "Ran"} ${title}`;
  if (row.tool?.kind === "edit" && /\s/.test(title)) return title;
  // Already descriptive provider titles stand on their own; don't produce "Reading Read file".
  if (/^(read|reading|edit|editing|search|searching|find|run|running|fetch|fetching)\b/i.test(title) && !row.tool?.details?.command) return title;
  return `${verb[live ? 0 : 1]} ${title}`;
}
