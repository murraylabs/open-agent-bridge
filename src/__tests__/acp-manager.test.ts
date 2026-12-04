import { afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AcpManager, type ConnectionFactory } from "../acp/manager.js";
import { AcpStore } from "../acp/store.js";
import type { AcpCallbacks } from "../acp/transport.js";

const managers: AcpManager[] = [];
const paths: string[] = [];
afterEach(async () => {
  await Promise.all(managers.splice(0).map((m) => m.close()));
  for (const p of paths.splice(0)) rmSync(p, { recursive: true, force: true });
});
function harness(
  options: {
    resume?: boolean;
    metadata?: any;
    select?: (method: string, params: any) => Promise<any>;
    prompt?: (cb: AcpCallbacks, params: any) => Promise<any>;
    store?: AcpStore;
  } = {},
) {
  const calls: string[] = [];
  const selections: any[] = [];
  const closed = vi.fn();
  let cb!: AcpCallbacks;
  const factory: ConnectionFactory = (_provider, _cwd, callbacks) => {
    cb = callbacks;
    let rejectPrompt: ((e: Error) => void) | undefined;
    return {
      call: async (method, params: any) => {
        calls.push(method);
        if (method === "initialize")
          return {
            protocolVersion: 1,
            agentCapabilities: { loadSession: options.resume ?? true },
          };
        if (method === "session/new") return { sessionId: "native-123", ...options.metadata };
        if (method === "session/load") {
          cb.update({
            sessionId: "native-123",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "OLD REPLAY" },
            },
          });
          return options.metadata ?? {};
        }
        if (method === "session/set_model" || method === "session/set_config_option") {
          selections.push(params);
          return options.select ? options.select(method, params) : {};
        }
        if (method === "session/prompt")
          return new Promise((resolve, reject) => {
            rejectPrompt = reject;
            void (
              options.prompt
                ? options.prompt(cb, params)
                : Promise.resolve().then(() => {
                    cb.update({
                      sessionId: "native-123",
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "answer" },
                      },
                    });
                    return { stopReason: "end_turn" };
                  })
            ).then(resolve, reject);
          });
        throw new Error(method);
      },
      notify: () => {},
      close: () => {
        closed();
        rejectPrompt?.(new Error("closed"));
      },
    };
  };
  const manager = new AcpManager(
    options.store ?? new AcpStore(":memory:"),
    () => {},
    factory,
  );
  managers.push(manager);
  return {
    manager,
    calls,
    selections,
    closed,
    get callbacks() {
      return cb;
    },
  };
}
const task = {
  provider: "claude" as const,
  cwd: tmpdir(),
  task: "Test only",
  requestId: "request-1",
};
it("delegates asynchronously, streams output, and follows up in the same native session", async () => {
  const h = harness();
  const first = h.manager.delegate(task);
  expect(first.run.state).toBe("running");
  const done = await h.manager.wait(first.run.id, "global", 2000);
  expect(done.run).toMatchObject({ state: "completed", response: "answer" });
  const second = h.manager.delegate({
    sessionId: first.session.id,
    task: "Follow up",
    requestId: "request-2",
  });
  await h.manager.wait(second.run.id, "global", 2000);
  expect(h.calls.filter((c) => c === "session/new")).toHaveLength(1);
  expect(h.manager.detail(first.session.id).runs).toHaveLength(2);
});
it("deduplicates retries and rejects reusing a request ID with different content", async () => {
  const h = harness();
  const a = h.manager.delegate(task);
  expect(h.manager.delegate(task).run.id).toBe(a.run.id);
  expect(() => h.manager.delegate({ ...task, task: "different" })).toThrow(
    /different task/,
  );
  await h.manager.wait(a.run.id, "global", 2000);
  expect(h.calls.filter((c) => c === "session/prompt")).toHaveLength(1);
});
it("prevents overlapping tasks and scopes access by identity", async () => {
  const h = harness({ prompt: () => new Promise(() => {}) });
  const a = h.manager.delegate(task, "one");
  expect(() =>
    h.manager.delegate(
      { sessionId: a.session.id, task: "Second", requestId: "two" },
      "one",
    ),
  ).toThrow(/in progress/);
  expect(() => h.manager.detail(a.session.id, "two")).toThrow(/not found/);
  expect(h.manager.list("two")).toEqual([]);
  expect(() => h.manager.stop(a.session.id, "two")).toThrow(/not found/);
  await vi.waitFor(() => expect(h.calls).toContain("session/prompt"));
  h.manager.stop(a.session.id, "one");
  expect(h.manager.run(a.run.id, "one").state).toBe("cancelled");
  expect(h.closed).toHaveBeenCalled();
});
it("surfaces permissions and accepts only the current one-time decision", async () => {
  let outcome: unknown;
  const h = harness({
    prompt: async (cb) => {
      outcome = await cb.permission({
        sessionId: "native-123",
        toolCall: { title: "Write requested file", kind: "edit" },
        options: [
          { optionId: "yes", kind: "allow_once", name: "Allow once" },
          { optionId: "no", kind: "reject_once", name: "Deny" },
        ],
      });
      return { stopReason: "end_turn" };
    },
  });
  const a = h.manager.delegate(task);
  const waiting = await h.manager.wait(a.run.id, "global", 2000);
  expect(waiting.session.state).toBe("awaiting_permission");
  expect(() =>
    h.manager.resolvePermission(a.session.id, "wrong", true),
  ).toThrow(/no longer/);
  h.manager.resolvePermission(
    a.session.id,
    waiting.session.permission!.id,
    true,
    "global",
  );
  await h.manager.wait(a.run.id, "global", 2000);
  expect(outcome).toEqual({
    outcome: { outcome: "selected", optionId: "yes" },
  });
});
it("restores a stopped session and excludes ACP history replay from the new answer", async () => {
  const h = harness();
  const a = h.manager.delegate(task);
  await h.manager.wait(a.run.id, "global", 2000);
  h.manager.stop(a.session.id);
  const b = h.manager.delegate({
    sessionId: a.session.id,
    task: "Continue",
    requestId: "second",
  });
  const result = await h.manager.wait(b.run.id, "global", 2000);
  expect(h.calls).toContain("session/load");
  expect(result.run.response).toBe("answer");
});
it("refuses silent replacement of a stopped non-resumable session", async () => {
  const h = harness({ resume: false });
  const a = h.manager.delegate(task);
  await h.manager.wait(a.run.id, "global", 2000);
  h.manager.stop(a.session.id);
  expect(() =>
    h.manager.delegate({
      sessionId: a.session.id,
      task: "Continue",
      requestId: "second",
    }),
  ).toThrow(/cannot resume/);
});
it("records startup failures without leaving a running task", async () => {
  const manager = new AcpManager(
    new AcpStore(":memory:"),
    () => {},
    () => {
      throw new Error("adapter missing");
    },
  );
  managers.push(manager);
  const a = manager.delegate(task);
  const result = await manager.wait(a.run.id, "global", 2000);
  expect(result.run).toMatchObject({
    state: "failed",
    error: "adapter missing",
  });
});
it("retains history and marks unfinished work interrupted on gateway restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "acp-store-test-"));
  paths.push(dir);
  const file = join(dir, "state.sqlite");
  const store = new AcpStore(file);
  const session = {
    id: "s",
    provider: "claude" as const,
    cwd: tmpdir(),
    identity: "global",
    title: "saved",
    nativeSessionId: "native-123",
    resumable: true,
    state: "running" as const,
    createdAt: 1,
    updatedAt: 1,
    activeRunId: "r",
  };
  store.saveSession(session);
  store.saveRun(
    {
      id: "r",
      sessionId: "s",
      requestId: "one",
      prompt: "task",
      response: "partial",
      state: "running",
      createdAt: 1,
      updatedAt: 1,
    },
    "global",
  );
  store.close();
  const h = harness({ store: new AcpStore(file) });
  expect(h.manager.detail("s").session.state).toBe("stopped");
  expect(h.manager.run("r").state).toBe("interrupted");
  expect(h.manager.run("r").response).toBe("partial");
  const next = h.manager.delegate({
    sessionId: "s",
    task: "Follow up",
    requestId: "two",
  });
  await h.manager.wait(next.run.id, "global", 2000);
  expect(h.calls).toContain("session/load");
});

