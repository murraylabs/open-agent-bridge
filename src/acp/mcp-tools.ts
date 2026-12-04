import { ACP_PROVIDERS } from "./types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";

export function registerAcpTools(
  server: McpServer,
  registryUrl: string,
  identity: () => string,
) {
  async function request(path: string, body?: unknown) {
    try {
      const response = await fetch(`${registryUrl}/acp${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "X-OAB-ACP": "1",
          "X-OAB-Identity": identity(),
          "Content-Type": "application/json",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(35000),
      });
      const data = await response.json();
      return {
        content: [
          { type: "text" as const, text: JSON.stringify(data, null, 2) },
        ],
        ...(!response.ok ? { isError: true } : {}),
      };
    } catch (error) {
      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text: `ACP gateway request failed: ${(error as Error).message}. Ensure the registry is running and has been updated.`,
          },
        ],
      };
    }
  }
  server.registerTool("acp_team_create", {
    description: "Grant peer messaging to 2–8 existing active ACP sessions created with peerMessaging=true in your identity namespace. Every member can message every other member. Default lifetime one hour; off until granted, revoked on stop/restart. Agents receive restricted peer_list/peer_send/peer_inbox tools; messages are queued and require explicit inbox reads, never start automatic model turns. Coordinate follow-ups so recipients check their inbox. Cooperative permissions, not isolation from agents with local shell access.",
    inputSchema: { sessionIds: z.array(z.string().uuid()).min(2).max(8), ttlSeconds: z.number().int().min(60).max(86400).optional() },
  }, input => request("/teams", input));
  server.registerTool("acp_team", { description: "Inspect a team's membership and expiry. Messages appear in each member's session activity.", inputSchema: { teamId: z.string().uuid() } }, ({ teamId }) => request(`/teams/${teamId}`));
  server.registerTool("acp_team_messages", { description: "Read the persistent team message log, including after revocation or activity-log rollover. Paginated; pass nextCursor as after.", inputSchema: { teamId: z.string().uuid(), after: z.number().int().min(0).optional() } }, ({ teamId, after }) => request(`/teams/${teamId}/messages?after=${after ?? 0}`));
  server.registerTool("acp_team_revoke", { description: "Revoke all peer access for a team immediately. Preserve message history.", inputSchema: { teamId: z.string().uuid() } }, ({ teamId }) => request(`/teams/${teamId}/revoke`, {}));
  server.registerTool("acp_models", {
    description: "Discover the provider's current default and available model IDs for a workspace. Starts a temporary ACP session without sending a task, then closes the process. Pass an advertised modelId to acp_delegate. Existing session model metadata is also available through acp_session.",
    inputSchema: { provider: z.enum(ACP_PROVIDERS), cwd: z.string().min(1) },
  }, async (input) => request("/models", input));
  server.registerTool(
    "acp_delegate",
    {
      description:
        "Delegate a task to a gateway-managed ACP subagent (Codex, Claude, Antigravity, Pi, OpenCode). No agent terminal is needed. Use acp_models to discover model IDs; pass modelId to select a model before the task (also supported on follow-ups). Omit it to keep the session selection or provider default. For a new session supply provider and absolute cwd. To follow up, supply sessionId instead. Returns sessionId and run.id immediately; call acp_wait until completed. Reuse requestId when retrying a submission to avoid duplicate work. Session history and progress appear in the dashboard. Inspect pending permissions before approving with acp_permission. Never silently retry failed/interrupted tasks that may have changed files.",
      inputSchema: {
        peerMessaging: z.boolean().optional().describe("Opt in when creating a session to load restricted peer tools. Default false; requires provider support. Cannot change on an existing session. Access still requires a master team grant."),
        modelId: z.string().trim().min(1).max(256).optional(),
        provider: z.enum(ACP_PROVIDERS).optional(),
        cwd: z.string().optional(),
        sessionId: z.string().uuid().optional(),
        task: z.string().min(1).max(100000),
        title: z.string().max(120).optional(),
        requestId: z.string().max(128).optional(),
      },
    },
    async (input) =>
      request("/delegate", {
        ...input,
        requestId: input.requestId ?? randomUUID(),
      }),
  );
  server.registerTool(
    "acp_sessions",
    {
      description:
        "List durable ACP subagent sessions in this identity namespace, including stopped sessions available for follow-up.",
      inputSchema: {},
    },
    async () => request("/sessions"),
  );
  server.registerTool(
    "acp_session",
    {
      description:
        "Read an ACP session's tasks, responses, recent tool activity, pending permission, and each run's structured result envelope (including stopReason, timing, model, and unobserved fields). Does not start the agent.",
      inputSchema: { sessionId: z.string().uuid() },
    },
    async ({ sessionId }) => request(`/sessions/${sessionId}`),
  );
  server.registerTool(
    "acp_wait",
    {
      description:
        "Wait up to 25 seconds for an ACP task, or return early when it needs permission. A running result is not a failure: call again. Returns the accumulated response, session state, and run.result envelope (check stopReason: completed with max_tokens, max_turn_requests, or refusal did not finish normally; files/tests/artifacts/questions are unobserved).",
      inputSchema: {
        runId: z.string().uuid(),
        waitMs: z.number().int().min(0).max(25000).optional(),
      },
    },
    async (input) => request("/wait", input),
  );
  server.registerTool(
    "acp_stop",
    {
      description:
        "Cancel a session's active task and stop its ACP process. Keep history and native session ID for later resumption where supported. Does not roll back file changes.",
      inputSchema: { sessionId: z.string().uuid() },
    },
    async ({ sessionId }) => request(`/sessions/${sessionId}/stop`, {}),
  );
  server.registerTool(
    "acp_permission",
    {
      description:
        "Answer one pending subagent permission request. Review its title, details and action against the user's authorized task before allowing it. Only one-time approval is supported; never approves future requests.",
      inputSchema: {
        sessionId: z.string().uuid(),
        permissionId: z.string().uuid(),
        allow: z.boolean(),
      },
    },
    async ({ sessionId, ...body }) =>
      request(`/sessions/${sessionId}/permission`, body),
  );
}
