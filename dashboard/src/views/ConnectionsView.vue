<template>
  <div class="app-shell">
    <AppHeader />
    <main class="connections-page">
      <header class="connections-heading">
        <div>
          <h1>Connections</h1>
          <p>Set up gateway subagents and connect your existing AI clients.</p>
        </div>
        <button class="btn-ghost" :disabled="busy" @click="refresh">{{ loading ? 'Checking…' : 'Refresh status' }}</button>
      </header>

      <div v-if="error" class="connection-notice connection-notice--error" role="alert">{{ error }}</div>
      <div v-if="snapshot" class="environment-bar">
        <span class="chip chip-cyan">{{ snapshot.environment }}</span>
        <span>Project <code>{{ snapshot.projectPath }}</code></span>
        <span class="environment-note">Checks run here. Windows and WSL logins may differ.</span>
      </div>
      <p v-else-if="loading" role="status">Checking installed clients and sign-in status…</p>

      <div class="connection-tabs" role="tablist" aria-label="Connection role" @keydown="switchTabKey">
        <button id="subagents-tab" role="tab" :aria-selected="tab === 'subagents'" :tabindex="tab === 'subagents' ? 0 : -1" aria-controls="subagents-panel" @click="selectTab('subagents')">Subagents · gateway calls them</button>
        <button id="callers-tab" role="tab" :aria-selected="tab === 'callers'" :tabindex="tab === 'callers' ? 0 : -1" aria-controls="callers-panel" @click="selectTab('callers')">Callers · they call the bridge</button>
      </div>
      <section v-show="tab === 'subagents'" id="subagents-panel" role="tabpanel" aria-labelledby="subagents-tab"><AcpConnections :project-path="snapshot?.projectPath" /></section>
      <section v-show="tab === 'callers'" id="callers-panel" role="tabpanel" aria-labelledby="callers-tab">
      <h2>Callers</h2>
      <p>The same client can be a caller and a subagent. These connections let master agents use the gateway’s MCP tools. No live-session injection plugin is needed.</p>

      <div v-if="snapshot" class="connections-grid" :aria-busy="busy">
        <article v-for="client in snapshot.clients" :key="client.id" class="connection-card" :class="{ 'connection-card--paused': !client.monitored }">
          <header class="connection-card-header">
            <div class="client-heading"><ProviderIcon :provider="client.id" /><div><span class="provider-label">{{ client.provider }}</span><h2>{{ client.name }}</h2></div></div>
            <label class="monitor-toggle"><input type="checkbox" :checked="client.monitored" :disabled="busy" @change="toggle(client, ($event.target as HTMLInputElement).checked)" /> Monitor</label>
          </header>
          <div class="connection-state" :class="{ 'connection-state--live': client.liveSessions > 0 }">{{ state(client) }}</div>
          <ol class="connection-steps">
            <li><span class="step-marker" :class="{ 'step-marker--ok': client.installed }">1</span><div><strong>Install client</strong><p>{{ client.installed ? 'Available in this environment' : 'Install the provider’s client in this environment, then refresh.' }}</p></div><span>{{ client.installed ? '✓' : '—' }}</span></li>
            <li><span class="step-marker" :class="{ 'step-marker--ok': client.authentication === 'yes' }">2</span><div><strong>Sign in</strong><p>{{ client.authenticationDetail }}</p></div><span>{{ client.authentication === 'yes' ? '✓' : client.authentication === 'no' ? '!' : '?' }}</span></li>
            <li><span class="step-marker" :class="{ 'step-marker--ok': client.configured === 'yes' }">3</span><div><strong>Set up bridge</strong><p>{{ client.configurationDetail }}</p></div><span>{{ client.configured === 'yes' ? '✓' : client.configured === 'no' ? '—' : '?' }}</span></li>
            <li><span class="step-marker" :class="{ 'step-marker--ok': client.liveSessions > 0 }">4</span><div><strong>Verify connection</strong><p>{{ client.liveSessions ? `${client.liveSessions} live bridge session(s)` : 'Start or restart the MCP client, then test.' }}</p></div><span>{{ client.liveSessions ? '✓' : '—' }}</span></li>
          </ol>
          <p v-if="!client.setupAvailable && client.monitored" class="setup-hint">{{ client.setupHint }}</p>
          <div class="connection-actions">
            <button class="btn-ghost" :disabled="busy || !client.installed || !client.monitored" @click="guide = { client, mode: 'login' }">{{ client.authentication === 'yes' ? 'Login details' : 'Sign in…' }}</button>
            <button v-if="client.configured !== 'yes'" class="btn-primary" :disabled="busy || !client.setupAvailable" @click="guide = { client, mode: 'setup' }">Set up bridge…</button>
            <button class="btn-ghost" :disabled="busy || !client.monitored || !client.installed" @click="test(client)">{{ working === client.id ? 'Checking…' : 'Test connection' }}</button>
          </div>
          <p v-if="results[client.id]" class="test-result" role="status">{{ results[client.id] }}</p>
        </article>
      </div>

      <section v-if="guide" class="connection-guide" aria-labelledby="guide-title">
        <div class="guide-title-row"><h2 id="guide-title" ref="guideTitle" tabindex="-1">{{ guide.mode === 'login' ? `Sign in to ${guide.client.name}` : `Connect ${guide.client.name}` }}</h2><button class="btn-ghost" :disabled="busy" @click="guide = null">Close</button></div>
        <template v-if="guide.mode === 'login'">
          <p>Run this in a <strong>{{ snapshot?.environment }}</strong> terminal. Complete the client’s sign-in flow, then recheck below. No password or token is entered into this dashboard.</p>
          <div class="command-row"><code>{{ guide.client.loginCommand }}</code><button class="btn-ghost" @click="copy(guide.client.loginCommand)">{{ copied ? 'Copied' : 'Copy command' }}</button></div>
          <p v-if="guide.client.id === 'pi'" class="setup-hint">Use <code>/login</code> inside Pi, or configure its provider API key in the terminal environment.</p>
          <p v-if="guide.client.id === 'codex'" class="setup-hint">If a browser cannot open, run <code>codex login --device-auth</code> instead.</p>
          <p v-if="guide.client.id === 'antigravity'" class="setup-hint">Antigravity handles sign-in in its own interactive session. This dashboard cannot verify its login independently.</p>
          <button class="btn-primary" :disabled="busy" @click="refresh">I’ve signed in — recheck</button>
        </template>
        <template v-else>
          <p>This adds the bridge to <strong>{{ guide.client.name }}</strong>. Existing entries and other servers are preserved.</p>
          <p class="setup-scope">Changes apply to: <code>{{ guide.client.setupScope }}</code></p>
          <p>{{ guide.client.setupHint }}</p>
          <template v-if="guide.client.setupCommand">
            <div class="command-row"><code>{{ guide.client.setupCommand }}</code><button class="btn-ghost" @click="copy(guide.client.setupCommand)">{{ copied ? 'Copied' : 'Copy command' }}</button></div>
            <button class="btn-primary" :disabled="busy" @click="refresh">I’ve configured it — recheck</button>
          </template>
          <button v-else class="btn-primary" :disabled="busy" @click="setup(guide.client)">{{ working ? 'Setting up…' : 'Connect client' }}</button>
        </template>
      </section>

      <footer v-if="snapshot" class="connections-footer">
        <p>Preferences: <code>{{ snapshot.settingsPath }}</code>. Only monitoring choices are stored here. Pausing monitoring does not sign out or disconnect a client.</p>
        <p>Caller setup is independent of ACP provider setup. Connection tests check the live bridge link and do not send a model prompt.</p>
      </footer>
      </section>
    </main>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from "vue";