const modelMetadata = { models: {
  currentModelId: "carbon", availableModels: [
    { modelId: "carbon", name: "Carbon" }, { modelId: "neon", name: "Neon" },
  ],
} };
it("discovers models without prompting and closes the discovery process", async () => {
  const h = harness({ metadata: modelMetadata });
  expect(await h.manager.models("antigravity", tmpdir())).toMatchObject({ modelId: "carbon", availableModels: modelMetadata.models.availableModels });
  expect(h.calls).not.toContain("session/prompt");
  expect(h.closed).toHaveBeenCalledOnce();
});
it("sets the requested model before prompting, persists it, and reapplies it after resume", async () => {
  const h = harness({ metadata: modelMetadata });
  const first = h.manager.delegate({ ...task, modelId: "neon" });
  const done = await h.manager.wait(first.run.id, "global", 2000);
  expect(done.run).toMatchObject({ state: "completed", modelId: "neon" });
  expect(h.calls.indexOf("session/set_model")).toBeLessThan(h.calls.indexOf("session/prompt"));
  expect(h.selections[0]).toEqual({ sessionId: "native-123", modelId: "neon" });
  expect(() => h.manager.delegate({ ...task, modelId: "carbon" })).toThrow(/different task/);
  h.manager.stop(first.session.id);
  const next = h.manager.delegate({ sessionId: first.session.id, task: "next", requestId: "next" });
  expect((await h.manager.wait(next.run.id, "global", 2000)).run.modelId).toBe("neon");
  expect(h.selections).toHaveLength(2);
  const third = h.manager.delegate({ sessionId: first.session.id, task: "switch", requestId: "third", modelId: "carbon" });
  expect((await h.manager.wait(third.run.id, "global", 2000)).run.modelId).toBe("carbon");
  // Retrying an earlier run uses its original requested model, not the latest session setting.
  expect(h.manager.delegate({ ...task, modelId: "neon" }).run.id).toBe(first.run.id);
});
it("uses grouped model config options in preference to legacy models", async () => {
  const config = (value: string) => [{ id: "llm", category: "model", type: "select", currentValue: value, options: [{ group: "models", name: "Models", options: [{ value: "carbon", name: "Carbon" }, { value: "neon", name: "Neon" }] }] }];
  const h = harness({ metadata: { ...modelMetadata, configOptions: config("carbon") }, select: async (_method, params) => ({ configOptions: config(params.value) }) });
  const first = h.manager.delegate({ ...task, modelId: "neon" });
  expect((await h.manager.wait(first.run.id, "global", 2000)).run).toMatchObject({ state: "completed", modelId: "neon" });
  expect(h.calls).toContain("session/set_config_option");
  expect(h.calls).not.toContain("session/set_model");
  expect(h.selections[0]).toMatchObject({ configId: "llm", value: "neon" });
});
it.each(["unavailable", "rejected", "unsupported"])("never prompts on %s model selection", async (failure) => {
  const h = harness({ metadata: failure === "unsupported" ? {} : modelMetadata, select: async () => { throw new Error("Selection rejected"); } });
  const first = h.manager.delegate({ ...task, modelId: failure === "unavailable" ? "missing" : "neon" });
  const done = await h.manager.wait(first.run.id, "global", 2000);
  expect(done.run.state).toBe("failed");
  expect(h.calls).not.toContain("session/prompt");
});
it("keeps provider defaults when no model is requested", async () => {
  const h = harness({ metadata: modelMetadata });
  const first = h.manager.delegate(task);
  expect((await h.manager.wait(first.run.id, "global", 2000)).run.modelId).toBe("carbon");
  expect(h.selections).toHaveLength(0);
});

