<template>
  <div class="panel">
    <div class="panel-header">
      <div class="panel-heading"><span class="panel-label">{{ mode === 'trace' ? 'Trace · ACP' : 'Messages · ACP' }}</span><span class="panel-sublabel">{{ store.selected?.provider }} · {{ store.selected?.title }}</span></div>
      <button v-if="mode === 'trace'" class="btn-ghost" @click="store.select(null)">All activity</button>
    </div>
    <div v-if="store.error" class="acp-notice" role="alert">{{ store.error }}</div>
    <div v-if="!store.detail" class="empty-state">Loading session…</div>
    <div v-else class="scrollable acp-content">
      <template v-if="mode === 'trace'">
        <div class="acp-summary"><AcpStatus :state="store.detail.session.state" :live="registry.status === 'connected' && !store.error" /><p v-if="store.detail.session.modelId" :title="store.detail.session.modelId">Model: {{ modelName(store.detail.session) }}{{ store.detail.session.selectedModelId === store.detail.session.modelId ? ' · selected for this session' : '' }}</p><details v-if="store.detail.session.availableModels?.length" class="acp-models"><summary>Available models ({{ store.detail.session.availableModels.length }})</summary><ul><li v-for="model in store.detail.session.availableModels" :key="model.modelId">{{ model.name }} <code>{{ model.modelId }}</code></li></ul></details><p>{{ store.detail.session.cwd }}</p><code>{{ store.detail.session.id }}</code></div>
        <div v-if="store.detail.session.permission" class="acp-notice"><strong>Awaiting master approval</strong><p>{{ store.detail.session.permission.title }}</p><details v-if="store.detail.session.permission.details"><summary>Requested action</summary><pre>{{ store.detail.session.permission.details }}</pre></details></div>
        <div v-if="store.detail.session.error" class="acp-notice">{{ store.detail.session.error }}</div>
        <details v-for="{ event, key } in rows" :key="key" class="acp-event" :class="{ fresh: isFresh(event.at) }">
          <summary class="event-log-row">
            <time :datetime="new Date(event.at).toISOString()">{{ formatTimestamp(new Date(event.at).toISOString()) }}</time>
            <span class="event-log-agent">{{ store.detail.session.provider }}</span>
            <span class="event-log-action" :title="event.text">{{ event.text }}</span>
            <span class="event-log-toggle" aria-hidden="true">▸</span>
          </summary>
          <div class="acp-event-details"><span class="acp-meta">{{ event.kind }}{{ event.runId ? ` · run ${event.runId}` : '' }}</span><pre>{{ event.text }}</pre></div>
        </details>
      </template>
      <template v-else>
        <article v-for="run in store.detail.runs" :key="run.id" class="acp-turn">
          <div class="acp-meta">Master task · {{ new Date(run.createdAt).toLocaleTimeString() }}</div>
          <p class="acp-prompt">{{ run.prompt }}</p>
          <div class="acp-meta">{{ store.detail.session.provider }}{{ run.modelId ? ` · ${run.modelId}` : '' }} · {{ run.state }}</div>
          <p class="acp-response">{{ run.response || (run.state === 'running' ? 'Waiting for agent output…' : 'No text response.') }}</p>
          <p v-if="run.error" class="acp-notice">{{ run.error }}</p>
          <span class="acp-meta">Run {{ run.id.slice(0,8) }}{{ run.stopReason ? ` · ${run.stopReason}` : '' }}</span>
        </article>
        <p class="acp-meta">Follow-up tasks are sent by your master agent using this session ID.</p>
      </template>
    </div>
  </div>
</template>
<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { formatTimestamp } from "@/lib/utils";
import { modelName } from "@/lib/acp-activity";
import { useRegistryStore } from "@/stores/registry";
import AcpStatus from "./AcpStatus.vue";
import {useAcpStore} from "@/stores/acp";
defineProps<{mode:'trace'|'messages'}>();
const store=useAcpStore();
const registry=useRegistryStore();
// Content-based keys keep open rows stable when the gateway trims old history.
const rows=computed(()=>{
  const seen=new Map<string,number>();
  return (store.detail?.activity??[]).map(event=>{
    const id=JSON.stringify([store.detail!.session.id,event.at,event.kind,event.runId,event.text]);
    const n=seen.get(id)??0;
    seen.set(id,n+1);
    return {event,key:`${id}${n}`};
  });
});
// Rows already present when a session is opened are history, not fresh.
const baseline=ref(Infinity);
watch(()=>store.detail?.session.id,id=>{
  baseline.value=id?Math.max(0,...store.detail!.activity.map(event=>event.at)):Infinity;
},{immediate:true});
const isFresh=(at:number)=>at>baseline.value&&store.now-at<3000;
</script>
<style scoped>
.acp-content {padding:12px;overflow-wrap:anywhere;}
.acp-event {margin:0;}
.acp-event.fresh {animation:acp-fresh 2s ease-out;}
@keyframes acp-fresh { from { background:var(--surface-3); } to { background:transparent; } }
@media (prefers-reduced-motion: reduce) { .acp-event.fresh {animation:none;} }
.acp-models {color:var(--text-dim);margin:10px 0;}
.acp-models ul {margin:6px 0 0;padding-left:16px;line-height:1.7;}
.acp-event-details {padding:8px 10px 12px;}
.acp-event-details pre {white-space:pre-wrap;font:12px/1.6 var(--font-mono);margin:8px 0 0;}
.acp-event[open] .event-log-toggle {transform:rotate(90deg);}
.acp-summary {padding-bottom:16px;border-bottom:1px solid var(--border-mid);font-size:12px;}
.acp-summary p {margin:10px 0;color:var(--text-dim);}
.acp-summary code {font-size:11px;}
.acp-turn {padding:14px 0;border-bottom:1px solid var(--border-dim);}
.acp-meta {font-size:11px;color:var(--text-dim);}
.acp-prompt,.acp-response {white-space:pre-wrap;line-height:1.6;font-size:13px;margin:8px 0 16px;}
.acp-prompt {padding:10px;border-left:2px solid var(--blue);background:var(--surface-1);}
.acp-notice pre {white-space:pre-wrap;font-size:11px;}
.acp-notice {padding:12px;border:1px solid var(--control-border);margin:12px 0;font-size:12px;white-space:pre-wrap;}
</style>
