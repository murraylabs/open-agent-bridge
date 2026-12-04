<template>
  <div class="panel"><div class="panel-header"><span class="panel-label">Sessions</span><span class="panel-count">{{ acp.sessions.length }}</span></div>
    <div class="scrollable"><AcpSessionList /><p v-if="!acp.sessions.length" class="empty-state">Ask your master agent to delegate a task through the gateway. Sessions appear here automatically.</p></div>
  </div>
</template>
<script setup lang="ts">
import { useAcpStore } from "@/stores/acp";
import AcpSessionList from "@/components/acp/AcpSessionList.vue";
const acp = useAcpStore();
</script>