it("does not send a prompt or revive a task stopped during model selection", async () => {
  let release!: () => void;
  const h = harness({ metadata: modelMetadata, select: () => new Promise((resolve) => { release = () => resolve({}); }) });
  const first = h.manager.delegate({ ...task, modelId: "neon" });
  await vi.waitFor(() => expect(h.selections).toHaveLength(1));
  h.manager.stop(first.session.id);
  release();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(h.manager.run(first.run.id).state).toBe("cancelled");
  expect(h.manager.detail(first.session.id).session.state).toBe("stopped");
  expect(h.calls).not.toContain("session/prompt");
});
it("rejects a config response that does not confirm the requested model", async () => {
  const configOptions = [{ id: "model", type: "select", currentValue: "carbon", options: [{ value: "neon", name: "Neon" }, { value: "carbon", name: "Carbon" }] }];
  const h = harness({ metadata: { configOptions }, select: async () => ({ configOptions }) });
  const first = h.manager.delegate({ ...task, modelId: "neon" });
  expect((await h.manager.wait(first.run.id, "global", 2000)).run.error).toMatch(/did not confirm/);
  expect(h.calls).not.toContain("session/prompt");
});

it("merges tool snapshots per run+toolCallId, handles reuse/interleaving/unknown status, and preserves text", async () => {
  const emitted: { kind: string; text: string; activity?: any }[] = [];
  const store = new AcpStore(":memory:");
  let cb!: AcpCallbacks;
  const manager = new AcpManager(
    store,
    (_s, kind, text, _run, activity) => emitted.push({ kind, text, activity }),
    (_p, _c, callbacks) => {
      cb = callbacks;
      return {
        call: async (method) => {
          if (method === "initialize") return { protocolVersion: 1, agentCapabilities: { loadSession: true } };
          if (method === "session/new") return { sessionId: "native-123" };
          if (method === "session/prompt") {
            // Update before any tool_call creates entry; unknown status mapped explicitly.
            cb.update({ sessionId: "native-123", update: { sessionUpdate: "tool_call_update", toolCallId: "call_orphan", status: "weird_state" } });
            // Titled call followed by titleless update retains title, and interleaved second tool stays separate.
            cb.update({ sessionId: "native-123", update: { sessionUpdate: "tool_call", toolCallId: "call_a", title: "Read file", kind: "read", status: "in_progress", rawInput: { command: "cat a.ts", cwd: "/project", secret: "xyz" } } });
            cb.update({ sessionId: "native-123", update: { sessionUpdate: "tool_call", toolCallId: "call_b", title: "Write file", kind: "edit", status: "in_progress" } });
            cb.update({ sessionId: "native-123", update: { sessionUpdate: "tool_call_update", toolCallId: "call_a", status: "completed", rawOutput: "secret-out" } });
            // Out-of-order nonterminal update after terminal preserves terminal status and timing.
            cb.update({ sessionId: "native-123", update: { sessionUpdate: "tool_call_update", toolCallId: "call_a", status: "in_progress" } });
            // Reuse same toolCallId after terminal within same run starts a new instanceKey.
            cb.update({ sessionId: "native-123", update: { sessionUpdate: "tool_call", toolCallId: "call_a", title: "Second read", status: "completed" } });
            return { stopReason: "end_turn" };
          }
          throw new Error(method);
        },
        notify: () => {},
        close: () => {},
      };
    },
  );
  managers.push(manager);
  const { session, run } = manager.delegate(task);
  await manager.wait(run.id, "global", 2000);

  const tools = manager.detail(session.id).activity.filter((a) => a.kind === "tool");
  expect(tools).toHaveLength(6);
  expect(tools[0].tool?.status).toBe("unknown");
  expect(tools[0].text).toBe("call_orphan · weird_state");
  expect(tools[3].tool?.title).toBe("Read file");
  expect(tools[3].tool?.status).toBe("completed");
  expect(tools[3].tool?.updates).toBe(2);
  expect(tools[3].text).toBe("call_a · completed");
  expect(tools[4].tool?.status).toBe("completed");
  expect(tools[4].tool?.durationMs).toBeTypeOf("number");
  expect(tools[3].tool?.instanceKey).not.toBe(tools[5].tool?.instanceKey);
  expect(tools[5].tool?.title).toBe("Second read");
  expect(tools[1].tool?.details?.command).toBe("cat a.ts");
  expect(tools[3].tool?.details).toMatchObject({ command: "cat a.ts", output: "secret-out" });
  expect(tools[4].tool?.details).toBeUndefined();
  expect((tools[3].tool as any).rawInput).toBeUndefined();
  expect((tools[3].tool as any).raw).toBeUndefined();

  const emittedTool = emitted.find((e) => e.kind === "tool" && e.activity?.tool?.toolCallId === "call_a");
  expect(emittedTool?.activity?.eventId).toBeTypeOf("number");
  expect(emittedTool?.activity?.at).toBe(tools[1].at);
});

