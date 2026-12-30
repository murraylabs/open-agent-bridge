// Pinia store — task lifecycle trace events
import { defineStore } from "pinia";
import { ref, computed } from "vue";
import { randomUUID } from "@/lib/utils";
import { dashboardChannelRuntime } from "@/lib/channel-runtime";
import { appendTraceEvent } from "@/lib/trace-output";
import type { TraceEvent, WsMessage, TaskState, TraceEventKind } from "@/types";

const MAX_EVENTS = 500;

export interface TraceFilters {
  agentId?: string;
  skillId?: string;
  state?: TaskState;
  clientId?: string;
  kind?: TraceEventKind;
}

export const useTraceStore = defineStore("trace", () => {
  const events = ref<TraceEvent[]>([]);
  const filters = ref<TraceFilters>({});

  let unsubscribeRuntime: (() => void) | null = null;

  function handleRegistryMessage(msg: WsMessage) {
    if (msg.type === "task.update" && msg.data.skillId === "acp") {
      addEvent({
        id: randomUUID(),
        timestamp: [msg.data.timestamp, msg.timestamp].find(
          value => typeof value === "string" && Number.isFinite(Date.parse(value)),
        ) ?? new Date().toISOString(),
        agentId: msg.data.agentId,
        agentName: msg.data.agentName,
        taskId: msg.data.taskId,
        state: msg.data.state,
        skillId: msg.data.skillId,
        payload: msg.data.payload,
        clientId: msg.data.clientId,
        clientName: msg.data.clientName,
        expanded: false,
      });
    }
  }

  function addEvent(event: TraceEvent) {
    events.value = appendTraceEvent(events.value, event, MAX_EVENTS);
  }

  const filteredEvents = computed(() => {
    return events.value.filter((e) => {
      if (filters.value.agentId && e.agentId !== filters.value.agentId) return false;
      if (filters.value.skillId && e.skillId !== filters.value.skillId) return false;
      if (filters.value.state && e.state !== filters.value.state) return false;
      if (filters.value.clientId && e.clientId !== filters.value.clientId) return false;
      if (filters.value.kind && e.kind !== filters.value.kind) return false;
      return true;
    });
  });

  function setFilter(key: keyof TraceFilters, value: string | undefined) {
    filters.value = { ...filters.value, [key]: value || undefined };
  }

  function clearFilters() {
    filters.value = {};
  }

  function toggleExpanded(eventId: string) {
    const idx = events.value.findIndex((e) => e.id === eventId);
    if (idx !== -1) {
      events.value[idx] = { ...events.value[idx], expanded: !events.value[idx].expanded };
    }
  }

  function clearEvents() {
    events.value = [];
  }

  function destroy() {
    if (unsubscribeRuntime) {
      unsubscribeRuntime();
      unsubscribeRuntime = null;
    }
  }

  // Subscribe to the shared runtime instead of opening a second WebSocket
  unsubscribeRuntime = dashboardChannelRuntime.on('registry', (msg) => {
    try {
      handleRegistryMessage(msg);
    } catch (err) {
      console.warn('[trace-store] Error processing registry message:', err);
    }
  });

  return {
    events,
    filteredEvents,
    filters,
    setFilter,
    clearFilters,
    toggleExpanded,
    clearEvents,
    destroy,
  };
});
