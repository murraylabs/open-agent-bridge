import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcpClient } from "./acp-client.js";
import { VoiceHistory } from "./voice-history.js";
import { VoiceCatalog } from "./voice-catalog.js";
import { VoiceCallTasks } from "./voice-tasks.js";

// A mock loopback registry so the real HTTP client, headers and bodies are exercised.
const SESSION = "22222222-2222-4222-8222-222222222222";
const MISSING = "55555555-5555-4555-8555-555555555555";
const RUN = "33333333-3333-4333-8333-333333333333";
const PERMISSION = "44444444-4444-4444-8444-444444444444";
let server: Server;
let url: string;
let calls: { path: string; body: any; identity?: string; header?: string }[];
let permission: boolean, finished: boolean, stopped: boolean;
let delegateReply: { status: number; body: string } | "drop" | undefined;
let stopReason: string, response: string, slowClaude: boolean;
let permissionDetails: string;
let sessionList: unknown[], runs: unknown[], root: string;

const session = () => ({
  id: SESSION,
  provider: "antigravity",
  title: "Voice: ping",
  identity: "cloud-voice:device",
  cwd: "/tmp/work",
  createdAt: 1,
  updatedAt: Date.now(),
  state: permission ? "awaiting_permission" : "running",
  resumable: true,
  ...(finished || stopped ? {} : { activeRunId: RUN }),
  ...(permission
    ? {
        permission: {
          id: PERMISSION,
          title: "Run command",
          details: permissionDetails,
          options: [],
        },
      }
    : {}),
});
const run = () => ({
  id: RUN,
  sessionId: SESSION,
  state: stopped ? "cancelled" : finished ? "completed" : "running",
  response: finished ? response : "",
  ...(finished ? { stopReason } : {}),
});

