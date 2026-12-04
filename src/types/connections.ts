export const CONNECTION_IDS = ["codex", "claude", "antigravity", "pi", "opencode", "devin"] as const;
export type ConnectionId = (typeof CONNECTION_IDS)[number];
export type ConnectionCheck = "yes" | "no" | "unknown";

export interface ConnectionStatus {
  id: ConnectionId;
  name: string;
  provider: string;
  monitored: boolean;
  installed: boolean;
  authentication: ConnectionCheck;
  authenticationDetail: string;
  configured: ConnectionCheck;
  configurationDetail: string;
  liveSessions: number;
  loginCommand: string;
  launchCommand: string;
  setupScope: string;
  setupAvailable: boolean;
  setupHint: string;
  setupCommand?: string;
}

export interface ConnectionsSnapshot {
  environment: string;
  projectPath: string;
  settingsPath: string;
  clients: ConnectionStatus[];
}

export interface ConnectionTest {
  connected: boolean;
  detail: string;
  client: ConnectionStatus;
}
