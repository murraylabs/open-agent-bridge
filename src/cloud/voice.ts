import { readFile } from "node:fs/promises";
import { homedir, platform } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { z } from "zod";
import { realpathSync, statSync } from "node:fs";
import { ACP_PROVIDERS, type AcpProvider } from "../acp/types.js";
import {
  createAcpClient,
  DEFAULT_REGISTRY_URL,
  validateLoopbackRegistryUrl,
} from "./acp-client.js";
import {
  clipBytes,
  type Conversation,
  resumeContext,
  TranscriptRecorder,
  VoiceHistory,
} from "./voice-history.js";
import { readCredentials } from "./login.js";
import { VoiceCatalog } from "./voice-catalog.js";
import {
  chunkContextAppend,
  extractDelegation,
  voiceInstructions,
  voiceTarget,
} from "./voice-router.js";
import { formatOverview } from "./voice-queries.js";
import { leadState, leadSummary } from "./voice-lead.js";
import { LeadWire } from "./voice-wire.js";
import { redact, VoiceCallTasks } from "./voice-tasks.js";
import { LocalSpeech } from "./local-voice.js";
import {
  loadLocalVoice,
  localVoiceProblem,
} from "./local-voice-providers.js";
import { LocalServers } from "./local-voice-servers.js";

