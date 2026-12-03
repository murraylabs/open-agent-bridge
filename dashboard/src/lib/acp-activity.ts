// Bounded rolling activity for one ACP session, built only from observed gateway events.
export const WINDOW_MS = 60_000;
export const BAR_COUNT = 30;
const BAR_MS = WINDOW_MS / BAR_COUNT;
const MAX_RECORDS = 200;
// A live broadcast is stamped just after the activity row it mirrors is persisted.
const MATCH_MS = 1_000;

interface ActivityRecord { at: number; key: string; live: boolean; polled: boolean }
export interface SessionActivity {
  counts: Record<number, number>;
  records: ActivityRecord[];
  latest?: { at: number; label: string };
}
export const emptyActivity = (): SessionActivity => ({ counts: {}, records: [] });

export function describeActivity(kind: string, text: string): string {
  // Output arrives as arbitrary fragments, so name the event rather than quote a piece of it.
  if (kind === "output") return "Streaming response output";
  const lines = text.split("\n").map(line => line.trim()).filter(Boolean);
  const line = (kind === "plan" && lines.find(l => l.startsWith("in_progress:"))) || lines[0] || kind;
  return line.slice(0, 160);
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
  if (!target.latest || at >= target.latest.at) target.latest = { at, label: describeActivity(kind, text) };
  for (const second of Object.keys(target.counts)) {
    if (Number(second) * 1000 <= now - WINDOW_MS - 1000) delete target.counts[Number(second)];
  }
  if (at <= now - WINDOW_MS) return;
  // Output chunks are never persisted, so they cannot be duplicated by polling.
  if (kind !== "output") {
    const key = JSON.stringify([kind, text.slice(0, 4000)]);
    if (source === "polled" && target.records.some(r => r.polled && r.key === key && r.at === at)) return;
    const match = target.records.find(r => !r[source] && r.key === key && Math.abs(r.at - at) <= MATCH_MS);
    if (match) {
      match[source] = true;
      if (source === "polled") match.at = at;
      return;
    }
    // Anything older than a full record list may already have been counted and evicted.
    if (source === "polled" && target.records.length >= MAX_RECORDS && at <= target.records[0].at) return;
    target.records.push({ at, key, live: source === "live", polled: source === "polled" });
    target.records.sort((a, b) => a.at - b.at);
    if (target.records.length > MAX_RECORDS) target.records.splice(0, target.records.length - MAX_RECORDS);
  }
  const second = Math.floor(at / 1000);
  target.counts[second] = (target.counts[second] ?? 0) + 1;
}

/** Event counts per bar, oldest first. */
export function activityBars(activity: SessionActivity | undefined, now: number): number[] {
  const bars = new Array<number>(BAR_COUNT).fill(0);
  for (const [second, count] of Object.entries(activity?.counts ?? {})) {
    const age = Math.max(0, now - Number(second) * 1000);
    if (age < WINDOW_MS) bars[BAR_COUNT - 1 - Math.floor(age / BAR_MS)] += count;
  }
  return bars;
}

export function modelName(session: { modelId?: string; availableModels?: { modelId: string; name: string }[] }) {
  return session.availableModels?.find(model => model.modelId === session.modelId)?.name ?? session.modelId;
}
