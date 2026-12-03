<template>
  <button type="button" class="acp-session" :class="{ selected: store.selectedId === session.id, attention: session.state === 'awaiting_permission' }"
    :aria-current="store.selectedId === session.id ? 'true' : undefined" @click="store.select(session.id)">
    <span v-if="flashing" :key="store.flashAt(session.id)" class="acp-flash" aria-hidden="true" />
    <span class="acp-line">
      <AcpStatus :state="session.state" :live="live" />
      <strong class="acp-title" :title="session.title">{{ session.title }}</strong>
      <time class="acp-age" :datetime="new Date(activeAt).toISOString()" :title="`Last activity ${new Date(activeAt).toLocaleString()}`">{{ formatAge(activeAt, store.now) }}</time>
    </span>
    <span class="acp-action" :title="action">{{ session.provider }}<template v-if="action"> · {{ action }}</template></span>
    <AcpSparkline v-if="session.state !== 'stopped' || bars.some(Boolean)" :bars="bars" :observed="store.observed" :minutes="store.range" />
  </button>
</template>
<script setup lang="ts">
import { computed } from "vue";
import type { AcpSession } from "../../../../src/acp/types";
import { formatAge } from "@/lib/acp-activity";
import { useAcpStore } from "@/stores/acp";
import AcpSparkline from "./AcpSparkline.vue";
import AcpStatus from "./AcpStatus.vue";
const props = defineProps<{ session: AcpSession; live: boolean }>();
const store = useAcpStore();
const bars = computed(() => store.bars(props.session.id));
const activeAt = computed(() => Math.max(props.session.updatedAt, store.lastAt(props.session.id) ?? 0));
const action = computed(() => props.session.state === "awaiting_permission" && props.session.permission
  ? `Permission: ${props.session.permission.title}`
  : props.session.state === "failed" && props.session.error ? props.session.error : store.latest(props.session.id)?.label);
const flashing = computed(() => props.live && store.now - (store.flashAt(props.session.id) ?? 0) < 1500);
</script>
<style scoped>
.acp-session { position:relative;display:flex;flex-direction:column;gap:4px;width:100%;min-width:0;text-align:left;padding:8px 10px;margin-top:6px;border:1px solid var(--border-mid);border-radius:4px;background:var(--surface-1);color:var(--text);cursor:pointer; }
.acp-session:hover,.acp-session.selected { border-color:var(--blue); }
.acp-session.selected { background:var(--surface-2); }
.acp-session.attention { border-left:3px solid var(--amber); }
.acp-line { display:flex;align-items:center;gap:6px;min-width:0; }
.acp-title { flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:600; }
.acp-age { color:var(--text-dim);font-size:11px;font-variant-numeric:tabular-nums; }
.acp-action { overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--text-dim); }
.attention .acp-action { color:var(--amber); }
.acp-flash { position:absolute;inset:0;pointer-events:none;border-radius:3px;box-shadow:inset 0 0 0 1px var(--blue);opacity:0;animation:acp-flash 1.4s ease-out; }
@keyframes acp-flash { from { opacity:1; } to { opacity:0; } }
@media (prefers-reduced-motion: reduce) { .acp-flash { animation:none; } }
</style>
