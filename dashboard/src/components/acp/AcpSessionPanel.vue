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
        <div class="work-context">
          <div class="work-context-label">WORKSPACE</div>
          <div class="work-workspace" :title="store.detail.session.cwd">{{ store.detail.session.cwd }}</div>
          <details :key="store.detail.session.id" class="acp-summary">
            <summary>Session details</summary>
            <details class="work-technical"><summary>Connection events</summary><pre>{{ JSON.stringify(store.detail.activity.filter(event => !event.tool), null, 2) }}</pre></details>
            <p>Session: <code>{{ store.detail.session.id }}</code></p>
            <p>Identity: {{ store.detail.session.identity }}{{ store.detail.session.resumable ? ' · resumable' : '' }}</p>
            <p>Peer tools: {{ !store.detail.session.peerMessaging ? "off" : store.detail.session.peerMessagingAvailable ? "connected · master grant required" : "not connected by provider" }}</p>
            <p v-if="store.detail.session.modelId">Model ID: <code>{{ store.detail.session.modelId }}</code></p>
            <details v-if="store.detail.session.availableModels?.length" class="acp-models"><summary>Available models ({{ store.detail.session.availableModels.length }})</summary><ul><li v-for="model in store.detail.session.availableModels" :key="model.modelId">{{ model.name }} <code>{{ model.modelId }}</code></li></ul></details>
          </details>
        </div>

        <div v-if="store.detail.session.permission" class="acp-notice"><strong>Awaiting master approval</strong><p>{{ store.detail.session.permission.title }}</p><details v-if="store.detail.session.permission.details"><summary>Requested action</summary><pre>{{ store.detail.session.permission.details }}</pre></details></div>
        <div v-if="store.detail.session.error" class="acp-notice">{{ store.detail.session.error }}</div>
        <p v-if="!feed.length" class="acp-meta">Waiting for agent activity…</p>
        <div class="conversation-feed">
        <template v-for="item in feed" :key="item.key">
          <div v-if="item.type === 'task'" class="feed-task">
            <details v-if="isLong(item.text)"><summary>{{ item.text.slice(0, 180) }}…</summary><AcpMarkdown :source="item.text" /></details>
            <AcpMarkdown v-else :source="item.text" />
          </div>
          <div v-else-if="item.type === 'message'" class="feed-message">
            <span v-if="item.legacy" class="acp-meta">Saved response · original message timing unavailable</span>
            <AcpMarkdown :source="item.text" />
          </div>
        <details v-else-if="item.type === 'tool' || item.type === 'event'" class="acp-event" :class="`work-event--${workLogEntry(item.row).state}`">
          <summary class="work-row">
            <span class="work-state" :title="workLogEntry(item.row).status" :aria-label="workLogEntry(item.row).status">{{ workLogEntry(item.row).symbol }}</span>
            <span class="feed-tool-title">{{ item.type === 'tool' ? toolSentence(item.row) : item.row.events[0].kind === 'plan' ? 'Updated plan' : item.row.label }}</span>
            <span v-if="item.row.tool?.durationMs !== undefined" class="feed-duration" title="Duration observed by gateway">{{ formatDuration(item.row.tool.durationMs) }}</span>
            <span class="event-log-toggle" aria-hidden="true">▸</span>
          </summary>
          <div class="acp-event-details">
            <div v-if="item.row.tool?.details?.cwd && item.row.tool.details.cwd !== store.detail.session.cwd" class="work-directory"><span>Command directory</span><code>{{ item.row.tool.details.cwd }}</code></div>
            <div v-if="item.row.tool?.details?.command" class="work-section"><span class="work-section-label">COMMAND</span><pre>{{ item.row.tool.details.command }}</pre></div>
            <ul v-if="item.row.tool?.details?.locations?.length" class="work-files"><li v-for="(location,index) in item.row.tool.details.locations" :key="index"><code>{{ location.path }}{{ location.line !== undefined ? `:${location.line}` : '' }}</code></li></ul>
            <div v-if="item.row.tool?.details?.output" class="work-section"><span class="work-section-label">OUTPUT</span><pre class="work-output">{{ item.row.tool.details.output }}</pre><p v-if="item.row.tool.details.truncated" class="acp-meta">Output limited to 32,768 characters.</p></div>
            <p v-else-if="item.row.tool" class="acp-meta">No text output recorded for this action.</p>
            <pre v-if="!item.row.tool" class="work-output">{{ item.row.events[item.row.events.length - 1].text }}</pre>
            <details class="work-technical"><summary>Event details · {{ item.row.events.length }} {{ item.row.events.length === 1 ? 'update' : 'updates' }}</summary><pre>{{ JSON.stringify(item.row.events, null, 2) }}</pre></details>
          </div>
        </details>
        </template>
        </div>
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
import { workLogEntry, conversationFeed, toolSentence } from "@/lib/acp-work-log";
import { computed } from "vue";
import { formatDuration, logRows, modelName } from "@/lib/acp-activity";
import AcpMarkdown from "./AcpMarkdown.vue";
import AcpStatus from "./AcpStatus.vue";
import {useAcpStore} from "@/stores/acp";
defineProps<{mode:'trace'|'messages'}>();
const store=useAcpStore();
const rows=computed(()=>store.detail?logRows(store.detail.session.id,store.detail.activity):[]);
const feed=computed(()=>conversationFeed(rows.value,store.detail?.runs??[]));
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
.acp-summary {font-size:11px;margin-top:8px;}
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

