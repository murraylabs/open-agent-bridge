import { Router } from "express";
import { z } from "zod";
import type { AcpManager } from "./manager.js";
export function peerRouter(manager: () => AcpManager): Router {
  const router = Router();
  router.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    if (req.get("Origin") || !req.is("application/json")) { res.status(403).json({ error: "Peer endpoint requires a local MCP client" }); return; }
    try { const host = new URL(`http://${req.headers.host}`); if (!["localhost", "127.0.0.1", "[::1]"].includes(host.hostname) || Number(host.port || 80) !== req.socket.localPort) throw new Error(); }
    catch { res.status(403).json({ error: "Local access only" }); return; }
    next();
  });
  router.post("/:action", (req, res) => {
    const token = req.get("Authorization")?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
    if (!token) { res.status(403).json({ error: "Peer credentials required" }); return; }
    try {
      const peers = manager().peers;
      if (req.params.action === "ready") { z.object({}).strict().parse(req.body); res.json(peers.ready(token)); }
      else if (req.params.action === "list") { z.object({}).strict().parse(req.body); res.json(peers.list(token)); }
      else if (req.params.action === "send") {
        const input = z.object({ teamId: z.string().uuid(), to: z.string().uuid(), text: z.string().min(1).max(3000) }).strict().parse(req.body);
        res.json(peers.send(token, input.teamId, input.to, input.text));
      } else if (req.params.action === "inbox") {
        const input = z.object({ teamId: z.string().uuid(), after: z.number().int().min(0).optional() }).strict().parse(req.body);
        res.json(peers.inbox(token, input.teamId, input.after));
      } else res.status(404).json({ error: "Unknown peer action" });
    } catch (error) { res.status(error instanceof z.ZodError ? 400 : 403).json({ error: error instanceof z.ZodError ? "Invalid peer request" : (error as Error).message }); }
  });
  return router;
}
