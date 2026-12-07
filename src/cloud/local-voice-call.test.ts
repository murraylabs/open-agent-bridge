import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";

// The real connector with the relay, speech servers and registry faked; no Codex login.
const sockets = vi.hoisted(() => [] as any[]);
vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");
  class FakeSocket extends EventEmitter {
    static OPEN = 1;
    readyState = 1;
    bufferedAmount = 0;
    sent: any[] = [];
    constructor(public url: unknown) {
      super();
      sockets.push(this);
    }
    send(data: string) {
      this.sent.push(JSON.parse(data));
    }
    close() {}
    terminate() {}
  }
  return { default: FakeSocket };
});
vi.mock("./login.js", () => ({
  readCredentials: async () => ({
    serviceUrl: "https://deck.test",
    token: "device-token",
    device: { id: "device-a" },
  }),
}));

const home = mkdtempSync(join(tmpdir(), "oab-local-call-"));
vi.stubEnv("HOME", home);
const SESSION = "33333333-3333-4333-8333-333333333333";
const delegated: any[] = [];
const stopped: string[] = [];
const remote: string[] = [];
let spoken = "please fix the login bug";
let speechUp = true;
let finished = false;
const session = () => ({
  id: SESSION,
  provider: "claude",
  title: "Voice task",
  state: "idle",
  identity: "cloud-voice:device-a",
  resumable: true,
  cwd: home,
  createdAt: Date.now(),
  updatedAt: Date.now(),
});
const run = () => ({
  id: "run-1",
  requestId: delegated.at(-1)?.requestId,
  state: finished ? "completed" : "running",
  response: finished ? "The login bug is fixed." : "",
  ...(finished ? { stopReason: "end_turn" } : {}),
});
vi.stubGlobal("fetch", async (url: string, init: any) => {
  const { origin, pathname } = new URL(url);
  if (origin === "http://127.0.0.1:8178") {
    if (!speechUp) throw new Error("refused");
    return Response.json(
      pathname === "/health" ? { status: "ok" } : { text: spoken },
    );
  }
  if (origin === "http://127.0.0.1:8179") {
    if (pathname === "/health") return Response.json({ status: "healthy" });
    const wav = Buffer.alloc(60);
    wav.write("RIFF", 0);
    wav.write("WAVE", 8);
    wav.write("data", 36);
    return new Response(wav);
  }
  if (origin !== "http://127.0.0.1:4999") {
    remote.push(url);
    throw new Error("unexpected request");
  }
  if (pathname === "/acp/models")
    return Response.json({
      availableModels: [{ modelId: "sonnet", name: "Sonnet" }],
    });
  if (pathname === "/acp/delegate") {
    delegated.push(JSON.parse(init.body));
    return Response.json({ session: session(), run: run() });
  }
  if (pathname === "/acp/wait") {
    await new Promise((r) => setTimeout(r, 5));
    return Response.json({ session: session(), run: run() });
  }
  if (pathname.endsWith("/stop")) stopped.push(pathname);
  return Response.json(delegated.length ? [session()] : []);
});
afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const until = async <T>(check: () => T) => {
  for (let i = 0; i < 600 && !check(); i++)
    await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBeTruthy();
  return check()!;
};
const pcm = () => {
  const data = Buffer.alloc(6400);
  for (let i = 0; i < data.length; i += 2)
    data.writeInt16LE(i % 4 ? 3000 : -3000, i);
  return data.toString("base64");
};