import ProviderIcon from "@/components/connections/ProviderIcon.vue";
import AcpConnections from "@/components/acp/AcpConnections.vue";
import AppHeader from "@/components/layout/AppHeader.vue";
import { fetchConnections, connectClient, monitorConnection, testConnection, type ConnectionsSnapshot, type ConnectionStatus, type ConnectionId } from "@/lib/connections-client";
const tab = ref<"subagents" | "callers">("subagents");
function selectTab(value: "subagents" | "callers") { tab.value = value; guide.value = null; }
async function switchTabKey(event: KeyboardEvent) {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  selectTab(event.key === "Home" ? "subagents" : event.key === "End" ? "callers" : tab.value === "subagents" ? "callers" : "subagents");
  await nextTick();
  document.getElementById(`${tab.value}-tab`)?.focus();
}
const snapshot = ref<ConnectionsSnapshot | null>(null);
const loading = ref(false);
const working = ref<ConnectionId | null>(null);
const busy = computed(() => loading.value || working.value !== null);
const error = ref("");
const copied = ref(false);
const guide = ref<{ client: ConnectionStatus; mode: "login" | "setup" } | null>(null);
const guideTitle = ref<HTMLElement | null>(null);
watch(guide, async () => {
  copied.value = false;
  await nextTick();
  guideTitle.value?.focus();
});
const results = ref<Partial<Record<ConnectionId, string>>>({});
function state(c: ConnectionStatus): string {
  if (!c.monitored) return "Monitoring paused";
  if (c.liveSessions) return "Connected";
  if (!c.installed) return "Not installed";
  if (c.authentication === "no") return "Sign-in required";
  if (c.configured === "no") return "Setup required";
  if (c.configured === "unknown") return "Check required";
  return "Configured · awaiting a live session";
}
function update(client: ConnectionStatus) {
  if (snapshot.value) snapshot.value.clients = snapshot.value.clients.map((c) => c.id === client.id ? client : c);
}
async function refresh() {
  loading.value = true; error.value = "";
  try { snapshot.value = await fetchConnections(); }
  catch (e) { error.value = e instanceof Error ? e.message : "Could not check connections."; }
  finally { loading.value = false; }
}
async function toggle(client: ConnectionStatus, enabled: boolean) {
  working.value = client.id; error.value = "";
  const previous = client.monitored;
  client.monitored = enabled;
  try { await monitorConnection(client.id, enabled); await refresh(); }
  catch (e) { client.monitored = previous; error.value = (e as Error).message; }
  finally { working.value = null; }
}
async function setup(client: ConnectionStatus) {
  working.value = client.id; error.value = "";
  try {
    update(await connectClient(client.id));
    results.value[client.id] = `Bridge configured. Start or restart ${client.launchCommand} in your project and approve its MCP connection, then test.`;
    guide.value = null;
  } catch (e) { error.value = (e as Error).message; }
  finally { working.value = null; }
}
async function test(client: ConnectionStatus) {
  working.value = client.id; error.value = "";
  try { const result = await testConnection(client.id); update(result.client); results.value[client.id] = result.detail; }
  catch (e) { error.value = (e as Error).message; }
  finally { working.value = null; }
}
async function copy(text: string) {
  try { await navigator.clipboard.writeText(text); copied.value = true; }
  catch { error.value = "Clipboard unavailable. Select and copy the command above."; }
}
onMounted(refresh);
</script>

