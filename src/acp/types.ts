export type AcpProvider = "codex" | "claude" | "antigravity";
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
  resumable: boolean;
  state: AcpState;
  createdAt: number;
  updatedAt: number;
  activeRunId?: string;
  error?: string;
  permission?: AcpPermission;
}
export interface AcpRun {
  id: string;
  sessionId: string;
  requestId: string;
  prompt: string;
  requestedModelId?: string;
  modelId?: string;
  response: string;
  state: "running" | "completed" | "failed" | "cancelled" | "interrupted";
  createdAt: number;
  updatedAt: number;
  stopReason?: string;
  error?: string;
}
export interface AcpActivity {
  at: number;
  kind: string;
  text: string;
  runId?: string;
}
export interface AcpDetail {
  session: AcpSession;
  runs: AcpRun[];
  activity: AcpActivity[];
}
export interface AcpDelegate {
  modelId?: string;
  provider?: AcpProvider;
  cwd?: string;
  sessionId?: string;
  task: string;
  title?: string;
  requestId: string;
}
