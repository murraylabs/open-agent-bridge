import { Router } from "express";
import { z } from "zod";
import { CONNECTION_IDS } from "../types/connections.js";
import type { ConnectionsService } from "./service.js";

const idSchema = z.enum(CONNECTION_IDS);
const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Protect settings/setup independently of the legacy registry's permissive CORS. */
export function connectionsRouter(service: ConnectionsService): Router {
  const router = Router();
  router.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Vary", "Origin");
    const localPort = req.socket.localPort;
    try {
      const host = new URL(`http://${req.headers.host}`);
      if (!loopback.has(host.hostname) || Number(host.port || 80) !== localPort) throw new Error();
      const origin = req.get("Origin");
      if (origin) {
        const url = new URL(origin);
        if (url.protocol !== "http:" || !loopback.has(url.hostname) || ![localPort, 5173].includes(Number(url.port || 80))) throw new Error();
        res.setHeader("Access-Control-Allow-Origin", origin);
      }
    } catch {
      res.status(403).json({ error: "Connections settings are available only from the local dashboard." });
      return;
    }
    if (req.method === "OPTIONS") {
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-OAB-Connections");
      res.sendStatus(204);
      return;
    }
    if (req.get("X-OAB-Connections") !== "1") {
      res.status(403).json({ error: "Missing dashboard request header." });
      return;
    }
    if (req.method === "POST" && !req.is("application/json")) {
      res.status(415).json({ error: "Expected application/json." });
      return;
    }
    next();
  });

  router.get("/", async (_req, res) => {
    try { res.json(await service.snapshot()); }
    catch (error) { res.status(500).json({ error: (error as Error).message }); }
  });
  router.post("/:id/:action", async (req, res) => {
    const parsed = idSchema.safeParse(req.params.id);
    if (!parsed.success) { res.status(404).json({ error: "Unknown client." }); return; }
    const id = parsed.data;
    const action = req.params.action;
    const body = (action === "monitor" ? z.object({ enabled: z.boolean() }).strict() : z.object({}).strict()).safeParse(req.body);
    if (!body.success) { res.status(400).json({ error: "Invalid request." }); return; }
    try {
      if (action === "monitor" && "enabled" in body.data && typeof body.data.enabled === "boolean") {
        service.monitor(id, body.data.enabled);
        res.json({ ok: true });
      } else if (action === "connect") res.json(await service.connect(id));
      else if (action === "test") res.json(await service.test(id));
      else res.status(404).json({ error: "Unknown action." });
    } catch (error) { res.status(409).json({ error: (error as Error).message }); }
  });
  return router;
}