<style scoped>
.connections-page { width: 100%; max-width: 1440px; margin: 0 auto; padding: 24px; }
.connections-heading, .connection-card-header, .guide-title-row { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; }
h1, h2 { color: var(--heading); font-size: 14px; font-weight: 600; margin: 0 0 8px; }
p { margin: 0; color: var(--text-dim); line-height: 1.6; }
code { font-family: var(--font-mono); font-size: 12px; overflow-wrap: anywhere; }
.environment-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin: 20px 0; padding: 12px; background: var(--surface-1); border: 1px solid var(--border-dim); border-radius: 4px; font-size: 12px; }
.environment-note { margin-left: auto; color: var(--text-dim); }
.connection-tabs { display: flex; flex-wrap: wrap; gap: 8px; margin: 20px 0; border-bottom: 1px solid var(--border-mid); padding-bottom: 8px; }
.connection-tabs button { padding: 10px 14px; border: 1px solid var(--border-mid); background: var(--surface-1); color: var(--text-dim); border-radius: 4px; cursor: pointer; }
.connection-tabs button[aria-selected=true] { color: var(--heading); border-color: var(--blue); background: var(--surface-2); }
.connections-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
.connection-card { display: flex; flex-direction: column; padding: 18px; border: 1px solid var(--border-mid); border-radius: 4px; background: var(--surface-1); }
.connection-card--paused { border-style: dashed; }
.client-heading { display: flex; align-items: center; gap: 12px; min-width: 0; }
.client-heading h2 { margin-bottom: 0; }
.provider-label { display: block; color: var(--text-dim); font-size: 12px; margin-bottom: 4px; }
.monitor-toggle { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text-dim); }
input[type=checkbox] { accent-color: var(--blue); }
.connection-state { margin: 10px 0 16px; color: var(--blue); font-size: 12px; }
.connection-state--live { color: var(--emerald); }
.connection-steps { display: flex; flex-direction: column; gap: 18px; padding: 0; margin: 0 0 20px; list-style: none; flex: 1; }
.connection-steps li { display: grid; grid-template-columns: 24px 1fr 12px; gap: 10px; align-items: start; }
.connection-steps strong { font-size: 13px; font-weight: 500; }
.connection-steps p { font-size: 12px; margin-top: 3px; }
.step-marker { border: 1px solid var(--border-mid); color: var(--text-dim); width: 24px; height: 24px; display: grid; place-items: center; font-size: 12px; border-radius: 4px; }
.step-marker--ok { border-color: var(--emerald); color: var(--emerald); }
.connection-actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
button:disabled { opacity: .5; cursor: not-allowed; }
.setup-hint, .test-result { margin: 12px 0; font-size: 12px; }
.test-result { border-top: 1px solid var(--border-mid); padding-top: 12px; color: var(--text); }
.connection-notice { margin: 16px 0; padding: 12px; border: 1px solid var(--red); border-radius: 4px; }
.connection-notice--error { color: var(--red); }
.connection-guide { margin-top: 20px; padding: 20px; border: 1px solid var(--control-border); border-radius: 4px; background: var(--surface-1); }
.connection-guide p { margin-bottom: 16px; }
.command-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px; background: var(--surface-0); border: 1px solid var(--border-mid); margin-bottom: 12px; }
.setup-scope { overflow-wrap: anywhere; }
.connections-footer { border-top: 1px solid var(--border-dim); margin-top: 24px; padding-top: 16px; font-size: 12px; }
.connections-footer p + p { margin-top: 8px; }
@media (max-width: 1100px) { .connections-grid { grid-template-columns: 1fr; } }
@media (max-width: 600px) { .connections-page { padding: 16px; } .connections-heading { flex-wrap: wrap; } .environment-note { margin-left: 0; } }
</style>
