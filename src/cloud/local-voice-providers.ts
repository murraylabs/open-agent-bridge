import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  type Launch,
  launchSchema,
  type LocalServers,
} from "./local-voice-servers.js";

// Local speech providers: optional servers the user installs and runs on this computer.
// Only audio and text cross these calls: no credentials, paths or headers of ours.

export interface VoiceOption {
  id: string;
  name: string;
}
export interface SpeechToText {
  /**
   * Resolves only when the server can take a request. Let a connection error from fetch
   * through unchanged: only a refused connection allows a configured server to be started.
   */
  ready(signal: AbortSignal): Promise<void>;
  /** One utterance as a 16 kHz mono 16-bit WAV file. */
  transcribe(wav: Uint8Array, signal: AbortSignal): Promise<string>;
}
export interface TextToSpeech {
  /** The only voice ids that are ever passed to synthesize. */
  voices: VoiceOption[];
  ready(signal: AbortSignal): Promise<void>;
  /** A complete WAV file of at most MAX_AUDIO_BYTES. */
  synthesize(
    text: string,
    voice: string,
    signal: AbortSignal,
  ): Promise<Uint8Array>;
}
export interface ProviderSettings {
  /** Already checked to be a loopback http origin. */
  url: string;
  voices?: VoiceOption[];
}

export const MAX_AUDIO_BYTES = 4_000_000;
const MAX_JSON_BYTES = 64_000;
const PROBE_MS = 1500;
const TRANSCRIBE_MS = 60_000;
const SYNTHESIZE_MS = 30_000;

export function loopbackOrigin(raw: string) {
  const url = new URL(raw);
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error("Speech provider URLs must be loopback http:// origins");
  return url.origin;
}

