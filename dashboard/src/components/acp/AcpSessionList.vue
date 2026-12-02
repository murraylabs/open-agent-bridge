<template>
  <section class="acp-sessions">
    <div class="section-label-row"><span class="section-label section-label--accent">ACP Subagents</span><span class="section-count">{{ store.sessions.length }}</span></div>
    <p v-if="store.error" class="acp-note" role="status">{{ store.error }}</p>
    <p v-else-if="!store.sessions.length" class="acp-note">Tasks delegated by your master agent will appear here.</p>
    <button v-for="session in store.sessions" :key="session.id" class="acp-session" :class="{ selected: store.selectedId === session.id }" @click="store.select(session.id)">
      <span class="acp-session-top"><strong>{{ session.provider }}</strong><span :class="{ working: ['starting','running','awaiting_permission'].includes(session.state) }">{{ session.state.replaceAll('_', ' ') }}</span></span>
      <span class="acp-title">{{ session.title }}</span>
      <span class="acp-path" :title="session.cwd">{{ session.cwd }}</span>
      <span class="acp-id">{{ session.id.slice(0,8) }} · {{ session.identity }}{{ session.resumable ? ' · resumable' : '' }}</span>
    </button>
  </section>
</template>
<script setup lang="ts">
import {useAcpStore} from "@/stores/acp";
const store=useAcpStore();
</script>
<style scoped>
.acp-sessions { padding: 12px; border-bottom: 1px solid var(--border-mid); max-height: 50vh; overflow-y:auto; }
.acp-note {color:var(--text-dim);font-size:12px;line-height:1.5;}
.acp-session { display:flex;flex-direction:column;gap:6px;width:100%;text-align:left;padding:10px;margin-top:8px;border:1px solid var(--border-mid);border-radius:4px;background:var(--surface-1);color:var(--text); }
.acp-session:hover,.acp-session.selected {border-color:var(--blue);}
.acp-session-top {display:flex;justify-content:space-between;gap:8px;font-size:12px;}
.acp-session-top strong {color:var(--heading);font-size:13px;}
.acp-title,.acp-path {overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:100%;}
.acp-path,.acp-id {color:var(--text-dim);font-size:11px;}
.working {color:var(--blue);}
</style>
