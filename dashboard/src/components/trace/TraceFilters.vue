<template><div class="toolbar trace-toolbar">
  <div class="toolbar-field"><label class="toolbar-label" for="trace-session">Session</label><div class="select-wrap"><select id="trace-session" class="sig-select" :value="store.filters.agentId ?? ''" @change="store.setFilter('agentId', ($event.target as HTMLSelectElement).value)"><option value="">all</option><option v-for="session in acp.sessions" :key="session.id" :value="session.id">{{ session.title }}</option></select><span class="select-caret">▾</span></div></div>
  <div class="toolbar-field"><label class="toolbar-label" for="trace-state">State</label><div class="select-wrap"><select id="trace-state" class="sig-select" :value="store.filters.state ?? ''" @change="store.setFilter('state', ($event.target as HTMLSelectElement).value)"><option value="">all</option><option v-for="state in states" :key="state" :value="state">{{ state }}</option></select><span class="select-caret">▾</span></div></div>
  <div class="toolbar-count"><button v-if="hasFilters" class="btn-ghost" @click="store.clearFilters()">clear filters</button><span>{{ store.filteredEvents.length }} / {{ store.events.length }}</span></div>
</div></template>
<script setup lang="ts">
import { computed } from "vue";
import { useTraceStore } from "@/stores/trace";
import { useAcpStore } from "@/stores/acp";
const store = useTraceStore(); const acp = useAcpStore();
const hasFilters = computed(() => !!(store.filters.agentId || store.filters.state));
const states = ["starting", "running", "awaiting_permission", "idle", "stopped", "failed"];
</script>
<style scoped>
.trace-toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}

.trace-toolbar .toolbar-field {
  flex: 1 1 120px;
  min-width: 0;
}

.trace-toolbar .toolbar-count {
  flex: 1 0 100%;
  justify-content: flex-end;
  min-height: 20px;
  margin-left: 0;
}

.trace-count-active {
  color: var(--text-ink);
}

.trace-count-idle {
  color: var(--text-dim);
}

.trace-count-total {
  color: var(--text-dim);
}
</style>
