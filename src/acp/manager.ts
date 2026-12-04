import { toolDetails } from "./tool-details.js";
import { AcpPeers } from "./peers.js";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { existsSync, realpathSync, statSync } from "node:fs";
import { ACTIVITY_RETENTION_SECONDS, AcpStore } from "./store.js";
import {
  AcpTransport,
  type AcpCallbacks,
  type AcpConnection,
} from "./transport.js";
import type {
  AcpActivity,
  AcpActivitySnapshot,
  AcpSession,
  AcpRun,
  AcpRunResult,
  AcpProvider,
  AcpDelegate,
  AcpDetail,
  AcpToolSnapshot,
  AcpToolStatus,
} from "./types.js";

const commands: Record<AcpProvider, [string, string[]]> = {
  devin: ["devin", ["acp"]],
  pi: ["pi-acp", []],
  opencode: ["opencode", ["acp"]],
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
  modelConfigId?: string;
  legacyModels?: boolean;
  idleTimer?: NodeJS.Timeout;
  outputRunId?: string;
  lastEventId?: number;
  toolCalls?: Map<string, AcpToolSnapshot>;
  permission?: {
    id: string;
    resolve: (value: unknown) => void;
    timer: NodeJS.Timeout;
  };
}
const MAX_TOOL_SNAPSHOTS_PER_RUN = 256;
const COVERAGE_HEARTBEAT_MS = 5_000;
const MAX_ACTIVITY_SESSIONS = 100;

function isTerminalToolStatus(status?: AcpToolStatus): boolean {
  return status === "completed" || status === "failed";
}

