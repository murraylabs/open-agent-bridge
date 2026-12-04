import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir, platform, release } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCodexMcpAddArgs, MCP_SERVER_NAME, writeMcpConfig } from "../cli/lib/mcp-config.js";
import { resolveCliEntry, whichBinary } from "../cli/lib/runtime.js";
import { CONNECTION_IDS, type ConnectionId, type ConnectionStatus, type ConnectionsSnapshot, type ConnectionTest } from "../types/connections.js";
import { readConnectionSettings, setConnectionMonitoring } from "./settings.js";

export interface CommandResult { ok: boolean; stdout: string; stderr: string }
export type CommandRunner = (command: string, args: string[], timeoutMs?: number) => Promise<CommandResult>;

// Never return raw CLI output to the browser: it may include account details or credentials.
export const runConnectionCommand: CommandRunner = (command, args, timeoutMs = 10_000) =>
  new Promise((resolveResult) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 512 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      resolveResult({ ok: !error, stdout: String(stdout), stderr: String(stderr) });
    });
  });

interface Options {
  home?: string;
  projectPath?: string;
  registryUrl?: string;
  cliEntry?: string;
  nodePath?: string;
  run?: CommandRunner;
  findBinary?: (name: string) => string | null;
  liveClients?: () => string[];
}
const definitions = {
  pi: { name: "Pi", provider: "Multiple providers", bin: "pi", login: "pi", launch: "pi" },
  opencode: { name: "OpenCode", provider: "Multiple providers", bin: "opencode", login: "opencode auth login", launch: "opencode" },
  codex: { name: "Codex", provider: "OpenAI", bin: "codex", login: "codex login", launch: "codex" },
  claude: { name: "Claude Code", provider: "Anthropic", bin: "claude", login: "claude auth login", launch: "claude" },
  antigravity: { name: "Antigravity", provider: "Google", bin: "agy", login: "agy", launch: "agy" },
};

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function json(text: string): unknown {
  try { return JSON.parse(text); } catch { return null; }
}

export class ConnectionsService {
  readonly settingsPath: string;
  readonly projectPath: string;
  private readonly home: string;
  private readonly run: CommandRunner;
  private readonly findBinary: (name: string) => string | null;
  private readonly cliEntry: string;
  private readonly nodePath: string;
  private readonly registryUrl: string;
  private readonly liveClients: () => string[];
  private configuring = new Set<ConnectionId>();
  private inspections = new Map<ConnectionId, Promise<ConnectionStatus>>();

  constructor(options: Options = {}) {
    this.home = options.home ?? homedir();
    this.settingsPath = join(this.home, ".open-agent-bridge", "config.json");
    this.projectPath = resolve(options.projectPath ?? process.cwd());
    this.run = options.run ?? runConnectionCommand;
    this.findBinary = options.findBinary ?? whichBinary;
    this.cliEntry = options.cliEntry ?? resolveCliEntry();
    this.nodePath = options.nodePath ?? process.execPath;
    this.registryUrl = options.registryUrl ?? "http://localhost:4999";
    this.liveClients = options.liveClients ?? (() => []);
  }

  async snapshot(): Promise<ConnectionsSnapshot> {
    return {
      environment: platform() === "win32" ? "Windows" : /microsoft/i.test(release()) || process.env.WSL_DISTRO_NAME ? "WSL" : platform() === "darwin" ? "macOS" : "Linux",
      projectPath: this.projectPath,
      settingsPath: this.settingsPath,
      clients: await Promise.all(CONNECTION_IDS.map((id) => this.inspect(id))),
    };
  }

  monitor(id: ConnectionId, enabled: boolean): void {
    setConnectionMonitoring(this.settingsPath, id, enabled);
  }

  inspect(id: ConnectionId): Promise<ConnectionStatus> {
    const existing = this.inspections.get(id);
    if (existing) return existing;
    const pending = this.inspectClient(id).finally(() => this.inspections.delete(id));
    this.inspections.set(id, pending);
    return pending;
  }