.work-context {padding:4px 0 14px;border-bottom:1px solid var(--border-mid);}
.work-context-label,.work-section-label {font-size:10px;letter-spacing:.08em;color:var(--text-dim);}
.work-workspace {font:12px/1.6 var(--font-mono);color:var(--heading);margin-top:4px;overflow-wrap:anywhere;}
 .work-row {cursor:pointer;list-style:none;}
.work-row::-webkit-details-marker {display:none;}
.work-row:focus-visible {outline:1px solid var(--blue);outline-offset:2px;}
.work-state {color:var(--text-dim);}
.work-event--completed .work-state {color:var(--emerald);}
.work-event--failed .work-state {color:var(--red);}
.work-event--in_progress .work-state {color:var(--blue);}
.work-row .event-log-toggle {color:var(--text-dim);}
.work-section {margin:8px 0 12px;}
.work-section pre,.work-output {background:var(--surface-0);border-left:2px solid var(--border-mid);padding:10px;max-height:340px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;}
.work-directory {display:grid;gap:4px;font-size:11px;color:var(--text-dim);}
.work-files {list-style:none;padding:0;font-size:11px;color:var(--text-dim);line-height:1.8;}
.work-technical {font-size:11px;color:var(--text-dim);margin-top:12px;}
.work-technical summary {cursor:pointer;}
.work-technical pre {max-height:300px;overflow:auto;}
@media(max-width:600px) {.work-row {gap:6px;}.work-row time {font-size:9px;}}

.conversation-feed {padding:18px 4px;}
.feed-task {margin:0 0 22px auto;padding:10px 14px;background:var(--surface-2);border:1px solid var(--border-dim);border-radius:12px;max-width:88%;font-size:13px;line-height:1.7;}
.feed-task summary {cursor:pointer;}
.feed-message {font-size:13px;line-height:1.8;margin:18px 0;color:var(--text);}
.work-row {display:flex;align-items:baseline;gap:8px;padding:5px 0;border:0;font-size:12px;line-height:1.7;}
.work-row:hover {background:transparent;color:var(--heading);}
.work-state {flex:0 0 14px;font-size:11px;}
.feed-tool-title {min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:var(--text-dim);}
.work-event--in_progress .feed-tool-title {color:var(--text);}
.work-event--failed .feed-tool-title {color:var(--red);}
.feed-duration {font-size:10px;color:var(--text-dim);white-space:nowrap;}
.work-row .event-log-toggle {font-size:10px;}
.acp-event-details {margin-left:22px;padding:4px 0 12px;}
.work-section-label {letter-spacing:0;text-transform:none;}
</style>
