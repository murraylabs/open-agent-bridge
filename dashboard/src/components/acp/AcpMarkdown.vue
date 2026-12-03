<template>
  <!-- eslint-disable-next-line vue/no-v-html -- renderMarkdown sanitises its output -->
  <div class="acp-markdown" v-html="html" />
</template>
<script setup lang="ts">
import { computed } from "vue";
import { renderMarkdown } from "@/lib/markdown";
const props = defineProps<{ source: string }>();
const html = computed(() => renderMarkdown(props.source));
</script>
<style scoped>
.acp-markdown { min-width:0;font-size:13px;line-height:1.6;overflow-wrap:anywhere; }
.acp-markdown :deep(> :first-child) { margin-top:0; }
.acp-markdown :deep(> :last-child) { margin-bottom:0; }
.acp-markdown :deep(:is(p,ul,ol,pre,table,blockquote)) { margin:8px 0; }
.acp-markdown :deep(p) { white-space:pre-wrap; }
.acp-markdown :deep(:is(h1,h2,h3,h4,h5,h6)) { margin:14px 0 6px;color:var(--heading);font-size:13px;font-weight:600;line-height:1.4; }
.acp-markdown :deep(h1) { font-size:15px; }
.acp-markdown :deep(h2) { font-size:14px; }
.acp-markdown :deep(ul) { list-style:disc;padding-left:20px; }
.acp-markdown :deep(ol) { list-style:decimal;padding-left:24px; }
.acp-markdown :deep(a) { color:var(--blue);text-decoration:underline; }
.acp-markdown :deep(strong) { font-weight:600; }
.acp-markdown :deep(code) { font:12px var(--font-mono);background:var(--surface-2);border-radius:3px;padding:1px 4px; }
.acp-markdown :deep(pre) { overflow-x:auto;padding:8px 10px;background:var(--surface-0);border:1px solid var(--border-dim);border-radius:4px; }
.acp-markdown :deep(pre code) { display:block;width:max-content;min-width:100%;padding:0;background:none;white-space:pre;overflow-wrap:normal; }
.acp-markdown :deep(table) { display:block;max-width:100%;overflow-x:auto;border-collapse:collapse; }
.acp-markdown :deep(:is(th,td)) { border:1px solid var(--border-mid);padding:4px 8px;text-align:left;overflow-wrap:normal; }
.acp-markdown :deep(blockquote) { padding-left:10px;border-left:2px solid var(--border-mid);color:var(--text-dim); }
.acp-markdown :deep(hr) { border:0;border-top:1px solid var(--border-mid); }
</style>
