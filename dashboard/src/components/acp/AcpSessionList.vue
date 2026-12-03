<template>
  <section class="acp-sessions" aria-label="ACP subagents">
    <div class="acp-toolbar">
      <span class="section-label section-label--accent">Subagents</span>
      <div class="acp-ranges" role="group" aria-label="Activity time range">
        <button v-for="minutes in RANGES" :key="minutes" type="button" :aria-pressed="store.range === minutes" @click="store.setRange(minutes)">{{ minutes }}m</button>
      </div>
    </div>
    <p v-if="registry.status !== 'connected'" class="acp-note" role="status"><span aria-hidden="true">○</span> {{ registry.status === 'connecting' ? 'Connecting to live events…' : 'Live events disconnected' }}</p>
    <p v-if="store.error" class="acp-note" role="status">{{ store.error }}</p>
    <p v-else-if="!store.sessions.length" class="acp-note">Tasks delegated by your master agent will appear here.</p>
    <p v-if="store.activityStatus === 'unavailable' && store.sessions.length" class="acp-note acp-legend"><span class="acp-swatch" aria-hidden="true" /> activity history unavailable on this gateway (unknown)</p>
    <p v-else-if="store.activityStatus === 'stale' && store.sessions.length" class="acp-note acp-legend"><span class="acp-swatch" aria-hidden="true" /> activity history stale — {{ store.activityError }} (unknown)</p>
    <p v-else-if="store.sessions.length && (!store.observed.every(Boolean) || store.activityTruncated)" class="acp-note acp-legend"><span class="acp-swatch" aria-hidden="true" /> not covered by gateway history (unknown)<template v-if="store.activityTruncated"> · {{ store.omittedSessions }} older omitted</template></p>
    <AcpSessionCard v-for="session in current" :key="session.id" :session="session" />
    <details v-if="stopped.length" class="acp-stopped">
      <summary>Stopped ({{ stopped.length }})</summary>
      <AcpSessionCard v-for="session in stopped" :key="session.id" :session="session" />
    </details>
  </section>
</template>
<script setup lang="ts">
import { computed } from "vue";
import type { AcpState } from "../../../../src/acp/types";
import { RANGES } from "@/lib/acp-activity";
import { useAcpStore } from "@/stores/acp";
import { useRegistryStore } from "@/stores/registry";
import AcpSessionCard from "./AcpSessionCard.vue";
const store = useAcpStore();
const registry = useRegistryStore();
const order: Record<AcpState, number> = { awaiting_permission: 0, running: 1, starting: 1, failed: 2, idle: 3, stopped: 4 };
// Creation order within a group keeps cards from jumping on every event.
const sorted = computed(() => [...store.sessions].sort((a, b) => order[a.state] - order[b.state] || b.createdAt - a.createdAt));
const current = computed(() => sorted.value.filter(s => s.state !== "stopped"));
const stopped = computed(() => sorted.value.filter(s => s.state === "stopped"));
</script>
<style scoped>
.acp-sessions { padding:10px 10px 12px; }
.acp-toolbar { display:flex;align-items:center;justify-content:space-between;gap:8px; }
.acp-ranges { display:flex;border:1px solid var(--border-mid);border-radius:3px;overflow:hidden; }
.acp-ranges button { padding:2px 8px;border:0;background:transparent;color:var(--text-dim);font:11px var(--font-mono);cursor:pointer; }
.acp-ranges button[aria-pressed="true"] { background:var(--surface-3);color:var(--text); }
.acp-ranges button:focus-visible { outline-offset:-2px; }
.acp-note { color:var(--text-dim);font-size:12px;line-height:1.5;margin:8px 0 0; }
.acp-legend { display:flex;align-items:center;gap:6px;font-size:11px; }
.acp-swatch { width:12px;height:9px;background:var(--surface-3); }
.acp-stopped { margin-top:10px; }
.acp-stopped > summary { cursor:pointer;color:var(--text-dim);font-size:12px;padding:4px 0; }
</style>