/** A request to a local provider: no redirects, a deadline and a bounded reply. */
export async function localRequest(
  url: string,
  options: {
    body?: FormData;
    signal: AbortSignal;
    timeoutMs: number;
    maxBytes: number;
  },
) {
  const response = await fetch(url, {
    method: options.body ? "POST" : "GET",
    redirect: "error",
    ...(options.body ? { body: options.body } : {}),
    signal: AbortSignal.any([
      options.signal,
      AbortSignal.timeout(options.timeoutMs),
    ]),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Speech provider returned HTTP ${response.status}`);
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > options.maxBytes) {
      await reader.cancel();
      throw new Error("Speech provider reply is too large");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

async function health(origin: string, status: string, signal: AbortSignal) {
  const body = await localRequest(`${origin}/health`, {
    signal,
    timeoutMs: PROBE_MS,
    maxBytes: 4000,
  });
  if (JSON.parse(body.toString())?.status !== status)
    throw new Error("Speech provider is not ready");
}

/** whisper.cpp `whisper-server`: GET /health, POST /inference. */
function whisperCpp({ url }: ProviderSettings): SpeechToText {
  return {
    ready: (signal) => health(url, "ok", signal),
    async transcribe(wav, signal) {
      const body = new FormData();
      body.set(
        "file",
        new Blob([new Uint8Array(wav)], { type: "audio/wav" }),
        "audio.wav",
      );
      body.set("response_format", "json");
      const reply = await localRequest(`${url}/inference`, {
        body,
        signal,
        timeoutMs: TRANSCRIBE_MS,
        maxBytes: MAX_JSON_BYTES,
      });
      const text = JSON.parse(reply.toString())?.text;
      if (typeof text !== "string")
        throw new Error("Speech provider reply has no text");
      return text;
    },
  };
}

// Built-in voice names of pocket-tts (_ORIGINS_OF_PREDEFINED_VOICES). Its /tts also takes
// http:// and hf:// URLs, so nothing outside this list is ever sent.
const POCKET_VOICES = new Set(
  "alba anna azelma bill_boerst caro_davy charles cosette daan eponine estelle eve fantine george giovanni jane javert jean juergen lola marius mary michael paul peter_yearsley rafael stuart_bell vera".split(
    " ",
  ),
);
const POCKET_DEFAULTS = "alba anna charles eve george jane marius michael paul vera"
  .split(" ")
  .map((id) => ({ id, name: id[0]!.toUpperCase() + id.slice(1) }));

/**
 * pocket-tts streams its WAV, so the header can declare only the first piece. The data
 * chunk is its last one: write the real lengths so a browser decodes all of it.
 */
export function repairWav(wav: Buffer) {
  if (
    wav.toString("ascii", 0, 4) !== "RIFF" ||
    wav.toString("ascii", 8, 12) !== "WAVE"
  )
    throw new Error("Speech provider did not return WAV audio");
  for (let at = 12; at + 8 <= wav.length; ) {
    const size = wav.readUInt32LE(at + 4);
    if (wav.toString("ascii", at, at + 4) === "data") {
      if (wav.length === at + 8) break;
      const fixed = Buffer.from(wav);
      fixed.writeUInt32LE(wav.length - 8, 4);
      fixed.writeUInt32LE(wav.length - at - 8, at + 4);
      return fixed;
    }
    at += 8 + size + (size % 2);
  }
  throw new Error("Speech provider returned no audio");
}

/** Kyutai `pocket-tts serve`: GET /health, POST /tts (form fields text and voice_url). */
function pocketTts({ url, voices }: ProviderSettings): TextToSpeech {
  if (voices?.some((v) => !POCKET_VOICES.has(v.id)))
    throw new Error("pocket-tts voices must be built-in voice names");
  return {
    voices: voices ?? POCKET_DEFAULTS,
    ready: (signal) => health(url, "healthy", signal),
    async synthesize(text, voice, signal) {
      if (!POCKET_VOICES.has(voice)) throw new Error("Unknown voice");
      const body = new FormData();
      body.set("text", text);
      body.set("voice_url", voice);
      return repairWav(
        await localRequest(`${url}/tts`, {
          body,
          signal,
          timeoutMs: SYNTHESIZE_MS,
          maxBytes: MAX_AUDIO_BYTES,
        }),
      );
    },
  };
}

// New adapters are added here; calls, routing and the UI only see the interfaces above.
export const speechToText = new Map<
  string,
  (settings: ProviderSettings) => SpeechToText
>([["whisper.cpp", whisperCpp]]);
export const textToSpeech = new Map<
  string,
  (settings: ProviderSettings) => TextToSpeech
>([["pocket-tts", pocketTts]]);

const endpoint = z.object({
  provider: z.string().max(64),
  url: z.string().max(200),
  launch: launchSchema.optional(),
});
const configSchema = z
  .object({
    transcription: endpoint.strict(),
    synthesis: endpoint
      .extend({
        voices: z
          .array(
            z
              .object({
                // A plain name: never a URL or a path.
                id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
                name: z.string().min(1).max(100),
              })
              .strict(),
          )
          .min(1)
          .max(32)
          .optional(),
      })
      .strict(),
  })
  .strict();

export const localVoiceFile = () =>
  join(homedir(), ".open-agent-bridge", "local-voice.json");

export type LocalVoiceProviders =
  | {
      ok: true;
      stt: SpeechToText;
      tts: TextToSpeech;
      launch?: { stt?: Launch; tts?: Launch };
    }
  | { ok: false; message: string };

const SETUP =
  'See "Local voice" in the open-agent-bridge README. No restart is needed after saving the file.';

/** Read on every use, so providers installed while `oab cloud voice` runs are picked up. */
export async function loadLocalVoice(
  file = localVoiceFile(),
): Promise<LocalVoiceProviders> {
  try {
    if ((await stat(file)).size > 16_000) throw new Error("too large");
    const config = configSchema.parse(JSON.parse(await readFile(file, "utf8")));
    const stt = speechToText.get(config.transcription.provider);
    const tts = textToSpeech.get(config.synthesis.provider);
    if (!stt || !tts) throw new Error("unknown provider");
    return {
      ok: true,
      launch: {
        stt: config.transcription.launch,
        tts: config.synthesis.launch,
      },
      stt: stt({ url: loopbackOrigin(config.transcription.url) }),
      tts: tts({
        url: loopbackOrigin(config.synthesis.url),
        voices: config.synthesis.voices as VoiceOption[] | undefined,
      }),
    };
  } catch (error) {
    // Never echo file contents or paths to the browser.
    return {
      ok: false,
      message:
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? `Local voice is not set up on this gateway. Create ~/.open-agent-bridge/local-voice.json and start the speech servers. ${SETUP}`
          : `~/.open-agent-bridge/local-voice.json is not valid (check provider names, loopback URLs, voice names and launch settings). ${SETUP}`,
    };
  }
}

/** Nothing is listening. A slow, loading or unhealthy server is left alone. */
const refused = (error: unknown) => {
  const cause = (
    error as { cause?: { code?: string; errors?: { code?: string }[] } }
  )?.cause;
  // "localhost" can give one error per address; every one must be a refusal.
  return cause?.errors
    ? cause.errors.length > 0 &&
        cause.errors.every((e) => e?.code === "ECONNREFUSED")
    : cause?.code === "ECONNREFUSED";
};

/**
 * Probe both providers, starting a configured server that is not running. Undefined means
 * ready; otherwise what to wait for or fix.
 */
export async function localVoiceProblem(
  providers: LocalVoiceProviders,
  signal: AbortSignal,
  servers?: Pick<LocalServers, "ensure" | "status">,
) {
  if (!providers.ok) return providers.message;
  const check = async (key: "stt" | "tts", name: string) => {
    try {
      await providers[key].ready(signal);
    } catch (error) {
      const launch = providers.launch?.[key];
      // Only a refusal may start one. Otherwise report on ours, if we have one.
      const state =
        launch && !signal.aborted && refused(error)
          ? servers?.ensure(name, launch)
          : servers?.status(name);
      if (state === "starting")
        return `The local ${name} server is starting. Try again in a moment.`;
      if (state === "unready")
        return `The local ${name} server was started but is still not ready after 2 minutes. Check its address and launch settings in ~/.open-agent-bridge/local-voice.json, or restart the gateway.`;
      if (state === "failed")
        return `The local ${name} server could not be started or stopped unexpectedly. Check its launch settings in ~/.open-agent-bridge/local-voice.json; it can be tried again after 30 seconds.`;
      return `The local ${name} server is not ready. Start it, using the address in ~/.open-agent-bridge/local-voice.json.`;
    }
  };
  const problems = await Promise.all([
    check("stt", "speech-to-text"),
    check("tts", "text-to-speech"),
  ]);
  return problems.filter(Boolean).join(" ") || undefined;
}
