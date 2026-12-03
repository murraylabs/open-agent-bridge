<template>
  <span class="acp-status" :class="`acp-status--${state}`" role="img" :aria-label="`Status: ${status.label}`" :title="`${status.label}: ${status.hint}`">
    <span class="acp-status-symbol" :class="{ pulsing: pulse }" aria-hidden="true">{{ status.symbol }}</span>
  </span>
</template>
<script setup lang="ts">
import { computed } from "vue";
import type { AcpState } from "../../../../src/acp/types";
const props = defineProps<{ state: AcpState; live?: boolean }>();
const statuses: Record<AcpState, { symbol: string; label: string; hint: string }> = {
  starting: { symbol: "◌", label: "starting", hint: "Starting the agent process" },
  running: { symbol: "●", label: "running", hint: "Agent is working on a task" },
  awaiting_permission: { symbol: "!", label: "awaiting permission", hint: "Waiting for master approval" },
  idle: { symbol: "○", label: "idle", hint: "Ready for a follow-up task" },
  stopped: { symbol: "■", label: "stopped", hint: "Process stopped; history retained" },
  failed: { symbol: "✕", label: "failed", hint: "Last task or agent process failed" },
};
const status = computed(() => statuses[props.state]);
const pulse = computed(() => props.live && (props.state === "starting" || props.state === "running"));
</script>
<style scoped>
.acp-status { display:inline-flex;align-items:center;flex-shrink:0;color:var(--text-dim); }
.acp-status-symbol { display:inline-block;width:1em;text-align:center; }
.acp-status--starting,.acp-status--running { color:var(--blue); }
.acp-status--awaiting_permission { color:var(--amber); }
.acp-status--idle { color:var(--emerald); }
.acp-status--failed { color:var(--red); }
.pulsing { animation:acp-pulse 1.4s ease-in-out infinite; }
@keyframes acp-pulse { 50% { opacity:.3; } }
@media (prefers-reduced-motion: reduce) { .pulsing { animation:none; } }
</style>
