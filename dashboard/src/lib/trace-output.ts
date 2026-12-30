import type { TraceEvent } from "../types";

export function traceOutputText(event: TraceEvent): string | undefined {
  const payload = event.payload;
  if (event.skillId !== "acp" || !payload || typeof payload !== "object") return;
  if (!("kind" in payload) || payload.kind !== "output") return;
  return "text" in payload && typeof payload.text === "string" ? payload.text : undefined;
}

/** Keep each task's consecutive output together even when other tasks interleave. */
export function appendTraceEvent(events: TraceEvent[], event: TraceEvent, limit: number): TraceEvent[] {
  const text = traceOutputText(event);
  const index = events.findIndex(previous =>
    previous.agentId === event.agentId && previous.taskId === event.taskId,
  );
  const previous = events[index];
  const previousText = previous && traceOutputText(previous);
  if (text !== undefined && previousText !== undefined && previous.state === event.state) {
    const result = events.slice();
    result[index] = {
      ...previous,
      payload: { ...(previous.payload as Record<string, unknown>), text: previousText + text },
    };
    return result;
  }
  return [event, ...events].slice(0, limit);
}
