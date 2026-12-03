<template>
  <svg class="acp-sparkline" viewBox="0 0 90 14" width="90" height="14" role="img" :aria-label="label">
    <title>{{ label }}</title>
    <rect v-for="(count, index) in bars" :key="index" :class="{ quiet: !count }"
      :x="index * 3" :y="14 - height(count)" width="2" :height="height(count)" />
  </svg>
</template>
<script setup lang="ts">
import { computed } from "vue";
const props = defineProps<{ bars: number[] }>();
const total = computed(() => props.bars.reduce((sum, count) => sum + count, 0));
const peak = computed(() => Math.max(4, ...props.bars));
const height = (count: number) => count ? Math.max(3, Math.round(14 * count / peak.value)) : 1;
const label = computed(() => `${total.value} observed event${total.value === 1 ? "" : "s"} in the last 60 seconds`);
</script>
<style scoped>
.acp-sparkline { flex-shrink:0;fill:var(--blue); }
.quiet { fill:var(--border-mid); }
</style>
