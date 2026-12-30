<template>
  <div class="trace-entry">
    <button class="event-log-row" :aria-expanded="event.expanded" :aria-controls="`trace-details-${event.id}`" @click="store.toggleExpanded(event.id)">
      <time class="trace-entry__time" :datetime="event.timestamp">{{ formattedTime }}</time>
      <span class="event-log-agent" :title="event.agentName">{{ event.agentName }}</span>
      <span class="event-log-action" :class="{ 'event-log-error': event.state === 'failed' }" :title="summary">{{ summary }}</span>
      <span class="event-log-toggle" aria-hidden="true">{{ event.expanded ? '▾' : '▸' }}</span>
    </button>
    <AcpMarkdown v-if="outputText !== undefined" class="trace-entry__output" :source="outputText" />
    <div v-if="event.expanded" :id="`trace-details-${event.id}`" class="trace-entry__expanded">
      <div class="trace-entry__meta">
        <span>{{ event.state }}</span>
        <span>task {{ event.taskId }}</span>
        <span v-if="event.conversationId">conversation {{ event.conversationId }}</span>
        <span v-if="event.clientLabel || event.clientName">{{ event.clientLabel }} {{ event.clientName }}</span>
      </div>
      <PayloadViewer v-if="event.payload" :data="event.payload" />
      <PayloadViewer v-else-if="event.toolCallArgs" :data="event.toolCallArgs" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { useTraceStore } from "@/stores/trace";
import PayloadViewer from "./PayloadViewer.vue";
import AcpMarkdown from "../acp/AcpMarkdown.vue";
import { traceOutputText } from "@/lib/trace-output";
import { formatTimestamp } from "@/lib/utils";
import type { TraceEvent } from "@/types";
const props = defineProps<{ event: TraceEvent }>();
const store = useTraceStore();
const formattedTime = computed(() => formatTimestamp(props.event.timestamp));
const outputText = computed(() => traceOutputText(props.event));
const summary = computed(() => {
  if (outputText.value !== undefined) return "Response";
  const event = props.event;
  const payload = event.payload && typeof event.payload === "object" ? event.payload as Record<string, unknown> : {};
  if (typeof payload.text === "string") return payload.text.replace(/\s+/g, " ");
  if (typeof payload.content === "string") return payload.content.replace(/\s+/g, " ");
  if (event.kind === "channel-ack") return `Delivery: ${event.channelState ?? event.state}`;
  const action = event.toolCallName ?? event.stepName ?? event.skillId;
  return action ? `${action} · ${event.state}` : event.state;
});
</script>

<style scoped>
.trace-entry__output { padding: 8px 14px 14px; border-bottom: 1px solid var(--border-dim); }
.trace-entry__expanded { padding: 8px 12px 12px; border-bottom: 1px solid var(--border-dim); }
.trace-entry__meta { color: var(--text-dim); font-size: 11px; overflow-wrap: anywhere; }
.event-log-error { color: var(--red); }
</style>
