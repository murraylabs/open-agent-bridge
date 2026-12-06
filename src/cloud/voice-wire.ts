import type { AcpClient } from "./acp-client.js";
import type { VoiceCatalog } from "./voice-catalog.js";
import type { Conversation, VoiceHistory } from "./voice-history.js";
import { changeLead, leadState, type LeadRequest } from "./voice-lead.js";
import { catalogMessage, type VoiceCallTasks } from "./voice-tasks.js";
import type { VoiceTarget } from "./voice-router.js";

// Gateway side of the browser's catalog and lead controls. Kept apart from the
// relay socket so the frames it sends can be tested directly.

export interface WireActive {
  id: string;
  conversationId: string;
  tasks: Pick<VoiceCallTasks, "selectLead" | "publishCatalog">;
}
export interface WireDeps {
  history: Pick<VoiceHistory, "load">;
  catalog: VoiceCatalog;
  client: Pick<AcpClient, "sessions">;
  /** The CLI workspace, pinned to a conversation when it first gets a lead. */
  workspace: string;
  signal: AbortSignal;
  active: () => WireActive | undefined;
  /** Resolves when the previous call has finished writing its conversation. */
  closing: () => Promise<void> | undefined;
  send: (message: Record<string, unknown>) => void;
  clean: (text: string, max: number) => string;
  discoveryMs?: number;
}
export interface LeadControl {
  type: "lead.select" | "lead.transfer";
  connectionId: string;
  conversationId: string;
  provider: LeadRequest["provider"];
  modelId: string;
}

export class LeadWire {
  /** Offline controls run one at a time, so none decides on state another is about to change. */
  private chain: Promise<void> = Promise.resolve();
  constructor(private deps: WireDeps) {}

  /** Cached catalog now, discovery in the background; every browser gets its own reply. */
  async sendCatalog(connectionId: string) {
    const { catalog, client, send, active } = this.deps;
    catalog.refresh();
    const call = active();
    if (call?.id === connectionId) return void call.tasks.publishCatalog();
    let available = true;
    try {
      await client.sessions(AbortSignal.timeout(1500));
    } catch {
      available = false;
    }
    send({
      ...catalogMessage(catalog, [], available, this.deps.clean),
      connectionId,
    });
  }

  /** Select or transfer the lead, in the live call of that conversation or on a saved one. */
  changeLead(m: LeadControl) {
    const request: LeadRequest = {
      action: m.type === "lead.select" ? "select" : "transfer",
      provider: m.provider,
      modelId: m.modelId,
    };
    const call = this.deps.active();
    if (call) {
      // Only the live connection of the same conversation may change it.
      if (
        call.id !== m.connectionId ||
        call.conversationId !== m.conversationId
      )
        return this.reply(
          m,
          this.deps.history.load(m.conversationId),
          "Another voice call is active. End it before changing the lead of a different conversation. Nothing changed.",
        );
      return call.tasks.selectLead(request);
    }
    const run = this.chain.then(() => this.offline(m, request));
    this.chain = run.catch(() => {});
    return run;
  }

  private reply(
    m: LeadControl,
    conversation: Conversation | undefined,
    message: string,
  ) {
    this.deps.send(
      conversation
        ? { ...leadState(conversation, message), connectionId: m.connectionId }
        : {
            type: "lead.state",
            connectionId: m.connectionId,
            conversationId: m.conversationId,
            pending: false,
            message: message.slice(0, 500),
          },
    );
  }

  private async offline(m: LeadControl, request: LeadRequest) {
    const { history } = this.deps;
    try {
      await this.deps.closing();
      const conversation = history.load(m.conversationId);
      if (!conversation)
        return this.reply(
          m,
          undefined,
          "That conversation is no longer on this gateway. Nothing changed.",
        );
      const result = await changeLead(
        {
          conversation,
          catalog: this.deps.catalog,
          client: this.deps.client,
          signal: this.deps.signal,
          workspace: this.deps.workspace,
          discoveryMs: this.deps.discoveryMs,
          deferPending: true,
          // A call that began during discovery owns the conversation now.
          guard: () =>
            this.deps.active()
              ? "A voice call started, so the lead was not changed. Nothing changed."
              : undefined,
        },
        request,
      );
      this.reply(m, conversation, this.deps.clean(result.message, 500));
    } catch {
      this.reply(
        m,
        history.load(m.conversationId),
        "The lead could not be changed. Nothing changed.",
      );
    }
  }

  /**
   * A choice made in Deck before the first request. It is validated and saved before the
   * call is set up. A saved lead is never replaced. Returns a reason when it was not used.
   */
  async offerTarget(
    conversation: Conversation,
    target: VoiceTarget | undefined,
    signal: AbortSignal,
  ) {
    if (conversation.data.lead || !target?.provider) return;
    const result = await changeLead(
      {
        conversation,
        catalog: this.deps.catalog,
        client: this.deps.client,
        signal,
        workspace: this.deps.workspace,
        discoveryMs: this.deps.discoveryMs ?? 4000,
        deferPending: true,
      },
      { action: "select", provider: target.provider, modelId: target.modelId },
    );
    return result.ok ? undefined : result.message;
  }
}
