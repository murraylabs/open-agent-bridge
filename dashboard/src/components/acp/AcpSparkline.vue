<template>
  <span class="acp-chart">
    <svg class="acp-sparkline" viewBox="0 0 60 26" preserveAspectRatio="none" role="img" :aria-label="label">
      <title>{{ label }}</title>
      <template v-for="(count, index) in bars" :key="index">
        <rect v-if="!observed[index]" class="unknown" :x="index" y="0" width="1" height="26" />
        <rect v-if="count || observed[index]" :class="count ? 'count' : 'quiet'" :x="index + 0.15" :y="26 - barHeight(count, 26)" :width="count ? 0.7 : 0.85" :height="barHeight(count, 26)" />
      </template>
    </svg>
    <span class="acp-axis" aria-hidden="true"><span>{{ minutes }}m ago</span><span>now</span></span>
  </span>
</template>
<script setup lang="ts">
import { computed } from "vue";
import { barHeight } from "@/lib/acp-activity";
const props = defineProps<{ bars: number[]; observed: boolean[]; minutes: number }>();
const total = computed(() => props.bars.reduce((sum, count) => sum + count, 0));
const label = computed(() => {
  const events = `${total.value} event${total.value === 1 ? "" : "s"} seen in the last ${props.minutes} min (bar height is logarithmic)`;
  return props.observed.every(Boolean) ? events : `${events}. Shaded periods were not fully observed, so activity there may be missing.`;
});
</script>
<style scoped>
.acp-chart { display:block;width:100%; }
.acp-sparkline { display:block;width:100%;height:26px; }
.count { fill:var(--emerald); }
.quiet { fill:var(--border-mid); }
.unknown { fill:var(--surface-3);opacity:.55; }
.acp-axis { display:flex;justify-content:space-between;margin-top:2px;color:var(--text-dim);font-size:10px;line-height:1.2; }
</style>
