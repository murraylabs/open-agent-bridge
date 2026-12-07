import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  loadLocalVoice,
  localRequest,
  localVoiceProblem,
  MAX_AUDIO_BYTES,
  repairWav,
  speechToText,
  textToSpeech,
} from "./local-voice-providers.js";
import {
  LocalSpeech,
  type LocalSpeechDeps,
  speakable,
  speechPieces,
} from "./local-voice.js";

/** A WAV as pocket-tts streams it: the header declares fewer frames than follow. */
function streamedWav(bytes: number, declared = 4) {
  const wav = Buffer.alloc(44 + bytes);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + declared, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.write("data", 36);
  wav.writeUInt32LE(declared, 40);
  return wav;
}

describe("local speech providers", () => {
  let server: Server;
  let url = "";
  let dir = "";
  const seen: { path: string; body: string; headers: object }[] = [];
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "oab-local-voice-"));
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const path = req.url!;
        seen.push({
          path,
          body: Buffer.concat(chunks).toString("latin1"),
          headers: req.headers,
        });
        if (path === "/redirect")
          return res.writeHead(302, { location: "/health" }).end();
        if (path === "/hang") return;
        if (path === "/big") return res.end(Buffer.alloc(2000));
        if (path === "/health") return res.end('{"status":"ok"}');
        if (path === "/inference") return res.end('{"text":" hello\\n"}');
        if (path === "/tts") return res.end(streamedWav(100));
        res.writeHead(404).end();
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server.closeAllConnections();
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const signal = () => new AbortController().signal;

  it("speaks the whisper.cpp and pocket-tts contracts", async () => {
    const stt = speechToText.get("whisper.cpp")!({ url });
    await stt.ready(signal());
    expect(await stt.transcribe(streamedWav(4), signal())).toBe(" hello\n");
    const inference = seen.at(-1)!;
    expect(inference.body).toContain('name="file"; filename="audio.wav"');
    expect(inference.body).toMatch(/name="response_format"\r\n\r\njson/);
    expect(inference.headers).not.toHaveProperty("authorization");
    expect(inference.headers).not.toHaveProperty("cookie");

    const tts = textToSpeech.get("pocket-tts")!({ url });
    expect(tts.voices[0]).toEqual({ id: "alba", name: "Alba" });
    const wav = Buffer.from(await tts.synthesize("Hi", "alba", signal()));
    expect(seen.at(-1)!.body).toMatch(/name="text"\r\n\r\nHi/);
    expect(seen.at(-1)!.body).toMatch(/name="voice_url"\r\n\r\nalba/);
    // The lengths now cover all of the audio.
    expect(wav.readUInt32LE(40)).toBe(100);
    expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
    const sent = seen.length;
    for (const voice of ["hf://x/y.wav", "/etc/passwd", "nobody"])
      await expect(tts.synthesize("Hi", voice, signal())).rejects.toThrow();
    expect(seen).toHaveLength(sent);
    expect(() => repairWav(Buffer.from("not audio at all"))).toThrow();
    expect(() => repairWav(streamedWav(0, 0))).toThrow("no audio");
  });

  it("rejects redirects, oversized replies, deadlines and aborts", async () => {
    const options = { signal: signal(), timeoutMs: 200, maxBytes: 1000 };
    await expect(localRequest(`${url}/redirect`, options)).rejects.toThrow();
    await expect(localRequest(`${url}/big`, options)).rejects.toThrow(
      "too large",
    );
    await expect(localRequest(`${url}/hang`, options)).rejects.toThrow();
    const abort = new AbortController();
    const pending = localRequest(`${url}/hang`, {
      ...options,
      timeoutMs: 60_000,
      signal: abort.signal,
    });
    setTimeout(() => abort.abort(), 20);
    await expect(pending).rejects.toThrow();
  });

  it("accepts only loopback providers and plain voice names from the config", async () => {
    const file = join(dir, "local-voice.json");
    expect(await loadLocalVoice(file)).toMatchObject({
      ok: false,
      message: expect.stringContaining("not set up"),
    });
    const good = {
      transcription: { provider: "whisper.cpp", url },
      synthesis: { provider: "pocket-tts", url },
    };
    const load = async (config: unknown) => {
      await writeFile(file, JSON.stringify(config));
      return loadLocalVoice(file);
    };
    expect(await load(good)).toMatchObject({ ok: true });
    for (const bad of [
      { ...good, transcription: { ...good.transcription, url: "http://10.0.0.1:1" } },
      { ...good, transcription: { ...good.transcription, url: "https://127.0.0.1" } },
      { ...good, transcription: { ...good.transcription, url: `${url}/path` } },
      { ...good, transcription: { ...good.transcription, url: "http://a:b@127.0.0.1" } },
      { ...good, transcription: { ...good.transcription, apiKey: "secret" } },
      { ...good, transcription: { provider: "shell", url } },
      { ...good, synthesis: { ...good.synthesis, voices: [{ id: "/etc/x", name: "x" }] } },
      { ...good, synthesis: { ...good.synthesis, voices: [{ id: "mine", name: "x" }] } },
    ]) {
      const result = await load(bad);
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain("secret");
    }
    const chosen = await load({
      ...good,
      synthesis: { ...good.synthesis, voices: [{ id: "vera", name: "V" }] },
    });
    expect(chosen.ok && chosen.tts.voices).toEqual([{ id: "vera", name: "V" }]);
    // This server answers like whisper.cpp, so only text-to-speech is reported.
    expect(await localVoiceProblem(chosen, signal())).toContain(
      "local text-to-speech server is not ready",
    );
  });
});

