import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  type LocalVoiceProviders,
  localVoiceProblem,
} from "./local-voice-providers.js";
import { launchSchema, LocalServers } from "./local-voice-servers.js";

const launch = { command: "/opt/private/bin/server", args: ["--port", "1"] };

function fake() {
  const children: (EventEmitter & { kill: ReturnType<typeof vi.fn> })[] = [];
  const spawn = vi.fn((_command: string, _args: string[], _options: object) => {
    const child = Object.assign(new EventEmitter(), { kill: vi.fn(() => true) });
    children.push(child);
    return child;
  });
  let now = 0;
  const servers = new LocalServers(spawn as any, () => now);
  return { servers, spawn, children, advance: (ms: number) => (now += ms) };
}
const refusal = () =>
  Promise.reject(
    new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }),
  );
const providers = (
  stt: () => Promise<void>,
  tts: () => Promise<void> = async () => {},
): LocalVoiceProviders => ({
  ok: true,
  launch: { stt: launch, tts: launch },
  stt: { ready: stt, transcribe: async () => "" },
  tts: { voices: [], ready: tts, synthesize: async () => Buffer.alloc(0) },
});
const signal = () => new AbortController().signal;

describe("managed speech servers", () => {
  it("takes only an absolute command and bounded separate arguments", () => {
    expect(launchSchema.safeParse(launch).success).toBe(true);
    for (const bad of [
      { command: "pocket-tts", args: [] },
      { command: "~/bin/x", args: [] },
      { command: "/x", args: "serve --port 1" },
      { command: "/x", args: ["a\0"] },
      { command: "/x", args: Array(65).fill("a") },
      { command: "/x", args: ["a".repeat(1001)] },
      { ...launch, env: { A: "b" } },
      { ...launch, shell: true },
    ])
      expect(launchSchema.safeParse(bad).success).toBe(false);
  });

  it("reuses a listening server and never starts or stops it", async () => {
    const { servers, spawn } = fake();
    expect(
      await localVoiceProblem(providers(async () => {}), signal(), servers),
    ).toBeUndefined();
    // Loading, slow or unhealthy is still somebody listening.
    for (const error of [new Error("HTTP 503"), new DOMException("", "TimeoutError")])
      expect(
        await localVoiceProblem(
          providers(() => Promise.reject(error)),
          signal(),
          servers,
        ),
      ).toContain("not ready");
    servers.stop();
    expect(spawn).not.toHaveBeenCalled();
  });

  it("starts once for concurrent checks, without a shell, and reports warming", async () => {
    const { servers, spawn, children } = fake();
    const check = () =>
      localVoiceProblem(providers(refusal), signal(), servers);
    const results = await Promise.all([check(), check(), check()]);
    expect(results.every((r) => r?.includes("is starting"))).toBe(true);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith(launch.command, launch.args, {
      shell: false,
      windowsHide: true,
      stdio: "ignore",
    });
    // The other one was already running: only ours is stopped.
    servers.stop();
    servers.stop();
    expect(children).toHaveLength(1);
    expect(children[0]!.kill.mock.calls).toEqual([["SIGTERM"]]);
  });

  it("force-stops an owned server that ignores the request, but not an exited one", () => {
    vi.useFakeTimers();
    try {
      const { servers, children } = fake();
      servers.ensure("a", launch);
      servers.ensure("b", launch);
      servers.stop();
      children[1]!.emit("exit", null, "SIGTERM");
      vi.advanceTimersByTime(3000);
      expect(children[0]!.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
      expect(children[1]!.kill.mock.calls).toEqual([["SIGTERM"]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits 30 seconds after an exit or missing binary and never logs paths", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { servers, spawn, children, advance } = fake();
    servers.ensure("speech-to-text", launch);
    children[0]!.emit(
      "error",
      Object.assign(new Error(`spawn ${launch.command} ENOENT`), {
        code: "ENOENT",
      }),
    );
    const message = await localVoiceProblem(
      providers(refusal),
      signal(),
      servers,
    );
    expect(message).toContain("could not be started");
    expect(message).not.toContain("/opt/private");
    advance(29_000);
    expect(servers.ensure("speech-to-text", launch)).toBe("failed");
    expect(spawn).toHaveBeenCalledTimes(1);
    advance(1000);
    expect(servers.ensure("speech-to-text", launch)).toBe("starting");
    children[1]!.emit("exit", 1, null);
    expect(servers.ensure("speech-to-text", launch)).toBe("failed");
    // Corrected settings need not wait for the cooldown.
    const fixed = { ...launch, args: [] };
    expect(servers.ensure("speech-to-text", fixed)).toBe("starting");
    expect(JSON.stringify(log.mock.calls)).not.toContain("/opt/private");
    spawn.mockImplementationOnce(() => {
      throw Object.assign(new Error(launch.command), { code: "EACCES" });
    });
    expect(servers.ensure("text-to-speech", launch)).toBe("failed");
    expect(JSON.stringify(log.mock.calls)).not.toContain("/opt/private");
    log.mockRestore();
  });

  it("treats a multi-address failure as refused only when every address refused", async () => {
    for (const [codes, spawns] of [
      [["ECONNREFUSED", "ECONNREFUSED"], 1],
      [["ECONNREFUSED", "ETIMEDOUT"], 0],
      [[], 0],
    ] as const) {
      const { servers, spawn } = fake();
      // Node's AggregateError also copies the first error's code onto itself.
      const cause = Object.assign(
        new AggregateError(codes.map((code) => ({ code }))),
        { code: "ECONNREFUSED" },
      );
      await localVoiceProblem(
        providers(() =>
          Promise.reject(new TypeError("fetch failed", { cause })),
        ),
        signal(),
        servers,
      );
      expect(spawn).toHaveBeenCalledTimes(spawns);
    }
  });

  it("stops saying starting after 120 seconds, without restarting", async () => {
    const { servers, spawn, children, advance } = fake();
    const check = (ready: () => Promise<void>) =>
      localVoiceProblem(providers(ready), signal(), servers);
    const loading = () => Promise.reject(new Error("HTTP 503"));
    const slow = () => Promise.reject(new DOMException("", "TimeoutError"));
    await check(refusal);
    advance(120_000);
    for (const ready of [refusal, loading, slow])
      expect(await check(ready)).toContain("is starting");
    advance(1);
    for (const ready of [refusal, loading, slow]) {
      const message = await check(ready);
      expect(message).toContain("still not ready");
      expect(message).not.toContain("Start it");
    }
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(children[0]!.kill).not.toHaveBeenCalled();
    // It may still come up late.
    expect(await check(async () => {})).toBeUndefined();
  });

  it("replaces changed settings only after the old process has exited", () => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { servers, spawn, children, advance } = fake();
      const changed = { ...launch, args: ["--port", "2"] };
      servers.ensure("a", launch);
      expect(servers.ensure("a", changed)).toBe("starting");
      expect(servers.ensure("a", changed)).toBe("starting");
      // Changing back does not revive a process already told to stop.
      expect(servers.ensure("a", launch)).toBe("starting");
      expect(children[0]!.kill.mock.calls).toEqual([["SIGTERM"]]);
      vi.advanceTimersByTime(3000);
      expect(children[0]!.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
      advance(120_001);
      expect(servers.ensure("a", changed)).toBe("unready");
      expect(spawn).toHaveBeenCalledTimes(1);
      children[0]!.emit("exit", null, "SIGKILL");
      // Nothing starts until the next check.
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(servers.ensure("a", changed)).toBe("starting");
      expect(spawn).toHaveBeenCalledTimes(2);
      expect(spawn.mock.calls[1]![1]).toEqual(changed.args);
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      vi.useRealTimers();
    }
  });

  it("handles a really missing binary without crashing", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const servers = new LocalServers();
    servers.ensure("speech-to-text", {
      command: "/nonexistent/oab-speech-server",
      args: [],
    });
    await vi.waitFor(() => expect(log).toHaveBeenCalled());
    expect(log.mock.calls[0]![0]).toBe(
      "The local speech-to-text server could not be run (ENOENT).",
    );
    servers.stop();
    log.mockRestore();
  });

  it("starts nothing after shutdown or an ended call", async () => {
    const { servers, spawn } = fake();
    const ended = new AbortController();
    ended.abort();
    await localVoiceProblem(providers(refusal), ended.signal, servers);
    let fail = () => {};
    const pending = localVoiceProblem(
      providers(
        () =>
          new Promise<void>((_, reject) => {
            fail = () => void refusal().catch(reject);
          }),
      ),
      signal(),
      servers,
    );
    servers.stop();
    fail();
    await pending;
    expect(spawn).not.toHaveBeenCalled();
  });
});
