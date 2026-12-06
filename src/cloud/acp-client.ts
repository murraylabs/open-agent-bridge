import type {
  AcpDetail,
  AcpProvider,
  AcpRun,
  AcpSession,
} from "../acp/types.js";

// Thin client for the already-running local registry. It never owns a manager or store.
export const DEFAULT_REGISTRY_URL = "http://127.0.0.1:4999";

export function validateLoopbackRegistryUrl(raw: string) {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("--registry-url must be a local http:// address");
  }
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    throw new Error(
      "--registry-url must be a plain loopback http:// origin, such as http://127.0.0.1:4999",
    );
  return url.origin;
}

/** A 4xx refusal: nothing was started. Any other failure has an unknown outcome. */
export class AcpRejected extends Error {}

export interface DelegateInput {
  requestId: string;
  task: string;
  title?: string;
  provider?: AcpProvider;
  cwd?: string;
  sessionId?: string;
  modelId?: string;
}
export interface ModelList {
  provider: AcpProvider;
  modelId?: string;
  availableModels: { modelId: string; name: string }[];
}

export function createAcpClient(registryUrl: string, identity: string) {
  const origin = validateLoopbackRegistryUrl(registryUrl);
  async function request<T>(
    path: string,
    body: unknown,
    timeout: number,
    signal?: AbortSignal,
    anonymous = false,
  ): Promise<T> {
    const deadline = AbortSignal.timeout(timeout);
    const response = await fetch(`${origin}/acp${path}`, {
      method: body === undefined ? "GET" : "POST",
      redirect: "error",
      headers: {
        "X-OAB-ACP": "1",
        // Only the fixed read-only GETs below go without an identity (all sessions).
        ...(anonymous ? {} : { "X-OAB-Identity": identity }),
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    const data = (await response.json().catch(() => undefined)) as any;
    if (!response.ok || data === undefined) {
      const message =
        typeof data?.error === "string"
          ? data.error
          : `Local gateway returned HTTP ${response.status}`;
      if (response.status >= 400 && response.status < 500)
        throw new AcpRejected(message);
      throw new Error(message);
    }
    return data as T;
  }
  async function task(...args: Parameters<typeof request>) {
    const data = await request<any>(...args);
    if (
      typeof data?.session?.id !== "string" ||
      typeof data.session.provider !== "string" ||
      typeof data.session.title !== "string" ||
      typeof data.run?.id !== "string" ||
      typeof data.run.state !== "string" ||
      typeof data.run.response !== "string"
    )
      throw new Error("Local gateway returned an unexpected response");
    return data as { session: AcpSession; run: AcpRun };
  }
  const session = (id: string) => `/sessions/${encodeURIComponent(id)}`;
  return {
    models: (provider: AcpProvider, cwd: string, signal?: AbortSignal) =>
      request<ModelList>("/models", { provider, cwd }, 65_000, signal),
    delegate: (input: DelegateInput) => task("/delegate", input, 15_000),
    wait: (runId: string, waitMs: number, signal?: AbortSignal) =>
      task(
        "/wait",
        { runId, waitMs: Math.min(waitMs, 20_000) },
        30_000,
        signal,
      ),
    sessions: async (signal?: AbortSignal) => {
      const data = await request<AcpSession[]>(
        "/sessions",
        undefined,
        10_000,
        signal,
      );
      if (!Array.isArray(data))
        throw new Error("Local gateway returned an unexpected response");
      return data;
    },
    /** Read-only: every session on the gateway, whoever started it. */
    allSessions: async (signal?: AbortSignal) => {
      const data = await request<AcpSession[]>(
        "/sessions",
        undefined,
        10_000,
        signal,
        true,
      );
      if (!Array.isArray(data))
        throw new Error("Local gateway returned an unexpected response");
      return data;
    },
    /** Read-only: one session of any identity. Never used to change anything. */
    readSession: async (id: string, signal?: AbortSignal) => {
      if (
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          id,
        )
      )
        throw new AcpRejected("Invalid session ID");
      const data = await request<AcpDetail>(
        session(id),
        undefined,
        10_000,
        signal,
        true,
      );
      if (typeof data?.session?.id !== "string" || !Array.isArray(data.runs))
        throw new Error("Local gateway returned an unexpected response");
      return data;
    },
    session: (id: string, signal?: AbortSignal) =>
      request<AcpDetail>(session(id), undefined, 10_000, signal),
    resolvePermission: (id: string, permissionId: string, allow: boolean) =>
      request<AcpSession>(
        `${session(id)}/permission`,
        { permissionId, allow },
        10_000,
      ),
    stop: (id: string) =>
      request<AcpSession>(`${session(id)}/stop`, {}, 10_000),
  };
}
export type AcpClient = ReturnType<typeof createAcpClient>;
