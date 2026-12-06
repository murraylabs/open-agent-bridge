import { describe, expect, it, vi } from "vitest";
import { startGateway } from "../cli/commands/start.js";

function setup(existing = false, paired = true) {
  const server = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}) };
  const voiceStop = vi.fn();
  const deps = {
    paired: vi.fn(async () => paired),
    available: vi.fn(async () => existing),
    registry: vi.fn(async () => server),
    voice: vi.fn(async () => voiceStop),
    log: vi.fn(),
  };
  const controller = new AbortController();
  return { deps, server, voiceStop, controller };
}
const options = { workspace: process.cwd(), port: "5111" };
describe("combined gateway start", () => {
  it("starts both services, forwards workspace/options and stops only once", async () => {
    const { deps, server, voiceStop, controller } = setup();
    const app = await startGateway({ ...options, provider: "claude", model: "sonnet" }, controller.signal, deps);
    expect(server.start).toHaveBeenCalledOnce();
    expect(deps.voice).toHaveBeenCalledWith(expect.objectContaining({
      workspace: expect.any(String), registryUrl: "http://localhost:5111", provider: "claude", model: "sonnet",
    }));
    controller.abort();
    await app.stop();
    await app.stop();
    expect(voiceStop).toHaveBeenCalledOnce();
    expect(server.stop).toHaveBeenCalledOnce();
  });
  it("never stops an existing registry", async () => {
    const { deps, server, voiceStop, controller } = setup(true);
    const app = await startGateway(options, controller.signal, deps);
    await app.stop();
    expect(deps.registry).not.toHaveBeenCalled();
    expect(server.stop).not.toHaveBeenCalled();
    expect(voiceStop).toHaveBeenCalledOnce();
  });
  it("keeps the registry usable when unpaired", async () => {
    const { deps, server, controller } = setup(false, false);
    const app = await startGateway(options, controller.signal, deps);
    expect(server.start).toHaveBeenCalledOnce();
    expect(deps.voice).not.toHaveBeenCalled();
    expect(deps.log).toHaveBeenCalledWith(expect.stringContaining("cloud login"));
    await app.stop();
  });
  it("--no-voice never reads credentials or starts voice", async () => {
    const { deps, controller } = setup();
    const app = await startGateway({ ...options, voice: false }, controller.signal, deps);
    expect(deps.paired).not.toHaveBeenCalled();
    expect(deps.voice).not.toHaveBeenCalled();
    await app.stop();
  });
  it("rolls back its registry if voice startup fails", async () => {
    const { deps, server, controller } = setup();
    deps.voice.mockRejectedValueOnce(new Error("Missing Codex login"));
    await expect(startGateway(options, controller.signal, deps)).rejects.toThrow("Missing Codex login");
    expect(server.stop).toHaveBeenCalledOnce();
  });
  it("leaves a reused registry alone if voice startup fails", async () => {
    const { deps, server, controller } = setup(true);
    deps.voice.mockRejectedValueOnce(new Error("Missing Codex login"));
    await expect(startGateway(options, controller.signal, deps)).rejects.toThrow();
    expect(server.stop).not.toHaveBeenCalled();
  });
  it("cleans up cancellation during voice startup", async () => {
    const { deps, server, voiceStop, controller } = setup();
    deps.voice.mockImplementationOnce(async () => { controller.abort(); return voiceStop; });
    await startGateway(options, controller.signal, deps);
    expect(voiceStop).toHaveBeenCalledOnce();
    expect(server.stop).toHaveBeenCalledOnce();
  });
  it("does not connect voice if cancelled during registry startup", async () => {
    const { deps, server, controller } = setup();
    server.start.mockImplementationOnce(async () => { controller.abort(); });
    await startGateway(options, controller.signal, deps);
    expect(deps.voice).not.toHaveBeenCalled();
    expect(server.stop).toHaveBeenCalledOnce();
  });
  it("rejects bad options before touching services", async () => {
    for (const bad of [{ ...options, port: "0" }, { ...options, port: "4999junk" }, { ...options, port: "65536" }, { ...options, workspace: undefined }, { ...options, model: "sonnet" }]) {
      const { deps, controller } = setup();
      await expect(startGateway(bad, controller.signal, deps)).rejects.toThrow();
      expect(deps.registry).not.toHaveBeenCalled();
      expect(deps.voice).not.toHaveBeenCalled();
    }
  });
  it("does not start anything when health identifies a different service", async () => {
    const { deps, controller } = setup();
    deps.available.mockRejectedValueOnce(new Error("Unrecognised service"));
    await expect(startGateway(options, controller.signal, deps)).rejects.toThrow("Unrecognised service");
    expect(deps.registry).not.toHaveBeenCalled();
    expect(deps.voice).not.toHaveBeenCalled();
  });
});
