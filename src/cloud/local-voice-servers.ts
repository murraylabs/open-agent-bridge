import { type ChildProcess, spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { z } from "zod";

// Speech servers this gateway starts itself, from the trusted local config only. A server
// that was already running belongs to someone else and is never started over or stopped.

const COOLDOWN_MS = 30_000;
const KILL_MS = 3000;
const READY_MS = 120_000;

const argument = z
  .string()
  .max(1000)
  .refine((value) => !value.includes("\0"));
export const launchSchema = z
  .object({
    command: argument.refine((value) => isAbsolute(value)),
    args: z.array(argument).max(64),
  })
  .strict();
export type Launch = z.infer<typeof launchSchema>;
/** "unready": our process is alive but has had its time to answer. It is left alone. */
export type LaunchState = "starting" | "unready" | "failed" | "stopped";

export type Spawn = (
  command: string,
  args: string[],
  options: { shell: false; windowsHide: true; stdio: "ignore" },
) => Pick<ChildProcess, "kill" | "once">;

export class LocalServers {
  private running = new Map<
    string,
    {
      child: ReturnType<Spawn>;
      launch: string;
      /** When it was started, or told to stop for a replacement. */
      since: number;
      replacing?: boolean;
    }
  >();
  private failed = new Map<string, { at: number; launch: string }>();
  /** Every child not yet exited, including replaced ones. */
  private owned = new Set<ReturnType<Spawn>>();
  private stopped = false;
  constructor(
    private spawnProcess: Spawn = spawn,
    private now: () => number = () => performance.now(),
  ) {}

  /** For a server of ours that is not answering as ready; undefined if we have none. */
  status(name: string) {
    const current = this.running.get(name);
    if (!current) return;
    return this.now() - current.since <= READY_MS ? "starting" : "unready";
  }

  /**
   * Call only when nothing answers at the server's address. Starts it unless this gateway
   * already has, or it failed within the cooldown. Never retries on its own.
   */
  ensure(name: string, launch: Launch): LaunchState {
    if (this.stopped) return "stopped";
    const wanted = JSON.stringify(launch);
    const current = this.running.get(name);
    if (current) {
      // The settings changed: stop our earlier process, and start the new one on a later
      // check, once it has exited and freed its port.
      if (current.launch !== wanted && !current.replacing) {
        current.replacing = true;
        current.since = this.now();
        this.kill(current.child);
      }
      return this.status(name) ?? "starting";
    }
    const failure = this.failed.get(name);
    if (failure?.launch === wanted && this.now() - failure.at < COOLDOWN_MS)
      return "failed";
    const fail = (reason: string) => {
      this.failed.set(name, { at: this.now(), launch: wanted });
      // A code only: system error messages contain the command path.
      console.error(`The local ${name} server ${reason}.`);
    };
    let child: ReturnType<Spawn>;
    try {
      child = this.spawnProcess(launch.command, launch.args, {
        shell: false,
        windowsHide: true,
        stdio: "ignore",
      });
    } catch (error) {
      fail(`could not be run (${(error as NodeJS.ErrnoException).code ?? "error"})`);
      return "failed";
    }
    this.running.set(name, { child, launch: wanted, since: this.now() });
    this.owned.add(child);
    const gone = (reason: string) => {
      if (!this.owned.delete(child)) return;
      const entry = this.running.get(name);
      if (entry?.child !== child) return;
      this.running.delete(name);
      // An exit we asked for is not a failure.
      if (!this.stopped && !entry.replacing) fail(reason);
    };
    child.once("error", (error: NodeJS.ErrnoException) =>
      gone(`could not be run (${error.code ?? "error"})`),
    );
    child.once("exit", (code, signal) => gone(`exited (${signal ?? code})`));
    console.log(`Starting the local ${name} server.`);
    return "starting";
  }

  private kill(child: ReturnType<Spawn>) {
    child.kill("SIGTERM");
    // A live child keeps the process running, so this fires if it ignores SIGTERM.
    setTimeout(() => {
      if (this.owned.has(child)) child.kill("SIGKILL");
    }, KILL_MS).unref();
  }

  /** Stop only what was started here. Nothing can be started afterwards. */
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    for (const child of this.owned) this.kill(child);
    this.running.clear();
  }
}
