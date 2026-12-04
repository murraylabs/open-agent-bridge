// Gateway-authoritative activity helpers for ACP sessions.
import type { AcpToolDetails } from "../../../src/acp/types";

export interface ToolSnapshotInfo {
  details?: AcpToolDetails;
  toolCallId: string;
  instanceKey: string;
  title?: string;
  kind?: string;
  status?: string;
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
  durationMs?: number;
  updates: number;
}

export interface ActivitySnapshotInfo {
  now: number;
  coverage: { start: number; end: number }[];
  sessions: Record<string, [number, number][]>;
}

export const RANGES = [1, 5, 15] as const;
export type RangeMinutes = (typeof RANGES)[number];
export const RETENTION_MS = 15 * 60_000;
export const BAR_COUNT = 60;

export interface SessionActivity {
  counts: Record<number, number>;
  lastAt?: number;
  latest?: { at: number; label: string };
}
export const emptyActivity = (): SessionActivity => ({ counts: {} });

/** The gateway falls back to the raw call ID when a tool update carries no title. */
export function parseUnnamedTool(text: string): { id: string; status?: string } | undefined {
  const match = /^((?:toolu|call)_[A-Za-z0-9_-]+)(?: · ([a-z_]+))?$/.exec(text);
  return match ? { id: match[1], status: match[2] } : undefined;
}

export function describeActivity(kind: string, text: string, tool?: ToolSnapshotInfo): string {
  // Output arrives as arbitrary fragments, so name the event rather than quote a piece of it.
  if (kind === "output") return "Streaming response output";
  if (tool) {
    if (tool.title) return `${tool.title}${tool.status ? ` · ${tool.status}` : ""}`.slice(0, 160);
    return `Tool update${tool.status ? ` · ${tool.status}` : ""}`;
  }
  const unnamed = kind === "tool" ? parseUnnamedTool(text) : undefined;
  if (unnamed) return `Tool update${unnamed.status ? ` · ${unnamed.status}` : ""}`;
  const lines = text.split("\n").map(line => line.trim()).filter(Boolean);
  const line = (kind === "plan" && lines.find(l => l.startsWith("in_progress:"))) || lines[0] || kind;
  return line.slice(0, 160);
}

/** Updates only the latest label and timestamp from live WebSocket events; never mutates bar counts. */
export function observeLiveEvent(
  target: SessionActivity,
  event: { at: number; kind: string; text: string; tool?: ToolSnapshotInfo },
) {
  const { at, kind, text, tool } = event;
  if (!Number.isFinite(at)) return;
  if (!target.lastAt || at > target.lastAt) target.lastAt = at;
  // An update without a title must not replace the last named action.
  const unnamed = tool ? !tool.title : kind === "tool" && Boolean(parseUnnamedTool(text));
  if (!target.latest || (!unnamed && at >= target.latest.at)) {
    target.latest = { at, label: describeActivity(kind, text, tool) };
  }
}

/** Wholesale replaces per-second bucket counts from the authoritative gateway snapshot. */
export function applyActivitySnapshot(
  activityMap: Map<string, SessionActivity>,
  snapshot: ActivitySnapshotInfo,
) {
  const included = new Set(Object.keys(snapshot.sessions));
  for (const id of activityMap.keys()) {
    if (!included.has(id)) activityMap.delete(id);
  }
  for (const [id, pairs] of Object.entries(snapshot.sessions)) {
    let entry = activityMap.get(id);
    if (!entry) {
      entry = emptyActivity();
      activityMap.set(id, entry);
    }
    const counts: Record<number, number> = {};
    for (const [second, count] of pairs) {
      counts[second] = count;
    }
    entry.counts = counts;
  }
}

/**
 * Bars sit on absolute clock boundaries, so an event never moves between bars as time passes.
 * The last bar is the one still in progress.
 */
function barStarts(now: number, minutes: RangeMinutes) {
  const width = minutes * 60_000 / BAR_COUNT;
  const first = (Math.floor(now / width) - BAR_COUNT + 1) * width;
  return { width, first };
}

