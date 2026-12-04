import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const npmAdapters: Record<string, string> = {
  "codex-acp": "@agentclientprotocol/codex-acp",
  "claude-agent-acp": "@agentclientprotocol/claude-agent-acp",
  "pi-acp": "pi-acp",
};

/** Bypass npm's .cmd wrappers without executing a shell or parsing shell code. */
export function resolveAcpCommand(
  command: string,
  args: string[],
  platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): [string, string[]] {
  const packageName = npmAdapters[command];
  if (platform !== "win32" || !packageName) return [command, args];
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path");
  for (const entry of (env[pathKey ?? "PATH"] ?? "").split(";")) {
    const directory = entry.replace(/^"(.*)"$/, "$1");
    if (!directory) continue;
    // Preserve native adapter installations and PATH precedence.
    const executable = join(directory, `${command}.exe`);
    if (existsSync(executable)) return [executable, args];
    if (!existsSync(join(directory, `${command}.cmd`))) continue;
    // npm global bins live beside node_modules; local bins in node_modules/.bin.
    const roots = [join(directory, "node_modules", packageName), join(dirname(directory), packageName)];
    for (const root of roots) {
      const manifest = join(root, "package.json");
      if (!existsSync(manifest)) continue;
      const pkg = JSON.parse(readFileSync(manifest, "utf8"));
      const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.[command];
      if (typeof bin !== "string") continue;
      const script = resolve(root, bin);
      if (existsSync(script) && statSync(script).isFile()) {
        return [process.execPath, [script, ...args]];
      }
    }
    throw new Error(`Cannot resolve ${command}'s JavaScript entry point beside its npm shim in ${directory}. Reinstall ${packageName}.`);
  }
  throw new Error(`ACP adapter ${command} was not found on PATH. Install ${packageName} and restart the bridge so it receives the updated PATH.`);
}
