<template>
  <div class="app-shell">
    <AppHeader />
    <div ref="frame" class="app-frame dashboard-grid" :class="{ 'is-resizing': dragging !== null }" :style="panelStyle">
      <div id="dashboard-agents" class="app-column"><AgentGrid /></div>
      <div class="panel-divider" role="separator" tabindex="0" aria-label="Resize Agents and Trace" aria-orientation="vertical" aria-controls="dashboard-agents"
        :aria-valuemin="200" :aria-valuemax="leftMax" :aria-valuenow="leftWidth" :aria-valuetext="`${leftWidth} pixels`"
        title="Drag to resize · Arrow keys to adjust · Double-click to reset"
        @pointerdown="startDrag($event, 'left')" @pointermove="moveDrag" @pointerup="endDrag" @pointercancel="endDrag" @lostpointercapture="endDrag"
        @keydown="resizeWithKey($event, 'left')" @dblclick="resetWidth('left')" />
      <div id="dashboard-trace" class="app-column"><AcpSessionPanel v-if="acp.selectedId" mode="trace" /><TraceTimeline v-else /></div>
      <div class="panel-divider panel-divider--right" role="separator" tabindex="0" aria-label="Resize Trace and Messages" aria-orientation="vertical" aria-controls="dashboard-messages"
        :aria-valuemin="240" :aria-valuemax="rightMax" :aria-valuenow="rightWidth" :aria-valuetext="`${rightWidth} pixels`"
        title="Drag to resize · Arrow keys to adjust · Double-click to reset"
        @pointerdown="startDrag($event, 'right')" @pointermove="moveDrag" @pointerup="endDrag" @pointercancel="endDrag" @lostpointercapture="endDrag"
        @keydown="resizeWithKey($event, 'right')" @dblclick="resetWidth('right')" />
      <div id="dashboard-messages" class="app-column"><AcpSessionPanel v-if="acp.selectedId" mode="messages" /><div v-else class="panel"><div class="panel-header"><span class="panel-label">Task and response</span></div><div class="empty-state">Select a session to view its tasks and responses.</div></div></div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import AppHeader from "@/components/layout/AppHeader.vue";
import AgentGrid from "@/components/agents/AgentGrid.vue";
import TraceTimeline from "@/components/trace/TraceTimeline.vue";


import AcpSessionPanel from "@/components/acp/AcpSessionPanel.vue";
import { useAcpStore } from "@/stores/acp";
const acp = useAcpStore();
onMounted(acp.start);
onUnmounted(acp.stop);

