import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcpClient } from "./acp-client.js";
import { shortPath, VoiceHistory } from "./voice-history.js";
import { VoiceCatalog } from "./voice-catalog.js";
import { VoiceCallTasks } from "./voice-tasks.js";
import { changeLead, structuredLead } from "./voice-lead.js";
import { LeadWire } from "./voice-wire.js";
import { voiceInstructions } from "./voice-router.js";

// A stateful mock registry: delegating really creates sessions that later calls can resume.
const HYDROGEN = "gemini-4-hydrogen";
const SONNET = "claude-sonnet-5";
interface Stored {
  session: any;
  runs: any[];
}
let server: Server;
let url: string;
let root: string;
let store: Map<string, Stored>;
let delegates: any[];
let rejectNext: boolean, dropNext: boolean, busy: Set<string>;
let modelsDelay = 0;

const reply = (sessionId: string, task: string) =>
  `LISTING for ${(task ?? "").includes("Request: list") ? "folder" : "other"} in ${store.get(sessionId)!.session.cwd}`;

beforeEach(async () => {
  store = new Map();
  delegates = [];
  rejectNext = dropNext = false;
  busy = new Set();
  modelsDelay = 0;
  root = mkdtempSync(join(tmpdir(), "oab-voice-lead-"));
  server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    const path = req.url!.replace("/acp", "");
    res.setHeader("Content-Type", "application/json");
    const send = (data: unknown, status = 200) => {
      res.statusCode = status;
      res.end(JSON.stringify(data));
    };
    const view = (s: Stored) => ({
      ...s.session,
      ...(busy.has(s.session.id) ? { activeRunId: "busy-run" } : {}),
    });
    if (path === "/models") {
      if (modelsDelay) await new Promise((r) => setTimeout(r, modelsDelay));
      return send(
        body.provider === "antigravity"
          ? {
              provider: "antigravity",
              availableModels: [
                { modelId: HYDROGEN, name: "Gemini 4 Hydrogen" },
              ],
            }
          : {
              provider: "claude",
              availableModels: [
                { modelId: SONNET, name: "Claude Sonnet 5" },
                { modelId: "claude-opus-5", name: "Claude Opus 5" },
              ],
            },
      );
    }
    if (path === "/sessions") return send([...store.values()].map(view));
    if (path === "/delegate") {
      delegates.push(body);
      if (dropNext) {
        dropNext = false;
        // Accepted by the registry, but the reply never arrives.
        const s = create(body);
        s.runs[0].requestId = body.requestId;
        return void req.socket.destroy();
      }
      if (rejectNext) {
        rejectNext = false;
        return send({ error: "busy" }, 409);
      }
      if (body.sessionId) {
        const s = store.get(body.sessionId);
        if (!s) return send({ error: "ACP session not found" }, 404);
        const run = addRun(s, body);
        return send({ session: view(s), run });
      }
      const s = create(body);
      return send({ session: view(s), run: s.runs[0] });
    }
    if (path === "/wait") {
      for (const s of store.values()) {
        const run = s.runs.find((r) => r.id === body.runId);
        if (run) return send({ session: view(s), run });
      }
      return send({ error: "no run" }, 404);
    }
    const detail = /^\/sessions\/([^/]+)$/.exec(path);
    if (detail) {
      const s = store.get(detail[1]!);
      return s
        ? send({ session: view(s), runs: s.runs, activity: [] })
        : send({ error: "ACP session not found" }, 404);
    }
    send({});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as any).port}`;
});
afterEach(() => {
  server.closeAllConnections();
  server.close();
  rmSync(root, { recursive: true, force: true });
});

function create(body: any) {
  const id = randomUUID();
  const s: Stored = {
    session: {
      id,
      provider: body.provider,
      title: body.title,
      identity: "cloud-voice:device",
      cwd: body.cwd,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      state: "idle",
      resumable: true,
      selectedModelId: body.modelId,
    },
    runs: [],
  };
  store.set(id, s);
  addRun(s, body);
  return s;
}
function addRun(s: Stored, body: any) {
  const run = {
    id: randomUUID(),
    sessionId: s.session.id,
    requestId: body.requestId,
    state: "completed",
    stopReason: "end_turn",
    modelId: s.session.selectedModelId,
    response: reply(s.session.id, body.task),
  };
  s.runs.push(run);
  return run;
}

const CONNECTION = "11111111-1111-4111-8111-111111111111";
function setup(
  conversation = new VoiceHistory("device", undefined, root).create(),
  workspace = "/tmp/cli-one",
) {
  const abort = new AbortController();
  const messages: any[] = [];
  const spoken: [string | undefined, string][] = [];
  const client = createAcpClient(url, "cloud-voice:device");
  const catalog = new VoiceCatalog(client, ["antigravity", "claude"], "/tmp");
  const tasks = new VoiceCallTasks({
    client,
    catalog,
    config: { workspace },
    connectionId: CONNECTION,
    conversation,
    signal: abort.signal,
    emit: (m) => messages.push(m),
    say: (id, text) => spoken.push([id, text]),
    pollMs: 5,
  });
  return { tasks, abort, messages, spoken, conversation, catalog, client };
}
/** A new process: history is read from disk again. */
const reload = (id: string) =>
  new VoiceHistory("device", undefined, root).load(id)!;
const until = async (check: () => unknown) => {
  for (let i = 0; i < 400 && !check(); i++)
    await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBeTruthy();
};
const lastLead = (messages: any[]) =>
  messages.filter((m) => m.type === "lead.state").at(-1);
const spokenText = (s: [string | undefined, string][]) =>
  s.map(([, t]) => t).join("\n");

/** Folder request, then a model-only answer: the shared opening of most scenarios. */
async function establishLead(env = setup()) {
  await env.tasks.delegation("item_1", "list the files in my project folder");
  await env.tasks.delegation("item_2", "Use Hydrogen on Antigravity");
  await until(() => env.conversation.data.lead?.sessionId);
  await until(() => env.spoken.some(([, t]) => t.includes("LISTING")));
  return env;
}

describe("persistent lead agent", () => {
  it("keeps the folder request through a model-only answer and runs it once", async () => {
    const env = setup();
    await env.tasks.delegation("item_1", "list the files in my project folder");
    expect(delegates).toHaveLength(0);
    expect(env.conversation.data.pending?.text).toBe(
      "list the files in my project folder",
    );
    expect(lastLead(env.messages)).toMatchObject({ pending: true });
    expect(spokenText(env.spoken)).toContain("do not repeat it");

    await env.tasks.delegation("item_2", "Use Hydrogen on Antigravity");
    await until(() => env.spoken.some(([, t]) => t.includes("LISTING")));
    // Selecting ran the saved folder request. The choice itself was no task.
    expect(delegates).toHaveLength(1);
    expect(delegates[0]).toMatchObject({
      provider: "antigravity",
      modelId: HYDROGEN,
      cwd: "/tmp/cli-one",
    });
    expect(delegates[0].task).toContain(
      "Request: list the files in my project folder",
    );
    expect(delegates[0].task).not.toContain("Use Hydrogen");
    expect(env.spoken.find(([, t]) => t.includes("LISTING"))![0]).toBe(
      "item_2",
    );
    const { data } = env.conversation;
    expect(data.pending).toBeUndefined();
    expect(data.lead).toMatchObject({
      provider: "antigravity",
      modelId: HYDROGEN,
      sessionId: [...store.keys()][0],
    });
    expect(data.workspace).toBe("/tmp/cli-one");
    expect(lastLead(env.messages)).toMatchObject({
      pending: false,
      lead: { provider: "antigravity", sessionId: [...store.keys()][0] },
    });
  });

  it("reuses the same session for follow-ups across calls and restarts", async () => {
    const first = await establishLead();
    const id = first.conversation.id;
    await first.tasks.delegation("item_3", "now list it again, sorted");
    await until(() => delegates.length === 2);
    first.abort.abort();
    // A restart: new objects, history from disk, a different CLI workspace.
    const second = setup(reload(id), "/tmp/cli-two");
    await second.tasks.delegation("item_4", "and one more time");
    await until(() => delegates.length === 3);
    expect(store.size).toBe(1);
    const [, , third] = delegates;
    expect(third).toMatchObject({ sessionId: [...store.keys()][0] });
    expect(third).not.toHaveProperty("provider");
    expect(third).not.toHaveProperty("cwd");
    expect(readFileSync(join(root, "device", `${id}.json`), "utf8")).toContain(
      '"workspace":"/tmp/cli-one"',
    );
  });

  it("does not let a one-off task replace the lead or become the follow-up target", async () => {
    const env = await establishLead();
    const lead = [...store.keys()][0]!;
    await env.tasks.delegation("item_3", "ask Sonnet to review the folder");
    await until(() => store.size === 2);
    expect(delegates[1]).toMatchObject({ provider: "claude", modelId: SONNET });
    expect(env.conversation.data.lead).toMatchObject({
      provider: "antigravity",
      sessionId: lead,
    });
    // The newest session is the one-off's; ordinary work still goes to the lead.
    expect(env.conversation.data.lastSessionId).not.toBe(lead);
    await until(
      () => env.spoken.filter(([, t]) => t.includes("claude")).length,
    );
    await env.tasks.delegation("item_4", "also list the tests folder");
    await until(() => delegates.length === 3);
    expect(delegates[2]).toMatchObject({ sessionId: lead });
    // Same for the structured form the voice model sends.
    await env.tasks.delegation(
      "item_5",
      JSON.stringify({
        task: "second opinion",
        provider: "claude",
        modelId: SONNET,
      }),
    );
    await until(() => delegates.length === 4);
    expect(env.conversation.data.lead!.sessionId).toBe(lead);
  });

  it("reports a missing, busy or non-resumable lead without opening or retrying a session", async () => {
    const env = await establishLead();
    const lead = [...store.keys()][0]!;
    busy.add(lead);
    await env.tasks.delegation("item_3", "list again");
    expect(env.messages.at(-1).message).toContain("still working");
    busy.clear();
    store.get(lead)!.session.state = "stopped";
    store.get(lead)!.session.resumable = false;
    await env.tasks.delegation("item_4", "list again");
    expect(env.messages.at(-1).message).toContain("cannot be resumed");
    store.delete(lead);
    await env.tasks.delegation("item_5", "list again");
    expect(env.messages.at(-1).message).toContain(
      "not available on this gateway",
    );
    expect(delegates).toHaveLength(1);
    expect(store.size).toBe(0);
    expect(env.conversation.data.lead!.sessionId).toBe(lead);
  });

  it("does not turn a task that uses the model's name into a selection", async () => {
    const env = setup();
    await env.tasks.delegation("item_1", "Use Hydrogen to list the files here");
    await until(() => delegates.length === 1);
    expect(delegates[0].task).toContain(
      "Request: Use Hydrogen to list the files here",
    );
    expect(structuredLead("list the folder")).toBeUndefined();
    expect(structuredLead('{"lead":"select","provider":"claude"}')).toEqual({
      action: "select",
      provider: "claude",
    });
  });

  it("selects through structured JSON, and a Deck choice before any request", async () => {
    const env = setup();
    await env.tasks.delegation(
      "item_1",
      JSON.stringify({ lead: "select", provider: "claude", modelId: SONNET }),
    );
    expect(env.conversation.data.lead).toEqual({
      provider: "claude",
      modelId: SONNET,
    });
    expect(delegates).toHaveLength(0);
    expect(lastLead(env.messages).message).toContain(
      "selected as lead; its session starts with your next request",
    );
    // An unstarted lead can still be changed by a plain selection...
    await env.tasks.delegation("item_2", "use hydrogen on antigravity");
    expect(env.conversation.data.lead!.provider).toBe("antigravity");
    // ...but an unknown model changes nothing.
    await env.tasks.delegation(
      "item_3",
      JSON.stringify({ lead: "select", provider: "claude", modelId: "nope" }),
    );
    expect(env.conversation.data.lead!.provider).toBe("antigravity");
    expect(lastLead(env.messages).message).toContain("not offered by claude");
  });

  it("asks which model when the answer is ambiguous", async () => {
    const env = setup();
    await env.tasks.delegation("item_1", "list the folder");
    await env.tasks.delegation("item_2", "use sonnet or hydrogen");
    expect(env.conversation.data.lead).toBeUndefined();
    expect(env.conversation.data.pending).toBeDefined();
  });

  it("does not adopt an unrelated linked session of an older history", async () => {
    const history = new VoiceHistory("device", undefined, root);
    const old = history.create();
    const other = create({ provider: "claude", title: "old", cwd: "/tmp/x" });
    old.data.linkedSessionIds = [other.session.id];
    old.data.lastSessionId = other.session.id;
    old.save();
    const raw = JSON.parse(
      readFileSync(join(root, "device", `${old.id}.json`), "utf8"),
    );
    expect(raw.lead).toBeUndefined();
    const env = setup(reload(old.id));
    await env.tasks.attach();
    expect(env.conversation.data.lead).toBeUndefined();
    expect(env.messages.some((m) => m.type === "lead.state")).toBe(false);
    expect(env.conversation.page().pending).toBe(false);
  });

  it("restores the lead session after an unconfirmed submission without replaying it", async () => {
    dropNext = true;
    const first = setup();
    await first.tasks.delegation("item_1", "use hydrogen on antigravity");
    await first.tasks.delegation("item_2", "list the folder");
    expect(delegates).toHaveLength(1);
    const { data } = first.conversation;
    expect(data.lead).toEqual({ provider: "antigravity", modelId: HYDROGEN });
    expect(data.tasks).toMatchObject([{ lead: true }]);
    expect(data.tasks[0]).not.toHaveProperty("runId");
    // Until it is known, a new request must not open a second lead session.
    await first.tasks.delegation("item_3", "list the folder again");
    expect(delegates).toHaveLength(1);
    expect(first.messages.at(-1).message).toContain("unconfirmed");
    first.abort.abort();

    const second = setup(reload(first.conversation.id));
    await second.tasks.attach();
    await until(() => second.conversation.data.lead?.sessionId);
    expect(second.conversation.data.lead!.sessionId).toBe([...store.keys()][0]);
    expect(
      second.conversation.data.tasks.filter((t) => t.lead && !t.runId),
    ).toHaveLength(0);
    expect(delegates).toHaveLength(1);
    expect(store.size).toBe(1);
  });

  it("puts a request back when the gateway clearly refused it", async () => {
    const env = setup();
    await env.tasks.delegation("item_1", "list the folder");
    rejectNext = true;
    await env.tasks.delegation("item_2", "use hydrogen on antigravity");
    expect(
      env.messages.some((m) =>
        String(m.message).includes("did not start the task"),
      ),
    ).toBe(true);
    expect(env.conversation.data.pending?.text).toBe("list the folder");
    expect(env.conversation.data.tasks).toHaveLength(0);
    expect(env.conversation.data.lead).toMatchObject({
      provider: "antigravity",
    });
  });
});

describe("explicit transfer", () => {
  it("prepares a lead without a session and opens it with a bounded handover in the original workspace", async () => {
    const env = await establishLead();
    const old = [...store.keys()][0]!;
    // The transcript recorder normally writes these.
    env.conversation.add({
      role: "user",
      text: "list the files in my project folder",
    });
    env.conversation.add({
      role: "assistant",
      text: "Asking the lead agent now.",
    });
    await env.tasks.delegation(
      "item_3",
      JSON.stringify({ lead: "transfer", provider: "claude", modelId: SONNET }),
    );
    const { data } = env.conversation;
    expect(data.lead).toMatchObject({ provider: "claude", modelId: SONNET });
    expect(data.lead).not.toHaveProperty("sessionId");
    expect(data.lead!.previous).toMatchObject({
      provider: "antigravity",
      sessionId: old,
    });
    expect(data.lead!.handover!.length).toBeLessThanOrEqual(4000);
    expect(data.lead!.handover).toContain(old);
    expect(lastLead(env.messages)).toMatchObject({
      lead: { provider: "claude" },
      message: expect.stringContaining("starts with your next request"),
    });
    expect(lastLead(env.messages).lead).not.toHaveProperty("sessionId");
    expect(lastLead(env.messages).lead).not.toHaveProperty("handover");
    // Nothing started, stopped or cancelled.
    expect(delegates).toHaveLength(1);
    expect(store.get(old)!.session.state).toBe("idle");

    // A restart with another CLI workspace: the new session still uses the original one.
    env.abort.abort();
    const next = setup(reload(env.conversation.id), "/tmp/cli-two");
    await next.tasks.delegation("item_4", "list the files again");
    await until(() => delegates.length === 2);
    expect(delegates[1]).toMatchObject({
      provider: "claude",
      modelId: SONNET,
      cwd: "/tmp/cli-one",
    });
    expect(delegates[1].task).toContain("handed over");
    expect(delegates[1].task).toContain("list the files in my project folder");
    await until(() => next.conversation.data.lead?.sessionId);
    expect(next.conversation.data.lead).not.toHaveProperty("handover");
    expect(next.conversation.data.linkedSessionIds).toContain(old);
    // Later work resumes the new session, not the old one.
    await next.tasks.delegation("item_5", "once more");
    await until(() => delegates.length === 3);
    expect(delegates[2].sessionId).toBe(next.conversation.data.lead!.sessionId);
    expect(delegates[2].sessionId).not.toBe(old);
  });

  it("refuses while the lead is running, awaiting permission or unconfirmed, and keeps it", async () => {
    const env = await establishLead();
    const lead = [...store.keys()][0]!;
    const request = {
      action: "transfer" as const,
      provider: "claude" as const,
      modelId: SONNET,
    };
    const deps = () => ({
      conversation: env.conversation,
      catalog: env.catalog,
      client: env.client,
      signal: env.abort.signal,
      workspace: "/tmp/cli-one",
    });
    busy.add(lead);
    expect((await changeLead(deps(), request)).message).toContain(
      "running or waiting for approval",
    );
    busy.clear();
    env.conversation.beginTask("voice:open", lead, { lead: true });
    expect((await changeLead(deps(), request)).ok).toBe(false);
    env.conversation.dropTask("voice:open");
    expect(env.conversation.data.lead).toMatchObject({
      provider: "antigravity",
      sessionId: lead,
    });
    expect(env.conversation.data.lead).not.toHaveProperty("handover");
    expect((await changeLead(deps(), request)).ok).toBe(true);
  });

  it("keeps the old lead when validation or the save fails", async () => {
    const env = await establishLead();
    const before = structuredClone(env.conversation.data.lead);
    const deps = {
      conversation: env.conversation,
      catalog: env.catalog,
      client: env.client,
      signal: env.abort.signal,
      workspace: "/tmp/cli-one",
    };
    const bad = await changeLead(deps, {
      action: "transfer",
      provider: "claude",
      modelId: "not-a-model",
    });
    expect(bad.ok).toBe(false);
    expect(env.conversation.data.lead).toEqual(before);
    const disabled = await changeLead(deps, {
      action: "transfer",
      provider: "pi",
      modelId: "x",
    });
    expect(disabled.ok).toBe(false);
    env.conversation.save = () => {
      throw new Error("disk full");
    };
    const failed = await changeLead(deps, {
      action: "transfer",
      provider: "claude",
      modelId: SONNET,
    });
    expect(failed).toMatchObject({ ok: false });
    expect(failed.message).toContain("previous lead was kept");
    expect(env.conversation.data.lead).toEqual(before);
  });

  it("does not let a plain selection silently replace an established lead", async () => {
    const env = await establishLead();
    await env.tasks.delegation("item_3", "use sonnet on claude");
    expect(env.conversation.data.lead!.provider).toBe("antigravity");
    expect(lastLead(env.messages).message).toContain("explicit transfer");
    await env.tasks.delegation("item_4", "transfer to sonnet on claude");
    expect(env.conversation.data.lead!.provider).toBe("claude");
  });
});

describe("offline selection", () => {
  it("defers the saved request until an explicit resume, once", async () => {
    const first = setup();
    await first.tasks.delegation(
      "item_1",
      "list the files in my project folder",
    );
    first.abort.abort();
    // No call: the Deck picks a lead for the saved conversation.
    const offline = reload(first.conversation.id);
    const env = setup(offline);
    const result = await changeLead(
      {
        conversation: offline,
        catalog: env.catalog,
        client: env.client,
        signal: env.abort.signal,
        workspace: "/tmp/cli-one",
        deferPending: true,
      },
      { action: "select", provider: "antigravity", modelId: HYDROGEN },
    );
    expect(result).toMatchObject({ ok: true, dispatch: false });
    expect(result.message).toContain("waits until you resume");
    expect(delegates).toHaveLength(0);
    expect(reload(first.conversation.id).data.pending).toBeDefined();

    // Resume: it runs once, and a second attach does not repeat it.
    const resumed = setup(reload(first.conversation.id), "/tmp/cli-two");
    await resumed.tasks.attach();
    await until(() => resumed.conversation.data.lead?.sessionId);
    await resumed.tasks.attach();
    expect(delegates).toHaveLength(1);
    expect(delegates[0].cwd).toBe("/tmp/cli-one");
    expect(resumed.conversation.data.pending).toBeUndefined();
    const again = setup(reload(first.conversation.id));
    await again.tasks.attach();
    expect(delegates).toHaveLength(1);
  });
});

describe("history and voice instructions", () => {
  it("shows lead, pinned workspace and pending in history pages, never the handover", async () => {
    const env = await establishLead();
    await env.tasks.delegation(
      "item_3",
      JSON.stringify({ lead: "transfer", provider: "claude", modelId: SONNET }),
    );
    const page = env.conversation.page() as any;
    expect(page).toMatchObject({
      lead: { provider: "claude", modelId: SONNET },
      workspace: "/tmp/cli-one",
      pending: false,
    });
    expect(JSON.stringify(page.lead)).not.toContain("handover");
    expect(readdirSync(join(root, "device"))).toHaveLength(1);
  });

  it("tells the voice model that it is only the interface", () => {
    const text = voiceInstructions(
      [],
      ["claude"],
      [],
      undefined,
      "x on claude",
    );
    expect(text).toContain("persisted lead agent owns the disk");
    expect(text).toContain('"lead":"select"');
    expect(text).toContain("never repeat it");
    expect(text).toContain("Lead of this conversation: x on claude");
  });

  it("reports model negotiation per provider without waiting for it", async () => {
    const env = setup();
    expect(env.catalog.status().map((s) => s.state)).toEqual([
      "checking",
      "checking",
    ]);
    await env.catalog.ensureAll();
    expect(env.catalog.status()).toEqual([
      { provider: "antigravity", state: "available" },
      { provider: "claude", state: "available" },
    ]);
  });
});

function wireSetup(active: () => any = () => undefined) {
  const env = setup();
  const sent: any[] = [];
  const history = new VoiceHistory("device", undefined, root);
  const wire = new LeadWire({
    history,
    catalog: env.catalog,
    client: env.client,
    workspace: "/tmp/cli-one",
    signal: env.abort.signal,
    active,
    closing: () => undefined,
    send: (m) => sent.push(m),
    clean: (t, max) => t.slice(0, max),
    discoveryMs: 1000,
  });
  return { ...env, wire, sent, history };
}
const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const control = (
  conversationId: string,
  type: any,
  provider: any,
  modelId: string,
  connectionId = A,
) => ({
  type,
  connectionId,
  conversationId,
  provider,
  modelId,
});

describe("gateway wire lifecycle", () => {
  it("saves a validated Deck choice as the lead before the call, and never replaces one", async () => {
    const env = wireSetup();
    const chat = env.history.create();
    expect(
      await env.wire.offerTarget(
        chat,
        { provider: "claude", modelId: SONNET },
        env.abort.signal,
      ),
    ).toBeUndefined();
    // Written to disk, so it survives conversation.started and a restart.
    expect(reload(chat.id).data.lead).toEqual({
      provider: "claude",
      modelId: SONNET,
    });
    expect(reload(chat.id).data.workspace).toBe("/tmp/cli-one");
    // A different offer neither replaces it nor is reported as an error.
    expect(
      await env.wire.offerTarget(
        chat,
        { provider: "antigravity", modelId: HYDROGEN },
        env.abort.signal,
      ),
    ).toBeUndefined();
    expect(reload(chat.id).data.lead!.provider).toBe("claude");
    // An unknown model is not saved.
    const other = env.history.create();
    const why = await env.wire.offerTarget(
      other,
      { provider: "claude", modelId: "nope" },
      env.abort.signal,
    );
    expect(why).toContain("not offered by claude");
    expect(other.data.lead).toBeUndefined();
  });

  it("answers catalog.get for the requesting connection, even beside a live call", async () => {
    const published: string[] = [];
    const env = wireSetup(() => ({
      id: A,
      conversationId: "x",
      tasks: {
        publishCatalog: async () => void published.push("live"),
        selectLead: async () => {},
      },
    }));
    await env.wire.sendCatalog(B);
    expect(env.sent).toMatchObject([
      { type: "catalog", connectionId: B, available: true, sessions: [] },
    ]);
    expect(env.sent[0].discovery).toHaveLength(2);
    expect(published).toEqual([]);
    await env.wire.sendCatalog(A);
    expect(published).toEqual(["live"]);
    expect(env.sent).toHaveLength(1);
  });

  it("rejects a lead change from another connection or chat without touching either", async () => {
    const chat = new VoiceHistory("device", undefined, root).create();
    chat.setLead({ provider: "antigravity", modelId: HYDROGEN });
    const selected: unknown[] = [];
    const env = wireSetup(() => ({
      id: A,
      conversationId: chat.id,
      tasks: {
        publishCatalog: async () => {},
        selectLead: async (r: unknown) => void selected.push(r),
      },
    }));
    await env.wire.changeLead(
      control(chat.id, "lead.transfer", "claude", SONNET, B),
    );
    expect(env.sent.at(-1)).toMatchObject({
      type: "lead.state",
      connectionId: B,
      lead: { provider: "antigravity" },
    });
    expect(env.sent.at(-1).message).toContain("Another voice call is active");
    const elsewhere = new VoiceHistory("device", undefined, root).create();
    await env.wire.changeLead(
      control(elsewhere.id, "lead.transfer", "claude", SONNET, A),
    );
    expect(env.sent.at(-1).message).toContain("Another voice call is active");
    expect(selected).toHaveLength(0);
    expect(reload(chat.id).data.lead!.provider).toBe("antigravity");
    // The same connection and chat go to the live call.
    await env.wire.changeLead(
      control(chat.id, "lead.select", "claude", SONNET, A),
    );
    expect(selected).toMatchObject([{ action: "select", provider: "claude" }]);
  });

  it("does not mutate a chat when a call starts during offline discovery", async () => {
    let live: any;
    const env = wireSetup(() => live);
    const chat = env.history.create();
    chat.save();
    modelsDelay = 60;
    const pending = env.wire.changeLead(
      control(chat.id, "lead.select", "claude", SONNET),
    );
    await new Promise((r) => setTimeout(r, 15));
    live = { id: A, conversationId: chat.id, tasks: {} };
    await pending;
    expect(env.sent.at(-1).message).toContain("A voice call started");
    expect(reload(chat.id).data.lead).toBeUndefined();
  });

  it("serializes offline controls and reports a busy lead", async () => {
    const env = await establishLead(setup());
    const chatId = env.conversation.id;
    env.abort.abort();
    const wire = wireSetup();
    const lead = [...store.keys()][0]!;
    busy.add(lead);
    await wire.wire.changeLead(
      control(chatId, "lead.transfer", "claude", SONNET),
    );
    expect(wire.sent.at(-1).message).toContain(
      "running or waiting for approval",
    );
    busy.clear();
    // Two controls sent back to back: the second decides on what the first saved.
    await Promise.all([
      wire.wire.changeLead(control(chatId, "lead.transfer", "claude", SONNET)),
      wire.wire.changeLead(
        control(chatId, "lead.select", "antigravity", HYDROGEN),
      ),
    ]);
    const [first, second] = wire.sent.slice(-2);
    expect(first.message).toContain("Lead transferred to claude-sonnet-5");
    expect(second.message).toContain("explicit transfer");
    expect(reload(chatId).data.lead).toMatchObject({ provider: "claude" });
    expect(reload(chatId).data.lead!.previous!.sessionId).toBe(lead);
  });

  it("replies even when the chat is gone", async () => {
    const env = wireSetup();
    await env.wire.changeLead(
      control(
        "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        "lead.select",
        "claude",
        SONNET,
      ),
    );
    expect(env.sent).toMatchObject([
      {
        type: "lead.state",
        message: expect.stringContaining("no longer on this gateway"),
      },
    ]);
  });
});

describe("lead edge cases", () => {
  it("restarts the lead on its own target only when its session is gone or dead", async () => {
    const env = await establishLead();
    const lead = [...store.keys()][0]!;
    const deps = {
      conversation: env.conversation,
      catalog: env.catalog,
      client: env.client,
      signal: env.abort.signal,
      workspace: "/tmp/cli-one",
    };
    const same = {
      action: "transfer" as const,
      provider: "antigravity" as const,
      modelId: HYDROGEN,
    };
    expect((await changeLead(deps, same)).message).toContain(
      "already the lead",
    );
    expect(env.conversation.data.lead!.sessionId).toBe(lead);
    store.get(lead)!.session.state = "failed";
    store.get(lead)!.session.resumable = false;
    const result = await changeLead(deps, same);
    expect(result.ok).toBe(true);
    expect(result.message).toContain("restarted");
    expect(env.conversation.data.lead).toMatchObject({
      provider: "antigravity",
      modelId: HYDROGEN,
    });
    expect(env.conversation.data.lead).not.toHaveProperty("sessionId");
    expect(env.conversation.data.lead!.handover).toContain(lead);
    expect(env.conversation.data.lead!.previous!.sessionId).toBe(lead);
    expect(store.has(lead)).toBe(true);
    await env.tasks.delegation("item_9", "list again");
    await until(() => delegates.length === 2);
    expect(delegates[1]).toMatchObject({
      provider: "antigravity",
      cwd: "/tmp/cli-one",
    });
    // A plain selection never does this.
    expect(
      (await changeLead(deps, { ...same, action: "select" })).message,
    ).toContain("already the lead");
  });

  it("treats a selection-only envelope as a selection, not a task", async () => {
    const env = setup();
    await env.tasks.delegation(
      "item_1",
      JSON.stringify({ task: "use Sonnet", provider: "claude" }),
    );
    expect(delegates).toHaveLength(0);
    expect(env.conversation.data.lead).toMatchObject({ provider: "claude" });
    const real = setup();
    await real.tasks.delegation(
      "item_2",
      JSON.stringify({
        task: "use Sonnet to list the folder",
        provider: "claude",
      }),
    );
    await until(() => delegates.length === 1);
    expect(delegates[0].task).toContain("use Sonnet to list the folder");
  });

  it("treats a precise different model as a one-off even when the provider matches", async () => {
    const env = setup();
    await env.tasks.delegation("item_1", "use sonnet on claude");
    await env.tasks.delegation("item_2", "list the folder");
    await until(() => env.conversation.data.lead?.sessionId);
    const lead = env.conversation.data.lead!.sessionId;
    await env.tasks.delegation(
      "item_3",
      "ask Claude Opus to review the folder",
    );
    await until(() => delegates.length === 2);
    expect(delegates[1]).toMatchObject({
      provider: "claude",
      modelId: "claude-opus-5",
    });
    expect(delegates[1]).not.toHaveProperty("sessionId");
    expect(env.conversation.data.lead!.sessionId).toBe(lead);
    // Naming the lead's own model stays with the lead.
    await env.tasks.delegation(
      "item_4",
      "ask Claude Sonnet to check the tests",
    );
    await until(() => delegates.length === 3);
    expect(delegates[2]).toMatchObject({ sessionId: lead });
  });

  it("pins the workspace when a request is saved, before any lead exists", async () => {
    const env = setup(undefined, "/tmp/cli-one");
    await env.tasks.delegation("item_1", "list the folder");
    expect(reload(env.conversation.id).data).toMatchObject({
      workspace: "/tmp/cli-one",
      pending: { text: "list the folder" },
    });
    const later = setup(reload(env.conversation.id), "/tmp/cli-two");
    await later.tasks.delegation("item_2", "use hydrogen on antigravity");
    await until(() => delegates.length === 1);
    expect(delegates[0].cwd).toBe("/tmp/cli-one");
  });
});

describe("final review fixes", () => {
  it("answers read-only questions before the selection fallback and keeps the saved request", async () => {
    const env = setup();
    await env.tasks.delegation("item_1", "fix the files");
    expect(env.conversation.data.pending?.text).toBe("fix the files");
    await env.tasks.delegation("item_2", "list sessions");
    expect(env.conversation.data.pending?.text).toBe("fix the files");
    expect(delegates).toHaveLength(0);
    expect(env.spoken.at(-1)![0]).toBe("item_2");
    // A failed model-only answer keeps it too, and says why.
    await env.tasks.delegation("item_3", "Use Foo Bar");
    expect(env.conversation.data.pending?.text).toBe("fix the files");
    expect(env.conversation.data.lead).toBeUndefined();
    expect(env.messages.at(-1).message).toContain("saved request is kept");
    expect(delegates).toHaveLength(0);
    await env.tasks.delegation("item_version", "Use Claude 99.7");
    expect(env.conversation.data.pending?.text).toBe("fix the files");
    expect(env.conversation.data.lead).toBeUndefined();
    expect(delegates).toHaveLength(0);
    // A substantive request that merely starts with "use" is still a request.
    await env.tasks.delegation("item_4", "Use Sonnet to list the folder");
    await until(() => delegates.length === 1);
    expect(delegates[0]).toMatchObject({ provider: "claude" });
    expect(delegates[0].task).toContain("Use Sonnet to list the folder");
  });

  it("discovers before deciding on a one-off, and counts an unknown lead model as different", async () => {
    const env = setup();
    env.conversation.setLead({ provider: "claude", modelId: SONNET });
    expect(env.catalog.models()).toHaveLength(0);
    // Cold catalog, same provider, a different model named in plain words.
    await env.tasks.delegation("item_1", "ask Opus to review the folder");
    await until(() => delegates.length === 1);
    expect(delegates[0]).toMatchObject({
      provider: "claude",
      modelId: "claude-opus-5",
    });
    expect(delegates[0]).not.toHaveProperty("sessionId");
    expect(env.conversation.data.lead).toEqual({
      provider: "claude",
      modelId: SONNET,
    });
    // A structured model the catalog does not have: refused, never silently the lead.
    await env.tasks.delegation(
      "item_2",
      JSON.stringify({
        task: "review",
        provider: "claude",
        modelId: "mystery",
      }),
    );
    expect(delegates).toHaveLength(1);
    expect(env.messages.at(-1).message).toContain("No task was started");
    // A lead whose model is unknown: any explicit model differs.
    const open = setup();
    open.conversation.setLead({ provider: "claude" });
    await open.tasks.delegation(
      "item_3",
      JSON.stringify({ task: "review", provider: "claude", modelId: SONNET }),
    );
    await until(() => delegates.length === 2);
    expect(delegates[1]).toMatchObject({ provider: "claude", modelId: SONNET });
    expect(open.conversation.data.lead).toEqual({ provider: "claude" });
  });

  it("runs recovery and the saved request in the queue beside new delegations", async () => {
    const first = setup();
    await first.tasks.delegation("item_1", "list the folder");
    first.conversation.setLead({ provider: "antigravity", modelId: HYDROGEN });
    first.abort.abort();
    const env = setup(reload(first.conversation.id));
    await Promise.all([
      env.tasks.attach(),
      env.tasks.delegation("item_2", "and the tests folder"),
    ]);
    await until(() => delegates.length === 2);
    // The saved request opened the session; the later one resumed it.
    expect(delegates[0]).toMatchObject({ provider: "antigravity" });
    expect(delegates[0].task).toContain("list the folder");
    expect(delegates[1]).toMatchObject({ sessionId: [...store.keys()][0] });
    expect(store.size).toBe(1);
    expect(env.conversation.data.pending).toBeUndefined();
  });

  it("compares the lead session by value and honours the guard even for a no-op", async () => {
    const env = setup();
    env.conversation.setLead({ provider: "antigravity", modelId: HYDROGEN });
    const deps = {
      conversation: env.conversation,
      catalog: env.catalog,
      client: env.client,
      signal: env.abort.signal,
      workspace: "/tmp/cli-one",
    };
    modelsDelay = 50;
    const racing = changeLead(deps, {
      action: "transfer",
      provider: "claude",
      modelId: SONNET,
    });
    await new Promise((r) => setTimeout(r, 10));
    // What confirmTask does while the check is in flight.
    env.conversation.data.lead!.sessionId = randomUUID();
    const result = await racing;
    expect(result.ok).toBe(false);
    expect(result.message).toContain("changed while this was checked");
    expect(env.conversation.data.lead!.provider).toBe("antigravity");
    const guarded = await changeLead(
      { ...deps, guard: () => "A voice call started." },
      { action: "select", provider: "antigravity", modelId: HYDROGEN },
    );
    expect(guarded).toMatchObject({
      ok: false,
      message: "A voice call started.",
    });
  });

  it("restores the unconfirmed reference and handover when the confirm save fails", () => {
    const env = setup();
    const chat = env.conversation;
    chat.setLead({ provider: "claude", modelId: SONNET, handover: "notes" });
    chat.beginTask("voice:x", undefined, { lead: true });
    const real = chat.save.bind(chat);
    chat.save = () => {
      throw new Error("disk full");
    };
    const session = randomUUID();
    expect(() => chat.confirmTask("voice:x", session, "run-1", SONNET)).toThrow(
      "disk full",
    );
    chat.save = real;
    expect(chat.data.lead).toEqual({
      provider: "claude",
      modelId: SONNET,
      handover: "notes",
    });
    expect(chat.data.tasks[0]).toMatchObject({
      requestId: "voice:x",
      lead: true,
    });
    expect(chat.data.tasks[0]).not.toHaveProperty("runId");
    expect(chat.data.tasks[0]).not.toHaveProperty("sessionId");
    expect(chat.data.linkedSessionIds).toEqual([]);
    expect(chat.data.lastSessionId).toBeUndefined();
  });

  it("puts the original saved request back when a superseding request is refused", async () => {
    const env = setup();
    await env.tasks.delegation("item_1", "fix the files");
    rejectNext = true;
    await env.tasks.delegation("item_2", "ask Sonnet to review the docs");
    expect(
      env.messages.some((m) =>
        String(m.message).includes("did not start the task"),
      ),
    ).toBe(true);
    expect(env.conversation.data.pending?.text).toBe("fix the files");
    expect(env.conversation.data.tasks).toHaveLength(0);
    // The selected agent stays chosen, with no session claimed.
    expect(env.conversation.data.lead).toEqual({
      provider: "claude",
      modelId: SONNET,
    });
    expect(lastLead(env.messages)).toMatchObject({ pending: true });
    expect(lastLead(env.messages).lead).not.toHaveProperty("sessionId");
  });

  it("describes the pinned workspace in the overview", async () => {
    const chat = new VoiceHistory("device", undefined, root).create();
    chat.data.workspace = "/tmp/pinned-folder";
    const env = setup(chat, "/tmp/cli-one");
    await env.tasks.delegation("item_1", JSON.stringify({ query: "overview" }));
    const text = env.spoken.at(-1)![1];
    expect(text).toContain("pinned-folder");
    expect(text).not.toContain("cli-one");
  });

  it("requires UUID lead sessions and shortens only real home paths", () => {
    const chat = new VoiceHistory("device", undefined, root).create();
    chat.setLead({ provider: "claude", modelId: SONNET });
    chat.data.lead!.sessionId = "not-a-uuid";
    chat.save();
    expect(reload(chat.id).data.lead).toBeUndefined();
    const home = process.env.HOME;
    process.env.HOME = "/home/dave";
    try {
      expect(shortPath("/home/dave/project")).toBe("~/project");
      expect(shortPath("/home/dave")).toBe("~");
      expect(shortPath("/home/dave2/project")).toBe("/home/dave2/project");
    } finally {
      process.env.HOME = home;
    }
  });
});

describe("lead history write recovery", () => {
  it("recovers a transient confirm write failure in the same call without resubmission", async () => {
    const env = setup();
    const chat = env.conversation;
    chat.setLead({
      provider: "claude",
      modelId: SONNET,
      handover: "Previous work notes",
    });
    const save = chat.save.bind(chat);
    let failed = false;
    chat.save = () => {
      if (chat.data.lead?.sessionId && !failed) {
        failed = true;
        throw new Error("temporary write failure");
      }
      save();
    };
    await env.tasks.delegation("write-first", "list the folder");
    await until(() => chat.data.messages.some((m) => m.role === "task"));
    expect(failed).toBe(true);
    expect(delegates).toHaveLength(1);
    expect(chat.data.tasks).toHaveLength(0);
    expect(chat.data.lead?.handover).toBeUndefined();
    const sessionId = chat.data.lead?.sessionId;
    expect(sessionId).toBeTruthy();
    expect(reload(chat.id).data.lead?.sessionId).toBe(sessionId);
    await env.tasks.delegation("write-next", "now check the tests");
    await until(() => delegates.length === 2);
    expect(delegates[1].sessionId).toBe(sessionId);
  });
  it("rolls back pending workspace and dropped task references when storage fails", () => {
    const env = setup(),
      chat = env.conversation;
    const pending = { id: "pending", text: "work", at: Date.now() };
    chat.beginTask("request", undefined, { lead: true });
    const save = chat.save.bind(chat);
    chat.save = () => {
      throw new Error("disk full");
    };
    expect(() => chat.setPending(pending, "/new-workspace")).toThrow();
    expect(chat.data.workspace).toBeUndefined();
    expect(chat.data.pending).toBeUndefined();
    expect(() => chat.dropTask("request", pending)).toThrow();
    expect(chat.data.tasks).toHaveLength(1);
    expect(chat.data.pending).toBeUndefined();
    chat.save = save;
    chat.dropTask("request", pending);
    expect(reload(chat.id).data.pending?.text).toBe("work");
  });
});