it("evicts oldest terminal tool snapshot when exceeding 256 per run", async () => {
  const h = harness({
    prompt: async (cb) => {
      for (let i = 0; i < 260; i++) {
        cb.update({
          sessionId: "native-123",
          update: { sessionUpdate: "tool_call", toolCallId: `call_${i}`, title: `T${i}`, status: "completed" },
        });
      }
      cb.update({ sessionId: "native-123", update: { sessionUpdate: "tool_call", toolCallId: "call_0", status: "in_progress" } });
      return { stopReason: "end_turn" };
    },
  });
  const a = h.manager.delegate(task);
  await h.manager.wait(a.run.id, "global", 2000);
  const tools = h.manager.detail(a.session.id).activity.filter((e) => e.kind === "tool");
  const last = tools[tools.length - 1];
  // call_0 was evicted when 260 entries were added, so re-adding it starts a fresh entry without old title.
  expect(last.tool?.title).toBeUndefined();
  expect(last.tool?.updates).toBe(1);
});

it("persists activity buckets across restarts, prunes old buckets, exposes coverage gaps, and caps at 100 sessions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "acp-bucket-test-"));
  paths.push(dir);
  const file = join(dir, "buckets.sqlite");
  const baseTime = 1_700_000_000_000;
  vi.useFakeTimers({ now: baseTime, shouldAdvanceTime: true });
  try {
    const store1 = new AcpStore(file);
    const h1 = harness({ store: store1 });
    const a = h1.manager.delegate(task, "alpha");
    await h1.manager.wait(a.run.id, "alpha", 2000);
    // Exact 5 events: task, session, running, output, completed.
    expect(
      h1.manager.activity("alpha").sessions[a.session.id].reduce((sum, [, c]) => sum + c, 0),
    ).toBe(5);
    h1.manager.stop(a.session.id, "alpha");

    const snap1 = h1.manager.activity("alpha");
    const total1 = snap1.sessions[a.session.id].reduce((sum, [, c]) => sum + c, 0);
    expect(total1).toBe(6); // + stopped
    expect(snap1.coverage.length).toBeGreaterThanOrEqual(1);
    await h1.manager.close();

    // Simulate a 20ms gap before restart
    vi.setSystemTime(Date.now() + 20);
    const store2 = new AcpStore(file);
    const h2 = harness({ store: store2 });
    const snap2 = h2.manager.activity("alpha");
    const total2 = snap2.sessions[a.session.id].reduce((sum, [, c]) => sum + c, 0);
    expect(total2).toBe(total1);
    expect(snap2.coverage.length).toBeGreaterThanOrEqual(2);
    expect(h2.manager.activity("beta").sessions[a.session.id]).toBeUndefined();

    // Advance past 900s retention and verify idle pruning via heartbeat/snapshot without new events.
    vi.setSystemTime(baseTime + 905_000);
    const aged = h2.manager.activity("alpha");
    expect(aged.sessions[a.session.id]).toEqual([]);

    // Cap at 100 sessions
    for (let i = 0; i < 105; i++) {
      store2.saveSession({
        id: `extra-${i}`,
        provider: "claude",
        cwd: tmpdir(),
        identity: "cap-id",
        title: `S${i}`,
        resumable: false,
        state: "idle",
        createdAt: 1000 + i,
        updatedAt: 1000 + i,
      });
    }
    const capped = h2.manager.activity("cap-id");
    expect(capped.truncated).toBe(true);
    expect(capped.totalSessions).toBe(105);
    expect(capped.includedSessions).toBe(100);
    expect(capped.omittedSessions).toBe(5);
  } finally {
    vi.useRealTimers();
  }
});

