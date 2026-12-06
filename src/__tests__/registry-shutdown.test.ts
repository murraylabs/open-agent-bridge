import { describe, expect, it, vi } from "vitest";
import { RegistryServer } from "../registry/server.js";

vi.mock("../registry/channel-store.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../registry/channel-store.js")>();
  return { ChannelStore: class extends original.ChannelStore {
    constructor() { super(":memory:"); }
  } };
});

describe("registry shutdown", () => {
  it("releases the WebSocket heartbeat as well as HTTP and registry timers", async () => {
    const timers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;
    const before = timers();
    const registry = new RegistryServer(0);
    try {
      await registry.start();
      expect(timers()).toBeGreaterThan(before);
    } finally {
      await registry.stop();
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(timers()).toBeLessThanOrEqual(before);
    // Repeated cleanup must also settle, including a server never started.
    await registry.stop();
    await new RegistryServer(0).stop();
  });
});
