import { randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { realpathSync, statSync } from "node:fs";
import { AcpStore } from "./store.js";
import {
  AcpTransport,
  type AcpCallbacks,
  type AcpConnection,
} from "./transport.js";
import type {
  AcpSession,
  AcpRun,
  AcpProvider,
  AcpDelegate,
  AcpDetail,
} from "./types.js";

const commands: Record<AcpProvider, [string, string[]]> = {
  codex: ["codex-acp", []],
  claude: ["claude-agent-acp", []],
  antigravity: ["agy", ["acp", "--stdio"]],
};
export type ConnectionFactory = (
  provider: AcpProvider,
  cwd: string,
  callbacks: AcpCallbacks,
) => AcpConnection;
interface Runtime {
  connection: AcpConnection;
  ready: boolean;
  idleTimer?: NodeJS.Timeout;
  permission?: {
    id: string;
    resolve: (value: unknown) => void;
    timer: NodeJS.Timeout;
  };
}
export class AcpManager {
  private runtimes = new Map<string, Runtime>();
  private closing = false;
  private executions = new Set<Promise<void>>();
  constructor(
    private store = new AcpStore(),
    private changed: (
      s: AcpSession,
      kind: string,
      text: string,
      run?: AcpRun,
    ) => void = () => {},
    private factory: ConnectionFactory = (p, c, cb) =>
      new AcpTransport(...commands[p], c, cb),
  ) {
    // A restart never silently replays a task that may have modified a workspace.
    for (const s of store.sessions()) {
      if (s.activeRunId) {
        const run = store.run(s.activeRunId);
        if (run?.state === "running") {
          run.state = "interrupted";
          run.error =
            "Gateway restarted during this task. Inspect the workspace before retrying.";
          run.updatedAt = Date.now();
          store.saveRun(run, s.identity);
        }
      }
      s.state = "stopped";
      delete s.activeRunId;
      delete s.permission;
      store.saveSession(s);
    }
  }
  list(identity?: string) {
    return this.store
      .sessions()
      .filter((s) => identity === undefined || s.identity === identity)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }
  private session(id: string, identity?: string) {
    const s = this.store.session(id);
    if (!s || (identity !== undefined && s.identity !== identity))
      throw new Error("ACP session not found");
    return s;
  }
  detail(id: string, identity?: string): AcpDetail {
    const session = this.session(id, identity);
    return {
      session,
      runs: this.store.runs(id),
      activity: this.store.activity(id),
    };
  }
  run(id: string, identity?: string) {
    const r = this.store.run(id);
    if (!r) throw new Error("ACP run not found");
    this.session(r.sessionId, identity);
    return r;
  }
  private record(s: AcpSession, kind: string, text: string, run?: AcpRun) {
    s.updatedAt = Date.now();
    this.store.saveSession(s);
    this.store.addActivity(s.id, {
      at: s.updatedAt,
      kind,
      text: text.slice(0, 4000),
      runId: run?.id,
    });
    this.changed(s, kind, text.slice(0, 4000), run);
  }
  delegate(input: AcpDelegate, identity = "global") {
    if (this.closing) throw new Error("Gateway is shutting down");
    const prior = this.store.request(identity, input.requestId);
    if (prior) {
      const session = this.session(prior.sessionId, identity);
      if (
        prior.prompt !== input.task ||
        (input.sessionId && input.sessionId !== session.id) ||
        (input.provider && input.provider !== session.provider) ||
        (input.cwd && realpathSync(input.cwd) !== session.cwd)
      )
        throw new Error("requestId was already used for a different task");
      return { session, run: prior };
    }
    let session: AcpSession;
    if (input.sessionId) {
      session = this.session(input.sessionId, identity);
      if (session.activeRunId)
        throw new Error("This ACP session already has a task in progress");
      if (input.provider && input.provider !== session.provider)
        throw new Error("Cannot change a session's provider");
      if (input.cwd && realpathSync(input.cwd) !== session.cwd)
        throw new Error("Cannot change a session's workspace");
      if (
        !this.runtimes.has(session.id) &&
        session.nativeSessionId &&
        !session.resumable
      )
        throw new Error(
          "This provider cannot resume this stopped session. Create a new session explicitly.",
        );
    } else {
      if (!input.provider || !input.cwd || !isAbsolute(input.cwd))
        throw new Error(
          "A new ACP session requires provider and an absolute cwd",
        );
      const cwd = realpathSync(resolve(input.cwd));
      if (!statSync(cwd).isDirectory())
        throw new Error("cwd must be a directory");
      session = {
        id: randomUUID(),
        provider: input.provider,
        cwd,
        identity,
        title: input.title ?? input.task.slice(0, 80),
        resumable: false,
        state: "starting",
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
    }
    if (!this.runtimes.has(session.id) && this.runtimes.size >= 8)
      throw new Error(
        "Eight ACP sessions are already open. Stop an idle session first.",
      );
    const run: AcpRun = {
      id: randomUUID(),
      sessionId: session.id,
      requestId: input.requestId,
      prompt: input.task,
      response: "",
      state: "running",
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    session.activeRunId = run.id;
    session.state = this.runtimes.has(session.id) ? "running" : "starting";
    delete session.error;
    this.store.saveSession(session);
    this.store.saveRun(run, identity);
    this.record(session, "task", "Task accepted", run);
    const execution = this.execute(session.id, run.id);
    this.executions.add(execution);
    void execution.finally(() => this.executions.delete(execution));
    return { session, run };
  }
  private async execute(id: string, runId: string) {
    try {
      let runtime = this.runtimes.get(id);
      if (runtime?.idleTimer) clearTimeout(runtime.idleTimer);
      if (!runtime) runtime = await this.start(id);
      let s = this.session(id);
      const run = this.run(runId);
      if (run.state !== "running") return;
      s.state = "running";
      this.record(s, "running", "Agent is working", run);
      const result = await runtime.connection.call(
        "session/prompt",
        {
          sessionId: s.nativeSessionId,
          prompt: [{ type: "text", text: run.prompt }],
        },
        30 * 60_000,
      );
      const current = this.run(runId);
      s = this.session(id);
      if (current.state !== "running") return;
      current.state =
        result.stopReason === "cancelled" ? "cancelled" : "completed";
      current.stopReason = result.stopReason;
      current.updatedAt = Date.now();
      this.store.saveRun(current, s.identity);
      delete s.activeRunId;
      delete s.permission;
      s.state = "idle";
      this.record(s, "completed", `Task ${current.state}`, current);
      runtime.idleTimer = setTimeout(() => {
        if (!this.session(id).activeRunId) this.stop(id);
      }, 15 * 60_000);
      runtime.idleTimer.unref();
    } catch (error) {
      const run = this.store.run(runId);
      if (!run || run.state !== "running") return;
      const s = this.session(id);
      run.state = "failed";
      run.error = error instanceof Error ? error.message : String(error);
      run.updatedAt = Date.now();
      this.store.saveRun(run, s.identity);
      delete s.activeRunId;
      delete s.permission;
      s.state = "failed";
      s.error = run.error;
      this.dispose(id);
      this.record(s, "failed", run.error, run);
    }
  }
  private async start(id: string) {
    const s = this.session(id);
    const connection = this.factory(s.provider, s.cwd, {
      update: (params) => this.update(id, params),
      permission: (params) => this.requestPermission(id, params),
      exited: (error) => {
        const current = this.session(id);
        this.dispose(id);
        const run = current.activeRunId
          ? this.store.run(current.activeRunId)
          : undefined;
        if (run?.state === "running") {
          run.state = "failed";
          run.error = error.message;
          run.updatedAt = Date.now();
          this.store.saveRun(run, current.identity);
        }
        delete current.activeRunId;
        delete current.permission;
        current.state = "failed";
        current.error = error.message;
        this.record(current, "failed", error.message, run);
      },
    });
    const runtime: Runtime = { connection, ready: false };
    this.runtimes.set(id, runtime);
    const init = await connection.call("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "open-agent-bridge-gateway", version: "0.1.0" },
    });
    if (init.protocolVersion !== 1)
      throw new Error(
        "Agent did not negotiate supported ACP protocol version 1",
      );
    const method = s.nativeSessionId ? "session/load" : "session/new";
    if (s.nativeSessionId && !init.agentCapabilities?.loadSession)
      throw new Error("Provider does not support restoring this session");
    const result = await connection.call(method, {
      cwd: s.cwd,
      mcpServers: [],
      ...(s.nativeSessionId ? { sessionId: s.nativeSessionId } : {}),
    });
    const latest = this.session(id);
    latest.nativeSessionId = s.nativeSessionId ?? result.sessionId;
    if (!latest.nativeSessionId)
      throw new Error("Agent did not return an ACP session ID");
    latest.resumable = Boolean(init.agentCapabilities?.loadSession);
    this.store.saveSession(latest);
    runtime.ready = true;
    this.record(
      latest,
      "session",
      method === "session/load"
        ? "Restored ACP session"
        : "Created ACP session",
    );
    return runtime;
  }
  private update(id: string, params: any) {
    const rt = this.runtimes.get(id);
    if (!rt?.ready) return; // Ignore history replay during session/load.
    const s = this.session(id);
    if (!s.activeRunId || params.sessionId !== s.nativeSessionId) return;
    const run = this.store.run(s.activeRunId);
    if (!run || run.state !== "running") return;
    const u = params.update;
    if (
      u?.sessionUpdate === "agent_message_chunk" &&
      u.content?.type === "text"
    ) {
      if (run.response.length + u.content.text.length > 1024 * 1024) {
        this.stop(id);
        return;
      }
      run.response += u.content.text;
      run.updatedAt = Date.now();
      this.store.saveRun(run, s.identity);
      // Persist the transcript on every chunk; publish compact activity without model reasoning.
      this.changed(s, "output", u.content.text.slice(0, 4000), run);
    } else if (["tool_call", "tool_call_update"].includes(u?.sessionUpdate)) {
      this.record(
        s,
        "tool",
        `${u.title ?? u.toolCallId ?? "Tool"}${u.status ? ` · ${u.status}` : ""}`,
        run,
      );
    } else if (u?.sessionUpdate === "plan" && Array.isArray(u.entries)) {
      this.record(
        s,
        "plan",
        u.entries.map((e: any) => `${e.status}: ${e.content}`).join("\n"),
        run,
      );
    }
  }
  private requestPermission(id: string, params: any): Promise<unknown> {
    const rt = this.runtimes.get(id);
    const s = this.session(id);
    if (
      !rt ||
      !s.activeRunId ||
      (s.nativeSessionId && params.sessionId !== s.nativeSessionId)
    )
      return Promise.resolve({ outcome: { outcome: "cancelled" } });
    if (rt.permission)
      return Promise.resolve({ outcome: { outcome: "cancelled" } });
    const options = Array.isArray(params.options)
      ? params.options
          .filter(
            (o: any) =>
              typeof o.optionId === "string" && typeof o.kind === "string",
          )
          .map((o: any) => ({
            optionId: o.optionId,
            name: String(o.name),
            kind: o.kind,
          }))
      : [];
    const action = JSON.stringify({ input: params.toolCall?.rawInput, locations: params.toolCall?.locations }, null, 2);
    const permission = {
      details: action.length > 16000 ? `${action.slice(0, 16000)}\n[Truncated: inspect the workspace before approving.]` : action,
      id: randomUUID(),
      title: String(
        params.toolCall?.title ?? "Agent requests permission",
      ).slice(0, 4000),
      kind: params.toolCall?.kind,
      options,
    };
    s.permission = permission;
    s.state = "awaiting_permission";
    this.record(
      s,
      "permission",
      permission.title,
      this.store.run(s.activeRunId),
    );
    return new Promise((resolve) => {
      const timer = setTimeout(
        () => this.resolvePermission(id, permission.id, false, s.identity),
        5 * 60_000,
      );
      timer.unref();
      rt.permission = { id: permission.id, resolve, timer };
    });
  }
  resolvePermission(
    id: string,
    permissionId: string,
    allow: boolean,
    identity?: string,
  ) {
    const s = this.session(id, identity);
    const rt = this.runtimes.get(id);
    if (
      !rt?.permission ||
      rt.permission.id !== permissionId ||
      s.permission?.id !== permissionId
    )
      throw new Error("Permission request is no longer pending");
    const option = s.permission.options.find(
      (o) => o.kind === (allow ? "allow_once" : "reject_once"),
    );
    if (allow && !option)
      throw new Error("Provider did not offer a one-time approval");
    const pending = rt.permission;
    clearTimeout(pending.timer);
    delete rt.permission;
    delete s.permission;
    s.state = "running";
    this.record(
      s,
      "permission",
      allow ? "Master approved this action once" : "Action denied",
      s.activeRunId ? this.store.run(s.activeRunId) : undefined,
    );
    pending.resolve(
      option
        ? { outcome: { outcome: "selected", optionId: option.optionId } }
        : { outcome: { outcome: "cancelled" } },
    );
    return s;
  }
  private dispose(id: string) {
    const rt = this.runtimes.get(id);
    if (!rt) return;
    this.runtimes.delete(id);
    if (rt.idleTimer) clearTimeout(rt.idleTimer);
    if (rt.permission) {
      clearTimeout(rt.permission.timer);
      rt.permission.resolve({ outcome: { outcome: "cancelled" } });
    }
    rt.connection.close();
  }
  stop(id: string, identity?: string) {
    const s = this.session(id, identity);
    const rt = this.runtimes.get(id);
    if (s.nativeSessionId)
      rt?.connection.notify("session/cancel", { sessionId: s.nativeSessionId });
    const run = s.activeRunId ? this.store.run(s.activeRunId) : undefined;
    if (run?.state === "running") {
      run.state = "cancelled";
      run.updatedAt = Date.now();
      this.store.saveRun(run, s.identity);
    }
    this.dispose(id);
    delete s.activeRunId;
    delete s.permission;
    s.state = "stopped";
    this.record(
      s,
      "stopped",
      "ACP process stopped; session history retained",
      run,
    );
    return s;
  }
  async wait(runId: string, identity: string, waitMs: number) {
    const deadline = Date.now() + waitMs;
    while (true) {
      const run = this.run(runId, identity);
      const session = this.session(run.sessionId, identity);
      if (
        run.state !== "running" ||
        session.permission ||
        Date.now() >= deadline
      )
        return { session, run };
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  async close() {
    this.closing = true;
    for (const id of [...this.runtimes.keys()]) this.stop(id);
    await Promise.allSettled([...this.executions]);
    this.store.close();
  }
}