beforeEach(async () => {
  calls = [];
  permission = finished = stopped = slowClaude = false;
  delegateReply = undefined;
  stopReason = "end_turn";
  response = "PONG from Hydrogen";
  permissionDetails = "ls";
  sessionList = [];
  runs = [];
  root = mkdtempSync(join(tmpdir(), "oab-voice-tasks-"));
  server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    const path = req.url!;
    calls.push({
      path,
      body,
      identity: req.headers["x-oab-identity"] as string,
      header: req.headers["x-oab-acp"] as string,
    });
    if (path === "/acp/delegate" && delegateReply) {
      if (delegateReply === "drop") return void req.socket.destroy();
      res.statusCode = delegateReply.status;
      return void res.end(delegateReply.body);
    }
    // An unrelated provider that never answers.
    if (slowClaude && body?.provider === "claude") return;
    if (path === `/acp/sessions/${MISSING}`) {
      res.statusCode = 404;
      return void res.end('{"error":"ACP session not found"}');
    }
    let data: unknown = {};
    if (path === "/acp/models")
      data = {
        provider: "antigravity",
        availableModels: [
          { modelId: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
        ],
      };
    else if (path === "/acp/sessions") data = sessionList;
    else if (path === `/acp/sessions/${SESSION}`)
      data = { session: session(), runs, activity: [] };
    else if (path === "/acp/delegate" || path === "/acp/wait")
      data = { session: session(), run: run() };
    else if (path.endsWith("/permission")) permission = false;
    else if (path.endsWith("/stop")) stopped = true;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(data));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as any).port}`;
});
afterEach(() => {
  server.closeAllConnections();
  server.close();
  rmSync(root, { recursive: true, force: true });
});

function setup(
  providers: ("antigravity" | "claude")[] = ["antigravity"],
  conversation = new VoiceHistory("device", undefined, root).create(),
) {
  const abort = new AbortController();
  const messages: any[] = [];
  const spoken: [string | undefined, string][] = [];
  const client = createAcpClient(url, "cloud-voice:device");
  const tasks = new VoiceCallTasks({
    client,
    catalog: new VoiceCatalog(client, providers, "/tmp"),
    config: { workspace: "/tmp/work" },
    connectionId: "11111111-1111-4111-8111-111111111111",
    conversation,
    signal: abort.signal,
    emit: (m) => messages.push(m),
    say: (id, text) => spoken.push([id, text]),
    pollMs: 5,
  });
  return { tasks, abort, messages, spoken, conversation };
}
const until = async (check: () => unknown) => {
  for (let i = 0; i < 400 && !check(); i++)
    await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBeTruthy();
};
const posted = (suffix: string) => calls.filter((c) => c.path.endsWith(suffix));

describe("voice task lifecycle", () => {
  it("delegates once with owned identity and returns the actual reply", async () => {
    const { tasks, messages, spoken } = setup();
    finished = true;
    await tasks.delegation("item_1", "ping Gemini Hydrogen");
    await tasks.delegation("item_1", "ping Gemini Hydrogen");
    await until(() => messages.some((m) => m.state === "completed"));
    expect(posted("/delegate")).toHaveLength(1);
    expect(posted("/delegate")[0]!.body).toMatchObject({
      provider: "antigravity",
      modelId: "gemini-4-hydrogen",
      cwd: "/tmp/work",
      requestId: "voice:11111111-1111-4111-8111-111111111111:item_1",
    });
    expect(
      calls.every(
        (c) => c.identity === "cloud-voice:device" && c.header === "1",
      ),
    ).toBe(true);
    expect(spoken).toContainEqual([
      "item_1",
      expect.stringContaining("PONG from Hydrogen"),
    ]);
  });
  it("waits for an explicit click before approving", async () => {
    const { tasks, messages } = setup();
    permission = true;
    await tasks.delegation("item_1", "ping Gemini Hydrogen");
    await until(() => messages.some((m) => m.type === "task.permission"));
    await new Promise((r) => setTimeout(r, 50));
    expect(posted("/permission")).toHaveLength(0);
    expect(messages.filter((m) => m.type === "task.permission")).toHaveLength(
      1,
    );
    await tasks.permission(RUN, PERMISSION, true);
    expect(posted("/permission")).toHaveLength(0);
    await tasks.permission(SESSION, PERMISSION, true);
    expect(posted("/permission")[0]!.body).toEqual({
      permissionId: PERMISSION,
      allow: true,
    });
    finished = true;
    await until(() => messages.some((m) => m.state === "completed"));
    expect(
      messages.filter((m) => m.type === "task.permission.resolved"),
    ).toMatchObject([{ decision: "allowed" }]);
  });
  it("cancels only tracked sessions and reports it honestly", async () => {
    const { tasks, messages } = setup();
    await tasks.delegation("item_1", "ping Gemini Hydrogen");
    await tasks.cancel(PERMISSION);
    expect(posted("/stop")).toHaveLength(0);
    await tasks.cancel(SESSION);
    await until(() => messages.some((m) => m.state === "cancelled"));
    expect(posted("/delegate")).toHaveLength(1);
  });
  it("detaches on call end without stopping, retrying or answering", async () => {
    const { tasks, abort, spoken, messages } = setup();
    await tasks.delegation("item_1", "ping Gemini Hydrogen");
    await until(() => messages.some((m) => m.type === "task.state"));
    abort.abort();
    const count = messages.length;
    finished = true;
    await tasks.cancel(SESSION);
    await tasks.permission(SESSION, PERMISSION, true);
    await tasks.delegation("item_2", "ping Gemini Hydrogen");
    await new Promise((r) => setTimeout(r, 40));
    expect(posted("/stop")).toHaveLength(0);
    expect(posted("/permission")).toHaveLength(0);
    expect(posted("/delegate")).toHaveLength(1);
    expect(messages).toHaveLength(count);
    expect(spoken).toHaveLength(0);
  });
  it("reports an unknown outcome unless the gateway clearly refused", async () => {
    for (const reply of [
      { status: 202, body: "{truncated" },
      { status: 202, body: "{}" },
      { status: 500, body: '{"error":"boom"}' },
      "drop" as const,
      { status: 409, body: '{"error":"busy"}' },
    ]) {
      delegateReply = reply;
      const { tasks, messages } = setup();
      await tasks.delegation("item_1", "ping Gemini Hydrogen");
      expect(messages.at(-1).message).toContain(
        reply !== "drop" && reply.status === 409
          ? "did not start the task: busy"
          : "Could not confirm",
      );
    }
  });
  it("reports truncated and refused runs honestly", async () => {
    finished = true;
    for (const [reason, state] of [
      ["max_tokens", "incomplete"],
      ["refusal", "refused"],
    ] as const) {
      stopReason = reason;
      const { tasks, messages, spoken } = setup();
      await tasks.delegation("item_1", "ping Gemini Hydrogen");
      await until(() => spoken.length);
      expect(messages.find((m) => m.type === "task.state")).toMatchObject({
        state,
        stopReason: reason,
      });
      expect(spoken[0]![1]).toContain("did not finish normally");
    }
  });
  it("does not wait for unrelated providers", async () => {
    slowClaude = true;
    finished = true;
    for (const text of [
      "ping Gemini Hydrogen",
      '{"task":"ping","provider":"antigravity","modelId":"gemini-4-hydrogen"}',
    ]) {
      const { tasks, abort } = setup(["claude", "antigravity"]);
      await tasks.delegation("item_1", text);
      abort.abort();
    }
    const { tasks, abort } = setup(["antigravity", "claude"]);
    tasks.setTarget({ provider: "antigravity" });
    await tasks.delegation("item_1", "add a unit test");
    abort.abort();
    expect(posted("/delegate")).toHaveLength(3);
    expect(posted("/delegate")[1]!.body.title).toBe("Voice: ping");
  });
  it("stops waiting for discovery when the call ends", async () => {
    slowClaude = true;
    const { tasks, abort } = setup(["claude"]);
    const pending = tasks.delegation("item_1", "ping Claude");
    await until(() => posted("/models").length);
    abort.abort();
    await pending;
    expect(posted("/delegate")).toHaveLength(0);
  });
  it("bounds escaped multibyte task frames and marks cuts", async () => {
    const heavy = '漢"\\\n\u{1F600}'.repeat(3000);
    permission = true;
    permissionDetails = heavy;
    const first = setup();
    await first.tasks.delegation("item_1", "ping Gemini Hydrogen");
    await until(() => first.messages.some((m) => m.type === "task.permission"));
    first.abort.abort();
    permission = false;
    finished = true;
    response = heavy;
    const second = setup();
    await second.tasks.delegation("item_1", "ping Gemini Hydrogen");
    await until(() => second.messages.some((m) => m.state === "completed"));
    for (const m of [...first.messages, ...second.messages])
      expect(Buffer.byteLength(JSON.stringify(m))).toBeLessThanOrEqual(15_000);
    expect(
      first.messages.find((m) => m.type === "task.permission").details,
    ).toMatch(/\[Truncated\]$/);
  });
  it("never shows or attaches another conversation's sessions", async () => {
    sessionList = [session()];
    const { tasks, messages } = setup();
    await tasks.publishCatalog();
    await tasks.attach();
    expect(messages).toMatchObject([{ type: "catalog", sessions: [] }]);
    expect(posted("/wait")).toHaveLength(0);
    tasks.setTarget({ sessionId: SESSION });
    await tasks.delegation("item_1", "add a test");
    expect(posted("/delegate")).toHaveLength(0);
  });
  it("links before the call ends and records the outcome once on resume", async () => {
    const first = setup();
    await first.tasks.delegation("item_1", "ping Gemini Hydrogen");
    first.abort.abort();
    expect(first.conversation.data).toMatchObject({
      linkedSessionIds: [SESSION],
      lastSessionId: SESSION,
      tasks: [{ runId: RUN }],
    });
    finished = true;
    const second = setup(["antigravity"], first.conversation);
    await second.tasks.attach();
    await until(() => second.spoken.length);
    await second.tasks.attach();
    expect(posted("/delegate")).toHaveLength(1);
    expect(first.conversation.data.tasks).toHaveLength(0);
    expect(
      first.conversation.data.messages.filter((m) => m.role === "task"),
    ).toMatchObject([{ state: "completed", text: "PONG from Hydrogen" }]);
  });
  it("recovers an unconfirmed submission by lookup, never by resubmitting", async () => {
    delegateReply = "drop";
    const first = setup();
    await first.tasks.delegation("item_1", "ping Gemini Hydrogen");
    const [pending] = first.conversation.data.tasks;
    expect(pending).toMatchObject({ requestId: expect.any(String) });
    expect(pending).not.toHaveProperty("runId");
    sessionList = [{ ...session(), createdAt: Date.now() }];
    runs = [{ ...run(), requestId: pending!.requestId }];
    finished = true;
    const second = setup(["antigravity"], first.conversation);
    await second.tasks.attach();
    await until(() => second.spoken.length);
    expect(posted("/delegate")).toHaveLength(1);
    expect(first.conversation.data.linkedSessionIds).toEqual([SESSION]);

    const lost = setup();
    lost.conversation.beginTask("voice:lost");
    lost.conversation.data.tasks[0]!.at -= 120_000;
    sessionList = [];
    await lost.tasks.attach();
    expect(lost.conversation.data.tasks).toHaveLength(0);
    expect(lost.messages.at(-1).message).toContain("not submitted again");
    expect(posted("/delegate")).toHaveLength(1);
  });
  it("keeps accepting requests when history cannot be written", async () => {
    delegateReply = { status: 409, body: '{"error":"busy"}' };
    const { tasks, messages, conversation } = setup();
    conversation.dropTask = (requestId: string) => {
      // Like the real one: memory is updated, then the write fails.
      conversation.data.tasks = conversation.data.tasks.filter(
        (t) => t.requestId !== requestId,
      );
      throw new Error("disk full");
    };
    await tasks.delegation("item_1", "ping Gemini Hydrogen");
    await tasks.delegation("item_2", "ping Gemini Hydrogen");
    expect(posted("/delegate")).toHaveLength(2);
    expect(messages.at(-1).message).toContain("did not start the task: busy");
  });
  it("answers gateway questions read-only, without a model, task or link", async () => {
    sessionList = [
      { ...session(), identity: "someone-else", title: "Not ours" },
    ];
    const { tasks, spoken, messages, conversation } = setup();
    await tasks.delegation("q1", "list gateway sessions");
    await tasks.delegation("q2", '{"query":"overview"}');
    await tasks.delegation(
      "q3",
      `{"query":"session","sessionId":"${SESSION}"}`,
    );
    await tasks.delegation(
      "q3",
      `{"query":"session","sessionId":"${SESSION}"}`,
    );
    expect(spoken.map(([id]) => id)).toEqual(["q1", "q2", "q3"]);
    expect(spoken[0]![1]).toContain("Not ours");
    expect(spoken[1]![1]).toContain("1 total");
    expect(spoken[2]![1]).toContain("read-only snapshot");
    // Reads omit the identity header; nothing else does.
    const reads = calls.filter((c) => c.identity === undefined);
    expect(reads.map((c) => c.path)).toEqual([
      "/acp/sessions",
      "/acp/sessions",
      `/acp/sessions/${SESSION}`,
    ]);
    expect(spoken[2]![1]).toContain("not part of this conversation");
    expect(posted("/delegate")).toHaveLength(0);
    expect(posted("/models")).toHaveLength(0);
    expect(messages).toHaveLength(0);
    expect(conversation.data).toMatchObject({
      linkedSessionIds: [],
      tasks: [],
      messages: [],
    });
    // The queried session gives no authority to follow up, cancel or approve.
    await tasks.delegation(
      "t1",
      JSON.stringify({ task: "do more", sessionId: SESSION }),
    );
    await tasks.cancel(SESSION);
    await tasks.permission(SESSION, PERMISSION, true);
    expect(posted("/delegate")).toHaveLength(0);
    expect(posted("/stop")).toHaveLength(0);
    expect(posted("/permission")).toHaveLength(0);
  });
  it("reports unknown sessions, bad requests and outages plainly", async () => {
    const { tasks, spoken } = setup();
    await tasks.delegation(
      "q1",
      `{"query":"session","sessionId":"${MISSING}"}`,
    );
    await tasks.delegation("q2", '{"query":"session","sessionId":"../x"}');
    await tasks.delegation("q3", '{"query":"sessions","cursor":-5}');
    expect(spoken[0]![1]).toContain("No session with that ID");
    expect(spoken[1]![1]).toContain("not valid");
    expect(spoken[2]![1]).toContain("not valid");
    expect(calls.map((c) => c.path)).toEqual([`/acp/sessions/${MISSING}`]);
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    await tasks.delegation("q4", '{"query":"overview"}');
    expect(spoken[3]![1]).toContain("Nothing was changed");
  });
  it("still sends agent requests to a model, even when they mention sessions", async () => {
    finished = true;
    const { tasks, messages } = setup();
    await tasks.delegation(
      "t1",
      "ask Gemini Hydrogen to list the sessions in the code",
    );
    await until(() => messages.some((m) => m.state === "completed"));
    expect(posted("/delegate")).toHaveLength(1);
  });
  it("labels a session of this conversation as its own", async () => {
    const { tasks, spoken, conversation } = setup();
    conversation.confirmTask("voice:x", SESSION, RUN);
    await tasks.delegation(
      "q1",
      `{"query":"session","sessionId":"${SESSION}"}`,
    );
    expect(spoken[0]![1]).toContain("session in this conversation");
  });
  it("does not treat change requests as read-only questions", async () => {
    const { tasks, spoken } = setup();
    await tasks.delegation("q1", `delete session ${SESSION}`);
    await tasks.delegation("q2", "fix list sessions in the file");
    // Both went through normal routing: no identity-less read, and no task started.
    expect(calls.filter((c) => c.identity === undefined)).toEqual([]);
    expect(posted("/delegate")).toHaveLength(0);
    expect(
      spoken.every(([, text]) => text.includes("No task was started")),
    ).toBe(true);
  });
});