export const voiceMessage = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("start"),
      connectionId: z.string().uuid(),
      sdp: z.string().startsWith("v=0").max(64000),
      voice: z.enum(["cove", "juniper"]).optional(),
      target: voiceTarget.optional(),
      conversationId: z.string().uuid().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("voice.engines"),
      connectionId: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      type: z.literal("local.start"),
      connectionId: z.string().uuid(),
      voice: z.string().min(1).max(64),
      target: voiceTarget.optional(),
      conversationId: z.string().uuid().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("local.input"),
      connectionId: z.string().uuid(),
      turn: z.string().uuid(),
      seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      pcm: z.string().max(12_800),
      last: z.boolean(),
    })
    .strict(),
  z
    .object({
      type: z.literal("local.interrupt"),
      connectionId: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      type: z.literal("history.list"),
      connectionId: z.string().uuid(),
      cursor: z.number().int().min(0).max(1000).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("history.delete"),
      connectionId: z.string().uuid(),
      conversationId: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      type: z.literal("history.get"),
      connectionId: z.string().uuid(),
      conversationId: z.string().uuid(),
      before: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
      limit: z.number().int().min(1).max(30).optional(),
    })
    .strict(),
  z
    .object({ type: z.literal("catalog.get"), connectionId: z.string().uuid() })
    .strict(),
  ...(["lead.select", "lead.transfer"] as const).map((type) =>
    z
      .object({
        type: z.literal(type),
        connectionId: z.string().uuid(),
        conversationId: z.string().uuid(),
        provider: z.enum(ACP_PROVIDERS),
        modelId: z.string().min(1).max(256),
      })
      .strict(),
  ),
  voiceTarget.extend({
    type: z.literal("task.target"),
    connectionId: z.string().uuid(),
  }),
  z
    .object({
      type: z.literal("task.permission"),
      connectionId: z.string().uuid(),
      sessionId: z.string().uuid(),
      permissionId: z.string().uuid(),
      allow: z.boolean(),
    })
    .strict(),
  z
    .object({
      type: z.literal("task.cancel"),
      connectionId: z.string().uuid(),
      sessionId: z.string().uuid(),
    })
    .strict(),
  z
    .object({ type: z.literal("keepalive"), connectionId: z.string().uuid() })
    .strict(),
  z
    .object({ type: z.literal("end"), connectionId: z.string().uuid() })
    .strict(),
]);
export async function readVoiceAuth(file: string) {
  try {
    const { tokens } = z
      .object({
        tokens: z.object({
          access_token: z.string().min(10),
          account_id: z.string().min(1),
        }),
      })
      .parse(JSON.parse(await readFile(file, "utf8")));
    const claims = JSON.parse(
      Buffer.from(tokens.access_token.split(".")[1]!, "base64url").toString(),
    );
    if (
      typeof claims.exp !== "number" ||
      claims.exp * 1000 < Date.now() + 60000
    )
      throw Error();
    return tokens;
  } catch {
    throw new Error(
      "A current Codex ChatGPT login is required. Sign in with Codex, then restart cloud voice.",
    );
  }
}
export interface CloudVoiceOptions {
  codexAuth?: string;
  registryUrl?: string;
  workspace?: string;
  provider?: string;
  model?: string;
  providers?: string;
}
/** Task settings come only from local CLI flags, never from the browser or voice model. */
export function voiceTaskOptions(options: CloudVoiceOptions) {
  const provider = (value: string) => {
    if (!(ACP_PROVIDERS as readonly string[]).includes(value))
      throw new Error(
        `Unknown provider "${value}". Choose from: ${ACP_PROVIDERS.join(", ")}`,
      );
    return value as AcpProvider;
  };
  const preferred: AcpProvider[] = [
    "antigravity",
    "claude",
    "codex",
    "opencode",
    "pi",
    "devin",
  ];
  const providers = options.providers
    ? [...new Set(options.providers.split(",").map((p) => provider(p.trim())))]
    : preferred;
  const defaultProvider = options.provider
    ? provider(options.provider)
    : undefined;
  if (defaultProvider && !providers.includes(defaultProvider))
    throw new Error("--provider must be included in --providers");
  if (options.model && !defaultProvider)
    throw new Error("--model requires --provider");
  const workspace = realpathSync(options.workspace ?? process.cwd());
  if (!statSync(workspace).isDirectory())
    throw new Error("--workspace must be a directory");
  return {
    registryUrl: validateLoopbackRegistryUrl(
      options.registryUrl ?? DEFAULT_REGISTRY_URL,
    ),
    workspace,
    providers,
    provider: defaultProvider,
    modelId: options.model,
  };
}
export async function cloudVoice(
  options: CloudVoiceOptions,
  handleSignals = true,
) {
  const config = voiceTaskOptions(options);
  const credentials = await readCredentials();
  if (!credentials) throw new Error("Run oab cloud login first.");
  const authFile = options.codexAuth ?? join(homedir(), ".codex", "auth.json");
  // Only GPT Live calls need this login; local voice and history work without it.
  await readVoiceAuth(authFile).catch(() =>
    console.log(
      "GPT Live is unavailable until you sign in with Codex. Local voice and history still work.",
    ),
  );
  const url = new URL("/api/device/voice", credentials.serviceUrl);
  url.protocol = "wss:";
  const client = createAcpClient(
    config.registryUrl,
    `cloud-voice:${credentials.device.id}`,
  );
  const shutdown = new AbortController();
  // Started on the first engine check or local call, never at launch.
  const speechServers = new LocalServers();
  const catalog = new VoiceCatalog(
    client,
    config.providers,
    config.workspace,
    shutdown.signal,
  );
  const taskConfig = {
    ...config,
    gateway: { name: credentials.device.name, platform: platform() },
  };
  const history = new VoiceHistory(credentials.device.id, (text) =>
    redact(text, config.workspace),
  );
  console.log(`Voice tasks run in ${config.workspace}`);
  try {
    await client.sessions();
    void catalog.ensureAll(() => void active?.tasks.publishCatalog());
  } catch {
    console.error(
      `Local gateway is not reachable at ${config.registryUrl}. Start it with: oab registry start. Voice tasks are unavailable until then.`,
    );
  }
  let stopping = false,
    relay: WebSocket | undefined,
    reconnect: ReturnType<typeof setTimeout> | undefined;
  let active:
    | {
        id: string;
        abort: AbortController;
        socket?: WebSocket;
        local?: LocalSpeech;
        lastPing: number;
        started: number;
        timer: ReturnType<typeof setInterval>;
        tasks: VoiceCallTasks;
        say: (delegationId: string | undefined, text: string) => void;
        recorder: TranscriptRecorder;
        finish: () => void;
        finished: Promise<void>;
        conversationId: string;
        conversationTarget: (target: z.infer<typeof voiceTarget>) => void;
      }
    | undefined;
  // The previous call may still be receiving its final transcript.
  let closing: { done: Promise<void>; finish: () => void } | undefined;
  const send = (m: unknown) => {
    if (relay?.readyState === WebSocket.OPEN && relay.bufferedAmount < 256000)
      relay.send(JSON.stringify(m));
  };
  const end = () => {
    const call = active;
    if (!call) return;
    active = undefined;
    clearInterval(call.timer);
    call.abort.abort();
    call.local?.close();
    closing = { done: call.finished, finish: call.finish };
    if (call.socket?.readyState === WebSocket.OPEN) {
      call.socket.send(JSON.stringify({ type: "session.close" }));
      setTimeout(() => {
        call.finish();
        call.socket?.close(1000, "Voice ended");
      }, 1500).unref();
    } else {
      call.socket?.terminate();
      call.finish();
    }
    send({ type: "ended", connectionId: call.id });
  };
  /** Claim the single call slot, whichever the engine, and load its conversation. */
  const open = (
    id: string,
    engine: "gpt-live" | "local",
    voice: "cove" | "juniper" | undefined,
    target?: z.infer<typeof voiceTarget>,
    conversationId?: string,
  ) => {
    if (active) {
      send({ type: "error", connectionId: id });
      return;
    }
    const conversation: Conversation | undefined = conversationId
      ? history.load(conversationId)
      : history.create();
    if (!conversation) {
      send({
        type: "history.error",
        connectionId: id,
        message:
          "That conversation is no longer on this gateway. Start a new conversation.",
      });
      send({ type: "error", connectionId: id });
      return;
    }
    // An omitted target keeps the saved choice; an explicit empty one clears it.
    if (conversationId) target ??= conversation.data.target;
    // Pinned for the life of the chat, so a restart or a changed --workspace cannot move it.
    conversation.data.workspace ??= config.workspace;
    const recorder = new TranscriptRecorder(conversation, (caption) => {
      if (active?.id !== id || active.recorder !== recorder) return;
      const { role, turn, text, final } = caption;
      if (!final)
        send({
          type: "caption",
          connectionId: id,
          role,
          turn,
          text: text.slice(0, 4000),
        });
      // A separate type, so an older relay drops it instead of repeating the turn.
      // An oversized turn keeps its live fragments.
      else if (Buffer.byteLength(JSON.stringify(text)) <= 12_000)
        send({ type: "caption.final", connectionId: id, role, turn, text });
    });
    let resolveFinished = () => {};
    const finished = new Promise<void>((resolve) => {
      resolveFinished = resolve;
    });
    const finish = () => {
      try {
        recorder.close();
      } catch {
        console.error("Could not save the end of the voice transcript.");
      }
      resolveFinished();
    };
    const previous = closing?.done;
    const abort = new AbortController();
    const say = (delegationId: string | undefined, text: string) => {
      if (engine === "local") {
        if (active !== call) return;
        // The caption is what was meant to be said; the speech drops IDs and markup.
        const caption = clipBytes(text.slice(0, 4000), 11_000);
        record("assistant", caption);
        call.local?.say(text);
        return;
      }
      const socket = call.socket;
      if (active !== call || socket?.readyState !== WebSocket.OPEN) return;
      for (const chunk of chunkContextAppend(text))
        socket.send(
          JSON.stringify({
            type: delegationId
              ? "delegation.context.append"
              : "session.context.append",
            ...(delegationId ? { delegation_item_id: delegationId } : {}),
            channel: "speakable",
            content: [{ type: "input_text", text: chunk }],
          }),
        );
    };
    const record = (role: "user" | "assistant", transcript: string) => {
      try {
        recorder.handle({
          type: "turn.done",
          turn: { id: randomUUID(), role, transcript },
        });
      } catch {
        console.error("Could not save the voice transcript.");
      }
    };
    const call = {
      id,
      abort,
      say,
      record,
      local: undefined as LocalSpeech | undefined,
      recorder,
      finish,
      finished,
      conversationId: conversation.id,
      conversationTarget: (next: z.infer<typeof voiceTarget>) => {
        conversation.setOptions(voice, next);
        target = next;
        try {
          conversation.save();
        } catch {
          console.error("Could not save the voice task target.");
        }
      },
      tasks: new VoiceCallTasks({
        conversation,
        client,
        catalog,
        config: taskConfig,
        connectionId: id,
        signal: abort.signal,
        say,
        plain: engine === "local",
        emit: (message) => {
          if (active === call) send({ ...message, connectionId: id });
        },
      }),
      lastPing: performance.now(),
      started: performance.now(),
      timer: setInterval(() => {
        if (
          performance.now() - call.lastPing > 45000 ||
          (engine === "gpt-live" && performance.now() - call.started > 600000)
        )
          end();
      }, 5000),
      socket: undefined as WebSocket | undefined,
    };
    active = call;
    call.tasks.setTarget(target);
    // Read through: a Deck choice may change it while the engine is still connecting.
    return { call, conversation, previous, target: () => target };
  };
  const start = async (
    id: string,
    sdp: string,
    voice: "cove" | "juniper" = "cove",
    requested?: z.infer<typeof voiceTarget>,
    conversationId?: string,
  ) => {
    const opened = open(id, "gpt-live", voice, requested, conversationId);
    if (!opened) return;
    const { call, conversation, previous } = opened;
    try {
      await previous;
      const auth = await readVoiceAuth(authFile);
      const headers = {
        Authorization: `Bearer ${auth.access_token}`,
        "chatgpt-account-id": auth.account_id,
        "OpenAI-Alpha": "quicksilver=v2",
        "session-id": randomUUID(),
        "thread-id": randomUUID(),
        "x-session-id": randomUUID(),
      };
      // The Deck choice becomes the lead now, before the voice model is told about it. Only
      // an absent lead is ever set; a rejected choice leaves the chat to ask at first work.
      const unused = await wire.offerTarget(
        conversation,
        opened.target(),
        call.abort.signal,
      );
      // A slow local registry must not delay audio setup.
      const quick = AbortSignal.any([
        call.abort.signal,
        AbortSignal.timeout(1500),
      ]);
      const [sessions, everything] = await Promise.all([
        call.tasks.sessions(quick).catch(() => []),
        client.allSessions(quick).catch(() => undefined),
      ]);
      const overview = formatOverview(
        {
          ...taskConfig.gateway,
          workspace: conversation.data.workspace ?? config.workspace,
          providers: config.providers,
          provider: config.provider,
          modelId: config.modelId,
        },
        everything,
        (text, max) => redact(text, config.workspace).slice(0, max),
        conversation.data.linkedSessionIds.length,
      );
      const prior = conversationId ? resumeContext(conversation) : undefined;
      const result = await fetch(
        "https://chatgpt.com/backend-api/codex/realtime/calls?intent=quicksilver&architecture=avas",
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.any([
            call.abort.signal,
            AbortSignal.timeout(30000),
          ]),
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            sdp,
            session: {
              model: "gpt-live-1.1-codex",
              audio: { output: { voice } },
              delegation: { type: "client" },
              instructions: [
                voiceInstructions(
                  catalog.models(),
                  config.providers,
                  sessions,
                  overview,
                  leadSummary(conversation),
                ),
                prior?.instructions,
              ]
                .filter(Boolean)
                .join("\n"),
              ...(prior?.initialItems.length
                ? { initial_items: prior.initialItems }
                : {}),
            },
          }),
        },
      );
      if (!result.ok) {
        await result.body?.cancel();
        throw new Error(
          `ChatGPT voice rejected the session (HTTP ${result.status}). Check your Codex login and subscription access.`,
        );
      }
      const callId =
        (result.headers.get("location") ?? "")
          .split("/")
          .find((s) => /^rtc_[\w-]+$/.test(s) || /^[a-f0-9-]{36}$/i.test(s)) ??
        result.headers.get("openai-session-id");
      if (!callId || !/^[A-Za-z0-9_-]{1,128}$/.test(callId))
        throw new Error("Voice response has no valid session identifier.");
      // Adopt the sideband even if the browser disconnected during allocation, so it can be closed.
      const socket = new WebSocket(`wss://api.openai.com/v1/live/${callId}`, {
        headers,
        handshakeTimeout: 15000,
        maxPayload: 1048576,
      });
      call.socket = socket;
      socket.on("error", () => {
        if (active === call) {
          console.error("Voice control connection failed.");
          end();
        }
      });
      socket.on("close", () => {
        if (active === call) end();
        call.finish();
      });
      socket.on("message", (raw, binary) => {
        if (binary) return;
        try {
          const e = JSON.parse(raw.toString());
          // Record even after ending: the final turn arrives while closing.
          try {
            call.recorder.handle(e);
          } catch {
            console.error("Could not save the voice transcript.");
          }
          if (e.type === "session.closed") call.finish();
          if (active !== call) return;
          if (e.type === "session.closed") end();
          else {
            const delegation = extractDelegation(e);
            if (delegation)
              void call.tasks.delegation(delegation.id, delegation.text);
          }
        } catch {
          /* Ignore malformed upstream frames; never log raw frames. */
        }
      });
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", () =>
          reject(new Error("Voice control connection failed.")),
        );
        socket.once("close", () =>
          reject(new Error("Voice control connection closed.")),
        );
      });
      if (active !== call) {
        socket.send(JSON.stringify({ type: "session.close" }));
        socket.close(1000, "Cancelled");
        return;
      }
      const answer = await result.text();
      if (answer.length > 64000 || !answer.startsWith("v=0"))
        throw new Error("Invalid voice connection response.");
      conversation.setOptions(voice, opened.target());
      conversation.save();
      history.prune(conversation.id);
      send({
        type: "conversation.started",
        connectionId: id,
        conversationId: conversation.id,
        resumed: Boolean(conversationId),
      });
      send({ type: "answer", connectionId: id, sdp: answer });
      console.log("Subscription voice connected (maximum 10 minutes).");
      void call.tasks.publishCatalog();
      void call.tasks.attach();
      if (unused)
        send({ ...leadState(conversation, unused), connectionId: id });
      void catalog.ensureAll(() => void call.tasks.publishCatalog());
    } catch (error) {
      if (active === call) {
        console.error(
          error instanceof Error && !error.message.includes("Bearer")
            ? error.message
            : "Voice connection failed.",
        );
        send({ type: "error", connectionId: id });
        end();
      }
    }
  };
  /** Audio frames are never dropped: wait for the socket to drain, or give up the speech. */
  const deliver = async (message: object, signal: AbortSignal) => {
    for (let waited = 0; (relay?.bufferedAmount ?? 0) >= 128_000; waited++) {
      if (waited >= 100) throw new Error("The Deck connection is too slow.");
      await new Promise((resolve) => setTimeout(resolve, 100));
      signal.throwIfAborted();
    }
    if (relay?.readyState !== WebSocket.OPEN) throw new Error("Disconnected");
    relay.send(JSON.stringify(message));
  };
  const startLocal = async (
    m: Extract<z.infer<typeof voiceMessage>, { type: "local.start" }>,
  ) => {
    const id = m.connectionId;
    const refuse = (message: string) => {
      send({
        type: "local.state",
        connectionId: id,
        state: "error",
        message: message.slice(0, 500),
      });
      send({ type: "error", connectionId: id });
    };
    // Boolean(): a plain check would narrow `active` for the rest of this function.
    if (Boolean(active))
      return refuse("Another voice call is active on this gateway. End it first.");
    const opened = open(id, "local", undefined, m.target, m.conversationId);
    if (!opened) return;
    const { call, conversation, previous } = opened;
    try {
      await previous;
      const providers = await loadLocalVoice();
      const problem = await localVoiceProblem(
        providers,
        call.abort.signal,
        speechServers,
      );
      if (active !== call) return;
      if (problem || !providers.ok) {
        refuse(problem ?? "Local voice is unavailable.");
        return end();
      }
      if (!providers.tts.voices.some((v) => v.id === m.voice)) {
        refuse("That voice is not configured on this gateway.");
        return end();
      }
      const unused = await wire.offerTarget(
        conversation,
        opened.target(),
        call.abort.signal,
      );
      if (active !== call) return;
      conversation.setOptions(undefined, opened.target());
      conversation.save();
      history.prune(conversation.id);
      call.local = new LocalSpeech({
        stt: providers.stt,
        tts: providers.tts,
        voice: m.voice,
        send: (message) => {
          if (active === call) send({ ...message, connectionId: id });
        },
        deliver: (message, signal) =>
          deliver({ ...message, connectionId: id }, signal),
        heard: async (turn, text) => {
          if (active !== call) return;
          call.record("user", text);
          await call.tasks.delegation(turn, text);
        },
      });
      send({
        type: "conversation.started",
        connectionId: id,
        conversationId: conversation.id,
        resumed: Boolean(m.conversationId),
      });
      send({ ...leadState(conversation, unused), connectionId: id });
      // A slow local registry must not delay readiness.
      await Promise.race([
        call.tasks.publishCatalog(),
        new Promise((resolve) => setTimeout(resolve, 1500).unref()),
      ]);
      if (active !== call) return;
      send({ type: "local.ready", connectionId: id });
      call.local.start();
      console.log("Local voice connected.");
      void call.tasks.attach();
      void catalog.ensureAll(() => void call.tasks.publishCatalog());
    } catch {
      if (active === call) {
        console.error("Local voice connection failed.");
        refuse("Local voice could not be started.");
        end();
      }
    }
  };
  const engines = async (connectionId: string) => {
    const login = await readVoiceAuth(authFile).then(
      () => true,
      () => false,
    );
    const providers = await loadLocalVoice();
    const problem = await localVoiceProblem(
      providers,
      shutdown.signal,
      speechServers,
    );
    send({
      type: "voice.engines",
      connectionId,
      engines: [
        {
          id: "gpt-live",
          name: "GPT Live",
          available: login,
          message: login
            ? "Codex login available. Subscription access is only confirmed when a call starts."
            : "Sign in with Codex on the gateway computer to use GPT Live.",
          voices: [
            { id: "cove", name: "Cove" },
            { id: "juniper", name: "Juniper" },
          ],
        },
        {
          id: "local",
          name: "Local voice",
          available: !problem,
          ...(problem ? { message: problem.slice(0, 500) } : {}),
          voices: providers.ok ? providers.tts.voices : [],
        },
      ],
    });
  };
  const browse = async (
    m: Extract<
      z.infer<typeof voiceMessage>,
      { type: "history.list" | "history.get" | "history.delete" }
    >,
  ) => {
    await closing?.done;
    const reply = (message: object) =>
      send({ ...message, connectionId: m.connectionId });
    try {
      if (m.type === "history.list") return reply(history.list(m.cursor));
      if (m.type === "history.delete") {
        if (active?.conversationId === m.conversationId)
          return reply({
            type: "history.error",
            message: "End the call before deleting its conversation.",
          });
        if (!history.delete(m.conversationId))
          return reply({
            type: "history.error",
            message: "That conversation is no longer on this gateway.",
          });
        console.log("Voice conversation deleted.");
        return reply({
          type: "history.deleted",
          conversationId: m.conversationId,
        });
      }
      const conversation = history.load(m.conversationId);
      if (conversation) reply(conversation.page(m.before, m.limit));
      else
        reply({
          type: "history.error",
          message: "That conversation is no longer on this gateway.",
        });
    } catch {
      reply({
        type: "history.error",
        message: "Conversation history could not be read.",
      });
    }
  };
  const wire = new LeadWire({
    history,
    catalog,
    client,
    workspace: config.workspace,
    signal: shutdown.signal,
    active: () => active,
    closing: () => closing?.done,
    send: (m) => send(m),
    clean: (text, max) => redact(text, config.workspace).slice(0, max),
  });
  let attempts = 0;
  const connect = () => {
    relay = new WebSocket(url, {
      headers: {
        Authorization: `Bearer ${credentials.token}`,
        "X-Device-ID": credentials.device.id,
      },
      handshakeTimeout: 15000,
      maxPayload: 70000,
    });
    relay.on("open", () => {
      attempts = 0;
      console.log(
        "Agent Deck voice ready. Open your deck and select Talk. Ctrl+C stops voice access.",
      );
    });
    relay.on("unexpected-response", (_req, res) => {
      res.resume();
      console.error(`Deck connection rejected (HTTP ${res.statusCode}).`);
      stopping = true;
      speechServers.stop();
      relay?.terminate();
    });
    relay.on("error", () => {
      /* close handles reconnect; do not print credential-bearing objects */
    });
    relay.on("message", (raw, binary) => {
      if (binary) return;
      try {
        const m = voiceMessage.parse(JSON.parse(raw.toString()));
        if (m.type === "start")
          void start(
            m.connectionId,
            m.sdp,
            m.voice,
            m.target,
            m.conversationId,
          );
        else if (m.type === "local.start") void startLocal(m);
        else if (m.type === "voice.engines") void engines(m.connectionId);
        else if (m.type === "catalog.get")
          void wire.sendCatalog(m.connectionId);
        else if (m.type === "lead.select" || m.type === "lead.transfer")
          void wire.changeLead(m);
        else if (
          m.type === "history.list" ||
          m.type === "history.get" ||
          m.type === "history.delete"
        )
          void browse(m);
        else if (active?.id === m.connectionId) {
          if (m.type === "end") end();
          else if (m.type === "local.input") active.local?.input(m);
          else if (m.type === "local.interrupt") active.local?.interrupt();
          else if (m.type === "keepalive") active.lastPing = performance.now();
          else if (m.type === "task.target") {
            const { type: _, connectionId: __, ...target } = m;
            active.tasks.setTarget(target);
            active.conversationTarget(target);
          } else if (m.type === "task.cancel")
            void active.tasks.cancel(m.sessionId);
          else if (m.type === "task.permission")
            void active.tasks.permission(m.sessionId, m.permissionId, m.allow);
        }
      } catch {
        console.error("Invalid Deck voice message rejected.");
      }
    });
    relay.on("close", () => {
      end();
      if (!stopping) {
        console.log(
          "Deck disconnected; reconnecting. Active calls are not resumed automatically.",
        );
        reconnect = setTimeout(
          connect,
          Math.min(30000, 1000 * 2 ** Math.min(attempts++, 5)),
        );
      }
    });
  };
  const stop = () => {
    stopping = true;
    shutdown.abort();
    speechServers.stop();
    if (reconnect) clearTimeout(reconnect);
    end();
    // Save partial text now; the process may exit before the provider replies.
    closing?.finish();
    relay?.close(1000, "Gateway stopped");
    setTimeout(() => relay?.terminate(), 2000).unref();
  };
  if (handleSignals) {
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  }
  connect();
  return stop;
}