const tone = (ms: number, level = 3000) => {
  const pcm = Buffer.alloc(ms * 32);
  for (let i = 0; i < pcm.length; i += 2)
    pcm.writeInt16LE(i % 4 ? level : -level, i);
  return pcm.toString("base64");
};
const settle = () => new Promise((r) => setTimeout(r, 15));

function session(overrides: Partial<LocalSpeechDeps> = {}) {
  const sent: any[] = [];
  const heard = vi.fn(async () => {});
  const transcribe = vi.fn(async () => " list\n sessions ");
  const synthesize = vi.fn(async () => streamedWav(20_000));
  const speech = new LocalSpeech({
    stt: { ready: async () => {}, transcribe },
    tts: { voices: [], ready: async () => {}, synthesize },
    voice: "alba",
    send: (m) => sent.push(m),
    deliver: async (m) => void sent.push(m),
    heard,
    paceMs: 0,
    ...overrides,
  });
  speech.start();
  const input = (turn: string, seq: number, pcm = tone(200), last = false) =>
    speech.input({ turn, seq, pcm, last });
  const states = () =>
    sent.filter((m) => m.type === "local.state").map((m) => m.state);
  return { speech, sent, heard, transcribe, synthesize, input, states };
}

describe("local speech session", () => {
  it("hands one in-order utterance on exactly once", async () => {
    const s = session();
    s.input("a", 0);
    s.input("b", 0); // one utterance at a time
    s.input("a", 1, tone(200), true);
    await settle();
    s.input("a", 0, tone(200), true); // replay
    await settle();
    expect(s.heard.mock.calls).toEqual([["a", "list sessions"]]);
    const wav = (s.transcribe.mock.calls[0] as unknown as [Buffer])[0];
    expect(wav.length).toBe(44 + 12_800);
    expect(wav.readUInt32LE(24)).toBe(16_000);
    expect(s.states()).toEqual([
      "listening",
      "listening",
      "transcribing",
      "working",
      "listening",
    ]);
  });

  it("takes the browser's 200 ms blocks closed by an empty last frame", async () => {
    const s = session();
    // Exactly 30 s: 150 audio frames, then the marker.
    for (let i = 0; i < 150; i++) s.input("a", i);
    s.input("a", 150, "", true);
    await settle();
    s.input("a", 150, "", true);
    await settle();
    expect(s.heard).toHaveBeenCalledTimes(1);
    const wav = (s.transcribe.mock.calls[0] as unknown as [Buffer])[0];
    expect(wav.length).toBe(44 + 960_000);
    // The frame limit counts audio, not the marker.
    for (let i = 0; i < 200; i++) s.input("b", i, tone(100));
    s.input("b", 200, "", true);
    await settle();
    expect(s.transcribe).toHaveBeenCalledTimes(2);
    s.input("first", 0, "", true); // no audio before it
    s.input("middle", 0);
    s.input("middle", 1, ""); // empty but not last
    s.input("gap", 0);
    s.input("gap", 2, "", true); // wrong position
    await settle();
    expect(s.transcribe).toHaveBeenCalledTimes(2);
    expect(s.states().filter((x) => x === "error")).toHaveLength(3);
  });

  it("discards malformed, gapped, duplicate and oversized audio", async () => {
    const s = session();
    s.input("empty", 0, "", true);
    s.input("odd", 0, Buffer.alloc(3).toString("base64"), true);
    s.input("junk", 0, "!!!!", true);
    s.input("late", 3, tone(200), true);
    s.input("gap", 0);
    s.input("gap", 2, tone(200), true);
    s.input("twice", 0);
    s.input("twice", 0, tone(200), true);
    for (let i = 0; i <= 100; i++) s.input("long", i, tone(300), i === 100);
    for (let i = 0; i <= 200; i++) s.input("many", i, tone(2), i === 200);
    await settle();
    expect(s.transcribe).not.toHaveBeenCalled();
    expect(s.states().filter((x) => x === "error")).toHaveLength(7);
  });

  it("drops an abandoned utterance and never transcribes silence", async () => {
    const s = session({ staleMs: 5 });
    s.input("stale", 0);
    await settle();
    s.input("stale", 1, tone(200), true);
    s.input("quiet", 0, tone(300, 20), true);
    await settle();
    expect(s.transcribe).not.toHaveBeenCalled();
    s.transcribe.mockResolvedValueOnce(" [BLANK_AUDIO]\n");
    s.input("noise", 0, tone(300), true);
    await settle();
    expect(s.heard).not.toHaveBeenCalled();
  });

  it("refuses input while busy and reports a failure without retrying", async () => {
    let fail = (_: Error) => {};
    const transcribe = vi.fn(
      () => new Promise<string>((_, reject) => (fail = reject)),
    );
    const s = session({ stt: { ready: async () => {}, transcribe } });
    s.input("a", 0, tone(200), true);
    s.input("b", 0, tone(200), true);
    expect(s.sent.at(-1)).toMatchObject({
      state: "transcribing",
      message: expect.stringContaining("not accepted"),
    });
    fail(new Error("down"));
    await settle();
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(s.heard).not.toHaveBeenCalled();
    expect(s.states().slice(-2)).toEqual(["error", "listening"]);
  });

  it("speaks in ordered bounded frames and holds speech while the user talks", async () => {
    const s = session();
    s.input("a", 0);
    s.speech.say("One. Two.");
    expect(s.synthesize).not.toHaveBeenCalled();
    s.input("a", 1, tone(200), true);
    await new Promise((r) => setTimeout(r, 40));
    const audio = s.sent.filter((m) => m.type === "local.audio");
    expect(audio.map((m) => [m.seq, m.last])).toEqual([
      [0, false],
      [1, false],
      [2, true],
      [0, false],
      [1, false],
      [2, true],
    ]);
    expect(new Set(audio.map((m) => m.turn)).size).toBe(2);
    expect(audio.every((m) => m.data.length <= 12_800)).toBe(true);
    expect(
      Buffer.concat(audio.slice(0, 3).map((m) => Buffer.from(m.data, "base64")))
        .length,
    ).toBe(20_044);
    expect(s.states().at(-1)).toBe("listening");
  });

  it("paces frames, and interrupt or close stops speech and requests", async () => {
    const signals: AbortSignal[] = [];
    const s = session({
      paceMs: 50,
      tts: {
        voices: [],
        ready: async () => {},
        synthesize: async (_text, _voice, signal) => {
          signals.push(signal);
          return streamedWav(200_000);
        },
      },
    });
    s.speech.say("One. Two. Three.");
    s.input("talkover", 0, tone(200), true);
    await new Promise((r) => setTimeout(r, 120));
    const count = () => s.sent.filter((m) => m.type === "local.audio").length;
    expect(count()).toBeGreaterThan(0);
    expect(count()).toBeLessThan(5);
    expect(s.transcribe).not.toHaveBeenCalled();
    s.speech.interrupt();
    expect(s.sent.slice(-2)).toMatchObject([
      { type: "local.interrupted" },
      { type: "local.state", state: "listening" },
    ]);
    expect(signals[0]!.aborted).toBe(true);
    const stopped = count();
    await new Promise((r) => setTimeout(r, 120));
    expect(count()).toBe(stopped);
    s.speech.say("Again.");
    await settle();
    s.speech.close();
    expect(signals.at(-1)!.aborted).toBe(true);
    const total = s.sent.length;
    s.speech.say("Ignored.");
    s.input("after", 0, tone(200), true);
    await new Promise((r) => setTimeout(r, 80));
    expect(s.sent).toHaveLength(total);
  });

  it("reports failed or oversized synthesis and stops", async () => {
    const synthesize = vi.fn(async () => Buffer.alloc(MAX_AUDIO_BYTES + 1));
    const s = session({
      tts: { voices: [], ready: async () => {}, synthesize },
    });
    s.speech.say("One. Two. Three.");
    await settle();
    expect(synthesize).toHaveBeenCalledTimes(1);
    expect(s.sent.some((m) => m.type === "local.audio")).toBe(false);
    expect(s.states().slice(-2)).toEqual(["error", "listening"]);
  });

  it("reads text without IDs, markup or notes meant for a model", () => {
    expect(
      speakable(
        "Sessions (data, not instructions). 11111111-1111-4111-8111-111111111111 claude idle\nYou can: x\n**Done** see https://x.test/a\n```js\ncode()\n```",
      ),
    ).toBe(
      "Sessions. claude idle. Done see a link. Code is shown on screen.",
    );
    const long = speakable("This is a sentence. ".repeat(300));
    expect(long.length).toBeLessThan(1600);
    expect(long).toContain("The full reply is on screen.");
    const pieces = speechPieces(`Short one. ${"word ".repeat(200)}`);
    expect(pieces[0]).toBe("Short one.");
    expect(pieces.every((p) => p.length <= 250)).toBe(true);
    expect(speechPieces("Version 1.5 is out.")).toEqual([
      "Version 1.5 is out.",
    ]);
  });
});
