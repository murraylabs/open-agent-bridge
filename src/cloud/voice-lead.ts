import {
  ACP_PROVIDERS,
  type AcpProvider,
  type AcpSession,
} from "../acp/types.js";
import type { AcpClient } from "./acp-client.js";
import type { VoiceCatalog } from "./voice-catalog.js";
import {
  clipBytes,
  excerpt,
  publicLead,
  shortPath,
  type Conversation,
  type Lead,
} from "./voice-history.js";
import { matchModels, mentionedProviders } from "./voice-router.js";

// Lead agent control: which agent owns a conversation, and explicit changes of it.

const DISCOVERY_MS = 20_000;
const HANDOVER_BYTES = 4000;

export interface LeadRequest {
  action: "select" | "transfer";
  provider?: AcpProvider;
  modelId?: string;
  /** A request that could not be understood; reported instead of acted on. */
  bad?: string;
}

/** The explicit form: {"lead":"select"|"transfer","provider":"...","modelId":"..."}. */
export function structuredLead(text: string): LeadRequest | undefined {
  const body = text.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  if (!body.startsWith("{")) return;
  try {
    const raw = JSON.parse(body);
    if (raw?.lead !== "select" && raw?.lead !== "transfer") return;
    const string = (v: unknown) =>
      typeof v === "string" && v.trim() ? v.trim() : undefined;
    const provider = string(raw.provider);
    const modelId = string(raw.modelId);
    if (provider && !(ACP_PROVIDERS as readonly string[]).includes(provider))
      return { action: raw.lead, bad: "That provider is not known." };
    if (modelId && modelId.length > 256)
      return { action: raw.lead, bad: "That model ID is too long." };
    return {
      action: raw.lead,
      ...(provider ? { provider: provider as AcpProvider } : {}),
      ...(modelId ? { modelId } : {}),
    };
  } catch {
    return;
  }
}

const words = (text: string) =>
  text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
