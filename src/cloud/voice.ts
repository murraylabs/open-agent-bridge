import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { z } from "zod";
import { readCredentials } from "./login.js";

export const voiceMessage = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("start"),
      connectionId: z.string().uuid(),
      sdp: z.string().startsWith("v=0").max(64000),
      voice: z.enum(["cove", "juniper"]).optional(),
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
export async function cloudVoice(options: { codexAuth?: string }) {
  const credentials = await readCredentials();
  if (!credentials) throw new Error("Run oab cloud login first.");
  const authFile = options.codexAuth ?? join(homedir(), ".codex", "auth.json");
  await readVoiceAuth(authFile);
  const url = new URL("/api/device/voice", credentials.serviceUrl);
  url.protocol = "wss:";
  let stopping = false,
    relay: WebSocket | undefined,
    reconnect: ReturnType<typeof setTimeout> | undefined;
  let active:
    | {
        id: string;
        abort: AbortController;
        socket?: WebSocket;
        lastPing: number;
        started: number;
        timer: ReturnType<typeof setInterval>;
      }
    | undefined;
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
    if (call.socket?.readyState === WebSocket.OPEN) {
      call.socket.send(JSON.stringify({ type: "session.close" }));
      setTimeout(() => call.socket?.close(1000, "Voice ended"), 1500).unref();
    } else call.socket?.terminate();
    send({ type: "ended", connectionId: call.id });
  };
  const start = async (
    id: string,
    sdp: string,
    voice: "cove" | "juniper" = "cove",
  ) => {
    if (active) {
      send({ type: "error", connectionId: id });
      return;
    }
    const call = {
      id,
      abort: new AbortController(),
      lastPing: performance.now(),
      started: performance.now(),
      timer: setInterval(() => {
        if (
          performance.now() - call.lastPing > 45000 ||
          performance.now() - call.started > 600000
        )
          end();
      }, 5000),
      socket: undefined as WebSocket | undefined,
    };
    active = call;
    try {
      const auth = await readVoiceAuth(authFile);
      const headers = {
        Authorization: `Bearer ${auth.access_token}`,
        "chatgpt-account-id": auth.account_id,
        "OpenAI-Alpha": "quicksilver=v2",
        "session-id": randomUUID(),
        "thread-id": randomUUID(),
        "x-session-id": randomUUID(),
      };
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
              instructions:
                "You are the voice assistant in Agent Deck. Speak naturally and concisely. This preview supports conversation only. You cannot execute tasks, inspect files or access gateways yet. Explain that honestly if asked; never claim work was started or completed. You have no access to prior ChatGPT conversations or memories.",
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
      });
      socket.on("message", (raw, binary) => {
        if (binary || active !== call) return;
        try {
          const e = JSON.parse(raw.toString());
          if (
            e.type === "input_transcript.added" ||
            e.type === "output_transcript.added"
          ) {
            if (typeof e.item?.text === "string")
              send({
                type: "caption",
                connectionId: id,
                role: e.type.startsWith("input") ? "user" : "assistant",
                text: e.item.text.slice(0, 4000),
              });
          } else if (e.type === "session.closed") end();
          else if (
            e.type === "delegation.created" &&
            typeof e.item?.id === "string"
          ) {
            socket.send(
              JSON.stringify({
                type: "delegation.context.append",
                delegation_item_id: e.item.id,
                channel: "speakable",
                content: [
                  {
                    type: "input_text",
                    text: "No task was executed. Remote task execution is not available in this voice preview.",
                  },
                ],
              }),
            );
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
      send({ type: "answer", connectionId: id, sdp: answer });
      console.log("Subscription voice connected (maximum 10 minutes).");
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
      relay?.terminate();
    });
    relay.on("error", () => {
      /* close handles reconnect; do not print credential-bearing objects */
    });
    relay.on("message", (raw, binary) => {
      if (binary) return;
      try {
        const m = voiceMessage.parse(JSON.parse(raw.toString()));
        if (m.type === "start") void start(m.connectionId, m.sdp, m.voice);
        else if (active?.id === m.connectionId) {
          if (m.type === "end") end();
          else active.lastPing = performance.now();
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
    if (reconnect) clearTimeout(reconnect);
    end();
    relay?.close(1000, "Gateway stopped");
    setTimeout(() => relay?.terminate(), 2000).unref();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  connect();
}
