import { realpathSync, statSync } from "node:fs";
import type { Command } from "commander";
import { readCredentials } from "../../cloud/login.js";
import type { CloudVoiceOptions } from "../../cloud/voice.js";
import { DEFAULT_REGISTRY_PORT } from "../lib/runtime.js";

interface StartOptions extends CloudVoiceOptions {
  port?: string;
  voice?: boolean;
}
interface StartDependencies {
  paired: () => Promise<boolean>;
  available: (url: string) => Promise<boolean>;
  registry: (port: number) => Promise<{ start(): Promise<void>; stop(): Promise<void> }>;
  voice: (options: CloudVoiceOptions) => Promise<() => void>;
  log: (message: string) => void;
}
const defaults: StartDependencies = {
  paired: async () => (await readCredentials()) !== null,
  available: async (url) => {
    let response: Response;
    try {
      response = await fetch(`${url}/health`, { redirect: "error", signal: AbortSignal.timeout(2000) });
    } catch (error) {
      // Only connection refusal means the port is free; don't start over a slow server.
      if ((error as { cause?: { code?: string } }).cause?.code === "ECONNREFUSED") return false;
      throw new Error(`Cannot check ${url}; check the port before starting the gateway.`);
    }
    const health = await response.json().catch(() => null);
    if (!response.ok || health?.status !== "ok" || typeof health.agents !== "number" || typeof health.wsConnections !== "number")
      throw new Error(`Port at ${url} is occupied by an unrecognised service.`);
    return true;
  },
  registry: async (port) => {
    const { RegistryServer } = await import("../../registry/server.js");
    return new RegistryServer(port);
  },
  voice: async (options) => {
    const { cloudVoice } = await import("../../cloud/voice.js");
    return cloudVoice(options, false);
  },
  log: console.log,
};

/** Own only the services created here; never stop a reused registry. */
export async function startGateway(
  options: StartOptions,
  signal: AbortSignal,
  deps: StartDependencies = defaults,
) {
  const port = Number(options.port ?? DEFAULT_REGISTRY_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("--port must be an integer between 1 and 65535");
  if (!options.workspace) throw new Error("--workspace is required for oab start");
  const workspace = realpathSync(options.workspace);
  if (!statSync(workspace).isDirectory()) throw new Error("--workspace must be a directory");
  const registryUrl = `http://localhost:${port}`;
  const voiceOptions = { ...options, workspace, registryUrl };
  const { voiceTaskOptions } = await import("../../cloud/voice.js");
  voiceTaskOptions(voiceOptions);
  const paired = options.voice !== false && await deps.paired();
  let registry: Awaited<ReturnType<StartDependencies["registry"]>> | undefined;
  let stopVoice: (() => void) | undefined;
  let stopping: Promise<void> | undefined;
  const stop = () => stopping ??= (async () => {
    stopVoice?.();
    if (registry) await registry.stop();
  })();
  try {
    signal.throwIfAborted();
    const existing = await deps.available(registryUrl);
    signal.throwIfAborted();
    if (!existing) {
      registry = await deps.registry(port);
      await registry.start();
    }
    deps.log(`${existing ? "Using existing" : "Started"} registry: ${registryUrl}`);
    deps.log(`Dashboard: ${registryUrl}/dashboard/`);
    deps.log(`Voice workspace: ${workspace}`);
    signal.throwIfAborted();
    if (paired) stopVoice = await deps.voice(voiceOptions);
    else deps.log(options.voice === false ? "Voice disabled (--no-voice)." : "Voice not enabled: run oab cloud login, then restart this command.");
    if (signal.aborted) await stop();
    else signal.addEventListener("abort", () => { void stop().catch(() => { process.exitCode = 1; }); }, { once: true });
    return { stop, reusedRegistry: existing, voice: paired };
  } catch (error) {
    await stop().catch(() => {});
    if (!signal.aborted) throw error;
    return { stop, reusedRegistry: !registry, voice: false };
  }
}

export function registerStartCommand(program: Command) {
  program.command("start")
    .description("Run the registry, dashboard and paired Agent Deck voice together")
    .requiredOption("--workspace <dir>", "Workspace for new voice agent tasks")
    .option("-p, --port <number>", "Registry port", String(DEFAULT_REGISTRY_PORT))
    .option("--no-voice", "Run only the registry and dashboard")
    .option("--codex-auth <file>", "Codex OAuth credential file")
    .option("--provider <provider>", "Default agent when none is named")
    .option("--model <modelId>", "Default model (requires --provider)")
    .option("--providers <list>", "Comma-separated agents voice may use")
    .action(async (options) => {
      const controller = new AbortController();
      const stop = () => controller.abort();
      for (const event of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(event, stop);
      try {
        await startGateway(options, controller.signal);
      } catch (error) {
        console.error(error instanceof Error ? error.message : "Gateway start failed");
        process.exitCode = 1;
      }
    });
}