/** Event counts per equal-width time bar, oldest first. */
export function activityBars(activity: SessionActivity | undefined, now: number, minutes: RangeMinutes): number[] {
  const { width, first } = barStarts(now, minutes);
  const bars = new Array<number>(BAR_COUNT).fill(0);
  for (const [second, count] of Object.entries(activity?.counts ?? {})) {
    const index = Math.floor((Number(second) * 1000 - first) / width);
    if (index >= 0 && index < BAR_COUNT) bars[index] += count;
  }
  return bars;
}

/** A fixed logarithmic scale: new or expiring peaks never resize other bars. */
export function barHeight(count: number, max: number): number {
  if (!count) return 1;
  return Math.round(4 + (max - 4) * Math.min(1, Math.log2(count) / 6));
}

/** A period during which the gateway was running and recording buckets. */
export interface ObservedSpan { start: number; end?: number }

/** Whether each bar was covered by gateway history for its whole period so far. Uncovered is unknown, not idle. */
export function observedBars(spans: ObservedSpan[], now: number, minutes: RangeMinutes): boolean[] {
  const { width, first } = barStarts(now, minutes);
  return Array.from({ length: BAR_COUNT }, (_, index) => {
    const start = first + index * width;
    const end = Math.min(start + width, now);
    return spans.some(span => span.start <= start && (span.end ?? now) >= end);
  });
}

export function formatAge(at: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1000);
  return `${mins}m ${secs}s`;
}

export interface LogEvent {
  at: number;
  kind: string;
  text: string;
  runId?: string;
  eventId?: number;
  tool?: ToolSnapshotInfo;
}
export interface LogRow {
  key: string;
  at: number;
  lastAt: number;
  label: string;
  events: LogEvent[];
  tool?: ToolSnapshotInfo;
}

/** Groups tool updates by gateway instanceKey (falling back to legacy unnamed call IDs). */
export function logRows(sessionId: string, events: LogEvent[]): LogRow[] {
  const rows: LogRow[] = [];
  const tools = new Map<string, LogRow>();
  const seen = new Map<string, number>();
  for (const event of events) {
    if (event.tool) {
      const key = JSON.stringify(["tool", sessionId, event.tool.instanceKey || `${event.runId ?? ""}:${event.tool.toolCallId}`]);
      let row = tools.get(key);
      if (!row) {
        row = {
          key,
          at: event.tool.startedAt ?? event.at,
          lastAt: event.tool.updatedAt ?? event.at,
          label: "",
          events: [],
        };
        tools.set(key, row);
        rows.push(row);
      }
      row.events.push(event);
      row.tool = { ...row.tool, ...event.tool, details: event.tool.details ?? row.tool?.details };
      row.lastAt = Math.max(row.lastAt, event.tool.updatedAt ?? event.at);
      const title = event.tool.title ?? `Unnamed tool …${event.tool.toolCallId.slice(-6)}`;
      row.label = `${title}${event.tool.status ? ` · ${event.tool.status}` : ""}`;
      continue;
    }
    const tool = event.kind === "tool" ? parseUnnamedTool(event.text) : undefined;
    if (tool) {
      const key = JSON.stringify([sessionId, event.runId, tool.id]);
      let row = tools.get(key);
      if (!row) {
        row = { key, at: event.at, lastAt: event.at, label: "", events: [] };
        tools.set(key, row);
        rows.push(row);
      }
      row.events.push(event);
      row.lastAt = event.at;
      const status = [...row.events].reverse().map(e => parseUnnamedTool(e.text)?.status).find(Boolean);
      row.label = `Unnamed tool …${tool.id.slice(-6)}${status ? ` · ${status}` : ""}`;
      continue;
    }
    if (event.eventId !== undefined) {
      rows.push({
        key: `event:${sessionId}:${event.eventId}`,
        at: event.at,
        lastAt: event.at,
        label: event.text,
        events: [event],
      });
      continue;
    }
    // Content-based keys keep open rows stable when the gateway trims old history.
    const id = JSON.stringify([sessionId, event.at, event.kind, event.runId, event.text]);
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    rows.push({ key: `${id}${n}`, at: event.at, lastAt: event.at, label: event.text, events: [event] });
  }
  return rows;
}

export function modelName(session: { modelId?: string; availableModels?: { modelId: string; name: string }[] }) {
  return session.availableModels?.find(model => model.modelId === session.modelId)?.name ?? session.modelId;
}
