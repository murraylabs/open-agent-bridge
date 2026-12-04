import type { Command } from "commander";
export function registerListCommand(program: Command) {
  program.command("list").description("List managed ACP sessions")
    .option("--registry-url <url>", "Gateway URL", "http://localhost:4999")
    .option("--identity <id>", "Session namespace", "global")
    .action(async options => {
      try {
      const response = await fetch(`${options.registryUrl}/acp/sessions`, { headers: { "X-OAB-ACP": "1", "X-OAB-Identity": options.identity }, signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error(`Gateway returned ${response.status}`);
      console.log(JSON.stringify(await response.json(), null, 2));
      } catch { console.error("Gateway unavailable. Start it with: open-agent-bridge registry start"); process.exitCode = 1; }
    });
}