  private async inspectClient(id: ConnectionId): Promise<ConnectionStatus> {
    const def = definitions[id];
    const monitored = readConnectionSettings(this.settingsPath).monitoring[id];
    const binary = this.findBinary(def.bin);
    const status: ConnectionStatus = {
      id, name: def.name, provider: def.provider, monitored, installed: Boolean(binary),
      authentication: "unknown", authenticationDetail: "Not checked.",
      configured: "unknown", configurationDetail: "Not checked.", liveSessions: 0,
      loginCommand: def.login, launchCommand: def.launch,
      setupScope: id === "claude" ? join(this.projectPath, ".mcp.json") : id === "codex" ? "Codex user MCP configuration (all projects)" : "Antigravity user plugin store (all projects)",
      setupAvailable: Boolean(binary), setupHint: "Existing entries are preserved. Restart the client after setup.",
    };
    if (!monitored) {
      status.authenticationDetail = status.configurationDetail = "Monitoring paused. Existing client connections are unaffected.";
      status.setupAvailable = false;
      return status;
    }
    const aliases = id === "claude" ? ["claude", "claude-code"] : id === "codex" ? ["codex", "codex-cli"] : id === "antigravity" ? ["antigravity", "antigravity-cli", "agy"] : [id];
    status.liveSessions = this.liveClients().filter((name) => aliases.includes(name.toLowerCase())).length;
    if (!binary) {
      status.authenticationDetail = "Install this client in the environment shown above, then refresh.";
      status.configurationDetail = "Client not installed.";
      return status;
    }
    if (id === "pi" || id === "opencode") {
      const candidates = id === "pi"
        ? [join(this.projectPath, ".pi", "extensions", "open-agent-bridge.ts"), join(this.home, ".pi", "agent", "extensions", "open-agent-bridge.ts")]
        : [join(this.projectPath, ".opencode", "plugins"), join(process.env.XDG_CONFIG_HOME ?? join(this.home, ".config"), "opencode", "plugins")]
            .flatMap(dir => [join(dir, "agent-bridge.ts"), join(dir, "open-agent-bridge", "index.ts")]);
      status.configured = candidates.some(path => existsSync(path)) ? "yes" : "no";
      status.configurationDetail = status.configured === "yes" ? "Bridge integration file found. Test a live session to verify it loads." : "Bridge integration file not found in the project or user installation.";
      status.authenticationDetail = "Provider sign-in is checked by the client. A detected integration file does not verify model access.";
      status.setupScope = id === "pi" ? "Pi user extensions (all projects)" : "OpenCode user plugins (all projects)";
      const quote = (value: string) => "'" + value.replaceAll("'", platform() === "win32" ? "''" : "'\"'\"'") + "'";
      status.setupCommand = (platform() === "win32" ? "& " : "") + [this.nodePath, this.cliEntry, id, id === "pi" ? "install-extension" : "install-plugin", ...(id === "opencode" ? ["--global"] : [])].map(quote).join(" ");
      status.setupHint = "Run the install command in your terminal, then restart the client. This installs the bridge integration in your user directory.";
      return status;
    }
    if (id === "claude") {
      const result = await this.run(binary, ["auth", "status"]);
      const auth = json(result.stdout);
      if (object(auth) && typeof auth.loggedIn === "boolean") {
        status.authentication = auth.loggedIn ? "yes" : "no";
        status.authenticationDetail = auth.loggedIn ? "Claude Code reports an active login." : "Sign in with Claude Code in your terminal.";
      } else status.authenticationDetail = "Could not check Claude login. Run claude auth status in your terminal.";
      try {
        const config = this.readClaudeConfig();
        status.configured = config ? "yes" : "no";
        status.configurationDetail = config ? "Project MCP entry found; its contents are preserved." : "Project MCP entry is missing.";
      } catch (error) {
        status.configurationDetail = (error as Error).message;
        status.setupAvailable = false;
      }
    } else if (id === "codex") {
      const [auth, config] = await Promise.all([
        this.run(binary, ["login", "status"]), this.run(binary, ["mcp", "get", MCP_SERVER_NAME, "--json"]),
      ]);
      const text = `${auth.stdout}\n${auth.stderr}`;
      if (/not logged in/i.test(text)) {
        status.authentication = "no";
        status.authenticationDetail = "Sign in with Codex in your terminal.";
      } else if (auth.ok && /logged in/i.test(text)) {
        status.authentication = "yes";
        status.authenticationDetail = "Codex reports an active login.";
      } else status.authenticationDetail = "Could not check Codex login. Run codex login status in your terminal.";
      const configJson = json(config.stdout);
      if (config.ok && object(configJson)) {
        status.configured = configJson.enabled === false ? "no" : "yes";
        status.configurationDetail = configJson.enabled === false ? "An existing MCP entry is disabled. Enable it in Codex; it will not be overwritten." : "Codex MCP entry found; its contents are preserved.";
        if (configJson.enabled === false) status.setupAvailable = false;
      } else if (/No MCP server named/.test(config.stderr)) {
        status.configured = "no";
        status.configurationDetail = "Codex MCP entry is missing.";
      } else {
        status.configurationDetail = "Could not inspect Codex MCP configuration. Check it in your terminal.";
        status.setupAvailable = false;
      }
    } else {
      // agy has no documented non-interactive authentication status command.
      status.authenticationDetail = "Sign-in cannot be checked automatically. Open agy and complete its sign-in flow.";
      const plugins = await this.run(binary, ["plugin", "list", "--json"]);
      if (plugins.ok && json(plugins.stdout) !== null) {
        status.configured = /"name"\s*:\s*"oab"/.test(plugins.stdout) ? "yes" : "no";
        status.configurationDetail = status.configured === "yes" ? "Antigravity oab plugin found." : "Antigravity oab plugin is missing.";
      } else {
        status.configurationDetail = "Could not inspect Antigravity plugins. Run agy plugin list --json in your terminal.";
        status.setupAvailable = false;
      }
      if (!this.findBinary("open-agent-bridge")) {
        status.setupAvailable = false;
        status.setupHint = "The Antigravity plugin needs open-agent-bridge on PATH. Install the built bridge with npm install -g . from its repository, then restart the registry and refresh.";
      }
    }
    return status;
  }

