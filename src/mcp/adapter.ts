import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import WebSocket from "ws";
import { registerAcpTools } from "../acp/mcp-tools.js";
import { hostname } from "node:os";

export interface McpAdapterOptions { registryUrl?: string; auto?: boolean; projectPath?: string; identity?: string }
/** MCP callers expose gateway tools only. No interactive-session injection. */
export class McpAgentBridge {
  private server: McpServer;
  private url: string;
  private connecting = false;
  private socket?: WebSocket;
  private heartbeat?: NodeJS.Timeout;
  private reconnect?: NodeJS.Timeout;
  private closed = false;
  private clientId = `caller-${randomUUID()}`;
  constructor(private options: McpAdapterOptions = {}) {
    this.url = options.registryUrl ?? "http://localhost:4999";
    this.server = new McpServer({ name: "open-agent-bridge", version: "0.1.0" }, {
      instructions: "Delegate with acp_delegate, poll acp_wait, and use acp_session for history. Use acp_models to select a model. Follow up with sessionId. Review permissions before approving. Never automatically retry interrupted work. The dashboard observes all managed sessions.",
    });
    registerAcpTools(this.server, this.url, () => options.identity ?? "global");
    this.server.server.oninitialized = () => { void this.connectCaller(); };
  }
  private async connectCaller() {
    if (this.closed || this.connecting) return;
    this.connecting = true;
    try {
      const client = this.server.server.getClientVersion();
      const project = this.options.projectPath ?? process.cwd();
      const name = client?.name ?? "MCP caller";
      const response = await fetch(`${this.url}/agents`, { method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(5000), body: JSON.stringify({
        agentId: this.clientId, name, entryType: "client", identity: this.options.identity ?? "global", url: "", wsUrl: "", port: 0,
        projectPath: project, projectName: basename(project), projectType: "unknown", registeredAt: Date.now(),
        clientInfo: { clientName: name, clientVersion: client?.version ?? "unknown" },
        pid: process.pid, host: hostname(),
        card: { name, description: "MCP gateway caller", url: "", version: "0.1.0", capabilities: {}, skills: [] },
      }) });
      if (!response.ok) throw new Error("Caller registration failed");
      if (this.closed) {
        await fetch(`${this.url}/agents/${this.clientId}`, { method: "DELETE", signal: AbortSignal.timeout(3000) }).catch(() => {});
        return;
      }
      const wsUrl = new URL(this.url); wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:"; wsUrl.pathname = "/ws";
      const socket = new WebSocket(wsUrl); this.socket = socket;
      socket.on("open", () => socket.send(JSON.stringify({ type: "identify", agentId: this.clientId })));
      socket.on("error", () => socket.terminate());
      socket.on("close", () => this.scheduleReconnect());
      if (!this.heartbeat) this.heartbeat = setInterval(() => {
        void fetch(`${this.url}/agents/${this.clientId}/heartbeat`, { method: "POST", signal: AbortSignal.timeout(5000) }).then(r => { if (r.status === 404) this.socket?.close(); }).catch(() => this.socket?.close());
      }, 15_000);
    } catch { this.scheduleReconnect(); } finally { this.connecting = false; }
  }
  private scheduleReconnect() {
    if (this.closed || this.reconnect) return;
    this.reconnect = setTimeout(() => { this.reconnect = undefined; void this.connectCaller(); }, 3000);
  }
  async start(transport: "stdio" = "stdio") {
    if (transport !== "stdio") throw new Error("Use the stdio MCP transport.");
    try {
      const health = await fetch(`${this.url}/health`, { signal: AbortSignal.timeout(3000) });
      if (!health.ok) throw new Error("Gateway unavailable");
    } catch {
      throw new Error("Start the gateway with: open-agent-bridge registry start");
    }
    const stop = () => { void this.stop().then(() => process.exit(0)); };
    process.once("SIGINT", stop); process.once("SIGTERM", stop); process.stdin.once("end", stop);
    await this.server.connect(new StdioServerTransport());
  }
  async stop() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.heartbeat); clearTimeout(this.reconnect); this.socket?.close();
    await fetch(`${this.url}/agents/${this.clientId}`, { method: "DELETE", signal: AbortSignal.timeout(3000) }).catch(() => {});
    await this.server.close();
  }
}