it("computes versioned run.result envelope across lifecycle states and legacy rows", async () => {
  const h = harness({
    prompt: async () => ({ stopReason: "max_tokens" }),
  });
  const a = h.manager.delegate(task);
  const waited = await h.manager.wait(a.run.id, "global", 2000);
  expect(waited.run.result).toMatchObject({
    schemaVersion: 1,
    outcome: "completed",
    terminal: true,
    awaitingPermission: false,
    stopReason: "max_tokens",
    response: { field: "run.response", source: "acp_agent_message_chunks", chars: 0 },
    timing: { source: "recorded" },
    files: null,
    tests: null,
    artifacts: null,
    questions: null,
    unobserved: ["files", "tests", "artifacts", "questions"],
  });
  expect(waited.run.result?.timing.startedAt).toBeTypeOf("number");
  expect(waited.run.result?.timing.endedAt).toBeTypeOf("number");

  // Legacy run without startedAt/endedAt and interrupted run with startedAt
  const dir = mkdtempSync(join(tmpdir(), "acp-envelope-test-"));
  paths.push(dir);
  const file = join(dir, "env.sqlite");
  const store = new AcpStore(file);
  store.saveSession({
    id: "s-env",
    provider: "claude",
    cwd: tmpdir(),
    identity: "global",
    title: "env",
    resumable: true,
    state: "running",
    createdAt: 100,
    updatedAt: 200,
    activeRunId: "r-int",
  });
  store.saveRun({
    id: "r-legacy",
    sessionId: "s-env",
    requestId: "req-1",
    prompt: "old",
    response: "done",
    state: "completed",
    createdAt: 100,
    updatedAt: 500,
    stopReason: "end_turn",
  }, "global");
  store.saveRun({
    id: "r-int",
    sessionId: "s-env",
    requestId: "req-2",
    prompt: "wip",
    response: "",
    state: "running",
    createdAt: 600,
    updatedAt: 700,
    startedAt: 610,
  }, "global");
  store.close();

  const h2 = harness({ store: new AcpStore(file) });
  const detail = h2.manager.detail("s-env");
  const legacy = detail.runs.find((r) => r.id === "r-legacy")!;
  const interrupted = detail.runs.find((r) => r.id === "r-int")!;
  expect(legacy.result?.timing).toMatchObject({
    createdAt: 100,
    startedAt: null,
    endedAt: 500,
    durationMs: 400,
    source: "approximate_updatedAt",
  });
  expect(interrupted.result?.outcome).toBe("interrupted");
  expect(interrupted.result?.timing.source).toBe("approximate_updatedAt");
});

