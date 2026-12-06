import { afterAll, describe, expect, it, vi } from "vitest";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The real connector with the relay, provider and registry faked.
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

const home = mkdtempSync(join(tmpdir(), "oab-voice-call-"));
vi.stubEnv("HOME", home);
const sessions: any[] = [];
vi.stubGlobal("fetch", async (url: string, init: any) => {
  if (url.startsWith("https://chatgpt.com/")) {
    sessions.push(JSON.parse(init.body).session);
    return new Response("v=0\r\n", {
      status: 201,
      headers: { location: "/calls/rtc_test" },
    });
  }
  return Response.json(url.endsWith("/models") ? { availableModels: [] } : []);
});
afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const until = async <T>(check: () => T) => {
  for (let i = 0; i < 400 && !check(); i++)
    await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBeTruthy();
  return check()!;
};

describe("conversation lifecycle through the connector", () => {
  it("records, ends, views, resumes and isolates a new conversation", async () => {
    const codexAuth = join(home, "auth.json");
    const claims = Buffer.from(
      JSON.stringify({ exp: Date.now() / 1000 + 3600 }),
    ).toString("base64url");
    writeFileSync(
      codexAuth,
      JSON.stringify({
        tokens: { access_token: `h.${claims}.s`, account_id: "a" },
      }),
    );
    const { cloudVoice } = await import("./voice.js");
    await cloudVoice({ codexAuth, workspace: home });
    const relay = sockets[0];
    const say = (m: object) =>
      relay.emit("message", Buffer.from(JSON.stringify(m)), false);
    const reply = (type: string, id: string) =>
      until(() =>
        relay.sent.find((m: any) => m.type === type && m.connectionId === id),
      );
    const call = async (conversationId?: string, target?: object) => {
      const id = crypto.randomUUID();
      const count = sockets.length;
      say({
        type: "start",
        connectionId: id,
        sdp: "v=0\r\n",
        ...(conversationId ? { conversationId } : {}),
        ...(target ? { target } : {}),
      });
      await until(() => sockets.length > count);
      const upstream = sockets.at(-1);
      await new Promise((r) => setTimeout(r, 10));
      upstream.emit("open");
      await reply("answer", id);
      const provider = (event: object) =>
        upstream.emit("message", Buffer.from(JSON.stringify(event)), false);
      const started: any = await reply("conversation.started", id);
      return { id, provider, upstream, started };
    };

    const first = await call();
    first.provider({
      type: "input_transcript.added",
      item: { id: "i1", text: "codeword copper-owl-42" },
    });
    first.provider({
      type: "turn.done",
      turn: { id: "t1", role: "user", transcript: "codeword copper-owl-42" },
    });
    first.provider({
      type: "output_transcript.added",
      item: { id: "o1", text: "Noted" },
    });
    say({ type: "end", connectionId: first.id });
    // History waits for the final turn, which arrives while closing.
    const viewer = crypto.randomUUID();
    say({
      type: "history.get",
      connectionId: viewer,
      conversationId: first.started.conversationId,
    });
    first.provider({
      type: "turn.done",
      turn: { id: "t2", role: "assistant", transcript: "Noted." },
    });
    first.provider({ type: "session.closed" });
    const page: any = await reply("history.page", viewer);
    expect(page.messages.map((m: any) => m.text)).toEqual([
      "codeword copper-owl-42",
      "Noted.",
    ]);
    expect(sessions).toHaveLength(1);
    // Live captions carry the turn; nothing is sent after the call ended.
    const live = relay.sent.filter(
      (m: any) => m.connectionId === first.id && m.type.startsWith("caption"),
    );
    expect(live.map((m: any) => [m.type, m.role, m.text])).toEqual([
      ["caption", "user", "codeword copper-owl-42"],
      ["caption.final", "user", "codeword copper-owl-42"],
      ["caption", "assistant", "Noted"],
    ]);
    expect(live[0].turn).toBe(live[1].turn);
    expect(live[2].turn).not.toBe(live[0].turn);

    const second = await call(first.started.conversationId);
    expect(second.started).toMatchObject({
      resumed: true,
      conversationId: first.started.conversationId,
    });
    expect(sessions[1].initial_items).toMatchObject([
      { role: "user", content: [{ text: "codeword copper-owl-42" }] },
      { role: "assistant", content: [{ type: "output_text" }] },
    ]);
    expect(sessions[1].instructions).toContain("resumed conversation");
    say({ type: "end", connectionId: second.id });
    second.provider({ type: "session.closed" });

    const third = await call();
    expect(third.started.conversationId).not.toBe(first.started.conversationId);
    expect(sessions[2]).not.toHaveProperty("initial_items");
    expect(JSON.stringify(sessions[2])).not.toContain("copper-owl");
    say({ type: "end", connectionId: third.id });
    third.provider({ type: "session.closed" });

    // The saved target survives omission, changes persist at once, {} clears.
    const saved = () =>
      JSON.parse(
        readFileSync(
          join(
            home,
            ".open-agent-bridge/voice-conversations/device-a",
            `${first.started.conversationId}.json`,
          ),
          "utf8",
        ),
      ).target;
    const finish = (c: Awaited<ReturnType<typeof call>>) => {
      say({ type: "end", connectionId: c.id });
      c.provider({ type: "session.closed" });
    };
    const chosen = await call(first.started.conversationId, {
      provider: "claude",
    });
    expect(saved()).toEqual({ provider: "claude" });
    say({
      type: "task.target",
      connectionId: chosen.id,
      provider: "codex",
    });
    expect(saved()).toEqual({ provider: "codex" });
    finish(chosen);
    finish(await call(first.started.conversationId));
    expect(saved()).toEqual({ provider: "codex" });
    finish(await call(first.started.conversationId, {}));
    expect(saved()).toBeUndefined();

    // Deletion works without a call, refuses the open conversation and spares others.
    const files = () =>
      readdirSync(
        join(home, ".open-agent-bridge/voice-conversations/device-a"),
      ).filter((n) => n.endsWith(".json"));
    const open = await call();
    const remove = async (conversationId: string) => {
      const connectionId = crypto.randomUUID();
      say({ type: "history.delete", connectionId, conversationId });
      return until(() =>
        relay.sent.find(
          (m: any) =>
            m.connectionId === connectionId && m.type.startsWith("history."),
        ),
      );
    };
    const before = files().length;
    expect(await remove(open.started.conversationId)).toMatchObject({
      type: "history.error",
      message: expect.stringContaining("End the call"),
    });
    expect(files()).toHaveLength(before);
    expect(await remove(crypto.randomUUID())).toMatchObject({
      type: "history.error",
    });
    finish(open);
    expect(await remove(first.started.conversationId)).toMatchObject({
      type: "history.deleted",
      conversationId: first.started.conversationId,
    });
    expect(files()).toHaveLength(before - 1);
    const gone = crypto.randomUUID();
    say({
      type: "history.get",
      connectionId: gone,
      conversationId: first.started.conversationId,
    });
    expect(await reply("history.error", gone)).toBeDefined();

    const missing = crypto.randomUUID();
    say({
      type: "start",
      connectionId: missing,
      sdp: "v=0\r\n",
      conversationId: crypto.randomUUID(),
    });
    await reply("history.error", missing);
    expect(sessions).toHaveLength(7);
  });
});
