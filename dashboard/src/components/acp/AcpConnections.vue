<template>
  <section class="acp-connections" aria-labelledby="acp-connections-title">
    <h2 id="acp-connections-title">Gateway subagents</h2>
    <p>Let your master agent delegate through ACP. Providers are checked in the background to discover their models; no task is sent. A successful check confirms the ACP connection, not a paid model request.</p>
    <div class="env-note">Shared API keys: <code>~/.open-agent-bridge/.env</code> · loaded when the gateway starts. Restart it after changing this file. Provider logins stay in their own clients.</div>
    <label class="workspace">Workspace for checks<input v-model="cwd" placeholder="Absolute project directory"  /></label>
    <div class="provider-grid">
      <article v-for="provider in providers" :key="provider.id" class="provider-card" :aria-busy="checking.has(provider.id)">
        <header><div class="provider-heading"><ProviderIcon :provider="provider.id" /><div><h3>{{ provider.name }}</h3><code>{{ provider.id }}</code></div></div><span class="protocol-label" :class="pillClass(provider.id)" role="status" :aria-label="`${provider.name}: ${checkLabel(provider.id)}`" :title="checkLabel(provider.id)">ACP<span class="sr-only"> · {{ checkLabel(provider.id) }}</span></span></header>
        <p v-if="results[provider.id]?.error" class="failure">{{ results[provider.id]?.error }}</p>
        <template v-if="results[provider.id]?.ok">
          <p>Current model: <code>{{ results[provider.id]?.modelId || 'Not reported by provider' }}</code></p>
          <details v-if="results[provider.id]?.models.length" class="model-list">
            <summary>{{ results[provider.id]?.models.length }} available models</summary>
            <ul><li v-for="model in results[provider.id]?.models" :key="model.modelId"><span>{{ model.name }}</span><code>{{ model.modelId }}</code></li></ul>
          </details>
          <p v-else>No model list reported. The provider may still accept tasks using its default.</p>
        </template>
        <details class="setup">
          <summary>Setup and sign-in</summary>
          <p>{{ provider.instructions }}</p>
          <pre>{{ provider.command }}</pre>
          <p>{{ provider.login }}</p>
        </details>
        <button class="btn-ghost" :disabled="checking.has(provider.id) || !cwd.trim()" @click="check(provider.id)">{{ checking.has(provider.id) ? 'Checking…' : results[provider.id] ? 'Recheck connection' : 'Check connection' }}</button>
      </article>
    </div>
    <p class="delegation-hint">Once connected, ask your master agent to use <code>acp_delegate</code> with the provider ID above. Tasks and responses appear on the dashboard automatically.</p>
  </section>
</template>

<script setup lang="ts">
import ProviderIcon from "../connections/ProviderIcon.vue";
import { onBeforeUnmount, reactive, ref, watch } from "vue";
import type { AcpProvider } from "../../../../src/acp/types";
const props = defineProps<{ projectPath?: string }>();
const cwd = ref(props.projectPath ?? "");
const checking = reactive(new Set<AcpProvider>());
interface Result { ok: boolean; error?: string; modelId?: string; models: { modelId: string; name: string }[] }
const results = reactive<Partial<Record<AcpProvider, Result>>>({});
const providers: { id: AcpProvider; name: string; instructions: string; command: string; login: string }[] = [
  { id: "codex", name: "Codex", instructions: "Install the Codex ACP adapter in the gateway environment.", command: "npm install -g @agentclientprotocol/codex-acp", login: "Sign in with: codex login" },
  { id: "claude", name: "Claude Code", instructions: "Install the Claude ACP adapter in the gateway environment.", command: "npm install -g @agentclientprotocol/claude-agent-acp", login: "Sign in with: claude auth login" },
  { id: "antigravity", name: "Antigravity", instructions: "Install Antigravity and ensure agy is on the gateway’s PATH. ACP is built in.", command: "agy", login: "Complete sign-in in Antigravity’s interactive session." },
  { id: "pi", name: "Pi", instructions: "Install Pi separately, then its ACP adapter (requires Pi 0.81.0+).", command: "npm install -g pi-acp@0.0.35", login: "Run pi and use /login, or add OPENROUTER_API_KEY to ~/.open-agent-bridge/.env and restart the gateway." },
  { id: "opencode", name: "OpenCode", instructions: "Install OpenCode in the gateway environment. ACP is built in; no extra adapter is needed.", command: "opencode auth login", login: "Complete provider sign-in, or configure supported provider API keys in the gateway’s environment file." },
  { id: "devin", name: "Devin", instructions: "Install Devin CLI from docs.devin.ai/cli in the gateway environment. ACP is built in; the gateway runs devin acp.", command: "devin auth login", login: "Complete browser sign-in, then check the connection. Uses the local Devin agent, not Devin Cloud." },
];
function checkLabel(id: AcpProvider) {
  return checking.has(id) ? "Checking…" : results[id]?.ok ? "Connected" : results[id]?.error ? "Connection failed" : "Not checked";
}
function pillClass(id: AcpProvider) {
  return checking.has(id) ? "protocol-label--checking" : results[id]?.ok ? "protocol-label--connected" : results[id]?.error ? "protocol-label--failed" : "";
}
watch(() => props.projectPath, path => { if (!cwd.value && path) cwd.value = path; });
const controllers = new Map<AcpProvider, AbortController>();
let generation = 0;
let scheduled: ReturnType<typeof setTimeout> | undefined;
function cancelChecks() {
  generation++;
  clearTimeout(scheduled);
  for (const controller of controllers.values()) controller.abort();
  controllers.clear();
  checking.clear();
}
watch(cwd, value => {
  cancelChecks();
  for (const id of Object.keys(results) as AcpProvider[]) delete results[id];
  if (!value.trim()) return;
  const current = generation;
  for (const provider of providers) checking.add(provider.id);
  scheduled = setTimeout(() => { void checkAll(current); }, 400);
}, { immediate: true });
onBeforeUnmount(cancelChecks);
async function checkAll(current: number) {
  let next = 0;
  async function worker() {
    while (current === generation && next < providers.length) {
      const provider = providers[next++];
      await check(provider.id, current);
    }
  }
  await Promise.all([worker(), worker()]);
}
async function check(provider: AcpProvider, current = generation) {
  if (current !== generation || controllers.has(provider) || !cwd.value.trim()) return;
  checking.add(provider);
  delete results[provider];
  const controller = new AbortController();
  controllers.set(provider, controller);
  const timeout = setTimeout(() => controller.abort(), 70_000);
  try {
    const response = await fetch(`${import.meta.env.VITE_REGISTRY_URL ?? ""}/acp/models`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-OAB-ACP": "1" },
      body: JSON.stringify({ provider, cwd: cwd.value.trim() }), signal: controller.signal,
    });
    if (response.status === 404) throw new Error("This gateway needs updating. Restart it with the latest build, then recheck.");
    const data = await response.json().catch(() => null);
    if (!response.ok) throw new Error(data?.error ?? `ACP connection check failed (HTTP ${response.status}).`);
    if (!data) throw new Error("Gateway returned an invalid model discovery response.");
    if (current === generation) results[provider] = { ok: true, modelId: data.modelId, models: data.availableModels ?? [] };
  } catch (error) {
    if (current === generation) results[provider] = { ok: false, models: [], error: error instanceof Error && error.name === "AbortError" ? "Check timed out or was cancelled. Check the provider in your terminal, then retry." : (error as Error).message };
  } finally {
    clearTimeout(timeout);
    if (current === generation) {
      checking.delete(provider);
      controllers.delete(provider);
    }
  }
}
</script>

