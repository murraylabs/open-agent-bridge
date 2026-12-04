<template>
  <div class="panel">
    <div class="panel-header">
      <div v-if="mode === 'trace'" class="panel-heading acp-heading">
        <span class="panel-label acp-ellipsis" :title="store.selected?.title">{{ store.selected?.title }}</span>
        <span v-if="store.selected" class="panel-sublabel acp-subline">
          <AcpStatus :state="store.selected.state" />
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
          <p>Peer tools: {{ !store.detail.session.peerMessaging ? "off" : store.detail.session.peerMessagingAvailable ? "connected · master grant required" : "not connected by provider" }}</p>
          <p>Workspace: {{ store.detail.session.cwd }}</p>
          <p>Session: <code>{{ store.detail.session.id }}</code></p>
          <p>Identity: {{ store.detail.session.identity }}{{ store.detail.session.resumable ? ' · resumable' : '' }}</p>
          <details v-if="store.detail.session.availableModels?.length" class="acp-models"><summary>Available models ({{ store.detail.session.availableModels.length }})</summary><ul><li v-for="model in store.detail.session.availableModels" :key="model.modelId">{{ model.name }} <code>{{ model.modelId }}</code></li></ul></details>
        </details>
        <div v-if="store.detail.session.permission" class="acp-notice"><strong>Awaiting master approval</strong><p>{{ store.detail.session.permission.title }}</p><details v-if="store.detail.session.permission.details"><summary>Requested action</summary><pre>{{ store.detail.session.permission.details }}</pre></details></div>
        <div v-if="store.detail.session.error" class="acp-notice">{{ store.detail.session.error }}</div>
        <details v-for="row in rows" :key="row.key" class="acp-event">
          <summary class="event-log-row acp-log-row">
            <time :datetime="new Date(row.at).toISOString()">{{ formatTimestamp(new Date(row.at).toISOString()) }}</time>
            <span class="event-log-action" :title="row.label">{{ row.label }}</span>
            <span class="event-log-toggle" aria-hidden="true">▸</span>
          </summary>
          <div class="acp-event-details">
            <span class="acp-meta">{{ row.events[0].kind }}{{ row.tool?.kind ? ` (${row.tool.kind})` : '' }}{{ row.events[0].runId ? ` · run ${row.events[0].runId}` : '' }}{{ row.events.length > 1 ? ` · ${row.events.length} updates` : '' }}{{ row.tool?.durationMs !== undefined ? ` · gateway-observed ${formatDuration(row.tool.durationMs)}` : '' }}</span>
            <template v-for="(event, index) in row.events" :key="event.eventId ?? index">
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
            <AcpMarkdown class="acp-full" :source="run.prompt" />
          </details>
          <AcpMarkdown v-else class="acp-prompt" :source="run.prompt" />
          <div class="acp-meta">{{ store.detail.session.provider }}{{ run.modelId ? ` · ${run.modelId}` : '' }} · {{ run.state }}</div>
          <AcpMarkdown v-if="run.response" class="acp-response" :source="run.response" />
          <p v-else class="acp-response">{{ run.state === 'running' ? 'Waiting for agent output…' : 'No text response.' }}</p>
          <p v-if="run.error" class="acp-notice">{{ run.error }}</p>
          <span class="acp-meta">Run {{ run.id.slice(0,8) }}{{ run.stopReason ? ` · ${run.stopReason}` : '' }}{{ run.stopReason && ['max_tokens','max_turn_requests','refusal'].includes(run.stopReason) ? ' (did not finish normally)' : '' }}{{ run.result?.timing.durationMs !== null && run.result?.timing.durationMs !== undefined ? ` · ${formatDuration(run.result.timing.durationMs)}${run.result.timing.source === 'approximate_updatedAt' ? ' (approx)' : ''}` : '' }}</span>
        </article>
        <p class="acp-meta">Follow-up tasks are sent by your master agent using this session ID.</p>
      </template>
    </div>
  </div>
</template>
<script setup lang="ts">
import { computed } from "vue";
import { formatTimestamp } from "@/lib/utils";
import { formatDuration, logRows, modelName } from "@/lib/acp-activity";
import AcpMarkdown from "./AcpMarkdown.vue";
import AcpStatus from "./AcpStatus.vue";
import {useAcpStore} from "@/stores/acp";
defineProps<{mode:'trace'|'messages'}>();
const store=useAcpStore();
const rows=computed(()=>store.detail?logRows(store.detail.session.id,store.detail.activity):[]);
const isLong=(prompt:string)=>prompt.length>200||prompt.split("\n").length>3;
</script>
<style scoped>
.acp-content {padding:12px;overflow-wrap:anywhere;}
.acp-event {margin:0;}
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
.acp-prompt,.acp-response {line-height:1.6;font-size:13px;margin:8px 0 16px;}
.acp-preview {white-space:pre-wrap;}
.acp-prompt {padding:10px;border-left:2px solid var(--blue);background:var(--surface-1);}
.acp-notice pre {white-space:pre-wrap;font-size:11px;}
.acp-notice {padding:12px;border:1px solid var(--control-border);margin:12px 0;font-size:12px;white-space:pre-wrap;}
</style>
