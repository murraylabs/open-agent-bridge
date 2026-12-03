<template>
  <span class="acp-status" :class="`acp-status--${state}`" role="img" :aria-label="`Status: ${status.label}`" :title="`${status.label}: ${status.hint}`">
    <svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" focusable="false">
      <polygon v-if="state === 'running'" points="2,1 11,6 2,11" />
      <polygon v-else-if="state === 'starting'" class="outline" points="2.5,2 10,6 2.5,10" />
      <circle v-else-if="state === 'idle'" cx="6" cy="6" r="4.5" />
      <rect v-else-if="state === 'stopped'" x="2" y="2" width="8" height="8" />
      <path v-else-if="state === 'awaiting_permission'" d="M5 1h2v6.5H5zM5 9h2v2H5z" />
      <path v-else class="outline cross" d="M2.5 2.5l7 7M9.5 2.5l-7 7" />
    </svg>
  </span>
</template>
<script setup lang="ts">
import { computed } from "vue";
import type { AcpState } from "../../../../src/acp/types";
const props = defineProps<{ state: AcpState }>();
const statuses: Record<AcpState, { label: string; hint: string }> = {
  starting: { label: "starting", hint: "Starting the agent process" },
  running: { label: "running", hint: "Agent is working on a task" },
  awaiting_permission: { label: "awaiting permission", hint: "Waiting for master approval" },
  idle: { label: "idle", hint: "Ready for a follow-up task" },
  stopped: { label: "stopped", hint: "Process stopped; history retained" },
  failed: { label: "failed", hint: "Last task or agent process failed" },
};
const status = computed(() => statuses[props.state]);
</script>
<style scoped>
.acp-status { display:inline-flex;align-items:center;flex-shrink:0;color:var(--text-dim); }
.acp-status svg { fill:currentColor; }
.acp-status .outline { fill:none;stroke:currentColor;stroke-width:1.4; }
.acp-status .cross { stroke-width:2; }
.acp-status--starting,.acp-status--running { color:var(--blue); }
.acp-status--awaiting_permission { color:var(--amber); }
.acp-status--idle { color:var(--emerald); }
.acp-status--failed { color:var(--red); }
</style>