<style scoped>
.acp-connections { margin: 24px 0 32px; }
h2, h3 { color: var(--heading); font-size: 14px; font-weight: 600; margin: 0 0 8px; }
p { color: var(--text-dim); font-size: 12px; line-height: 1.6; margin: 0 0 12px; }
code, pre { font-family: var(--font-mono); font-size: 12px; overflow-wrap: anywhere; }
.env-note { padding: 12px; margin: 16px 0; border: 1px solid var(--border-mid); background: var(--surface-1); color: var(--text-dim); font-size: 12px; line-height: 1.6; }
.workspace { display: grid; gap: 8px; color: var(--heading); font-size: 12px; margin: 16px 0; }
input { width: 100%; box-sizing: border-box; padding: 10px; background: var(--surface-0); color: var(--text); border: 1px solid var(--control-border); border-radius: 4px; }
.provider-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
.provider-card { min-width: 0; display: flex; flex-direction: column; padding: 18px; background: var(--surface-1); border: 1px solid var(--border-mid); border-radius: 4px; }
header { display: flex; justify-content: space-between; gap: 12px; color: var(--text-dim); }
.provider-heading { display: flex; align-items: center; gap: 12px; min-width: 0; }
.provider-heading h3 { margin: 0 0 4px; }
.protocol-label { font-size: 10px; letter-spacing: .08em; padding: 4px 6px; align-self: center; border: 1px solid var(--border-mid); border-radius: 3px; }
header { margin-bottom: 16px; }
.protocol-label--checking { color: #dfba7b; border-color: #dfba7b; background: #dfba7b12; }
.protocol-label--connected { color: var(--emerald); border-color: var(--emerald); background: color-mix(in srgb, var(--emerald) 8%, transparent); }
.protocol-label--failed { color: var(--red); border-color: var(--red); background: color-mix(in srgb, var(--red) 8%, transparent); }
.sr-only { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0,0,0,0); white-space: nowrap; border: 0; }
.failure { color: var(--red); overflow-wrap: anywhere; }
summary { cursor: pointer; color: var(--heading); font-size: 12px; padding: 8px 0; }
.setup { margin-bottom: 16px; }
pre { white-space: pre-wrap; padding: 10px; border: 1px solid var(--border-mid); background: var(--surface-0); }
.model-list ul { max-height: 180px; overflow: auto; list-style: none; padding: 0; }
.model-list li { display: grid; gap: 4px; padding: 8px 0; font-size: 12px; border-bottom: 1px solid var(--border-dim); }
.model-list code { color: var(--text-dim); }
button { margin-top: auto; align-self: start; }
button:disabled { opacity: .5; cursor: not-allowed; }
.delegation-hint { margin-top: 16px; }
@media (max-width: 1100px) { .provider-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 700px) { .provider-grid { grid-template-columns: 1fr; } }
</style>
