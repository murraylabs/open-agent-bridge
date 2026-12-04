<template>
  <section class="acp-connections" aria-labelledby="acp-connections-title">
    <h2 id="acp-connections-title">Gateway subagents</h2>
    <p>Let your master agent delegate through ACP. Check a provider to discover its models; no task is sent. A successful check confirms the ACP connection, not a paid model request.</p>
    <div class="env-note">Shared API keys: <code>~/.open-agent-bridge/.env</code> · loaded when the gateway starts. Restart it after changing this file. Provider logins stay in their own clients.</div>
    <label class="workspace">Workspace for checks<input v-model="cwd" placeholder="Absolute project directory" :disabled="!!checking" /></label>
    <div class="provider-grid">
      <article v-for="provider in providers" :key="provider.id" class="provider-card" :aria-busy="checking === provider.id">
        <header><h3>{{ provider.name }}</h3><code>{{ provider.id }}</code></header>
        <p class="check-state" :class="{ connected: results[provider.id]?.ok, failed: results[provider.id]?.error }" role="status">
          {{ checking === provider.id ? 'Checking ACP…' : results[provider.id]?.ok ? 'ACP connected' : results[provider.id]?.error ? 'Check failed' : 'Not checked' }}
        </p>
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
        <button class="btn-ghost" :disabled="!!checking || !cwd.trim()" @click="check(provider.id)">{{ checking === provider.id ? 'Checking…' : results[provider.id] ? 'Recheck connection' : 'Check connection' }}</button>
      </article>
    </div>
    <p class="delegation-hint">Once connected, ask your master agent to use <code>acp_delegate</code> with the provider ID above. Tasks and responses appear on the dashboard automatically.</p>
  </section>
</template>

<script setup lang="ts">
import { onBeforeUnmount, reactive, ref, watch } from "vue";
import type { AcpProvider } from "../../../../src/acp/types";
const props = defineProps<{ projectPath?: string }>();
const cwd = ref(props.projectPath ?? "");
const checking = ref<AcpProvider | null>(null);
interface Result { ok: boolean; error?: string; modelId?: string; models: { modelId: string; name: string }[] }
const results = reactive<Partial<Record<AcpProvider, Result>>>({});
const providers: { id: AcpProvider; name: string; instructions: string; command: string; login: string }[] = [
  { id: "codex", name: "Codex", instructions: "Install the Codex ACP adapter in the gateway environment.", command: "npm install -g @agentclientprotocol/codex-acp", login: "Sign in with: codex login" },
  { id: "claude", name: "Claude Code", instructions: "Install the Claude ACP adapter in the gateway environment.", command: "npm install -g @agentclientprotocol/claude-agent-acp", login: "Sign in with: claude auth login" },
  { id: "antigravity", name: "Antigravity", instructions: "Install Antigravity and ensure agy is on the gateway’s PATH. ACP is built in.", command: "agy", login: "Complete sign-in in Antigravity’s interactive session." },
  { id: "pi", name: "Pi", instructions: "Install Pi separately, then its ACP adapter (requires Pi 0.81.0+).", command: "npm install -g pi-acp@0.0.35", login: "Run pi and use /login, or add OPENROUTER_API_KEY to ~/.open-agent-bridge/.env and restart the gateway." },
  { id: "opencode", name: "OpenCode", instructions: "Install OpenCode in the gateway environment. ACP is built in; no extra adapter is needed.", command: "opencode auth login", login: "Complete provider sign-in, or configure supported provider API keys in the gateway’s environment file." },
];
watch(() => props.projectPath, path => { if (!cwd.value && path) cwd.value = path; });
watch(cwd, () => { for (const id of Object.keys(results) as AcpProvider[]) delete results[id]; });
let controller: AbortController | undefined;
onBeforeUnmount(() => controller?.abort());
async function check(provider: AcpProvider) {
  if (checking.value) return;
  checking.value = provider;
  delete results[provider];
  controller = new AbortController();
  const timeout = setTimeout(() => controller?.abort(), 70_000);
  try {
    const response = await fetch(`${import.meta.env.VITE_REGISTRY_URL ?? ""}/acp/models`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-OAB-ACP": "1" },
      body: JSON.stringify({ provider, cwd: cwd.value.trim() }), signal: controller.signal,
    });
    if (response.status === 404) throw new Error("This gateway needs updating. Restart it with the latest build, then recheck.");
    const data = await response.json();
    if (!response.ok) throw new Error(data.error ?? "ACP connection check failed.");
    results[provider] = { ok: true, modelId: data.modelId, models: data.availableModels ?? [] };
  } catch (error) {
    results[provider] = { ok: false, models: [], error: error instanceof Error && error.name === "AbortError" ? "Check timed out or was cancelled. Check the provider in your terminal, then retry." : (error as Error).message };
  } finally {
    clearTimeout(timeout);
    checking.value = null;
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
.provider-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 290px), 1fr)); gap: 16px; }
.provider-card { min-width: 0; display: flex; flex-direction: column; padding: 18px; background: var(--surface-1); border: 1px solid var(--border-mid); border-radius: 4px; }
header { display: flex; justify-content: space-between; gap: 12px; color: var(--text-dim); }
.check-state { color: var(--blue); }
.connected { color: var(--emerald); }
.failed, .failure { color: var(--red); overflow-wrap: anywhere; }
summary { cursor: pointer; color: var(--heading); font-size: 12px; padding: 8px 0; }
.setup { margin-bottom: 16px; }
pre { white-space: pre-wrap; padding: 10px; border: 1px solid var(--border-mid); background: var(--surface-0); }
.model-list ul { max-height: 180px; overflow: auto; list-style: none; padding: 0; }
.model-list li { display: grid; gap: 4px; padding: 8px 0; font-size: 12px; border-bottom: 1px solid var(--border-dim); }
.model-list code { color: var(--text-dim); }
button { margin-top: auto; align-self: start; }
button:disabled { opacity: .5; cursor: not-allowed; }
.delegation-hint { margin-top: 16px; }
</style>
