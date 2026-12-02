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
    prompt?: (cb: AcpCallbacks, params: any) => Promise<any>;
    store?: AcpStore;
  } = {},
) {
  const calls: string[] = [];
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
        if (method === "session/new") return { sessionId: "native-123" };
        if (method === "session/load") {
          cb.update({
            sessionId: "native-123",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "OLD REPLAY" },
            },
          });
          return {};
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