it("computes run.result envelope for running, awaiting_permission, cancelled, and failed states", async () => {
  const hPerm = harness({
    prompt: async (cb) => {
      await cb.permission({
        sessionId: "native-123",
        toolCall: { title: "Edit file", kind: "edit" },
        options: [{ optionId: "yes", kind: "allow_once", name: "Allow" }],
      });
      return new Promise(() => {});
    },
  });
  const p = hPerm.manager.delegate(task);
  const permWait = await hPerm.manager.wait(p.run.id, "global", 2000);
  expect(permWait.run.result).toMatchObject({
    outcome: "running",
    terminal: false,
    awaitingPermission: true,
    timing: { endedAt: null, durationMs: null },
  });
  hPerm.manager.resolvePermission(p.session.id, permWait.session.permission!.id, true, "global");
  const runningWait = await hPerm.manager.wait(p.run.id, "global", 50);
  expect(runningWait.run.result).toMatchObject({
    outcome: "running",
    terminal: false,
    awaitingPermission: false,
    timing: { endedAt: null, durationMs: null, source: "recorded" },
  });
  hPerm.manager.stop(p.session.id, "global");
  const cancelledWait = await hPerm.manager.wait(p.run.id, "global", 2000);
  expect(cancelledWait.run.result).toMatchObject({
    outcome: "cancelled",
    terminal: true,
    awaitingPermission: false,
    timing: { source: "recorded" },
  });
  expect(cancelledWait.run.result?.timing.endedAt).toBeTypeOf("number");

  const hFail = harness({
    prompt: async () => {
      throw new Error("boom");
    },
  });
  const f = hFail.manager.delegate(task);
  const failedWait = await hFail.manager.wait(f.run.id, "global", 2000);
  expect(failedWait.run.result).toMatchObject({
    outcome: "failed",
    terminal: true,
    awaitingPermission: false,
    error: "boom",
    timing: { source: "recorded" },
  });
  expect(failedWait.run.result?.timing.endedAt).toBeTypeOf("number");
});
it("revokes peer grants on provider crash before allowing a resumed session", async () => {
 const h=harness();
 const a=h.manager.delegate({...task,requestId:"peer-a"},"master"); await h.manager.wait(a.run.id,"master",1000);
 const b=h.manager.delegate({...task,requestId:"peer-b"},"master"); await h.manager.wait(b.run.id,"master",1000);
 for(const id of [a.session.id,b.session.id])h.manager.peers.ready(h.manager.peers.issueToken(id));
 const team=h.manager.peers.create("master",[a.session.id,b.session.id],60);
 h.callbacks.exited(new Error("synthetic crash"));
 expect(h.manager.peers.inspect(team.id,"master").active).toBe(false);
 const resumed=h.manager.delegate({sessionId:b.session.id,task:"follow-up",requestId:"peer-resume"},"master"); await h.manager.wait(resumed.run.id,"master",1000);
 expect(h.manager.peers.inspect(team.id,"master").active).toBe(false);
});