  private readClaudeConfig(): Record<string, unknown> | null {
    const path = join(this.projectPath, ".mcp.json");
    if (!existsSync(path)) return null;
    const config = json(readFileSync(path, "utf8"));
    if (!object(config) || (config.mcpServers !== undefined && !object(config.mcpServers))) {
      throw new Error("Project .mcp.json is invalid. Fix it manually; it will not be overwritten.");
    }
    if (!object(config.mcpServers) || !(MCP_SERVER_NAME in config.mcpServers)) return null;
    const entry = config.mcpServers[MCP_SERVER_NAME];
    if (!object(entry) || typeof entry.command !== "string" || !entry.command) {
      throw new Error("An existing bridge entry needs manual review. It will not be overwritten.");
    }
    return entry;
  }

  async connect(id: ConnectionId): Promise<ConnectionStatus> {
    if (id === "pi" || id === "opencode") throw new Error("Use the setup command shown in Connections, then recheck.");
    if (this.configuring.has(id)) throw new Error("Setup is already running for this client.");
    this.configuring.add(id);
    try {
      const before = await this.inspect(id);
      if (before.configured === "yes") return before;
      if (!before.setupAvailable || before.configured === "unknown") throw new Error(before.setupHint + " " + before.configurationDetail);
      // Absolute node and CLI paths work without a globally installed bridge.
      const entry = { command: this.nodePath, args: [this.cliEntry, "mcp", "start", "--registry-url", this.registryUrl], env: { AGENT_BRIDGE_PROJECT: this.projectPath } };
      if (id === "claude") {
        // Re-read immediately before writing. No asynchronous gap between validation and merge.
        if (!this.readClaudeConfig()) writeMcpConfig(join(this.projectPath, ".mcp.json"), entry);
      } else {
        const binary = this.findBinary(definitions[id].bin);
        if (!binary) throw new Error("Client is no longer on PATH. Refresh and try again.");
        const args = id === "codex" ? buildCodexMcpAddArgs(entry) : ["plugin", "install", fileURLToPath(new URL("../../plugins/open-agent-bridge", import.meta.url))];
        const result = await this.run(binary, args, 60_000);
        if (!result.ok) throw new Error("Client setup did not complete. Inspect the client's MCP/plugin settings in your terminal before retrying.");
      }
      const after = await this.inspect(id);
      if (after.configured !== "yes") throw new Error("Setup ran, but the bridge entry could not be verified. Refresh or inspect the client's settings.");
      return after;
    } finally { this.configuring.delete(id); }
  }

  async test(id: ConnectionId): Promise<ConnectionTest> {
    const client = await this.inspect(id);
    const connected = client.liveSessions > 0;
    return {
      connected, client,
      detail: connected ? "A healthy client session has a live WebSocket connection to this registry. Model responses have not been tested." : "No live bridge session detected. Complete setup, restart the client in your project, approve its MCP connection, then test again. No model prompt was sent.",
    };
  }
}
