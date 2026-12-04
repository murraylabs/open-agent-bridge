import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { resolveAcpCommand } from "./command.js";

export interface AcpConnection {
  call(method: string, params: unknown, timeout?: number): Promise<any>;
  notify(method: string, params: unknown): void;
  close(): void;
}
export type AcpCallbacks = {
  update: (params: any) => void;
  permission: (params: any) => Promise<unknown>;
  exited: (error: Error) => void;
};
/** One ACP stdio connection. stdout is protocol-only; stderr diagnostics are opt-in. */
export class AcpTransport implements AcpConnection {
  private child: ChildProcessWithoutNullStreams;
  private nextId = 0;
  private pending = new Map<
    number,
    {
      resolve: (v: any) => void;
      reject: (e: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private closed = false;
  private stderrTail = "";
  private includeStderr = process.env.OAB_ACP_INCLUDE_STDERR === "1";
  constructor(
    command: string,
    args: string[],
    cwd: string,
    private callbacks: AcpCallbacks,
  ) {
    const env = { ...process.env };
    delete env.CLAUDE_CODE_MESSAGING_SOCKET;
    delete env.CLAUDE_CODE_MESSAGING_TOKEN;
    const [executable, launchArgs] = resolveAcpCommand(command, args);
    this.child = spawn(executable, launchArgs, {
      cwd,
      env,
      stdio: "pipe",
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    let buffer = "";
    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      if (buffer.length > 4 * 1024 * 1024) {
        this.fail(new Error("ACP output exceeded the protocol buffer limit"));
        this.close();
        return;
      }
      while (true) {
        const pos = buffer.indexOf("\n");
        if (pos === -1) break;
        const line = buffer.slice(0, pos);
        buffer = buffer.slice(pos + 1);
        if (!line.trim()) continue;
        try {
          this.receive(JSON.parse(line));
        } catch {
          this.fail(new Error("Agent returned invalid ACP JSON"));
          this.close();
        }
      }
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      if (this.includeStderr) this.stderrTail = (this.stderrTail + chunk).slice(-8192);
    });
    this.child.stdin.on("error", (e) => this.fail(e));
    this.child.on("error", (e) => this.fail(e));
    // Allow final stderr to drain, but descendants may keep inherited pipes open.
    let exitTimer: NodeJS.Timeout | undefined;
    let exitReported = false;
    const reportExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (exitReported) return;
      exitReported = true;
      clearTimeout(exitTimer);
      this.fail(new Error(`ACP process exited (${signal ?? code})`));
    };
    this.child.on("exit", (code, signal) => {
      exitTimer = setTimeout(() => reportExit(code, signal), 250);
      exitTimer.unref();
    });
    this.child.on("close", reportExit);
  }
  private send(message: unknown) {
    if (this.closed) throw new Error("ACP connection is closed");
    this.child.stdin.write(JSON.stringify(message) + "\n");
  }
  private receive(message: any) {
    if (message.method && message.id !== undefined) {
      const request =
        message.method === "session/request_permission"
          ? this.callbacks.permission(message.params)
          : Promise.reject(
              new Error(`Unsupported client method: ${message.method}`),
            );
      void request.then(
        (result) => {
          if (!this.closed)
            this.send({ jsonrpc: "2.0", id: message.id, result });
        },
        () => {
          if (!this.closed)
            this.send({
              jsonrpc: "2.0",
              id: message.id,
              error: {
                code: -32601,
                message: "Client method unavailable or cancelled",
              },
            });
        },
      );
    } else if (message.id !== undefined) {
      const p = this.pending.get(message.id);
      if (p) {
        clearTimeout(p.timer);
        this.pending.delete(message.id);
        message.error
          ? p.reject(
              new Error(String(message.error.message ?? "ACP request failed")),
            )
          : p.resolve(message.result);
      }
    } else if (message.method === "session/update")
      this.callbacks.update(message.params);
  }
  call(method: string, params: unknown, timeout = 120_000): Promise<any> {
    if (this.closed)
      return Promise.reject(new Error("ACP connection is closed"));
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(this.diagnosticError(new Error(`${method} timed out`)));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ jsonrpc: "2.0", id, method, params });
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }
  notify(method: string, params: unknown) {
    if (!this.closed) this.send({ jsonrpc: "2.0", method, params });
  }
  private diagnosticError(error: Error): Error {
    const tail = this.stderrTail.trim();
    return tail ? new Error(`${error.message}\nAdapter stderr (last 8192 characters):\n${tail}`) : error;
  }
  private fail(error: Error) {
    error = this.diagnosticError(error);
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
    if (!this.closed) this.callbacks.exited(error);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.fail(new Error("ACP connection stopped"));
    this.child.stdin.destroy();
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (process.platform !== "win32" && this.child.pid)
          process.kill(-this.child.pid, signal);
        else this.child.kill(signal);
      } catch {
        /* Already exited. */
      }
    };
    kill("SIGTERM");
    const timer = setTimeout(() => kill("SIGKILL"), 2000);
    timer.unref();
  }
}
