import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionsService, type CommandRunner } from "../connections/service.js";
import { readConnectionSettings, setConnectionMonitoring } from "../connections/settings.js";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "oab-connections-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });
const ok = (stdout: string) => ({ ok: true, stdout, stderr: "" });
const missing = { ok: false, stdout: "", stderr: "Error: No MCP server named 'open-agent-bridge' found." };
const baseRun: CommandRunner = async (_command, args) => {
  if (args[0] === "auth") return ok('{"loggedIn":false,"email":"private@example.test"}');
  if (args[0] === "login") return { ok: true, stdout: "", stderr: "Logged in using ChatGPT" };
  if (args[0] === "plugin") return ok('[]');
  return missing;
};
function service(run: CommandRunner = baseRun, liveClients = () => [] as string[]) {
  return new ConnectionsService({ home: dir, projectPath: dir, run, findBinary: (name) => `/bin/${name}`, liveClients, cliEntry: "/bridge/dist/cli/index.js", nodePath: "/node22", registryUrl: "http://localhost:4999" });
}

describe("connection preferences", () => {
  it("reads defaults without creating state and persists only monitoring choices", () => {
    const path = join(dir, ".open-agent-bridge", "config.json");
    expect(readConnectionSettings(path).monitoring.codex).toBe(true);
    expect(existsSync(path)).toBe(false);
    setConnectionMonitoring(path, "claude", false);
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    expect(parsed).toEqual({ version: 1, monitoring: { codex: true, claude: false, antigravity: true, pi: true, opencode: true } });
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  });
  it("refuses invalid and future settings without overwriting them", () => {
    const path = join(dir, "config.json");
    for (const contents of ['broken', '{"version":2}', '{"version":1,"apiKey":"secret"}']) {
      writeFileSync(path, contents);
      expect(() => setConnectionMonitoring(path, "codex", false)).toThrow(/left unchanged/);
      expect(readFileSync(path, "utf8")).toBe(contents);
    }
  });
});

describe("client detection and connection", () => {
  it("keeps installation, login, configuration and live sessions separate", async () => {
    const snapshot = await service().snapshot();
    const codex = snapshot.clients.find((c) => c.id === "codex")!;
    const claude = snapshot.clients.find((c) => c.id === "claude")!;
    const agy = snapshot.clients.find((c) => c.id === "antigravity")!;
    expect(codex).toMatchObject({ installed: true, authentication: "yes", configured: "no", liveSessions: 0 });
    expect(claude.authentication).toBe("no");
    expect(agy.authentication).toBe("unknown");
    expect(JSON.stringify(snapshot)).not.toContain("private@example.test");
    expect(existsSync(join(dir, ".open-agent-bridge", "config.json"))).toBe(false);
  });
  it("does not turn CLI errors into successful authentication or setup", async () => {
    const svc = service(async () => ({ ok: false, stdout: "", stderr: "credential secret-value" }));
    const status = await svc.inspect("codex");
    expect(status).toMatchObject({ authentication: "unknown", configured: "unknown", setupAvailable: false });
    expect(JSON.stringify(status)).not.toContain("secret-value");
    await expect(svc.connect("codex")).rejects.toThrow();
  });
  it("never mistakes 'not logged in' for an authenticated Codex session", async () => {
    const svc = service(async (command, args) => args[0] === "login" ? ok("Not logged in") : baseRun(command, args));
    expect((await svc.inspect("codex")).authentication).toBe("no");
  });
  it("pauses probes without signing out or disabling actual clients", async () => {
    const run = vi.fn(baseRun);
    const svc = service(run);
    svc.monitor("codex", false);
    expect((await svc.inspect("codex")).monitored).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });
  it("adds only the Claude entry and preserves other settings, then becomes idempotent", async () => {
    const path = join(dir, ".mcp.json");
    writeFileSync(path, JSON.stringify({ custom: true, mcpServers: { other: { command: "other", env: { TOKEN: "keep-me" } } } }));
    const svc = service();
    await svc.connect("claude");
    const first = readFileSync(path, "utf8");
    const data = JSON.parse(first);
    expect(data.custom).toBe(true);
    expect(data.mcpServers.other.env.TOKEN).toBe("keep-me");
    expect(data.mcpServers["open-agent-bridge"]).toMatchObject({ command: "/node22", args: ["/bridge/dist/cli/index.js", "mcp", "start", "--registry-url", "http://localhost:4999"] });
    await svc.connect("claude");
    expect(readFileSync(path, "utf8")).toBe(first);
  });
  it("refuses malformed Claude config and preserves existing custom entries", async () => {
    const path = join(dir, ".mcp.json");
    writeFileSync(path, '{oops');
    await expect(service().connect("claude")).rejects.toThrow();
    expect(readFileSync(path, "utf8")).toBe('{oops');
    const existing = '{"mcpServers":{"open-agent-bridge":{"command":"custom-bridge","env":{"TOKEN":"secret"}}}}';
    writeFileSync(path, existing);
    await service().connect("claude");
    expect(readFileSync(path, "utf8")).toBe(existing);
  });
  it("uses Codex add without remove and never pins a global project or identity", async () => {
    let configured = false;
    const run = vi.fn<CommandRunner>(async (command, args) => {
      if (args[0] === "mcp" && args[1] === "add") { configured = true; return ok(""); }
      if (configured && args[0] === "mcp") return ok('{"name":"open-agent-bridge","enabled":true}');
      return baseRun(command, args);
    });
    await service(run).connect("codex");
    const writes = run.mock.calls.filter(([, args]) => args[0] === "mcp" && args[1] !== "get");
    expect(writes).toHaveLength(1);
    expect(writes[0][1]).toEqual(["mcp", "add", "open-agent-bridge", "--", "/node22", "/bridge/dist/cli/index.js", "mcp", "start", "--registry-url", "http://localhost:4999"]);
    expect(writes[0][1].join(" ")).not.toContain(dir);
  });
  it("preserves disabled Codex entries instead of replacing them", async () => {
    const run = vi.fn<CommandRunner>(async (command, args) => args[0] === "mcp" ? ok('{"enabled":false}') : baseRun(command, args));
    await expect(service(run).connect("codex")).rejects.toThrow();
    expect(run.mock.calls.some(([, args]) => args[1] === "add" || args[1] === "remove")).toBe(false);
  });
  it("tests the live bridge connection without sending model prompts", async () => {
    const run = vi.fn(baseRun);
    const result = await service(run, () => ["codex", "claude-code"]).test("codex");
    expect(result.connected).toBe(true);
    expect(result.detail).toContain("Model responses have not been tested");
    expect(run.mock.calls.every(([, args]) => args[0] === "login" || args[0] === "mcp")).toBe(true);
    expect((await service().test("codex")).connected).toBe(false);
  });
});

it("migrates existing monitoring preferences without losing choices", () => {
  const path = join(dir, "config.json");
  writeFileSync(path, JSON.stringify({ version: 1, monitoring: { codex: false, claude: true, antigravity: true } }));
  expect(readConnectionSettings(path).monitoring).toEqual({ codex: false, claude: true, antigravity: true, pi: true, opencode: true });
});
it.each(["pi", "opencode"] as const)("provides caller setup and live verification for %s", async id => {
  const result = await service(baseRun, () => [id]).test(id);
  expect(result.connected).toBe(true);
  expect(result.client.authentication).toBe("unknown");
  expect(result.client.setupCommand).toContain(id === "pi" ? "install-extension" : "install-plugin");
  expect(result.client.setupCommand).not.toContain("TOKEN");
});
