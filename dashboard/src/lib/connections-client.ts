import type { ConnectionId, ConnectionStatus, ConnectionsSnapshot, ConnectionTest } from "../../../src/types/connections";
export type { ConnectionId, ConnectionStatus, ConnectionsSnapshot, ConnectionTest };
const BASE = import.meta.env.VITE_REGISTRY_URL ?? "";

async function request<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${BASE}/connections${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "X-OAB-Connections": "1", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(90_000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? `Connection check failed (${response.status}).`);
  return data as T;
}
export const fetchConnections = () => request<ConnectionsSnapshot>("");
export const monitorConnection = (id: ConnectionId, enabled: boolean) => request<{ ok: boolean }>(`/${id}/monitor`, { enabled });
export const connectClient = (id: ConnectionId) => request<ConnectionStatus>(`/${id}/connect`, {});
export const testConnection = (id: ConnectionId) => request<ConnectionTest>(`/${id}/test`, {});
