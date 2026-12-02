import { createServer, request, type Server } from "node:http";
import express from "express";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { connectionsRouter } from "../connections/routes.js";
import type { ConnectionsService } from "../connections/service.js";

let server: Server;
let base: string;
const service = { snapshot: vi.fn(async () => ({ clients: [] })), monitor: vi.fn(), connect: vi.fn(async () => ({})), test: vi.fn(async () => ({ connected: false })) };
beforeEach(async () => {
  vi.clearAllMocks();
  const app = express();
  app.use(express.json());
  app.use("/connections", connectionsRouter(service as unknown as ConnectionsService));
  app.get("/health", (_req, res) => res.json({ status: "ok" }));
  server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (typeof address !== "object" || !address) throw new Error("Missing server address");
  base = `http://127.0.0.1:${address.port}`;
});
afterEach(async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); });
const headers = { "X-OAB-Connections": "1", "Content-Type": "application/json" };
it("serves local checks with no caching and leaves health unchanged", async () => {
  const response = await fetch(base + "/connections", { headers: { ...headers, Origin: base } });
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Access-Control-Allow-Origin")).toBe(base);
  expect((await fetch(base + "/health")).status).toBe(200);
});
it("rejects foreign origins, rebinding hosts and missing request headers before any probe or mutation", async () => {
  for (const extra of [{ Origin: "https://evil.example" }, { Origin: "null" }, { "X-OAB-Connections": "" }] as Record<string, string>[]) {
    const response = await fetch(base + "/connections/codex/connect", { method: "POST", headers: { ...headers, ...extra }, body: "{}" });
    expect(response.status).toBe(403);
  }
  // fetch normalizes Host; use a raw HTTP request to exercise rebinding protection.
  const hostStatus = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(base + "/connections/codex/connect", { method: "POST", headers: { ...headers, Host: "evil.example" } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject); req.end("{}");
  });
  expect(hostStatus).toBe(403);
  expect(service.connect).not.toHaveBeenCalled();
  expect(service.snapshot).not.toHaveBeenCalled();
});
it("rejects arbitrary clients, commands and invalid monitoring flags", async () => {
  for (const [path, body, code] of [["shell/connect", {}, 404], ["codex/connect", { command: "rm" }, 400], ["claude/monitor", { enabled: "false" }, 400]] as const) {
    const response = await fetch(`${base}/connections/${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    expect(response.status).toBe(code);
  }
  expect(service.connect).not.toHaveBeenCalled();
  expect(service.monitor).not.toHaveBeenCalled();
});
it("allows explicit monitoring and setup actions from the local dashboard", async () => {
  expect((await fetch(base + "/connections/claude/monitor", { method: "POST", headers, body: '{"enabled":false}' })).status).toBe(200);
  expect(service.monitor).toHaveBeenCalledWith("claude", false);
  expect((await fetch(base + "/connections/codex/connect", { method: "POST", headers, body: '{}' })).status).toBe(200);
  expect(service.connect).toHaveBeenCalledWith("codex");
});
