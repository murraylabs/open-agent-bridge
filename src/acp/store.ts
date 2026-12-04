import type { PeerTeam, PeerMessage } from "./peers.js";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { AcpSession, AcpRun, AcpActivity } from "./types.js";

export const ACTIVITY_RETENTION_SECONDS = 900;

export class AcpStore {
  private db: DatabaseSync;
  private lastPrunedSecond = 0;
  constructor(path = join(homedir(), ".open-agent-bridge", "acp.sqlite")) {
    if (path !== ":memory:")
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS acp_peer_teams (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS acp_peer_messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, team_id TEXT NOT NULL, recipient TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS acp_peer_inbox ON acp_peer_messages(team_id, recipient, seq);
      CREATE TABLE IF NOT EXISTS acp_sessions (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS acp_runs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, request_key TEXT UNIQUE NOT NULL, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS acp_runs_session ON acp_runs(session_id);
      CREATE TABLE IF NOT EXISTS acp_activity (seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS acp_activity_session ON acp_activity(session_id, seq);
      CREATE TABLE IF NOT EXISTS acp_activity_buckets (session_id TEXT NOT NULL, second INTEGER NOT NULL, count INTEGER NOT NULL, PRIMARY KEY(session_id, second));
      CREATE INDEX IF NOT EXISTS acp_activity_buckets_second ON acp_activity_buckets(second);
      CREATE TABLE IF NOT EXISTS acp_gateway_coverage (start INTEGER PRIMARY KEY, end INTEGER NOT NULL);`);
    this.pruneBuckets(Date.now(), true);
  }
  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (e) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback error if transaction was already aborted.
      }
      throw e;
    }
  }
  pruneBuckets(nowMs: number, force = false) {
    const currentSecond = Math.floor(nowMs / 1000);
    if (!force && currentSecond === this.lastPrunedSecond) return;
    this.lastPrunedSecond = currentSecond;
    const cutoffSecond = currentSecond - ACTIVITY_RETENTION_SECONDS;
    this.db
      .prepare("DELETE FROM acp_activity_buckets WHERE second < ?")
      .run(cutoffSecond);
    this.db
      .prepare("DELETE FROM acp_gateway_coverage WHERE end < ?")
      .run(nowMs - ACTIVITY_RETENTION_SECONDS * 1000);
  }
  private incrementBucket(sessionId: string, nowMs: number) {
    const second = Math.floor(nowMs / 1000);
    this.db
      .prepare(
        "INSERT INTO acp_activity_buckets(session_id, second, count) VALUES (?, ?, 1) ON CONFLICT(session_id, second) DO UPDATE SET count = count + 1",
      )
      .run(sessionId, second);
    this.pruneBuckets(nowMs);
  }
  sessions(): AcpSession[] {
    return this.db
      .prepare("SELECT payload FROM acp_sessions")
      .all()
      .map((r) => JSON.parse(String(r.payload)));
  }
  session(id: string): AcpSession | undefined {
    const r = this.db
      .prepare("SELECT payload FROM acp_sessions WHERE id=?")
      .get(id);
    return r ? JSON.parse(String(r.payload)) : undefined;
  }
  saveSession(s: AcpSession) {
    this.db
      .prepare(
        "INSERT INTO acp_sessions VALUES (?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
      )
      .run(s.id, JSON.stringify(s));
  }
  run(id: string): AcpRun | undefined {
    const r = this.db
      .prepare("SELECT payload FROM acp_runs WHERE id=?")
      .get(id);
    return r ? JSON.parse(String(r.payload)) : undefined;
  }
  request(identity: string, id: string): AcpRun | undefined {
    const r = this.db
      .prepare("SELECT payload FROM acp_runs WHERE request_key=?")
      .get(JSON.stringify([identity, id]));
    return r ? JSON.parse(String(r.payload)) : undefined;
  }
  saveRun(r: AcpRun, identity: string) {
    this.db
      .prepare(
        "INSERT INTO acp_runs VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
      )
      .run(
        r.id,
        r.sessionId,
        JSON.stringify([identity, r.requestId]),
        JSON.stringify(r),
      );
  }
  runs(id: string): AcpRun[] {
    return this.db
      .prepare("SELECT payload FROM acp_runs WHERE session_id=? ORDER BY rowid")
      .all(id)
      .map((r) => JSON.parse(String(r.payload)));
  }
  activity(id: string): AcpActivity[] {
    return this.db
      .prepare(
        "SELECT seq, payload FROM acp_activity WHERE session_id=? ORDER BY seq",
      )
      .all(id)
      .map((r) => {
        const parsed = JSON.parse(String(r.payload)) as AcpActivity;
        parsed.eventId ??= Number(r.seq);
        return parsed;
      });
  }
  addActivity(id: string, activity: AcpActivity): number {
    const result = this.db
      .prepare("INSERT INTO acp_activity(session_id,payload) VALUES (?,?)")
      .run(id, JSON.stringify(activity));
    this.db
      .prepare(
        "DELETE FROM acp_activity WHERE session_id=? AND (CASE WHEN json_extract(payload, '$.kind')='peer' THEN 1 ELSE 0 END)=? AND seq NOT IN (SELECT seq FROM acp_activity WHERE session_id=? AND (CASE WHEN json_extract(payload, '$.kind')='peer' THEN 1 ELSE 0 END)=? ORDER BY seq DESC LIMIT ?)",
      )
      .run(id, activity.kind === "peer" ? 1 : 0, id, activity.kind === "peer" ? 1 : 0, activity.kind === "peer" ? 100 : 500);
    return Number(result.lastInsertRowid);
  }
  recordActivity(s: AcpSession, activity: AcpActivity): number {
    return this.tx(() => {
      this.saveSession(s);
      const eventId = this.addActivity(s.id, activity);
      this.incrementBucket(s.id, activity.at);
      return eventId;
    });
  }
  recordOutputChunk(
    sessionId: string,
    run: AcpRun,
    identity: string,
    nowMs: number,
  ) {
    this.tx(() => {
      this.saveRun(run, identity);
      this.incrementBucket(sessionId, nowMs);
    });
  }
  startCoverage(nowMs: number): number {
    return this.tx(() => {
      const row = this.db
        .prepare("SELECT MAX(start) AS maxStart FROM acp_gateway_coverage")
        .get() as { maxStart: number | null } | undefined;
      const maxStart = row?.maxStart;
      const start =
        maxStart !== null && maxStart !== undefined && maxStart >= nowMs
          ? maxStart + 1
          : nowMs;
      this.db
        .prepare("INSERT INTO acp_gateway_coverage(start, end) VALUES (?, ?)")
        .run(start, start);
      return start;
    });
  }
  updateCoverage(start: number, endMs: number) {
    this.db
      .prepare(
        "UPDATE acp_gateway_coverage SET end = MAX(end, ?) WHERE start = ?",
      )
      .run(endMs, start);
  }
  coverage(cutoffMs: number, nowMs: number): { start: number; end: number }[] {
    const rows = this.db
      .prepare(
        "SELECT start, end FROM acp_gateway_coverage WHERE end >= ? ORDER BY start ASC",
      )
      .all(cutoffMs) as { start: number; end: number }[];
    const spans: { start: number; end: number }[] = [];
    for (const row of rows) {
      const start = Math.max(Number(row.start), cutoffMs);
      const end = Math.min(Number(row.end), nowMs);
      if (end < start) continue;
      const prev = spans[spans.length - 1];
      if (prev && start <= prev.end) {
        prev.end = Math.max(prev.end, end);
      } else {
        spans.push({ start, end });
      }
    }
    return spans;
  }
  bucketsForSessions(
    sessionIds: string[],
    cutoffSecond: number,
  ): Record<string, [number, number][]> {
    const result: Record<string, [number, number][]> = {};
    for (const id of sessionIds) result[id] = [];
    if (!sessionIds.length) return result;
    const placeholders = sessionIds.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT session_id, second, count FROM acp_activity_buckets WHERE second >= ? AND session_id IN (${placeholders}) ORDER BY second ASC`,
      )
      .all(cutoffSecond, ...sessionIds) as {
      session_id: string;
      second: number;
      count: number;
    }[];
    for (const row of rows) {
      const list = result[row.session_id];
      if (list) list.push([Number(row.second), Number(row.count)]);
    }
    return result;
  }
  peerTeams(): PeerTeam[] { return this.db.prepare("SELECT payload FROM acp_peer_teams").all().map(r => JSON.parse(String(r.payload))); }
  peerTeam(id: string): PeerTeam | undefined { const row = this.db.prepare("SELECT payload FROM acp_peer_teams WHERE id=?").get(id); return row ? JSON.parse(String(row.payload)) : undefined; }
  savePeerTeam(team: PeerTeam) { this.db.prepare("INSERT INTO acp_peer_teams VALUES (?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload").run(team.id, JSON.stringify({ id: team.id, identity: team.identity, sessionIds: team.sessionIds, createdAt: team.createdAt, expiresAt: team.expiresAt, revoked: team.revoked })); }
  savePeerMessage(message: PeerMessage) { this.db.prepare("INSERT INTO acp_peer_messages(team_id,recipient,payload) VALUES (?,?,?)").run(message.teamId, message.to, JSON.stringify(message)); }
  peerMessageCount(teamId: string) { return Number(this.db.prepare("SELECT COUNT(*) AS count FROM acp_peer_messages WHERE team_id=?").get(teamId)?.count ?? 0); }
  peerMessages(teamId: string, recipient: string | undefined, after: number) {
    const rows = recipient === undefined
      ? this.db.prepare("SELECT seq,payload FROM acp_peer_messages WHERE team_id=? AND seq>? ORDER BY seq LIMIT 51").all(teamId, after)
      : this.db.prepare("SELECT seq,payload FROM acp_peer_messages WHERE team_id=? AND recipient=? AND seq>? ORDER BY seq LIMIT 51").all(teamId, recipient, after);
    const messages = rows.slice(0, 50).map(r => ({ ...JSON.parse(String(r.payload)), cursor: Number(r.seq) }));
    return { messages, nextCursor: messages.at(-1)?.cursor ?? after, hasMore: rows.length > 50 };
  }
  close() {
    this.db.close();
  }
}