it("keeps peer tooling opt-in and prevents changing it during retries or follow-ups", async () => {
 const h=harness();const initial=h.manager.delegate({...task,peerMessaging:true,requestId:"peer-opt-in"},"master");
 await h.manager.wait(initial.run.id,"master",1000);
 expect(initial.session.peerMessaging).toBe(true);
 expect(()=>h.manager.delegate({...task,requestId:"peer-opt-in"},"master")).toThrow(/different task/);
 expect(()=>h.manager.delegate({sessionId:initial.session.id,peerMessaging:false,task:"follow up",requestId:"peer-change"},"master")).toThrow(/new session/);
 const plain=h.manager.delegate({...task,requestId:"plain-session"},"master");
 expect(plain.session.peerMessaging).toBe(false);
});

it.each(["initialize", "session/new"])("closes model discovery cancelled during %s", async (stage) => {
  const controller = new AbortController();
  let rejectPending: (error: Error) => void = () => {};
  const closed = vi.fn(() => rejectPending(new Error("closed")));
  const call = vi.fn(async (method: string) => {
    if (method === stage) return new Promise((_, reject) => { rejectPending = reject; });
    return { protocolVersion: 1 };
  });
  const manager = new AcpManager(new AcpStore(":memory:"), () => {}, () => ({ call, close: closed, notify: () => {} }));
  managers.push(manager);
  const result = manager.models("devin", tmpdir(), controller.signal);
  const rejected = expect(result).rejects.toThrow("closed");
  await vi.waitFor(() => expect(call).toHaveBeenCalledWith(stage, expect.anything()));
  controller.abort();
  expect(closed).toHaveBeenCalled();
  await rejected;
});

it("closes pending model discovery on shutdown and rejects checks after closing", async () => {
  let rejectPending: (error: Error) => void = () => {};
  const closed = vi.fn(() => rejectPending(new Error("closed")));
  const factory = vi.fn(() => ({ call: () => new Promise((_, reject) => { rejectPending = reject; }), close: closed, notify: () => {} }));
  const manager = new AcpManager(new AcpStore(":memory:"), () => {}, factory);
  managers.push(manager);
  const controller = new AbortController();
  controller.abort();
  await expect(manager.models("devin", tmpdir(), controller.signal)).rejects.toThrow();
  expect(factory).not.toHaveBeenCalled();
  const result = expect(manager.models("devin", tmpdir())).rejects.toThrow("closed");
  await manager.close();
  await result;
  expect(closed).toHaveBeenCalled();
  await expect(manager.models("devin", tmpdir())).rejects.toThrow("closing");
});

it("keeps message boundaries around tool activity without duplicating response text", async () => {
  const h = harness({ prompt: async cb => {
    const send = (update: unknown) => cb.update({ sessionId: "native-123", update });
    send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "I will " } });
    send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "check." } });
    send({ sessionUpdate: "tool_call", toolCallId: "read", kind: "read", title: "File a.ts", status: "completed" });
    send({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Looks good." } });
    return { stopReason: "end_turn" };
  } });
  const { session, run } = h.manager.delegate(task);
  await h.manager.wait(run.id, "global", 2000);
  const saved = h.manager.detail(session.id).runs.find(r => r.id === run.id)!;
  expect(saved.response).toBe("I will check.Looks good.");
  expect(saved.responseSegments).toHaveLength(2);
  expect(saved.responseSegments?.map(s => saved.response.slice(s.start, s.end))).toEqual(["I will check.", "Looks good."]);
});
