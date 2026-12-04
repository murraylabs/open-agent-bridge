export const ACP_PROVIDERS = ["codex", "claude", "antigravity", "pi", "opencode", "devin"] as const;
export type AcpProvider = (typeof ACP_PROVIDERS)[number];
export type AcpState =
  | "starting"
  | "running"
  | "awaiting_permission"
  | "idle"
  | "stopped"
  | "failed";
export interface AcpPermission {
  details?: string;
  id: string;
  title: string;
  kind?: string;
  options: { optionId: string; name: string; kind: string }[];
}
export interface AcpSession {
  id: string;
  provider: AcpProvider;
  cwd: string;
  identity: string;
  title: string;
  nativeSessionId?: string;
  modelId?: string;
  selectedModelId?: string;
  availableModels?: { modelId: string; name: string }[];
  peerMessaging?: boolean;
  peerMessagingAvailable?: boolean;
  resumable: boolean;
  state: AcpState;
  createdAt: number;
  updatedAt: number;
  activeRunId?: string;
  error?: string;
  permission?: AcpPermission;
}
export interface AcpRunResult {
  schemaVersion: 1;
  outcome: AcpRun["state"];
  terminal: boolean;
  awaitingPermission: boolean;
  response: {
    field: "run.response";
    source: "acp_agent_message_chunks";
    chars: number;
  };
  stopReason: string | null;
  error: string | null;
  model: {
    requested: string | null;
    reported: string | null;
  };
  timing: {
    createdAt: number;
    startedAt: number | null;
    endedAt: number | null;
    durationMs: number | null;
    source: "recorded" | "approximate_updatedAt";
  };
  files: null;
  tests: null;
  artifacts: null;
  questions: null;
  unobserved: ["files", "tests", "artifacts", "questions"];
}

export interface AcpRun {
  id: string;
  sessionId: string;
  requestId: string;
  prompt: string;
  requestedModelId?: string;
  modelId?: string;
  response: string;
  responseSegments?: { start: number; end: number; at: number; afterEventId?: number }[];
  state: "running" | "completed" | "failed" | "cancelled" | "interrupted";
  createdAt: number;
  updatedAt: number;
  startedAt?: number;
  endedAt?: number;
  stopReason?: string;
  error?: string;
  result?: AcpRunResult;
}

export type AcpToolStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "failed"
  | "unknown";

export interface AcpToolDetails {
  command?: string;
  cwd?: string;
  locations?: { path: string; line?: number }[];
  output?: string;
  truncated?: boolean;
}

export interface AcpToolSnapshot {
  details?: AcpToolDetails;
  toolCallId: string;
  instanceKey: string;
  title?: string;
  kind?: string;
  status?: AcpToolStatus;
  startedAt: number;
  updatedAt: number;
  completedAt?: number;
  durationMs?: number;
  updates: number;
  locationsCount?: number;
  contentCount?: number;
}

export interface AcpActivity {
  at: number;
  kind: string;
  text: string;
  runId?: string;
  eventId?: number;
  tool?: AcpToolSnapshot;
}

export interface AcpActivitySnapshot {
  version: 1;
  now: number;
  retentionSeconds: number;
  coverage: { start: number; end: number }[];
  sessions: Record<string, [number, number][]>;
  truncated: boolean;
  totalSessions: number;
  includedSessions: number;
  omittedSessions: number;
}
export interface AcpDetail {
  session: AcpSession;
  runs: AcpRun[];
  activity: AcpActivity[];
}
export interface AcpDelegate {
  peerMessaging?: boolean;
  modelId?: string;
  provider?: AcpProvider;
  cwd?: string;
  sessionId?: string;
  task: string;
  title?: string;
  requestId: string;
}