describe("local voice through the connector", () => {
  it("runs without a Codex login and keeps the chat, lead and tasks", async () => {
    const { cloudVoice, voiceMessage } = await import("./voice.js");
    const id = "11111111-1111-4111-8111-111111111111";
    const input = {
      type: "local.input",
      connectionId: id,
      turn: id,
      seq: 0,
      pcm: "AAA=",
      last: true,
    };
    for (const good of [
      { type: "voice.engines", connectionId: id },
      { type: "local.start", connectionId: id, voice: "alba" },
      { type: "local.interrupt", connectionId: id },
      input,
    ])
      expect(voiceMessage.safeParse(good).success).toBe(true);
    for (const bad of [
      { type: "local.start", connectionId: id, voice: "a".repeat(65) },
      { type: "local.start", connectionId: id, voice: "alba", sdp: "v=0" },
      { type: "local.start", connectionId: id, voice: "alba", url: "x" },
      { ...input, turn: "x" },
      { ...input, seq: -1 },
      { ...input, seq: 0.5 },
      { ...input, pcm: "A".repeat(12_804) },
    ])
      expect(voiceMessage.safeParse(bad).success).toBe(false);

    const stop = await cloudVoice({
      codexAuth: join(home, "missing.json"),
      workspace: home,
      providers: "claude",
      provider: "claude",
    });
    const relay = sockets[0];
    const say = (m: object) =>
      relay.emit("message", Buffer.from(JSON.stringify(m)), false);
    const of = (connectionId: string, type: string) =>
      relay.sent.filter(
        (m: any) => m.connectionId === connectionId && m.type === type,
      );
    const reply = (connectionId: string, type: string) =>
      until(() => of(connectionId, type)[0]) as Promise<any>;
    const engines = async () => {
      const connectionId = crypto.randomUUID();
      say({ type: "voice.engines", connectionId });
      return (await reply(connectionId, "voice.engines")).engines;
    };

    expect(await engines()).toMatchObject([
      { id: "gpt-live", available: false },
      {
        id: "local",
        available: false,
        voices: [],
        message: expect.stringContaining("local-voice.json"),
      },
    ]);
    mkdirSync(join(home, ".open-agent-bridge"), { recursive: true });
    writeFileSync(
      join(home, ".open-agent-bridge", "local-voice.json"),
      JSON.stringify({
        transcription: { provider: "whisper.cpp", url: "http://127.0.0.1:8178" },
        synthesis: { provider: "pocket-tts", url: "http://127.0.0.1:8179" },
      }),
    );
    expect((await engines())[1]).toMatchObject({
      available: true,
      voices: expect.arrayContaining([{ id: "alba", name: "Alba" }]),
    });

    // A provider that is down fails the start; nothing falls back to GPT Live.
    speechUp = false;
    const down = crypto.randomUUID();
    say({ type: "local.start", connectionId: down, voice: "alba" });
    expect((await reply(down, "local.state")).state).toBe("error");
    await reply(down, "error");
    expect(of(down, "local.ready")).toHaveLength(0);
    speechUp = true;

    const first = crypto.randomUUID();
    say({ type: "local.start", connectionId: first, voice: "alba" });
    await reply(first, "local.ready");
    const started = await reply(first, "conversation.started");
    const types = relay.sent
      .filter((m: any) => m.connectionId === first)
      .map((m: any) => m.type);
    expect(types.indexOf("conversation.started")).toBeLessThan(
      types.indexOf("lead.state"),
    );
    expect(types.indexOf("catalog")).toBeLessThan(types.indexOf("local.ready"));

    // One call slot for both engines.
    for (const other of [
      { type: "start", sdp: "v=0\r\n" },
      { type: "local.start", voice: "alba" },
    ]) {
      const connectionId = crypto.randomUUID();
      say({ ...other, connectionId });
      await reply(connectionId, "error");
    }
    expect(of(first, "ended")).toHaveLength(0);

    const turn = crypto.randomUUID();
    const utterance = {
      type: "local.input",
      connectionId: first,
      turn,
      seq: 0,
      pcm: pcm(),
      last: false,
    };
    const done = { ...utterance, seq: 1, pcm: "", last: true };
    say(utterance);
    say(done);
    say(done);
    await until(() => delegated.length);
    expect(delegated[0]).toMatchObject({ provider: "claude", cwd: home });
    expect(delegated[0].task).toContain("Request: please fix the login bug");
    await until(() => of(first, "local.audio").some((m: any) => m.last));
    const captions = () =>
      of(first, "caption.final").map((m: any) => [m.role, m.text]);
    expect(captions()).toEqual([
      ["user", "please fix the login bug"],
      ["assistant", "Sent to claude."],
    ]);

    finished = true;
    await until(() => captions().length === 3);
    expect(captions()[2][1]).toContain("The login bug is fixed.");
    expect(captions()[2][1]).not.toContain("information only");
    expect(delegated).toHaveLength(1);

    // Relay loss ends the call without touching the agent task.
    finished = false;
    spoken = "now add a test";
    await until(() => of(first, "local.state").at(-1)?.state === "listening");
    const next = crypto.randomUUID();
    say({ ...utterance, turn: next });
    say({ ...done, turn: next });
    await until(() => delegated.length === 2);
    relay.emit("close");
    await reply(first, "ended");
    expect(stopped).toEqual([]);
    const after = relay.sent.length;
    say(utterance);

    const second = crypto.randomUUID();
    say({
      type: "local.start",
      connectionId: second,
      voice: "alba",
      conversationId: started.conversationId,
    });
    await reply(second, "local.ready");
    expect(await reply(second, "conversation.started")).toMatchObject({
      resumed: true,
      conversationId: started.conversationId,
    });
    expect((await reply(second, "lead.state")).lead).toMatchObject({
      provider: "claude",
      sessionId: SESSION,
    });
    // The unfinished task is followed again, not submitted again.
    finished = true;
    await until(() =>
      of(second, "task.state").some((m: any) => m.state === "completed"),
    );
    expect(delegated).toHaveLength(2);
    expect(
      relay.sent.slice(after).filter((m: any) => m.connectionId === first),
    ).toEqual([]);
    say({ type: "end", connectionId: second });
    await reply(second, "ended");

    const page = crypto.randomUUID();
    say({
      type: "history.get",
      connectionId: page,
      conversationId: started.conversationId,
    });
    const history = await reply(page, "history.page");
    expect(history).not.toHaveProperty("voice");
    expect(JSON.stringify(history)).toContain("now add a test");

    // GPT Live without a login fails alone, before any request leaves the computer.
    const gpt = crypto.randomUUID();
    say({ type: "start", connectionId: gpt, sdp: "v=0\r\n" });
    await reply(gpt, "error");
    expect(remote).toEqual([]);
    stop();
  });
});