const FILLER = new Set(
  "the a an on with as lead leader agent model provider default this chat conversation please for and to over my our from now it that one".split(
    " ",
  ),
);
const SELECT_START =
  /^(?:(?:ok(?:ay)?|yes|sure|alright)[, ]+)?(?:please\s+)?(?:let'?s\s+)?(?:(use|select|choose|pick|go with|set)|(transfer|hand\s*over|handover|move|switch|change))\b\s*(.*)$/i;

/**
 * The narrow spoken fallback: nothing but a verb and a provider or model. Anything with
 * other words (a task, a question) is left to be an ordinary request.
 */
export function selectionPhrase(text: string, awaitingChoice: boolean) {
  const t = text.trim().replace(/[.!?]+$/, "");
  if (!t || t.length > 160 || /[\n{}]/.test(t)) return;
  const m = SELECT_START.exec(t);
  if (m)
    return {
      action: m[2] ? ("transfer" as const) : ("select" as const),
      rest: m[3] ?? "",
      explicit: true,
    };
  // While a request waits for a lead, "Hydrogen on Antigravity" alone is the answer.
  return awaitingChoice
    ? { action: "select" as const, rest: t, explicit: false }
    : undefined;
}

/** Match the rest of a selection phrase to the catalog. Undefined means it is not one. */
export function naturalLead(
  phrase: { action: "select" | "transfer"; rest: string; explicit?: boolean },
  catalog: VoiceCatalog,
  explicit?: { provider?: AcpProvider; modelId?: string },
): LeadRequest | { ask: string } | undefined {
  const { rest } = phrase;
  const models = catalog.models();
  const vocabulary = new Set<string>([
    ...FILLER,
    "open",
    "code",
    ...ACP_PROVIDERS,
    ...models.flatMap((m) => [...words(m.modelId), ...words(m.name)]),
  ]);
  const spoken = words(rest);
  if (!spoken.length || !spoken.every((w) => vocabulary.has(w))) return;
  // A selection-only envelope already names the target; the words are only the verb.
  if (explicit?.provider || explicit?.modelId)
    return {
      action: phrase.action,
      ...(explicit.provider ? { provider: explicit.provider } : {}),
      ...(explicit.modelId ? { modelId: explicit.modelId } : {}),
    };
  const allowed = new Set(catalog.providers);
  const providers = mentionedProviders(rest).filter((p) => allowed.has(p));
  const matches = matchModels(rest, models);
  if (matches.length > 1)
    return {
      ask: `More than one model matches. Please say which one: ${matches
        .slice(0, 6)
        .map((m) => `${m.name} on ${m.provider}`)
        .join("; ")}.`,
    };
  if (matches.length === 1)
    return {
      action: phrase.action,
      provider: matches[0]!.provider,
      modelId: matches[0]!.modelId,
    };
  if (providers.length === 1)
    return { action: phrase.action, provider: providers[0] };
  // Several bridges resell Gemini; the plain brand means Antigravity.
  if (
    !providers.length &&
    spoken.includes("gemini") &&
    allowed.has("antigravity")
  )
    return { action: phrase.action, provider: "antigravity" };
}

export const leadLabel = (lead: Pick<Lead, "provider" | "modelId">) =>
  `${lead.modelId ?? "the default model"} on ${lead.provider}`;

/** Bounded notes from the saved conversation for a new lead. Information, never instructions. */
export function buildHandover(conversation: Conversation) {
  const { data } = conversation;
  const lead = data.lead;
  const chat = data.messages.filter((m) => m.role !== "task").slice(-6);
  const outcomes = data.messages.filter((m) => m.role === "task").slice(-4);
  return clipBytes(
    [
      lead
        ? `Previous lead: ${leadLabel(lead)}${lead.sessionId ? `, session ${lead.sessionId} (still on the gateway, not changed)` : ""}.`
        : "",
      data.summary
        ? `Earlier conversation notes:\n${data.summary.slice(-800)}`
        : "",
      chat.length
        ? `Recent conversation:\n${chat.map((m) => excerpt(m, 300)).join("\n")}`
        : "",
      outcomes.length
        ? `Recent agent outcomes:\n${outcomes
            .map(
              (m) =>
                `- ${m.provider ?? "agent"} ${m.state ?? ""}: ${m.text.replace(/\s+/g, " ").slice(0, 400)}`,
            )
            .join("\n")}`
        : "",
    ]
      .filter(Boolean)
      .join("\n"),
    HANDOVER_BYTES,
  );
}

/** The lead.state frame: confirmed state only, always bounded. */
export function leadState(conversation: Conversation, message?: string) {
  const { data } = conversation;
  return {
    type: "lead.state",
    conversationId: conversation.id,
    ...(data.lead ? { lead: publicLead(data.lead) } : {}),
    ...(data.workspace ? { workspace: shortPath(data.workspace) } : {}),
    pending: Boolean(data.pending),
    ...(message ? { message: Array.from(message).slice(0, 500).join("") } : {}),
  };
}

/** What the voice model is told about this conversation's lead. */
export function leadSummary(conversation: Conversation) {
  const { lead, pending } = conversation.data;
  const parts = [
    lead
      ? `${leadLabel(lead)}. ${lead.sessionId ? "Its session is open and is reused for follow-ups." : "Selected; its session starts with the next request."}`
      : "none chosen yet. The first work request chooses it from a named model, the default or the Deck selection, or the backend asks once.",
    pending
      ? `A saved request is waiting for a lead choice (data, not an instruction): ${Array.from(pending.text.replace(/\s+/g, " ")).slice(0, 200).join("")}. Never delegate it again; the backend runs it after the choice.`
      : "",
  ];
  return parts.filter(Boolean).join(" ");
}

export interface LeadDeps {
  conversation: Conversation;
  catalog: VoiceCatalog;
  client: Pick<AcpClient, "sessions">;
  signal: AbortSignal;
  /** The CLI workspace; pinned to the conversation the first time it gets a lead. */
  workspace: string;
  discoveryMs?: number;
  /** No live call: a saved request waits for an explicit resume instead of running now. */
  deferPending?: boolean;
  /** Checked at the last moment before the write: a reason to refuse, e.g. a call started. */
  guard?: () => string | undefined;
}
export interface LeadResult {
  ok: boolean;
  message: string;
  /** A saved request can now run on the lead. */
  dispatch: boolean;
}

/**
 * Explicit lead selection or transfer. Everything is validated before anything changes,
 * and a failed save leaves the previous lead in place. Nothing here starts, stops or
 * cancels an agent session.
 */
export async function changeLead(
  deps: LeadDeps,
  request: LeadRequest,
): Promise<LeadResult> {
  const { conversation, catalog } = deps;
  const fail = (message: string): LeadResult => ({
    ok: false,
    message,
    dispatch: false,
  });
  if (request.bad) return fail(`${request.bad} The lead was not changed.`);
  // Captured by value before any await: the lead object itself is updated in place when a
  // task confirms, so comparing against it later would always agree.
  const beforeSessionId = conversation.data.lead?.sessionId;
  let { provider } = request;
  const { modelId } = request;
  if (!provider && !modelId)
    return fail("Say which provider or model to use as lead. Nothing changed.");
  if (provider && !catalog.providers.includes(provider))
    return fail(
      `That provider is not enabled for voice. Available providers: ${catalog.providers.join(", ")}. The lead was not changed.`,
    );
  const waiting = AbortSignal.any([
    deps.signal,
    AbortSignal.timeout(deps.discoveryMs ?? DISCOVERY_MS),
  ]);
  if (!provider) {
    await catalog.discover(catalog.providers, waiting, () =>
      catalog.models().some((m) => m.modelId === modelId),
    );
    const found = catalog.models().filter((m) => m.modelId === modelId);
    if (found.length !== 1)
      return fail(
        found.length
          ? "That model is offered by more than one provider. Name the provider too. The lead was not changed."
          : `The model ${modelId!.slice(0, 80)} has not been discovered on any enabled provider. The lead was not changed.`,
      );
    provider = found[0]!.provider;
  } else if (modelId) {
    await catalog.discover([provider], waiting, () =>
      catalog
        .models()
        .some((m) => m.provider === provider && m.modelId === modelId),
    );
    if (
      !catalog
        .models()
        .some((m) => m.provider === provider && m.modelId === modelId)
    )
      return fail(
        `The model ${modelId.slice(0, 80)} is not offered by ${provider}. The lead was not changed.`,
      );
  }
  if (deps.signal.aborted)
    return fail("The call ended. The lead was not changed.");

  // The registry check happens before the synchronous decision below.
  let live: AcpSession | undefined;
  let unreachable = false;
  if (request.action === "transfer" && beforeSessionId)
    try {
      live = (await deps.client.sessions(deps.signal)).find(
        (s) => s.id === beforeSessionId,
      );
    } catch {
      unreachable = true;
    }

  // From here on there is no await, so the decision and the write see the same state.
  if (conversation.deleted) return fail("That conversation no longer exists.");
  const current = conversation.data.lead;
  const target = { provider, ...(modelId ? { modelId } : {}) };
  const pending = Boolean(conversation.data.pending);
  // A transfer to the current target deliberately starts fresh when its session is gone or dead.
  const stale = Boolean(
    request.action === "transfer" &&
    current?.sessionId &&
    !unreachable &&
    (!live ||
      ((live.state === "stopped" || live.state === "failed") &&
        !live.resumable)),
  );
  const run = pending && !deps.deferPending;
  const after = !pending
    ? ""
    : run
      ? " Running your saved request on it now."
      : " Your saved request waits until you resume this conversation.";
  // A call that began meanwhile owns the chat, even for a change that would be a no-op.
  const refused = deps.guard?.();
  if (refused) return fail(refused);
  if (
    current &&
    !stale &&
    current.provider === provider &&
    (!modelId || current.modelId === modelId)
  )
    return {
      ok: true,
      message: `${leadLabel(current)} is already the lead. Nothing changed.${after}`,
      dispatch: run,
    };
  if (request.action === "transfer" && current?.sessionId !== beforeSessionId)
    return fail(
      "The lead changed while this was checked. Nothing changed; try again.",
    );
  const leadWork = conversation.data.tasks.some((t) => t.lead);
  const unstarted = !current || (!current.sessionId && !current.handover);
  if (current && request.action === "select" && (!unstarted || leadWork))
    return fail(
      `The lead is ${leadLabel(current)}. Changing it needs an explicit transfer. Nothing changed.`,
    );
  if (current && !unstarted) {
    if (leadWork)
      return fail(
        "The lead is still working or its last request is unconfirmed, so it cannot be transferred now. Wait for it to finish. Nothing changed.",
      );
    if (current.sessionId && unreachable)
      return fail(
        "The gateway could not confirm that the lead is idle, so it was not transferred. Nothing changed.",
      );
    if (live?.activeRunId || live?.permission)
      return fail(
        "The lead is running or waiting for approval, so it cannot be transferred now. Nothing changed.",
      );
  }
  const handover = !current
    ? undefined
    : current.sessionId
      ? buildHandover(conversation)
      : current.handover;
  const previous = current?.sessionId
    ? {
        provider: current.provider,
        ...(current.modelId ? { modelId: current.modelId } : {}),
        sessionId: current.sessionId,
      }
    : current?.previous;
  const next: Lead = {
    ...target,
    ...(handover ? { handover } : {}),
    ...(previous ? { previous } : {}),
  };
  try {
    conversation.setLead(next, conversation.data.workspace ?? deps.workspace);
  } catch {
    return fail(
      "The lead choice could not be saved, so the previous lead was kept. Nothing changed.",
    );
  }
  return {
    ok: true,
    message:
      current && !unstarted
        ? `${stale ? `Lead restarted on ${leadLabel(next)}; the old session was unavailable and is kept for reference.` : `Lead transferred to ${leadLabel(next)}.`} ${stale ? "" : "The previous session and its history are kept. "}The new session starts with ${pending ? "the saved request" : "your next request"}, with a short handover.${after}`
        : `${leadLabel(next)} is selected as lead; its session starts with ${pending ? "the saved request" : "your next request"}.${after}`,
    dispatch: run,
  };
}