function buildRunResult(run: AcpRun, session: AcpSession): AcpRunResult {
  const terminal = run.state !== "running";
  const awaitingPermission =
    run.state === "running" &&
    session.activeRunId === run.id &&
    session.state === "awaiting_permission";
  const startedAt = run.startedAt ?? null;
  let endedAt: number | null = null;
  let durationMs: number | null = null;
  let source: "recorded" | "approximate_updatedAt" = "approximate_updatedAt";
  if (run.state === "interrupted") {
    endedAt = run.endedAt ?? run.updatedAt;
    durationMs = Math.max(0, endedAt - (run.startedAt ?? run.createdAt));
    source = "approximate_updatedAt";
  } else if (terminal) {
    if (run.startedAt !== undefined && run.endedAt !== undefined) {
      endedAt = run.endedAt;
      durationMs = Math.max(0, run.endedAt - run.startedAt);
      source = "recorded";
    } else {
      endedAt = run.endedAt ?? run.updatedAt;
      durationMs = Math.max(0, endedAt - (run.startedAt ?? run.createdAt));
      source = "approximate_updatedAt";
    }
  } else {
    source = run.startedAt !== undefined ? "recorded" : "approximate_updatedAt";
  }
  return {
    schemaVersion: 1,
    outcome: run.state,
    terminal,
    awaitingPermission,
    response: {
      field: "run.response",
      source: "acp_agent_message_chunks",
      chars: run.response.length,
    },
    stopReason: run.stopReason ?? null,
    error: run.error ?? null,
    model: {
      requested: run.requestedModelId ?? null,
      reported: run.modelId ?? null,
    },
    timing: {
      createdAt: run.createdAt,
      startedAt,
      endedAt,
      durationMs,
      source,
    },
    files: null,
    tests: null,
    artifacts: null,
    questions: null,
    unobserved: ["files", "tests", "artifacts", "questions"],
  };
}
export class AcpManager {
  private runtimes = new Map<string, Runtime>();
  private closing = false;
  private modelChecks = new Set<AcpConnection>();
  private executions = new Set<Promise<void>>();
  private coverageStart: number;
  private coverageTimer: NodeJS.Timeout;
  readonly peers: AcpPeers;
  constructor(
    private store = new AcpStore(),
    private changed: (
      s: AcpSession,
      kind: string,
      text: string,
      run?: AcpRun,
      activity?: AcpActivity,
    ) => void = () => {},
    private factory: ConnectionFactory = (p, c, cb) =>
      new AcpTransport(...commands[p], c, cb),
    private peerGatewayUrl?: string,
  ) {
    this.peers = new AcpPeers(store, (id, identity) => this.session(id, identity), (id, text) => this.record(this.session(id), "peer", text));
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
    this.coverageStart = this.store.startCoverage(Date.now());
    this.coverageTimer = setInterval(() => {
      if (!this.closing) {
        const now = Date.now();
        this.store.updateCoverage(this.coverageStart, now);
        this.store.pruneBuckets(now);
      }
    }, COVERAGE_HEARTBEAT_MS);
    this.coverageTimer.unref();
  }
  list(identity?: string) {
    return this.store
      .sessions()
      .filter((s) => identity === undefined || s.identity === identity)
      .map(s => ({ ...s, peerMessagingAvailable: this.peers.available(s.id) }))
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
      session: { ...session, peerMessagingAvailable: this.peers.available(id) },
      runs: this.store.runs(id).map((r) => ({ ...r, result: buildRunResult(r, session) })),
      activity: this.store.activity(id),
    };
  }
  activity(identity?: string): AcpActivitySnapshot {
    const now = Date.now();
    if (!this.closing) {
      this.store.updateCoverage(this.coverageStart, now);
      this.store.pruneBuckets(now);
    }
    const all = this.list(identity);
    const included = all.slice(0, MAX_ACTIVITY_SESSIONS);
    const cutoffSecond = Math.floor(now / 1000) - ACTIVITY_RETENTION_SECONDS;
    const cutoffMs = now - ACTIVITY_RETENTION_SECONDS * 1000;
    return {
      version: 1,
      now,
      retentionSeconds: ACTIVITY_RETENTION_SECONDS,
      coverage: this.store.coverage(cutoffMs, now),
      sessions: this.store.bucketsForSessions(
        included.map((s) => s.id),
        cutoffSecond,
      ),
      truncated: all.length > included.length,
      totalSessions: all.length,
      includedSessions: included.length,
      omittedSessions: Math.max(0, all.length - included.length),
    };
  }
  run(id: string, identity?: string) {
    const r = this.store.run(id);
    if (!r) throw new Error("ACP run not found");
    this.session(r.sessionId, identity);
    return r;
  }
  private record(
    s: AcpSession,
    kind: string,
    text: string,
    run?: AcpRun,
    tool?: AcpToolSnapshot,
  ) {
    const at = Date.now();
    s.updatedAt = at;
    const boundedText = text.slice(0, 4000);
    const activity: AcpActivity = {
      at,
      kind,
      text: boundedText,
      ...(run ? { runId: run.id } : {}),
      ...(tool ? { tool } : {}),
    };
    const eventId = this.store.recordActivity(s, activity);
    const runtime = this.runtimes.get(s.id);
    if (runtime) runtime.lastEventId = eventId;
    this.changed(s, kind, boundedText, run, { ...activity, eventId });
  }
  delegate(input: AcpDelegate, identity = "global") {
    if (this.closing) throw new Error("Gateway is shutting down");
    const prior = this.store.request(identity, input.requestId);
    if (prior) {
      const session = this.session(prior.sessionId, identity);
      if (
        prior.prompt !== input.task ||
        ((input.peerMessaging !== undefined || !input.sessionId) && Boolean(input.peerMessaging) !== Boolean(session.peerMessaging)) ||
        prior.requestedModelId !== input.modelId ||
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
      if (input.peerMessaging !== undefined && input.peerMessaging !== Boolean(session.peerMessaging))
        throw new Error("Peer tooling must be selected when creating a new session");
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
        peerMessaging: input.peerMessaging ?? false,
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
      requestedModelId: input.modelId,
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
      runtime.toolCalls?.clear();
      let s = this.session(id);
      const run = this.run(runId);
      if (run.state !== "running") return;
      const modelId = run.requestedModelId ?? s.selectedModelId;
      if (modelId) {
        await this.selectModel(s, runtime, modelId);
        s = this.session(id);
      }
      if (this.run(runId).state !== "running") return;
      run.modelId = s.modelId;
      run.startedAt = Date.now();
      run.updatedAt = run.startedAt;
      this.store.saveRun(run, s.identity);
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
      const endedAt = Date.now();
      current.endedAt = endedAt;
      current.updatedAt = endedAt;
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
      const endedAt = Date.now();
      run.endedAt = endedAt;
      run.updatedAt = endedAt;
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
          const endedAt = Date.now();
          run.endedAt = endedAt;
          run.updatedAt = endedAt;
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
      mcpServers: this.peerGatewayUrl && s.peerMessaging ? [{
        name: "gateway-peers", command: process.execPath,
        args: existsSync(fileURLToPath(new URL("./peer-client.js", import.meta.url)))
          ? [fileURLToPath(new URL("./peer-client.js", import.meta.url))]
          : ["--import", import.meta.resolve("tsx"), fileURLToPath(new URL("./peer-client.ts", import.meta.url))],
        env: [{ name: "OAB_PEER_URL", value: this.peerGatewayUrl }, { name: "OAB_PEER_TOKEN", value: this.peers.issueToken(id) }],
      }] : [],
      ...(s.nativeSessionId ? { sessionId: s.nativeSessionId } : {}),
    });
    const latest = this.session(id);
    latest.nativeSessionId = s.nativeSessionId ?? result.sessionId;
    if (!latest.nativeSessionId)
      throw new Error("Agent did not return an ACP session ID");
    latest.resumable = Boolean(init.agentCapabilities?.loadSession);
    delete latest.modelId;
    delete latest.availableModels;
    this.captureModels(latest, runtime, result);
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
  private captureModels(s: Pick<AcpSession, "modelId" | "availableModels">, rt: Runtime, result: any) {
    const config = result.configOptions?.find(
      (c: any) => c.type === "select" && (c.category === "model" || c.id === "model"),
    );
    if (config) {
      rt.modelConfigId = config.id;
      s.modelId = config.currentValue;
      s.availableModels = (config.options ?? []).flatMap((o: any) => o.options ?? [o])
        .map((o: any) => ({ modelId: o.value, name: o.name }));
    } else if (result.models) {
      delete rt.modelConfigId;
      rt.legacyModels = true;
      s.modelId = result.models.currentModelId;
      s.availableModels = result.models.availableModels;
    }
  }
  private async selectModel(s: AcpSession, rt: Runtime, modelId: string) {
    if (!s.availableModels?.some((m) => m.modelId === modelId))
      throw new Error(`Model "${modelId}" is not available. Available models: ${s.availableModels?.map((m) => m.modelId).join(", ") || "provider did not advertise model selection"}`);
    if (s.modelId !== modelId) {
      if (rt.modelConfigId) {
        const result = await rt.connection.call("session/set_config_option", {
          sessionId: s.nativeSessionId, configId: rt.modelConfigId, value: modelId,
        });
        this.captureModels(s, rt, result);
        if (s.modelId !== modelId)
          throw new Error(`Provider did not confirm model "${modelId}"`);
      } else if (rt.legacyModels) {
        await rt.connection.call("session/set_model", { sessionId: s.nativeSessionId, modelId });
        s.modelId = modelId;
      } else throw new Error("Provider does not support ACP model selection");
    }
    // A stop during the selection RPC must not resurrect the cancelled task.
    const latest = this.session(s.id);
    if (!latest.activeRunId || latest.activeRunId !== s.activeRunId || this.runtimes.get(s.id) !== rt) return;
    latest.modelId = s.modelId;
    latest.availableModels = s.availableModels;
    latest.selectedModelId = modelId;
    this.record(latest, "model", `Model: ${modelId}`, this.store.run(latest.activeRunId));
  }
  async models(provider: AcpProvider, cwd: string, signal?: AbortSignal) {
    if (this.closing) throw new Error("ACP manager is closing");
    signal?.throwIfAborted();
    if (!isAbsolute(cwd) || !statSync(cwd).isDirectory())
      throw new Error("cwd must be an absolute directory");
    const connection = this.factory(provider, realpathSync(cwd), {
      update: () => {}, exited: () => {},
      permission: async () => ({ outcome: { outcome: "cancelled" } }),
    });
    this.modelChecks.add(connection);
    const cancel = () => connection.close();
    signal?.addEventListener("abort", cancel, { once: true });
    const timeout = setTimeout(cancel, 60_000);
    try {
      const init = await connection.call("initialize", {
        protocolVersion: 1, clientCapabilities: {},
        clientInfo: { name: "open-agent-bridge-gateway", version: "0.1.0" },
      });
      if (init.protocolVersion !== 1) throw new Error("Unsupported ACP protocol version");
      const result = await connection.call("session/new", { cwd: realpathSync(cwd), mcpServers: [] });
      const state: Pick<AcpSession, "modelId" | "availableModels"> = {};
      this.captureModels(state, { connection, ready: false }, result);
      return { provider, modelId: state.modelId, availableModels: state.availableModels ?? [] };
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", cancel);
      this.modelChecks.delete(connection);
      connection.close();
    }
  }
  private mergeToolUpdate(
    rt: Runtime,
    runId: string,
    u: any,
    now: number,
  ): AcpToolSnapshot | undefined {
    const rawId =
      typeof u.toolCallId === "string" && u.toolCallId.length > 0
        ? u.toolCallId.slice(0, 256)
        : undefined;
    if (!rawId) return undefined;
    rt.toolCalls ??= new Map();
    const key = `${runId}\0${rawId}`;
    const existing = rt.toolCalls.get(key);
    const reuse =
      u.sessionUpdate === "tool_call" &&
      existing !== undefined &&
      isTerminalToolStatus(existing.status);
    let snapshot: AcpToolSnapshot;
    if (!existing || reuse) {
      if (!existing && rt.toolCalls.size >= MAX_TOOL_SNAPSHOTS_PER_RUN) {
        let oldestTerminalKey: string | undefined;
        let oldestTerminalAt = Infinity;
        let oldestAnyKey: string | undefined;
        let oldestAnyAt = Infinity;
        for (const [k, v] of rt.toolCalls) {
          if (v.updatedAt < oldestAnyAt) {
            oldestAnyAt = v.updatedAt;
            oldestAnyKey = k;
          }
          if (isTerminalToolStatus(v.status) && v.updatedAt < oldestTerminalAt) {
            oldestTerminalAt = v.updatedAt;
            oldestTerminalKey = k;
          }
        }
        const evictKey = oldestTerminalKey ?? oldestAnyKey;
        if (evictKey) rt.toolCalls.delete(evictKey);
      }
      snapshot = {
        toolCallId: rawId,
        instanceKey: `${runId}:${rawId}:${randomUUID()}`,
        startedAt: now,
        updatedAt: now,
        updates: 0,
      };
      rt.toolCalls.set(key, snapshot);
    } else {
      snapshot = existing;
    }
    snapshot.updatedAt = now;
    snapshot.updates += 1;
    if (typeof u.title === "string" && u.title.length > 0)
      snapshot.title = u.title.slice(0, 500);
    if (typeof u.kind === "string" && u.kind.length > 0)
      snapshot.kind = u.kind.slice(0, 128);
    if (u.status !== undefined && u.status !== null) {
      const s = String(u.status);
      const nextStatus: AcpToolStatus =
        s === "pending" ||
        s === "in_progress" ||
        s === "completed" ||
        s === "failed"
          ? s
          : "unknown";
      // Once a tool instance reaches a terminal status, ignore out-of-order nonterminal status regressions on tool_call_update.
      if (!isTerminalToolStatus(snapshot.status) || isTerminalToolStatus(nextStatus)) {
        snapshot.status = nextStatus;
      }
    }
    if (Array.isArray(u.locations))
      snapshot.locationsCount = u.locations.length;
    if (Array.isArray(u.content))
      snapshot.contentCount = u.content.length;
    if (isTerminalToolStatus(snapshot.status)) {
      snapshot.completedAt ??= now;
      snapshot.durationMs = Math.max(
        0,
        snapshot.completedAt - snapshot.startedAt,
      );
    }
    const previousDetails = snapshot.details;
    snapshot.details = toolDetails(u, previousDetails);
    const { details, ...summary } = snapshot;
    // Avoid persisting identical output again for status-only updates.
    return JSON.stringify(details) === JSON.stringify(previousDetails) ? summary : { ...summary, details };
  }
  private update(id: string, params: any) {
    const rt = this.runtimes.get(id);
    if (!rt?.ready) return; // Ignore history replay during session/load.
    const s = this.session(id);
    if (params.sessionId !== s.nativeSessionId) return;
    if (params.update?.sessionUpdate === "config_option_update") {
      this.captureModels(s, rt, params.update);
      this.store.saveSession(s);
      return;
    }
    if (params.update?.sessionUpdate === "current_model_update") {
      s.modelId = params.update.currentModelId;
      this.store.saveSession(s);
      return;
    }
    if (!s.activeRunId) return;
    const run = this.store.run(s.activeRunId);
    if (!run || run.state !== "running") return;
    const u = params.update;
    if (u?.sessionUpdate !== "agent_message_chunk") rt.outputRunId = undefined;
    if (
      u?.sessionUpdate === "agent_message_chunk" &&
      u.content?.type === "text"
    ) {
      if (run.response.length + u.content.text.length > 1024 * 1024) {
        this.stop(id);
        return;
      }
      const now = Date.now();
      const start = run.response.length;
      run.response += u.content.text;
      if (u.content.text.length) {
        run.responseSegments ??= [];
        const last = run.responseSegments.at(-1);
        if (rt.outputRunId === run.id && last) last.end = run.response.length;
        else run.responseSegments.push({ start, end: run.response.length, at: now, afterEventId: rt.lastEventId });
        if (run.responseSegments.length > 1000) run.responseSegments.shift();
        rt.outputRunId = run.id;
      }
      run.updatedAt = now;
      this.store.recordOutputChunk(s.id, run, s.identity, now);
      // Persist the transcript on every chunk; publish compact activity without model reasoning.
      this.changed(s, "output", u.content.text.slice(0, 4000), run);
    } else if (["tool_call", "tool_call_update"].includes(u?.sessionUpdate)) {
      const tool = this.mergeToolUpdate(rt, run.id, u, Date.now());
      this.record(
        s,
        "tool",
        `${u.title ?? u.toolCallId ?? "Tool"}${u.status ? ` · ${u.status}` : ""}`,
        run,
        tool,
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
    this.peers.stop(id);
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
    this.session(id, identity);
    this.peers.stop(id);
    const s = this.session(id, identity);
    const rt = this.runtimes.get(id);
    if (s.nativeSessionId)
      rt?.connection.notify("session/cancel", { sessionId: s.nativeSessionId });
    const run = s.activeRunId ? this.store.run(s.activeRunId) : undefined;
    if (run?.state === "running") {
      run.state = "cancelled";
      const endedAt = Date.now();
      run.endedAt = endedAt;
      run.updatedAt = endedAt;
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
        return { session, run: { ...run, result: buildRunResult(run, session) } };
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  async close() {
    if (this.closing) return;
    this.closing = true;
    clearInterval(this.coverageTimer);
    for (const connection of this.modelChecks) connection.close();
    this.modelChecks.clear();
    for (const id of [...this.runtimes.keys()]) this.stop(id);
    await Promise.allSettled([...this.executions]);
    this.store.updateCoverage(this.coverageStart, Date.now());
    this.store.close();
  }
}
