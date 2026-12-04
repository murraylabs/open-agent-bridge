import { randomBytes, randomUUID } from "node:crypto";
import type { AcpStore } from "./store.js";
import type { AcpSession } from "./types.js";
export interface PeerTeam { id: string; identity: string; sessionIds: string[]; createdAt: number; expiresAt: number; revoked: boolean }
export interface PeerMessage { id: string; teamId: string; from: string; to: string; text: string; createdAt: number }
/** Cooperative task permissions, not an OS sandbox. Tokens never enter persisted state. */
export class AcpPeers {
  private readyTokens = new Map<string, number>();
  private tokens = new Map<string, string>();
  constructor(private store: AcpStore, private session: (id: string, identity?: string) => AcpSession, private event: (id: string, text: string) => void) {
    // Permission grants are not silently restored after a gateway restart.
    for (const team of store.peerTeams()) if (!team.revoked) { team.revoked = true; store.savePeerTeam(team); }
  }
  issueToken(sessionId: string) {
    this.forgetToken(sessionId);
    const token = randomBytes(32).toString("hex"); this.tokens.set(token, sessionId); return token;
  }
  forgetToken(sessionId: string) { for (const [token, id] of this.tokens) if (id === sessionId) { this.tokens.delete(token); this.readyTokens.delete(token); } }
  available(sessionId: string) { return [...this.tokens].some(([token, id]) => id === sessionId && (this.readyTokens.get(token) ?? 0) > Date.now() - 45_000); }
  ready(token: string) { const actor = this.actor(token); if (!this.readyTokens.has(token)) this.event(actor.id, "Restricted peer MCP tools connected; access remains off until the master grants a team"); this.readyTokens.set(token, Date.now()); return { ready: true }; }
  stop(sessionId: string) {
    this.forgetToken(sessionId);
    for (const team of this.store.peerTeams()) if (!team.revoked && team.sessionIds.includes(sessionId)) this.revoke(team.id, team.identity);
  }
  create(identity: string, sessionIds: string[], ttlSeconds: number) {
    if (sessionIds.length < 2 || sessionIds.length > 8 || new Set(sessionIds).size !== sessionIds.length) throw new Error("A team needs 2–8 distinct sessions");
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 60 || ttlSeconds > 86400) throw new Error("Team lifetime must be 60–86400 seconds");
    if (this.store.peerTeams().filter(t => !t.revoked && t.expiresAt > Date.now()).length >= 100) throw new Error("Active team limit reached");
    for (const id of sessionIds) {
      const session = this.session(id, identity);
      if (!this.available(id)) throw new Error("A member has not connected the peer MCP tools. Its provider may not support ACP-supplied MCP servers.");
      if (session.state === "starting" || session.state === "stopped" || session.state === "failed") throw new Error("Resume stopped or failed sessions before granting peer access");
    }
    const team: PeerTeam = { id: randomUUID(), identity, sessionIds, createdAt: Date.now(), expiresAt: Date.now() + ttlSeconds * 1000, revoked: false };
    this.store.savePeerTeam(team);
    for (const id of sessionIds) this.event(id, `Peer access granted for team ${team.id}; expires ${new Date(team.expiresAt).toISOString()}`);
    return team;
  }
  inspect(teamId: string, identity: string) {
    const team = this.store.peerTeam(teamId);
    if (!team || team.identity !== identity) throw new Error("Team not found");
    return { ...team, members: team.sessionIds.map(id => { const s = this.session(id, identity); return { id, title: s.title, provider: s.provider, cwd: s.cwd }; }), active: !team.revoked && team.expiresAt > Date.now() };
  }
  revoke(teamId: string, identity: string) {
    const team = this.inspect(teamId, identity);
    if (team.revoked) return team;
    team.revoked = true; team.active = false; this.store.savePeerTeam(team);
    for (const id of team.sessionIds) this.event(id, `Peer access revoked for team ${team.id}`);
    return team;
  }
  messages(teamId: string, identity: string, after = 0) {
    this.inspect(teamId, identity);
    return this.store.peerMessages(teamId, undefined, after);
  }
  private actor(token: string) {
    const id = this.tokens.get(token);
    if (!id) throw new Error("Peer credentials expired or invalid");
    const session = this.session(id);
    if (session.state === "stopped" || session.state === "failed") throw new Error("Session is not active");
    return session;
  }
  private allowed(token: string, teamId: string) {
    const actor = this.actor(token); const team = this.inspect(teamId, actor.identity);
    if (!this.available(actor.id) || !team.active || !team.sessionIds.includes(actor.id)) throw new Error("Peer access not granted or expired");
    return { actor, team };
  }
  list(token: string) {
    const actor = this.actor(token);
    if (!this.available(actor.id)) throw new Error("Peer MCP connection heartbeat expired");
    return this.store.peerTeams().filter(t => t.identity === actor.identity && !t.revoked && t.expiresAt > Date.now() && t.sessionIds.includes(actor.id)).map(t => ({ teamId: t.id, expiresAt: t.expiresAt, self: actor.id, peers: t.sessionIds.filter(id => id !== actor.id).map(id => ({ id, title: this.session(id).title })) }));
  }
  send(token: string, teamId: string, to: string, text: string) {
    const { actor, team } = this.allowed(token, teamId);
    if (to === actor.id || !team.sessionIds.includes(to)) throw new Error("Recipient is not an authorised peer");
    const recipient = this.session(to, actor.identity);
    if (!this.available(to)) throw new Error("Recipient peer MCP tools are unavailable");
    if (recipient.state === "stopped" || recipient.state === "failed") throw new Error("Recipient is not active");
    if (!text.trim() || text.length > 3000) throw new Error("Peer messages must contain 1–3000 characters");
    if (this.store.peerMessageCount(teamId) >= 500) throw new Error("Team message limit reached; ask the master to review the conversation");
    const message: PeerMessage = { id: randomUUID(), teamId, from: actor.id, to, text, createdAt: Date.now() };
    this.store.savePeerMessage(message);
    this.event(actor.id, `Peer message to ${to} (queued): ${text}`);
    this.event(to, `Peer message from ${actor.id} (queued): ${text}`);
    return { messageId: message.id, state: "queued", detail: "Recipient must call peer_inbox. No new model turn was started." };
  }
  inbox(token: string, teamId: string, after = 0) {
    const { actor } = this.allowed(token, teamId);
    return this.store.peerMessages(teamId, actor.id, after);
  }
}
