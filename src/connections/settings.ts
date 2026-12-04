import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ConnectionId } from "../types/connections.js";

const schema = z.object({
  version: z.literal(1),
  monitoring: z.object({ codex: z.boolean(), claude: z.boolean(), antigravity: z.boolean(), pi: z.boolean().default(true), opencode: z.boolean().default(true), devin: z.boolean().default(true) }).strict(),
}).strict();
export type ConnectionSettings = z.infer<typeof schema>;

export function readConnectionSettings(path: string): ConnectionSettings {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 1, monitoring: { codex: true, claude: true, antigravity: true, pi: true, opencode: true, devin: true } };
    }
    throw new Error("Cannot read bridge settings. Check the file permissions.");
  }
  try {
    return schema.parse(JSON.parse(text));
  } catch {
    throw new Error("Bridge config.json is invalid or uses an unsupported version. It has been left unchanged.");
  }
}

/** Only monitoring preferences live here. Provider credentials stay with their CLI. */
export function setConnectionMonitoring(path: string, id: ConnectionId, enabled: boolean): void {
  const settings = readConnectionSettings(path);
  settings.monitoring[id] = enabled;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}
