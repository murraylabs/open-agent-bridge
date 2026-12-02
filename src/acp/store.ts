import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { AcpSession, AcpRun, AcpActivity } from "./types.js";

export class AcpStore {
  private db: DatabaseSync;
  constructor(path = join(homedir(), ".open-agent-bridge", "acp.sqlite")) {
    if (path !== ":memory:")
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    if (path !== ":memory:") chmodSync(path, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS acp_sessions (id TEXT PRIMARY KEY, payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS acp_runs (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, request_key TEXT UNIQUE NOT NULL, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS acp_runs_session ON acp_runs(session_id);
      CREATE TABLE IF NOT EXISTS acp_activity (seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS acp_activity_session ON acp_activity(session_id, seq);`);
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
        "SELECT payload FROM acp_activity WHERE session_id=? ORDER BY seq",
      )
      .all(id)
      .map((r) => JSON.parse(String(r.payload)));
  }
  addActivity(id: string, activity: AcpActivity) {
    this.db
      .prepare("INSERT INTO acp_activity(session_id,payload) VALUES (?,?)")
      .run(id, JSON.stringify(activity));
    this.db
      .prepare(
        "DELETE FROM acp_activity WHERE session_id=? AND seq NOT IN (SELECT seq FROM acp_activity WHERE session_id=? ORDER BY seq DESC LIMIT 500)",
      )
      .run(id, id);
  }
  close() {
    this.db.close();
  }
}
