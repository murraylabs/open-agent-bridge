import { createServer, type Server } from "node:http";
import express from "express";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { acpRouter } from "../acp/routes.js";
import type { AcpManager } from "../acp/manager.js";
let server: Server;
let base: string;
const manager = {
  list: vi.fn(() => []),
  activity: vi.fn(() => ({
    version: 1,
    now: 1000,
    retentionSeconds: 900,
    coverage: [],
    sessions: {},
    truncated: false,
    totalSessions: 0,
    includedSessions: 0,
    omittedSessions: 0,
  })),
  models: vi.fn(async () => ({ availableModels: [] })),
  delegate: vi.fn(() => ({ run: { id: "r" } })),
  detail: vi.fn(() => ({})),
  stop: vi.fn(),
};
beforeEach(async () => {
  vi.clearAllMocks();
  const app = express();
  app.use(express.json());
  app.use(
    "/acp",
    acpRouter(() => manager as unknown as AcpManager),
  );
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
const headers = {
  "Content-Type": "application/json",
  "X-OAB-ACP": "1",
  "X-OAB-Identity": "master",
};
it("passes master identity and validates task inputs", async () => {
  const response = await fetch(base + "/acp/delegate", {
    method: "POST",
    headers,
    body: JSON.stringify({
      provider: "claude",
      cwd: "/tmp",
      task: "hello",
      modelId: "neon",
      requestId: "test",
    }),
  });
  expect(response.status).toBe(202);
  expect(manager.delegate).toHaveBeenCalledWith(
    expect.objectContaining({ provider: "claude", modelId: "neon" }),
    "master",
  );
  const invalid = await fetch(base + "/acp/delegate", {
    method: "POST",
    headers,
    body: JSON.stringify({ provider: "shell", task: "bad", requestId: "test" }),
  });
  expect(invalid.status).toBe(400);
});
it("rejects unrelated browser origins and missing headers before starting an agent", async () => {
  for (const extra of [
    { Origin: "https://evil.example" },
    { "X-OAB-ACP": "" },
  ] as Record<string, string>[]) {
    const result = await fetch(base + "/acp/delegate", {
      method: "POST",
      headers: { ...headers, ...extra },
      body: "{}",
    });
    expect(result.status).toBe(403);
  }
  expect(manager.delegate).not.toHaveBeenCalled();
});

it("validates model discovery and returns provider metadata", async () => {
  const result = await fetch(base + "/acp/models", { method: "POST", headers, body: JSON.stringify({ provider: "antigravity", cwd: "/tmp" }) });
  expect(result.status).toBe(200);
  expect(manager.models).toHaveBeenCalledWith("antigravity", "/tmp", expect.any(AbortSignal));
  const invalid = await fetch(base + "/acp/models", { method: "POST", headers, body: JSON.stringify({ provider: "shell", cwd: "/tmp" }) });
  expect(invalid.status).toBe(400);
});

it("scopes GET /acp/activity by X-OAB-Identity when present and allows all when absent", async () => {
  const scoped = await fetch(base + "/acp/activity", { headers: { "X-OAB-ACP": "1", "X-OAB-Identity": "master" } });
  expect(scoped.status).toBe(200);
  expect(manager.activity).toHaveBeenCalledWith("master");
  const unscoped = await fetch(base + "/acp/activity", { headers: { "X-OAB-ACP": "1" } });
  expect(unscoped.status).toBe(200);
  expect(manager.activity).toHaveBeenLastCalledWith(undefined);
});

it.each(["pi", "opencode", "devin"])("accepts %s for delegation and model discovery", async (provider) => {
  const input = { provider, cwd: "/tmp", task: "hello", requestId: "new-provider" };
  const response = await fetch(base + "/acp/delegate", { method: "POST", headers, body: JSON.stringify(input) });
  expect(response.status).toBe(202);
  expect(manager.delegate).toHaveBeenCalledWith(input, "master");
  const models = await fetch(base + "/acp/models", { method: "POST", headers, body: JSON.stringify({ provider, cwd: "/tmp" }) });
  expect(models.status).toBe(200);
  expect(manager.models).toHaveBeenCalledWith(provider, "/tmp", expect.any(AbortSignal));
});

it("cancels model discovery when the HTTP client disconnects", async () => {
  let signal: AbortSignal | undefined;
  manager.models.mockImplementationOnce((...args: unknown[]) => new Promise((_, reject) => {
    signal = args[2] as AbortSignal;
    signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
  }));
  const controller = new AbortController();
  const request = fetch(base + "/acp/models", {
    method: "POST", headers, body: JSON.stringify({ provider: "devin", cwd: "/tmp" }), signal: controller.signal,
  });
  const rejected = expect(request).rejects.toThrow();
  await vi.waitFor(() => expect(signal).toBeDefined());
  controller.abort();
  await rejected;
  await vi.waitFor(() => expect(signal?.aborted).toBe(true));
});
