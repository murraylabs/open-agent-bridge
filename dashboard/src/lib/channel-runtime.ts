import type { WsMessage } from "@/types";
type Status = "connecting" | "connected" | "disconnected" | "error";
type Events = { registry: WsMessage; status: Status };
/** Read-only dashboard observer: no client registration, inbox or message injection. */
class DashboardRuntime {
  readonly clientId = "dashboard-observer";
  private socket?: WebSocket;
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private listeners: { [K in keyof Events]: Set<(value: Events[K]) => void> } = { registry: new Set(), status: new Set() };
  on<K extends keyof Events>(name: K, listener: (value: Events[K]) => void) { this.listeners[name].add(listener); return () => { this.listeners[name].delete(listener); }; }
  start() { if (this.running) return; this.running = true; this.connect(); }
  private connect() {
    if (!this.running) return;
    const url = new URL(import.meta.env.VITE_REGISTRY_URL || window.location.origin); url.protocol = url.protocol === "https:" ? "wss:" : "ws:"; url.pathname = "/ws";
    this.listeners.status.forEach(fn => fn("connecting"));
    const ws = new WebSocket(import.meta.env.VITE_REGISTRY_WS || url.toString()); this.socket = ws;
    ws.onopen = () => this.listeners.status.forEach(fn => fn("connected"));
    ws.onmessage = event => { try { const message = JSON.parse(event.data) as WsMessage; this.listeners.registry.forEach(fn => fn(message)); } catch { /* Ignore malformed events. */ } };
    ws.onerror = () => ws.close();
    ws.onclose = () => { this.listeners.status.forEach(fn => fn("disconnected")); if (this.running) this.timer = setTimeout(() => this.connect(), 3000); };
  }
  destroy() { this.running = false; clearTimeout(this.timer); this.socket?.close(); }
}
export const dashboardChannelRuntime = new DashboardRuntime();