type Side = "left" | "right";
const storageKey = "oab.dashboard.panel-widths.v1";
const frame = ref<HTMLElement | null>(null);
const available = ref(1440);
const viewport = ref(1440);
const widths = ref({ left: 280, right: 340 });
const dragging = ref<{ side: Side; x: number; width: number; pointerId: number } | null>(null);
const threeColumns = computed(() => viewport.value > 1180);
const clamp = (value: number, min: number, max: number) => Math.round(Math.max(min, Math.min(max, value)));
// Reserve space for Trace and the other sidebar, including the 6px dividers.
const leftWidth = computed(() => clamp(widths.value.left, 200, available.value - 260 - (threeColumns.value ? 240 + 12 : 6)));
const rightMax = computed(() => Math.max(240, available.value - leftWidth.value - 260 - 12));
const rightWidth = computed(() => clamp(widths.value.right, 240, rightMax.value));
const leftMax = computed(() => Math.max(200, available.value - 260 - (threeColumns.value ? rightWidth.value + 12 : 6)));
const panelStyle = computed(() => ({ "--agents-width": `${leftWidth.value}px`, "--messages-width": `${rightWidth.value}px` }));
let observer: ResizeObserver | undefined;
function measure() {
  available.value = frame.value?.clientWidth ?? window.innerWidth;
  viewport.value = window.innerWidth;
}
function save() {
  try { localStorage.setItem(storageKey, JSON.stringify(widths.value)); } catch { /* Resizing still works without storage. */ }
}
function setWidth(side: Side, width: number) {
  // Normalize widths after a viewport change before applying an interactive adjustment.
  widths.value = { left: leftWidth.value, right: rightWidth.value };
  widths.value[side] = clamp(width, side === "left" ? 200 : 240, side === "left" ? leftMax.value : rightMax.value);
}
function startDrag(event: PointerEvent, side: Side) {
  if (event.button !== 0 || dragging.value) return;
  event.preventDefault();
  const target = event.currentTarget as HTMLElement;
  target.focus();
  target.setPointerCapture(event.pointerId);
  dragging.value = { side, x: event.clientX, width: side === "left" ? leftWidth.value : rightWidth.value, pointerId: event.pointerId };
}
function moveDrag(event: PointerEvent) {
  const drag = dragging.value;
  if (!drag || drag.pointerId !== event.pointerId) return;
  setWidth(drag.side, drag.width + (event.clientX - drag.x) * (drag.side === "left" ? 1 : -1));
}
function endDrag(event: PointerEvent) {
  if (!dragging.value || dragging.value.pointerId !== event.pointerId) return;
  dragging.value = null;
  const target = event.currentTarget as HTMLElement;
  if (target.hasPointerCapture(event.pointerId)) target.releasePointerCapture(event.pointerId);
  save();
}
function resetWidth(side: Side) { setWidth(side, side === "left" ? 280 : 340); save(); }
function resizeWithKey(event: KeyboardEvent, side: Side) {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const current = side === "left" ? leftWidth.value : rightWidth.value;
  const delta = (event.shiftKey ? 40 : 10) * (event.key === "ArrowRight" ? 1 : -1) * (side === "left" ? 1 : -1);
  const next = event.key === "Home" ? (side === "left" ? 200 : 240) : event.key === "End" ? (side === "left" ? leftMax.value : rightMax.value) : current + delta;
  setWidth(side, next); save();
}
onMounted(() => {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.right)) widths.value = { left: saved.left, right: saved.right };
  } catch { /* Ignore invalid or unavailable saved preferences. */ }
  measure();
  observer = new ResizeObserver(measure);
  if (frame.value) observer.observe(frame.value);
  window.addEventListener("resize", measure);
});
onUnmounted(() => { observer?.disconnect(); window.removeEventListener("resize", measure); });
</script>

<style scoped>
.dashboard-grid { grid-template-columns: var(--agents-width) 6px minmax(260px, 1fr) 6px var(--messages-width); }
.app-column { min-width: 0; border-right: 0; overflow: hidden; }
/* Side-by-side panes fill the window and scroll internally; stacked panes scroll the page. */
@media (min-width: 901px) {
  .app-shell { height: 100vh; }
  .dashboard-grid { min-height: 0; grid-template-rows: minmax(0, 1fr); }
}
@media (min-width: 901px) and (max-width: 1180px) {
  .dashboard-grid { grid-template-rows: minmax(0, 3fr) minmax(0, 2fr); }
}
.panel-divider { position: relative; cursor: col-resize; touch-action: none; background: var(--bg); outline: none; }
.panel-divider::after { content: ""; position: absolute; top: 0; bottom: 0; left: 2px; width: 1px; background: var(--border-mid); }
.panel-divider:hover::after, .panel-divider:focus-visible::after, .is-resizing .panel-divider:active::after { left: 1px; width: 4px; background: var(--blue); }
.is-resizing, .is-resizing :deep(*) { cursor: col-resize !important; user-select: none !important; }
@media (max-width: 1180px) {
  .dashboard-grid { grid-template-columns: var(--agents-width) 6px minmax(260px, 1fr); }
  .panel-divider--right { display: none; }
}
@media (max-width: 900px) {
  .dashboard-grid { grid-template-columns: minmax(0, 1fr); }
  .panel-divider { display: none; }
}
</style>
