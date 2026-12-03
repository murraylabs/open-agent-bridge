// Bounded browser-observed activity for ACP sessions, built only from real gateway events.
export const RANGES = [1, 5, 15] as const;
export type RangeMinutes = (typeof RANGES)[number];
export const RETENTION_MS = 15 * 60_000;
export const BAR_COUNT = 60;
const MAX_RECORDS = 4_000;
// A live broadcast is stamped just after the activity row it mirrors is persisted.
const MATCH_MS = 1_000;

interface ActivityRecord { at: number; live: boolean; polled: boolean }
export interface SessionActivity {
  counts: Record<number, number>;
  records: Map<string, ActivityRecord[]>;
  recordCount: number;
  /** Events at or before this time were evicted and must not be counted again. */
  floor: number;
  prunedSecond: number;
  lastAt?: number;
  latest?: { at: number; label: string };
}
export const emptyActivity = (): SessionActivity => ({ counts: {}, records: new Map(), recordCount: 0, floor: 0, prunedSecond: 0 });

/** The gateway falls back to the raw call ID when a tool update carries no title. */
export function parseUnnamedTool(text: string): { id: string; status?: string } | undefined {
  const match = /^((?:toolu|call)_[A-Za-z0-9_-]+)(?: · ([a-z_]+))?$/.exec(text);
  return match ? { id: match[1], status: match[2] } : undefined;
}

export function describeActivity(kind: string, text: string): string {
  // Output arrives as arbitrary fragments, so name the event rather than quote a piece of it.
  if (kind === "output") return "Streaming response output";
  const unnamed = kind === "tool" ? parseUnnamedTool(text) : undefined;
  if (unnamed) return `Tool update${unnamed.status ? ` · ${unnamed.status}` : ""}`;
  const lines = text.split("\n").map(line => line.trim()).filter(Boolean);
  const line = (kind === "plan" && lines.find(l => l.startsWith("in_progress:"))) || lines[0] || kind;
  return line.slice(0, 160);
}

function prune(target: SessionActivity, now: number) {
  const second = Math.floor(now / 1000);
  if (target.prunedSecond === second) return;
  target.prunedSecond = second;
  const cutoff = now - RETENTION_MS;
  for (const key of Object.keys(target.counts)) {
    if (Number(key) * 1000 <= cutoff - 1000) delete target.counts[Number(key)];
  }
  dropRecords(target, cutoff);
}

function dropRecords(target: SessionActivity, cutoff: number) {
  for (const [key, list] of target.records) {
    const kept = list.filter(record => record.at > cutoff);
    target.recordCount -= list.length - kept.length;
    if (kept.length) target.records.set(key, kept);
    else target.records.delete(key);
  }
}

/** Counts an event once, whether it was seen on the websocket, in polled history, or both. */
export function addActivity(
  target: SessionActivity,
  event: { at: number; kind: string; text: string },
  source: "live" | "polled",
  now: number,
) {
  const { at, kind, text } = event;
  if (!Number.isFinite(at)) return;
  if (!target.lastAt || at > target.lastAt) target.lastAt = at;
  // An update without a title must not replace the last named action.
  const unnamed = kind === "tool" && parseUnnamedTool(text);
  if (!target.latest || (!unnamed && at >= target.latest.at)) target.latest = { at, label: describeActivity(kind, text) };
  prune(target, now);
  if (at <= now - RETENTION_MS) return;
  // Output chunks are never persisted, so they cannot be duplicated by polling.
  if (kind !== "output") {
    const key = JSON.stringify([kind, text.slice(0, 4000)]);
    const list = target.records.get(key) ?? [];
    if (source === "polled" && list.some(r => r.polled && r.at === at)) return;
    const match = list.find(r => !r[source] && Math.abs(r.at - at) <= MATCH_MS);
    if (match) {
      match[source] = true;
      if (source === "polled") match.at = at;
      return;
    }
    if (source === "polled" && at <= target.floor) return;
    list.push({ at, live: source === "live", polled: source === "polled" });
    target.records.set(key, list);
    if (++target.recordCount > MAX_RECORDS) {
      const times = [...target.records.values()].flat().map(r => r.at).sort((a, b) => a - b);
      target.floor = times[Math.floor(MAX_RECORDS / 4)];
      dropRecords(target, target.floor);
    }
  }
  const second = Math.floor(at / 1000);
  target.counts[second] = (target.counts[second] ?? 0) + 1;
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

/** A period during which the event stream was connected; no end means still connected. */
export interface ObservedSpan { start: number; end?: number }

/** Whether each bar was observed for its whole period so far. Unobserved is unknown, not idle. */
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

export interface LogEvent { at: number; kind: string; text: string; runId?: string }
export interface LogRow { key: string; at: number; lastAt: number; label: string; events: LogEvent[] }

/** Merges only updates that carry the same call ID. Titled events carry none, so they stay separate. */
export function logRows(sessionId: string, events: LogEvent[]): LogRow[] {
  const rows: LogRow[] = [];
  const tools = new Map<string, LogRow>();
  const seen = new Map<string, number>();
  for (const event of events) {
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
