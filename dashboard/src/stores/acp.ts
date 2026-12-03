import { defineStore } from "pinia";
import { computed, onScopeDispose, reactive, ref } from "vue";
import {
  activityBars,
  applyActivitySnapshot,
  BAR_COUNT,
  emptyActivity,
  observedBars,
  observeLiveEvent,
  RANGES,
  type ObservedSpan,
  type RangeMinutes,
  type SessionActivity,
} from "@/lib/acp-activity";
import { dashboardChannelRuntime } from "@/lib/channel-runtime";
import type { AcpActivitySnapshot, AcpDetail, AcpSession, AcpToolSnapshot } from "../../../src/acp/types";

const base = import.meta.env.VITE_REGISTRY_URL ?? "";
const MAX_TRACKED_SESSIONS = 200;
const RANGE_KEY = "oab.dashboard.activity-range.v1";

function savedRange(): RangeMinutes {
  try {
    const value = Number(localStorage.getItem(RANGE_KEY));
    return RANGES.find(r => r === value) ?? 5;
  } catch {
    return 5;
  }
}

class HttpStatusError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
  }
}

export const useAcpStore = defineStore("acp", () => {
  const sessions = ref<AcpSession[]>([]);
  const selectedId = ref<string | null>(null);
  const detail = ref<AcpDetail | null>(null);
  const error = ref("");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active = false;
  let generation = 0;
  let controller: AbortController | undefined;
  const selected = computed(() => sessions.value.find(s => s.id === selectedId.value));
  const activity = reactive(new Map<string, SessionActivity>());
  const serverClockOffset = ref(0);
  const now = ref(Date.now());
  let clock: ReturnType<typeof setInterval> | undefined;

  function ensureEntry(id: string): SessionActivity {
    let entry = activity.get(id);
    if (!entry) {
      if (activity.size >= MAX_TRACKED_SESSIONS) {
        const firstKey = activity.keys().next().value;
        if (firstKey !== undefined) activity.delete(firstKey);
      }
      activity.set(id, emptyActivity());
      entry = activity.get(id)!;
    }
    return entry;
  }

  const range = ref<RangeMinutes>(savedRange());
  function setRange(value: RangeMinutes) {
    range.value = value;
    try {
      localStorage.setItem(RANGE_KEY, String(value));
    } catch {
      /* Selection still applies. */
    }
  }

  const spans = ref<ObservedSpan[]>([]);
  const activityStatus = ref<"ok" | "unavailable" | "stale" | null>(null);
  const activityError = ref("");
  const activityTruncated = ref(false);
  const omittedSessions = ref(0);
  const activitySessions = ref<Set<string>>(new Set());

  // One shared websocket covers every session; live events only update the latest label, never graph counts.
  const unsubscribe = dashboardChannelRuntime.on("registry", message => {
    if (message.type !== "task.update" || message.data.skillId !== "acp") return;
    const payload = message.data.payload as {
      sessionId?: unknown;
      kind?: unknown;
      text?: unknown;
      tool?: AcpToolSnapshot;
    } | undefined;
    if (typeof payload?.sessionId !== "string" || typeof payload.kind !== "string" || typeof payload.text !== "string") return;
    const entry = ensureEntry(payload.sessionId);
    observeLiveEvent(entry, {
      at: Date.parse(message.data.timestamp),
      kind: payload.kind,
      text: payload.text,
      tool: payload.tool,
    });
  });

  const bars = (id: string) => activityBars(activity.get(id), now.value, range.value);
  const unknownBars = new Array<boolean>(BAR_COUNT).fill(false);
  const observedFor = (id: string): boolean[] => {
    if (activityStatus.value !== "ok" || !activitySessions.value.has(id)) return unknownBars;
    return observedBars(spans.value, now.value, range.value);
  };
  const observed = computed(() =>
    activityStatus.value === "ok" ? observedBars(spans.value, now.value, range.value) : unknownBars,
  );
  const latest = (id: string) => activity.get(id)?.latest;
  const lastAt = (id: string) => activity.get(id)?.lastAt;
  onScopeDispose(() => {
    unsubscribe();
    stop();
  });

  async function get<T>(path: string, signal: AbortSignal): Promise<T> {
    const response = await fetch(`${base}/acp${path}`, { headers: { "X-OAB-ACP": "1" }, signal });
    if (!response.ok) {
      throw new HttpStatusError(
        response.status,
        response.status === 404
          ? "Restart the gateway to enable ACP session monitoring."
          : `ACP status unavailable (${response.status})`,
      );
    }
    return response.json();
  }

  async function refresh() {
    const current = ++generation;
    controller?.abort();
    const currentController = new AbortController();
    controller = currentController;
    const timeout = setTimeout(() => currentController.abort(), 10000);
    try {
      const [listResult, activityResult] = await Promise.allSettled([
        get<AcpSession[]>("/sessions", currentController.signal),
        get<AcpActivitySnapshot>("/activity", currentController.signal),
      ]);
      if (current !== generation) return;
      if (listResult.status === "rejected") throw listResult.reason;
      sessions.value = listResult.value;
      if (activityResult.status === "fulfilled") {
        const snapshot = activityResult.value;
        serverClockOffset.value = snapshot.now - Date.now();
        now.value = snapshot.now;
        applyActivitySnapshot(activity, snapshot);
        spans.value = snapshot.coverage;
        activityStatus.value = "ok";
        activityError.value = "";
        activityTruncated.value = snapshot.truncated;
        omittedSessions.value = snapshot.omittedSessions;
        activitySessions.value = new Set(Object.keys(snapshot.sessions));
      } else {
        const err = activityResult.reason;
        if (err instanceof HttpStatusError && err.status === 404) {
          activityStatus.value = "unavailable";
          activityError.value = "";
          spans.value = [];
          activityTruncated.value = false;
          omittedSessions.value = 0;
          activitySessions.value = new Set();
          for (const entry of activity.values()) entry.counts = {};
        } else if (active) {
          activityStatus.value = "stale";
          activityError.value = (err as Error)?.name === "AbortError"
            ? "Activity history request timed out"
            : (err as Error)?.message ?? "Activity history error";
          spans.value = [];
          activitySessions.value = new Set();
        }
      }
      const id = selectedId.value;
      if (id) {
        const result = await get<AcpDetail>(`/sessions/${id}`, currentController.signal);
        if (current === generation && id === selectedId.value) {
          detail.value = result;
          const entry = ensureEntry(id);
          for (const event of result.activity) {
            observeLiveEvent(entry, event);
          }
        }
      }
      error.value = "";
    } catch (e) {
      if (current === generation && (e as Error).name !== "AbortError") {
        error.value = (e as Error).message;
      }
    } finally {
      clearTimeout(timeout);
    }
  }

  async function tick() {
    await refresh();
    if (active) timer = setTimeout(tick, 1000);
  }
  function start() {
    if (active) return;
    active = true;
    now.value = Date.now() + serverClockOffset.value;
    clock = setInterval(() => {
      now.value = Date.now() + serverClockOffset.value;
    }, 1000);
    void tick();
  }
  function stop() {
    active = false;
    clearInterval(clock);
    clearTimeout(timer);
    controller?.abort();
  }
  function select(id: string | null) {
    selectedId.value = id;
    detail.value = null;
    void refresh();
  }
  return {
    sessions,
    selectedId,
    selected,
    detail,
    error,
    now,
    range,
    setRange,
    bars,
    observed,
    observedFor,
    activityStatus,
    activityError,
    activityTruncated,
    omittedSessions,
    latest,
    lastAt,
    start,
    stop,
    select,
  };
});
