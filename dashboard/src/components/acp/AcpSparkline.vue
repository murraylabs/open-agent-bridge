<template>
  <svg class="acp-sparkline" viewBox="0 0 60 26" preserveAspectRatio="none" role="img" :aria-label="label">
    <title>{{ label }}</title>
    <template v-for="(count, index) in bars" :key="index">
      <rect v-if="!observed[index]" class="unknown" :x="index" y="0" width="1" height="26" />
      <rect v-if="count || observed[index]" :class="{ quiet: !count }" :x="index + 0.15" :y="26 - height(count)" :width="count ? 0.7 : 0.85" :height="height(count)" />
    </template>
  </svg>
</template>
<script setup lang="ts">
import { computed } from "vue";
const props = defineProps<{ bars: number[]; observed: boolean[]; minutes: number }>();
const total = computed(() => props.bars.reduce((sum, count) => sum + count, 0));
const peak = computed(() => Math.max(4, ...props.bars));
const height = (count: number) => count ? Math.max(4, Math.round(26 * count / peak.value)) : 1;
const label = computed(() => {
  const events = `${total.value} event${total.value === 1 ? "" : "s"} seen in the last ${props.minutes} min`;
  return props.observed.every(Boolean) ? events : `${events}. Shaded periods were not observed, so activity there is unknown.`;
});
</script>
<style scoped>
.acp-sparkline { display:block;width:100%;height:26px;fill:var(--blue); }
.quiet { fill:var(--border-mid); }
.unknown { fill:var(--surface-3);opacity:.55; }
</style>
