#!/usr/bin/env node
import "./lib/env.js";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { registerInitCommand } from "./commands/init.js";
import { registerUpCommand } from "./commands/up.js";
import { registerRegistryCommand } from "./commands/registry.js";
import { registerListCommand } from "./commands/list.js";
import { registerPruneCommand } from "./commands/prune.js";
import { registerMcpCommand } from "./commands/mcp.js";
import { registerDashboardCommand } from "./commands/dashboard.js";
import { registerStartCommand } from "./commands/start.js";
import { registerCloudCommand } from "./commands/cloud.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

function readVersion(): string {
  try {
    // dist/cli/index.js → ../../package.json (package root)
    const pkg = JSON.parse(readFileSync(resolve(__dirname, "../../package.json"), "utf-8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

const program = new Command();

program
  .name("open-agent-bridge")
  .description("Local ACP subagent gateway with MCP access")
  .version(readVersion());

// Setup & lifecycle (the low-friction surface)
registerInitCommand(program);
registerUpCommand(program);
registerStartCommand(program);

// Core
registerRegistryCommand(program);
registerListCommand(program);
registerPruneCommand(program);
registerMcpCommand(program);
registerDashboardCommand(program);
registerCloudCommand(program);

program.parse(process.argv);
