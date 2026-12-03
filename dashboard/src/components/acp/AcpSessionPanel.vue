<template>
  <div class="panel">
    <div class="panel-header">
      <div v-if="mode === 'trace'" class="panel-heading acp-heading">
        <span class="panel-label acp-ellipsis" :title="store.selected?.title">{{ store.selected?.title }}</span>
        <span v-if="store.selected" class="panel-sublabel acp-subline">
          <AcpStatus :state="store.selected.state" :live="registry.status === 'connected' && !store.error" />
          <span class="acp-ellipsis" :title="store.selected.modelId">{{ store.selected.provider }}{{ store.selected.modelId ? ` · ${modelName(store.selected)}` : '' }}</span>
        </span>
      </div>
      <div v-else class="panel-heading acp-heading"><span class="panel-label">Task and response</span><span class="panel-sublabel acp-ellipsis">{{ store.selected?.provider }} · {{ store.selected?.title }}</span></div>
      <button v-if="mode === 'trace'" class="btn-ghost" @click="store.select(null)">All activity</button>
    </div>
    <div v-if="store.error" class="acp-notice" role="alert">{{ store.error }}</div>
    <div v-if="!store.detail" class="empty-state">Loading session…</div>
    <div v-else class="scrollable acp-content">
      <template v-if="mode === 'trace'">
        <details :key="store.detail.session.id" class="acp-summary">
          <summary>Session details</summary>
          <p v-if="store.detail.session.modelId">Model: {{ modelName(store.detail.session) }} <code>{{ store.detail.session.modelId }}</code>{{ store.detail.session.selectedModelId === store.detail.session.modelId ? ' · selected for this session' : '' }}</p>
          <p>Workspace: {{ store.detail.session.cwd }}</p>
          <p>Session: <code>{{ store.detail.session.id }}</code></p>
          <p>Identity: {{ store.detail.session.identity }}{{ store.detail.session.resumable ? ' · resumable' : '' }}</p>
          <details v-if="store.detail.session.availableModels?.length" class="acp-models"><summary>Available models ({{ store.detail.session.availableModels.length }})</summary><ul><li v-for="model in store.detail.session.availableModels" :key="model.modelId">{{ model.name }} <code>{{ model.modelId }}</code></li></ul></details>
        </details>
        <div v-if="store.detail.session.permission" class="acp-notice"><strong>Awaiting master approval</strong><p>{{ store.detail.session.permission.title }}</p><details v-if="store.detail.session.permission.details"><summary>Requested action</summary><pre>{{ store.detail.session.permission.details }}</pre></details></div>
        <div v-if="store.detail.session.error" class="acp-notice">{{ store.detail.session.error }}</div>
        <details v-for="row in rows" :key="row.key" class="acp-event" :class="{ fresh: isFresh(row.lastAt) }">
          <summary class="event-log-row acp-log-row">
            <time :datetime="new Date(row.at).toISOString()">{{ formatTimestamp(new Date(row.at).toISOString()) }}</time>
            <span class="event-log-action" :title="row.label">{{ row.label }}</span>
            <span class="event-log-toggle" aria-hidden="true">▸</span>
          </summary>
          <div class="acp-event-details">
            <span class="acp-meta">{{ row.events[0].kind }}{{ row.events[0].runId ? ` · run ${row.events[0].runId}` : '' }}{{ row.events.length > 1 ? ` · ${row.events.length} updates` : '' }}</span>
            <template v-for="(event, index) in row.events" :key="index">
              <div v-if="row.events.length > 1" class="acp-meta acp-update-time">{{ formatTimestamp(new Date(event.at).toISOString()) }}</div>
              <pre>{{ event.text }}</pre>
            </template>
          </div>
        </details>
      </template>
      <template v-else>
        <article v-for="run in store.detail.runs" :key="run.id" class="acp-turn">
          <div class="acp-meta">Master task · {{ new Date(run.createdAt).toLocaleTimeString() }}</div>
          <details v-if="isLong(run.prompt)" class="acp-prompt acp-prompt--long">
            <summary><span class="acp-preview">{{ run.prompt }}</span><span class="acp-expand" /></summary>
            <div class="acp-full">{{ run.prompt }}</div>
          </details>
          <p v-else class="acp-prompt">{{ run.prompt }}</p>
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
import { logRows, modelName } from "@/lib/acp-activity";
import { useRegistryStore } from "@/stores/registry";
import AcpStatus from "./AcpStatus.vue";
import {useAcpStore} from "@/stores/acp";
defineProps<{mode:'trace'|'messages'}>();
const store=useAcpStore();
const registry=useRegistryStore();
const rows=computed(()=>store.detail?logRows(store.detail.session.id,store.detail.activity):[]);
const isLong=(prompt:string)=>prompt.length>200||prompt.split("\n").length>3;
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
.acp-summary {padding-bottom:10px;border-bottom:1px solid var(--border-mid);font-size:12px;}
.acp-summary > summary {cursor:pointer;color:var(--text-dim);}
.acp-summary p {margin:8px 0;color:var(--text-dim);}
.acp-heading {min-width:0;flex:1;}
.acp-ellipsis {min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.acp-subline {display:flex;align-items:center;gap:6px;min-width:0;}
.acp-log-row {grid-template-columns:96px minmax(0,1fr) 10px;}
.acp-update-time {margin-top:8px;}
.acp-prompt--long summary {cursor:pointer;list-style:none;}
.acp-prompt--long summary::-webkit-details-marker {display:none;}
.acp-preview {display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden;}
.acp-expand {display:block;margin-top:6px;color:var(--blue);font-size:11px;}
.acp-expand::after {content:"Show full task ▸";}
.acp-prompt--long[open] .acp-preview {display:none;}
.acp-prompt--long[open] .acp-expand::after {content:"Collapse task ▾";}
.acp-full {margin-top:8px;}
.acp-summary code {font-size:11px;}
.acp-turn {padding:14px 0;border-bottom:1px solid var(--border-dim);}
.acp-meta {font-size:11px;color:var(--text-dim);}
.acp-prompt,.acp-response {white-space:pre-wrap;line-height:1.6;font-size:13px;margin:8px 0 16px;}
.acp-prompt {padding:10px;border-left:2px solid var(--blue);background:var(--surface-1);}
.acp-notice pre {white-space:pre-wrap;font-size:11px;}
.acp-notice {padding:12px;border:1px solid var(--control-border);margin:12px 0;font-size:12px;white-space:pre-wrap;}
</style>
