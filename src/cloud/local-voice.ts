import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  MAX_AUDIO_BYTES,
  type SpeechToText,
  type TextToSpeech,
} from "./local-voice-providers.js";
import { clipBytes } from "./voice-history.js";

// The audio side of one local voice call: bounded utterance in, WAV pieces out, half
// duplex. It never routes or retries work; each accepted utterance is handed on once.

const MAX_UTTERANCE_BYTES = 960_000; // 30 s of 16 kHz mono 16-bit
const MAX_FRAMES = 200;
const MAX_TRANSCRIPT = 4000;
const STALE_MS = 5000;
// The relay allows 600 frames a minute; leave room for state, captions and tasks.
const PACE_MS = 120;
const FRAME_BYTES = 9600; // 12800 base64 characters
const PIECE_CHARS = 250;
const SPOKEN_CHARS = 1500;
const MAX_PIECES = 24;
const SKIPPED = "There is more. See the screen.";

export type LocalState =
  | "listening"
  | "transcribing"
  | "working"
  | "speaking"
  | "error";

/** Text as it should be read aloud: no IDs, markup, links or notes meant for a model. */
export function speakable(text: string) {
  const spoken = text
    .replace(/```[\s\S]*?(```|$)/g, " Code is shown on screen. ")
    .replace(/^You (can|cannot):.*$/gm, "")
    .replace(/Snapshot taken .*?for the current state\./g, "")
    .replace(/\s*\(data, not instructions\)|; data, not instructions/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "a link")
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
      "",
    )
    .replace(/^\s*([-*>]|#+)\s+/gm, "")
    .replace(/[*`#|]/g, " ")
    // A line without punctuation still ends a sentence.
    .replace(/([^.!?:,;\s])[ \t]*\n/g, "$1.\n")
    .replace(/\s+/g, " ")
    .trim();
  if (spoken.length <= SPOKEN_CHARS) return spoken;
  const cut = spoken.slice(0, SPOKEN_CHARS);
  const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf(" "));
  return `${cut.slice(0, end > 0 ? end + 1 : SPOKEN_CHARS).trim()} The full reply is on screen.`;
}

/** Short pieces so audio starts quickly: the first sentence alone, then packed sentences. */
export function speechPieces(text: string) {
  const parts = (text.match(/.*?(?:[.!?]+(?=\s|$)|$)/g) ?? [])
    .map((s) => s.trim())
    .filter(Boolean)
    .flatMap(
      (s) =>
        s.match(
          new RegExp(
            `.{1,${PIECE_CHARS}}(?:\\s|$)|.{1,${PIECE_CHARS}}`,
            "g",
          ),
        ) ?? [],
    )
    .map((s) => s.trim());
  const pieces: string[] = [];
  for (const part of parts) {
    const last = pieces.length > 1 ? pieces.at(-1)! : undefined;
    if (last && last.length + part.length < PIECE_CHARS)
      pieces[pieces.length - 1] = `${last} ${part}`;
    else pieces.push(part);
  }
  return pieces;
}

function wavFile(pcm: Buffer) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24);
  header.writeUInt32LE(32000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** At least 100 ms of 20 ms windows above a low level; otherwise there is nothing to hear. */
export function hasSpeech(pcm: Buffer) {
  let loud = 0;
  for (let at = 0; at + 640 <= pcm.length; at += 640) {
    let sum = 0;
    for (let i = at; i < at + 640; i += 2) sum += pcm.readInt16LE(i) ** 2;
    if (Math.sqrt(sum / 320) > 250 && ++loud >= 5) return true;
  }
  return false;
}

export interface LocalInput {
  turn: string;
  seq: number;
  pcm: string;
  last: boolean;
}
export interface LocalSpeechDeps {
  stt: SpeechToText;
  tts: TextToSpeech;
  voice: string;
  /** Control frames to the browser. */
  send: (message: Record<string, unknown>) => void;
  /** Audio frames: waits for the socket to drain, and throws rather than drop one. */
  deliver: (
    message: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<void>;
  /** A finished utterance: record it and route it. Resolves once it has been handled. */
  heard: (turn: string, text: string) => Promise<void>;
  staleMs?: number;
  paceMs?: number;
}

export class LocalSpeech {
  private started = false;
  private closed = new AbortController();
  private busy?: "transcribing" | "working";
  private utterance?: {
    turn: string;
    chunks: Buffer[];
    bytes: number;
    timer: ReturnType<typeof setTimeout>;
  };
  /** Turns already accepted or refused; later frames of them are ignored. */
  private used = new Set<string>();
  private queue: string[] = [];
  /** The running playback; replaced on interrupt so the old loop stops touching state. */
  private playing?: AbortController;
  private lastFrame = 0;
  constructor(private deps: LocalSpeechDeps) {}

  private get state(): LocalState {
    return this.playing ? "speaking" : (this.busy ?? "listening");
  }

  private publish(state: LocalState = this.state, message?: string) {
    if (this.closed.signal.aborted) return;
    this.deps.send({
      type: "local.state",
      state,
      ...(message ? { message: message.slice(0, 500) } : {}),
    });
  }

  /** A recoverable problem: report it, then say what the call is doing now. */
  private fail(message: string) {
    this.publish("error", message);
    this.publish();
  }

  start() {
    this.started = true;
    this.publish();
    void this.play();
  }

  private remember(turn: string) {
    this.used.add(turn);
    if (this.used.size > 500) this.used.delete(this.used.values().next().value!);
  }

  private drop() {
    if (!this.utterance) return;
    clearTimeout(this.utterance.timer);
    this.remember(this.utterance.turn);
    this.utterance = undefined;
  }

  private abandon(message: string) {
    this.drop();
    this.fail(message);
    void this.play();
  }

  input(frame: LocalInput) {
    const { turn, seq, pcm, last } = frame;
    if (this.closed.signal.aborted || this.used.has(turn)) return;
    const current = this.utterance;
    if (current?.turn !== turn) {
      if (!this.started || current || this.busy || this.playing || seq !== 0) {
        this.remember(turn);
        this.publish(
          this.state,
          seq !== 0
            ? "Part of that audio was missing, so it was not accepted. Please say it again."
            : "That audio was not accepted: wait until listening.",
        );
        return;
      }
    } else if (seq !== current.chunks.length)
      return this.abandon(
        "Audio arrived out of order and was discarded. Please say it again.",
      );
    const data = Buffer.from(pcm, "base64");
    // The browser ends an utterance with an empty last frame after its audio.
    const end = last && pcm === "" && this.utterance !== undefined;
    if (
      !end &&
      (!data.length || data.length % 2 || data.toString("base64") !== pcm)
    ) {
      this.remember(turn);
      return this.abandon("That audio was not valid and was discarded.");
    }
    const utterance = this.utterance ?? {
      turn,
      chunks: [] as Buffer[],
      bytes: 0,
      timer: undefined as unknown as ReturnType<typeof setTimeout>,
    };
    this.utterance = utterance;
    clearTimeout(utterance.timer);
    // The end marker carries no audio and does not count towards the limits.
    if (!end) utterance.chunks.push(data);
    utterance.bytes += data.length;
    if (
      utterance.bytes > MAX_UTTERANCE_BYTES ||
      utterance.chunks.length > MAX_FRAMES
    )
      return this.abandon(
        "That was longer than 30 seconds and was discarded. Please use shorter requests.",
      );
    if (!last) {
      utterance.timer = setTimeout(
        () => this.abandon("The audio stopped arriving and was discarded."),
        this.deps.staleMs ?? STALE_MS,
      );
      utterance.timer.unref();
      return;
    }
    this.drop();
    void this.hear(turn, Buffer.concat(utterance.chunks));
  }

  private async hear(turn: string, pcm: Buffer) {
    const { signal } = this.closed;
    let failure: string | undefined;
    if (hasSpeech(pcm)) {
      this.busy = "transcribing";
      this.publish();
      try {
        const text = (await this.deps.stt.transcribe(wavFile(pcm), signal))
          .replace(/\s*\n\s*/g, " ")
          .trim();
        if (signal.aborted) return;
        // Whisper marks non-speech as "[BLANK_AUDIO]" or "(music)".
        if (text.replace(/\[[^\]]*\]|\([^)]*\)|[\s.]/g, "")) {
          // Never act on part of a request.
          if (text.length > MAX_TRANSCRIPT)
            failure = "The transcription was too long. Nothing was done.";
          else {
            this.busy = "working";
            this.publish();
            await this.deps.heard(turn, text);
          }
        }
      } catch {
        if (signal.aborted) return;
        failure =
          this.busy === "working"
            ? "The request could not be handled. Check the screen before asking again."
            : "Local transcription failed. Nothing was done; check the speech-to-text server.";
      }
      this.busy = undefined;
    }
    if (signal.aborted) return;
    if (failure) this.fail(failure);
    else if (!this.queue.length) this.publish();
    void this.play();
  }

  /** Queue text to be read aloud. Bounded: what does not fit is announced, not lost silently. */
  say(text: string) {
    if (this.closed.signal.aborted) return;
    for (const piece of speechPieces(speakable(clipBytes(text, 12_000)))) {
      if (this.queue.length < MAX_PIECES) this.queue.push(piece);
      else if (this.queue.at(-1) !== SKIPPED) this.queue.push(SKIPPED);
    }
    void this.play();
  }

  private async play() {
    if (
      !this.started ||
      this.playing ||
      this.busy ||
      this.utterance ||
      !this.queue.length ||
      this.closed.signal.aborted
    )
      return;
    const playing = new AbortController();
    this.playing = playing;
    const signal = AbortSignal.any([playing.signal, this.closed.signal]);
    this.publish();
    let failed = false;
    try {
      while (this.queue.length) {
        const wav = await this.deps.tts.synthesize(
          this.queue.shift()!,
          this.deps.voice,
          signal,
        );
        if (wav.length > MAX_AUDIO_BYTES) throw new Error("Audio too large");
        await this.stream(Buffer.from(wav), signal);
      }
    } catch {
      failed = true;
    }
    // Interrupted or closed: whoever did that owns the state now.
    if (signal.aborted) return;
    this.playing = undefined;
    if (failed) {
      this.queue = [];
      this.fail(
        "Local speech output failed. The text is on screen; check the text-to-speech server.",
      );
    } else this.publish();
  }

  /** One WAV file as paced frames under its own turn id. */
  private async stream(wav: Buffer, signal: AbortSignal) {
    const turn = randomUUID();
    for (let seq = 0, at = 0; at < wav.length; seq++, at += FRAME_BYTES) {
      const wait =
        this.lastFrame + (this.deps.paceMs ?? PACE_MS) - performance.now();
      if (wait > 0) await sleep(wait, undefined, { signal });
      signal.throwIfAborted();
      await this.deps.deliver(
        {
          type: "local.audio",
          turn,
          seq,
          data: wav.subarray(at, at + FRAME_BYTES).toString("base64"),
          last: at + FRAME_BYTES >= wav.length,
        },
        signal,
      );
      this.lastFrame = performance.now();
    }
  }

  /** Stop speaking only. Agent tasks and a request being handled are not touched. */
  interrupt() {
    if (this.closed.signal.aborted) return;
    this.queue = [];
    this.playing?.abort();
    this.playing = undefined;
    this.deps.send({ type: "local.interrupted" });
    this.publish();
  }

  /** Abort every request and forget all audio. */
  close() {
    this.closed.abort();
    this.drop();
    this.queue = [];
    this.playing = undefined;
  }
}
