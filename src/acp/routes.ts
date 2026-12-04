import { ACP_PROVIDERS } from "./types.js";
import { Router } from "express";
import { z } from "zod";
import type { AcpManager } from "./manager.js";

export const delegateSchema = z
  .object({
    peerMessaging: z.boolean().optional(),
    modelId: z.string().trim().min(1).max(256).optional(),
    provider: z.enum(ACP_PROVIDERS).optional(),
    cwd: z.string().max(4096).optional(),
    sessionId: z.string().uuid().optional(),
    task: z.string().min(1).max(100_000),
    title: z.string().min(1).max(120).optional(),
    requestId: z.string().min(1).max(128),
  })
  .strict();
export function acpRouter(manager: () => AcpManager): Router {
  const router = Router();
  router.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Vary", "Origin");
    const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);
    try {
      const host = new URL(`http://${req.headers.host}`);
      if (
        !loopback.has(host.hostname) ||
        Number(host.port || 80) !== req.socket.localPort
      )
        throw new Error();
      const origin = req.get("Origin");
      if (origin) {
        const url = new URL(origin);
        if (
          url.protocol !== "http:" ||
          !loopback.has(url.hostname) ||
          ![req.socket.localPort, 5173].includes(Number(url.port || 80))
        )
          throw new Error();
        res.setHeader("Access-Control-Allow-Origin", origin);
      }
    } catch {
      res
        .status(403)
        .json({ error: "ACP gateway is available only to local clients" });
      return;
    }
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, X-OAB-ACP, X-OAB-Identity",
      );
      res.sendStatus(204);
      return;
    }
    if (req.get("X-OAB-ACP") !== "1") {
      res.status(403).json({ error: "Missing ACP client header" });
      return;
    }
    if (req.method === "POST" && !req.is("application/json")) {
      res.status(415).json({ error: "Expected application/json" });
      return;
    }
    next();
  });
  router.post("/teams", (req, res) => {
    const input = z.object({ sessionIds: z.array(z.string().uuid()).min(2).max(8), ttlSeconds: z.number().int().min(60).max(86400).default(3600) }).strict().safeParse(req.body);
    if (!input.success) { res.status(400).json({ error: "Invalid team request" }); return; }
    try { res.json(manager().peers.create(req.get("X-OAB-Identity") ?? "global", input.data.sessionIds, input.data.ttlSeconds)); }
    catch (error) { res.status(409).json({ error: (error as Error).message }); }
  });
  router.get("/teams/:id/messages", (req, res) => {
    const parsed = z.coerce.number().int().min(0).safeParse(req.query.after ?? 0);
    if (!parsed.success) { res.status(400).json({ error: "Invalid message cursor" }); return; }
    try { res.json(manager().peers.messages(req.params.id, req.get("X-OAB-Identity") ?? "global", parsed.data)); }
    catch (error) { res.status(404).json({ error: (error as Error).message }); }
  });
  router.get("/teams/:id", (req, res) => {
    try { res.json(manager().peers.inspect(req.params.id, req.get("X-OAB-Identity") ?? "global")); }
    catch (error) { res.status(404).json({ error: (error as Error).message }); }
  });
  router.post("/teams/:id/revoke", (req, res) => {
    try { res.json(manager().peers.revoke(req.params.id, req.get("X-OAB-Identity") ?? "global")); }
    catch (error) { res.status(404).json({ error: (error as Error).message }); }
  });
  router.get("/sessions", (req, res) =>
    res.json(manager().list(req.get("X-OAB-Identity"))),
  );
  router.get("/activity", (req, res) =>
    res.json(manager().activity(req.get("X-OAB-Identity"))),
  );
  router.get("/sessions/:id", (req, res) => {
    try {
      res.json(manager().detail(req.params.id, req.get("X-OAB-Identity")));
    } catch (e) {
      res.status(404).json({ error: (e as Error).message });
    }
  });
  router.post("/models", async (req, res) => {
    const parsed = z.object({
      provider: z.enum(ACP_PROVIDERS),
      cwd: z.string().min(1).max(4096),
    }).strict().safeParse(req.body);
    if (!parsed.success) { res.status(400).json({ error: "Invalid model discovery request" }); return; }
    const controller = new AbortController();
    const cancel = () => { if (!res.writableEnded) controller.abort(); };
    res.on("close", cancel);
    try {
      const result = await manager().models(parsed.data.provider, parsed.data.cwd, controller.signal);
      if (!res.destroyed) res.json(result);
    } catch (e) {
      if (!res.destroyed) res.status(409).json({ error: (e as Error).message });
    } finally { res.off("close", cancel); }
  });
  router.post("/delegate", (req, res) => {
    const parsed = delegateSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        error: "Invalid ACP task request",
        details: parsed.error.flatten(),
      });
      return;
    }
    try {
      res
        .status(202)
        .json(
          manager().delegate(
            parsed.data,
            req.get("X-OAB-Identity") ?? "global",
          ),
        );
    } catch (e) {
      res.status(409).json({ error: (e as Error).message });
    }
  });
  router.post("/wait", async (req, res) => {
    const parsed = z
      .object({
        runId: z.string().uuid(),
        waitMs: z.number().int().min(0).max(25000).default(25000),
      })
      .strict()
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid wait request" });
      return;
    }
    try {
      res.json(
        await manager().wait(
          parsed.data.runId,
          req.get("X-OAB-Identity") ?? "global",
          parsed.data.waitMs,
        ),
      );
    } catch (e) {
      res.status(404).json({ error: (e as Error).message });
    }
  });
  router.post("/sessions/:id/stop", (req, res) => {
    if (!z.object({}).strict().safeParse(req.body).success) {
      res.status(400).json({ error: "Invalid stop request" });
      return;
    }
    try {
      res.json(
        manager().stop(req.params.id, req.get("X-OAB-Identity") ?? "global"),
      );
    } catch (e) {
      res.status(404).json({ error: (e as Error).message });
    }
  });
  router.post("/sessions/:id/permission", (req, res) => {
    const parsed = z
      .object({ permissionId: z.string().uuid(), allow: z.boolean() })
      .strict()
      .safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid permission response" });
      return;
    }
    try {
      res.json(
        manager().resolvePermission(
          req.params.id,
          parsed.data.permissionId,
          parsed.data.allow,
          req.get("X-OAB-Identity") ?? "global",
        ),
      );
    } catch (e) {
      res.status(409).json({ error: (e as Error).message });
    }
  });
  return router;
}
