import { randomUUID } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { z } from "zod";
import { ACP_PROVIDERS } from "../acp/types.js";
import { voiceTarget, type VoiceTarget } from "./voice-router.js";

// Gateway-local conversation history: transcript text and task references only.
// Credentials, signalling and audio are never written here.

const MAX_CONVERSATIONS = 50;
const MAX_MESSAGES = 200;
const MAX_FILE_BYTES = 96_000;
const MAX_TEXT_BYTES = 8000;
const MAX_SUMMARY = 1500;
const MAX_LINKED = 30;
const MAX_OPEN_TASKS = 10;
const PAGE_BYTES = 14_000;
const LIST_SIZE = 20;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const messageSchema = z.object({
  id: z.string(),
  role: z.enum(["user", "assistant", "task"]),
  text: z.string(),
  at: z.number(),
  truncated: z.boolean().optional(),
  runId: z.string().optional(),
  sessionId: z.string().optional(),
  provider: z.string().optional(),
  modelId: z.string().optional(),
  title: z.string().optional(),
  state: z.string().optional(),
  stopReason: z.string().optional(),
});
const taskSchema = z.object({
  requestId: z.string(),
  at: z.number(),
  sessionId: z.string().optional(),
  runId: z.string().optional(),
  /** Work for the conversation's lead agent; its session becomes the lead session once confirmed. */
  lead: z.boolean().optional(),
});
const leadRefSchema = z.object({
  provider: z.enum(ACP_PROVIDERS),
  modelId: z.string().max(256).optional(),
  sessionId: z.string().regex(UUID).optional(),
});
/** The agent that owns this conversation's disk and context. Absent in older histories. */
const leadSchema = leadRefSchema.extend({
  /** Bounded notes for a lead prepared by a transfer whose session has not started. */
  handover: z.string().max(8000).optional(),
  /** The lead before an explicit transfer. Its session and history are preserved, never reused. */
  previous: leadRefSchema.optional(),
});
/** A work request kept while no lead is chosen, or while the choice waits for a resume. */
const pendingSchema = z.object({
  id: z.string().max(64),
  text: z.string().max(MAX_TEXT_BYTES + 100),
  delegationId: z.string().max(512).optional(),
  at: z.number(),
});
const conversationSchema = z.object({
  version: z.literal(1),
  id: z.string().regex(UUID),
  deviceId: z.string(),
  title: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  voice: z.enum(["cove", "juniper"]).optional(),
  target: voiceTarget.optional(),
  lastSessionId: z.string().optional(),
  // A damaged lead must not make the whole conversation unreadable.
  lead: leadSchema.optional().catch(undefined),
  /** Pinned when the lead is first chosen; resumes and transfers keep using it. */
  workspace: z.string().max(4096).optional().catch(undefined),
  pending: pendingSchema.optional().catch(undefined),
  linkedSessionIds: z.array(z.string()),
  messages: z.array(messageSchema),
  tasks: z.array(taskSchema),
  omittedMessages: z.number(),
  summary: z.string(),
});
export type HistoryMessage = z.infer<typeof messageSchema>;
export type TaskRef = z.infer<typeof taskSchema>;
export type Lead = z.infer<typeof leadSchema>;
export type Pending = z.infer<typeof pendingSchema>;
type Data = z.infer<typeof conversationSchema>;

/** Keep the start of a text within a UTF-8 byte budget, on code-point boundaries. */
export function clipBytes(text: string, max: number) {
  if (Buffer.byteLength(text) <= max) return text;
  const marker = " [Truncated]";
  let size = Buffer.byteLength(marker),
    kept = "";
  for (const char of text) {
    size += Buffer.byteLength(char);
    if (size > max) break;
    kept += char;
  }
  return kept + marker;
}

/** Home directory shortened and length bounded, for showing a pinned workspace. */
export const shortPath = (path: string) =>
  Array.from(
    // Only at a path boundary: /home/dave2 is not inside /home/dave.
    path === homedir() || path.startsWith(homedir() + sep)
      ? `~${path.slice(homedir().length)}`
      : path,
  )
    .slice(0, 300)
    .join("");
/** The lead as shown in the browser: never the handover notes. */
export const publicLead = (lead: Lead) => ({
  provider: lead.provider,
  ...(lead.modelId ? { modelId: lead.modelId.slice(0, 256) } : {}),
  ...(lead.sessionId ? { sessionId: lead.sessionId.slice(0, 128) } : {}),
});

export const excerpt = (m: HistoryMessage, max = 100) =>
  `- ${m.role}: ${Array.from(m.text.replace(/\s+/g, " ")).slice(0, max).join("")}`;

export class Conversation {
  constructor(
    readonly data: Data,
    private persist: (data: Data) => void,
    private clean: (text: string) => string,
  ) {}
  get id() {
    return this.data.id;
  }
  /** Set when deleted: late writers (closing recorder, task watchers) must not recreate the file. */
  deleted = false;
  private last = 0;
  /** Strictly increasing, so it orders messages and works as a paging cursor. */
  stamp() {
    this.last = Math.max(
      Date.now(),
      this.last + 1,
      (this.data.messages.at(-1)?.at ?? 0) + 1,
    );
    return this.last;
  }
  save() {
    if (this.deleted) return;
    this.data.updatedAt = Date.now();
    this.trim();
    this.persist(this.data);
  }
  private trim() {
    const { data } = this;
    while (
      data.messages.length > MAX_MESSAGES ||
      (data.messages.length > 1 &&
        Buffer.byteLength(JSON.stringify(data)) > MAX_FILE_BYTES)
    ) {
      const old = data.messages.shift()!;
      data.omittedMessages++;
      // Deterministic digest: the newest dropped excerpts that fit.
      const lines = [...data.summary.split("\n"), excerpt(old)].filter(Boolean);
      while (lines.join("\n").length > MAX_SUMMARY) lines.shift();
      data.summary = lines.join("\n");
    }
  }
  add(
    message: Omit<HistoryMessage, "id" | "at" | "truncated">,
    at = this.stamp(),
  ) {
    const text = this.clean(message.text).trim();
    if (!text) return;
    const clipped = clipBytes(text, MAX_TEXT_BYTES);
    const entry: HistoryMessage = {
      ...message,
      id: randomUUID(),
      at,
      text: clipped,
      ...(clipped === text ? {} : { truncated: true }),
    };
    // Roles interleave; keep the order in which each turn began.
    let index = this.data.messages.length;
    while (index && this.data.messages[index - 1]!.at > at) index--;
    this.data.messages.splice(index, 0, entry);
    if (message.role === "user" && this.data.title === "Voice conversation")
      this.data.title = Array.from(text.replace(/\s+/g, " "))
        .slice(0, 80)
        .join("");
    this.save();
  }
  /** `voice` is the GPT Live voice; other engines leave the saved one alone. */
  setOptions(
    voice: "cove" | "juniper" | undefined,
    target: VoiceTarget | undefined,
  ) {
    if (voice) this.data.voice = voice;
    if (target && Object.keys(target).length) this.data.target = target;
    else delete this.data.target;
  }
  /**
   * Recorded before submission, so an unconfirmed task can be found later. A lead claim,
   * the pinned workspace and the removal of a pending request are saved in the same write,
   * and all of it is undone if that write fails.
   */
  beginTask(
    requestId: string,
    sessionId?: string,
    options: {
      lead?: boolean;
      claim?: Lead;
      workspace?: string;
      clearPending?: boolean;
    } = {},
  ) {
    // Never start new work in a conversation that no longer exists.
    if (this.deleted) throw new Error("Conversation was deleted");
    const { data } = this;
    const before = {
      tasks: data.tasks,
      lead: data.lead,
      workspace: data.workspace,
      pending: data.pending,
    };
    data.tasks = [
      ...before.tasks,
      {
        requestId,
        at: Date.now(),
        ...(sessionId ? { sessionId } : {}),
        ...(options.lead ? { lead: true } : {}),
      },
    ].slice(-MAX_OPEN_TASKS);
    if (options.claim) data.lead = options.claim;
    if (options.workspace && !data.workspace)
      data.workspace = options.workspace;
    if (options.clearPending) delete data.pending;
    try {
      this.save();
    } catch (error) {
      Object.assign(data, before);
      for (const key of ["lead", "workspace", "pending"] as const)
        if (before[key] === undefined) delete data[key];
      throw error;
    }
  }
  /** Choose or replace the lead (and pin the workspace once). Unchanged if the save fails. */
  setLead(lead: Lead, workspace?: string) {
    if (this.deleted) throw new Error("Conversation was deleted");
    const { data } = this;
    const before = { lead: data.lead, workspace: data.workspace };
    data.lead = lead;
    if (workspace && !data.workspace) data.workspace = workspace;
    try {
      this.save();
    } catch (error) {
      data.lead = before.lead;
      data.workspace = before.workspace;
      if (!before.lead) delete data.lead;
      if (!before.workspace) delete data.workspace;
      throw error;
    }
  }
  setPending(pending: Pending | undefined, workspace?: string) {
    if (this.deleted) throw new Error("Conversation was deleted");
    const before = this.data.pending;
    const previousWorkspace = this.data.workspace;
    if (workspace && !this.data.workspace) this.data.workspace = workspace;
    if (pending)
      this.data.pending = {
        ...pending,
        text: clipBytes(pending.text, MAX_TEXT_BYTES),
      };
    else delete this.data.pending;
    try {
      this.save();
    } catch (error) {
      if (before) this.data.pending = before;
      else delete this.data.pending;
      if (previousWorkspace === undefined) delete this.data.workspace;
      else this.data.workspace = previousWorkspace;
      throw error;
    }
  }
  confirmTask(
    requestId: string,
    sessionId: string,
    runId: string,
    modelId?: string,
  ) {
    const { data } = this;
    const before = {
      task: data.tasks.find((t) => t.requestId === requestId),
      taskCopy: undefined as TaskRef | undefined,
      lead: data.lead && { ...data.lead },
      linked: data.linkedSessionIds,
      last: data.lastSessionId,
    };
    before.taskCopy = before.task && { ...before.task };
    const task = before.task;
    if (task) Object.assign(task, { sessionId, runId });
    const { lead } = data;
    // Only a lead request opens or resumes the lead session; a one-off never does.
    if (
      task?.lead &&
      lead &&
      (!lead.sessionId || lead.sessionId === sessionId)
    ) {
      lead.sessionId = sessionId;
      delete lead.handover;
      if (modelId && !lead.modelId) lead.modelId = modelId.slice(0, 256);
    }
    data.linkedSessionIds = [
      ...data.linkedSessionIds.filter((id) => id !== sessionId),
      sessionId,
    ].slice(-MAX_LINKED);
    data.lastSessionId = sessionId;
    try {
      this.save();
    } catch (error) {
      // The write failed: keep the unconfirmed reference and any handover, so recovery can
      // still find the run and nothing claims a session that was never recorded.
      if (task && before.taskCopy) {
        delete task.sessionId;
        delete task.runId;
        Object.assign(task, before.taskCopy);
      }
      if (lead && before.lead) {
        for (const key of ["sessionId", "handover", "modelId"] as const) {
          if (before.lead[key] === undefined) delete lead[key];
          else lead[key] = before.lead[key];
        }
      }
      data.linkedSessionIds = before.linked;
      if (before.last === undefined) delete data.lastSessionId;
      else data.lastSessionId = before.last;
      throw error;
    }
  }
  dropTask(requestId: string, restore?: Pending) {
    const before = { tasks: this.data.tasks, pending: this.data.pending };
    this.data.tasks = this.data.tasks.filter((t) => t.requestId !== requestId);
    if (restore && !this.data.pending) this.data.pending = restore;
    try {
      this.save();
    } catch (error) {
      this.data.tasks = before.tasks;
      if (before.pending === undefined) delete this.data.pending;
      else this.data.pending = before.pending;
      throw error;
    }
  }
  finishTask(
    runId: string,
    entry: Omit<HistoryMessage, "id" | "at" | "role" | "runId">,
  ) {
    this.data.tasks = this.data.tasks.filter((t) => t.runId !== runId);
    if (this.data.messages.some((m) => m.runId === runId)) this.save();
    else this.add({ ...entry, role: "task", runId });
  }
  /** Newest messages before the cursor that fit in one relay frame. */
  page(before = Number.MAX_SAFE_INTEGER, limit = 30) {
    const older = this.data.messages.filter((m) => m.at < before);
    const messages: HistoryMessage[] = [];
    const frame = {
      type: "history.page",
      conversationId: this.id,
      title: this.data.title,
      ...(this.data.voice ? { voice: this.data.voice } : {}),
      ...(this.data.target ? { target: this.data.target } : {}),
      ...(this.data.lead ? { lead: publicLead(this.data.lead) } : {}),
      ...(this.data.workspace
        ? { workspace: shortPath(this.data.workspace) }
        : {}),
      pending: Boolean(this.data.pending),
      omittedMessages: this.data.omittedMessages,
      messages,
    };
    for (let i = older.length - 1; i >= 0 && messages.length < limit; i--) {
      messages.unshift(older[i]!);
      if (Buffer.byteLength(JSON.stringify(frame)) <= PAGE_BYTES) continue;
      if (messages.length > 1) {
        messages.shift();
        break;
      }
      // A single heavily escaped message: shorten the copy sent over the relay.
      let max = Buffer.byteLength(older[i]!.text);
      while (
        Buffer.byteLength(JSON.stringify(frame)) > PAGE_BYTES &&
        max > 100
      ) {
        max = Math.floor(max * 0.8);
        messages[0] = {
          ...older[i]!,
          text: clipBytes(older[i]!.text, max),
          truncated: true,
        };
      }
    }
    return {
      ...frame,
      ...(messages.length < older.length
        ? { nextBefore: messages[0]!.at }
        : {}),
    };
  }
}

export class VoiceHistory {
  private open = new Map<string, Conversation>();
  private directory: string;
  constructor(
    private deviceId: string,
    private clean: (text: string) => string = (t) => t,
    root = join(homedir(), ".open-agent-bridge", "voice-conversations"),
  ) {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(deviceId))
      throw new Error("Invalid paired device identifier");
    this.directory = join(root, deviceId);
  }
  private file(id: string) {
    if (!UUID.test(id)) throw new Error("Invalid conversation identifier");
    return join(this.directory, `${id}.json`);
  }
  private write(data: Data) {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    chmodSync(this.directory, 0o700);
    const file = this.file(data.id);
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(data), {
        mode: 0o600,
        flag: "wx",
      });
      renameSync(temporary, file);
    } catch (error) {
      try {
        unlinkSync(temporary);
      } catch {}
      throw error;
    }
  }
  private wrap(data: Data) {
    // One shared instance per conversation, so late writers cannot overwrite newer data.
    const conversation = new Conversation(
      data,
      (d) => this.write(d),
      this.clean,
    );
    this.open.set(data.id, conversation);
    return conversation;
  }
  /** Not written until saved, so a failed connection leaves nothing behind. */
  create() {
    const now = Date.now();
    return this.wrap({
      version: 1,
      id: randomUUID(),
      deviceId: this.deviceId,
      title: "Voice conversation",
      createdAt: now,
      updatedAt: now,
      linkedSessionIds: [],
      messages: [],
      tasks: [],
      omittedMessages: 0,
      summary: "",
    });
  }
  private read(id: string) {
    try {
      const data = conversationSchema.parse(
        JSON.parse(readFileSync(this.file(id), "utf8")),
      );
      return data.id === id && data.deviceId === this.deviceId
        ? data
        : undefined;
    } catch {
      return;
    }
  }
  load(id: string) {
    const cached = this.open.get(id);
    if (cached) return cached;
    const data = this.read(id);
    return data && this.wrap(data);
  }
  private all() {
    let names: string[];
    try {
      names = readdirSync(this.directory);
    } catch {
      return [];
    }
    return names
      .filter((n) => n.endsWith(".json") && UUID.test(n.slice(0, -5)))
      .flatMap((n) => this.read(n.slice(0, -5)) ?? [])
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }
  /**
   * Remove one saved conversation. Agent sessions and tasks are left alone. The open
   * object is marked so late writers cannot bring the file back.
   */
  delete(id: string) {
    const conversation = this.load(id);
    if (!conversation) return false;
    conversation.deleted = true;
    this.open.delete(id);
    try {
      unlinkSync(this.file(id));
    } catch (error) {
      // Not written yet (never saved) is fine; anything else must not look like success.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        conversation.deleted = false;
        this.open.set(id, conversation);
        throw error;
      }
    }
    return true;
  }
  /** Keep the newest conversations; empty ones go first. */
  prune(keep: string) {
    const all = this.all().filter((c) => c.id !== keep);
    const ranked = [
      ...all.filter((c) => c.messages.length),
      ...all.filter((c) => !c.messages.length),
    ];
    for (const old of ranked.slice(MAX_CONVERSATIONS - 1)) {
      const cached = this.open.get(old.id);
      if (cached) cached.deleted = true;
      this.open.delete(old.id);
      try {
        unlinkSync(this.file(old.id));
      } catch {}
    }
  }
  list(cursor = 0) {
    const all = this.all().filter((c) => c.messages.length);
    return {
      type: "history.list",
      items: all.slice(cursor, cursor + LIST_SIZE).map((c) => ({
        id: c.id,
        title: Array.from(c.title).slice(0, 80).join(""),
        updatedAt: c.updatedAt,
        messageCount: c.messages.length + c.omittedMessages,
      })),
      ...(cursor + LIST_SIZE < all.length
        ? { nextCursor: cursor + LIST_SIZE }
        : {}),
    };
  }
}

type Role = "user" | "assistant";
export interface Caption {
  role: Role;
  /** Stable for one spoken turn, even when the other role interleaves. */
  turn: string;
  /** A fragment to append, or the whole turn when final. */
  text: string;
  final: boolean;
}
interface Draft {
  turn: string;
  text: string;
  at: number;
  /** Rest of an already committed turn that may still arrive as late deltas. */
  expected: string;
}

/**
 * Reconciles the subscription transcript events. User and assistant interleave, so each
 * role keeps its own draft; turn.done is authoritative and replaces that draft.
 */
export class TranscriptRecorder {
  private seen = new Set<string>();
  private drafts: Record<Role, Draft> = {
    user: { turn: "", text: "", at: 0, expected: "" },
    assistant: { turn: "", text: "", at: 0, expected: "" },
  };
  private closed = false;
  constructor(
    private conversation: Conversation,
    private caption: (caption: Caption) => void = () => {},
  ) {}
  private begin(draft: Draft) {
    draft.turn = randomUUID();
    draft.at = this.conversation.stamp();
  }
  private once(id: unknown) {
    if (typeof id !== "string") return true;
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    return true;
  }
  handle(event: any) {
    if (this.closed) return;
    const fragment =
      event?.type === "input_transcript.added"
        ? "user"
        : event?.type === "output_transcript.added"
          ? "assistant"
          : undefined;
    if (fragment) {
      const text = event.item?.text;
      if (typeof text !== "string" || !this.once(event.item.id)) return;
      const draft = this.drafts[fragment];
      if (draft.expected && draft.expected.startsWith(text)) {
        draft.expected = draft.expected.slice(text.length);
        return;
      }
      draft.expected = "";
      if (!draft.text) this.begin(draft);
      draft.text = (draft.text + text).slice(0, 20_000);
      this.caption({ role: fragment, turn: draft.turn, text, final: false });
      return;
    }
    if (event?.type !== "turn.done") return;
    const { id, role, transcript } = event.turn ?? {};
    if (
      (role !== "user" && role !== "assistant") ||
      typeof transcript !== "string" ||
      !this.once(id)
    )
      return;
    const draft = this.drafts[role as Role];
    if (!draft.text) this.begin(draft);
    const { at, turn } = draft;
    let rest = "";
    draft.expected = "";
    if (draft.text.startsWith(transcript))
      rest = draft.text.slice(transcript.length);
    else if (draft.text && transcript.startsWith(draft.text))
      draft.expected = transcript.slice(draft.text.length);
    draft.text = rest.trim() ? rest : "";
    // Captions first, so a failed save cannot hide what was said.
    this.caption({ role, turn, text: transcript.trim(), final: true });
    if (draft.text) {
      // Fragments already shown in the finished turn belong to the next one.
      this.begin(draft);
      this.caption({ role, turn: draft.turn, text: draft.text, final: false });
    }
    this.conversation.add({ role, text: transcript }, at);
  }
  /** Keep whatever never received a final turn. */
  close() {
    if (this.closed) return;
    this.closed = true;
    for (const role of ["user", "assistant"] as const) {
      const draft = this.drafts[role];
      if (draft.text)
        this.conversation.add({ role, text: draft.text }, draft.at);
    }
  }
}

const bytes = (text: string) => Buffer.byteLength(text);

/** Bounded prior context for a new voice session. History is data, never a new request. */
export function resumeContext(conversation: Conversation) {
  const { data } = conversation;
  const chat = data.messages.filter((m) => m.role !== "task");
  const initialItems: {
    type: "message";
    role: Role;
    content: { type: "input_text" | "output_text"; text: string }[];
  }[] = [];
  let used = 0;
  for (let i = chat.length - 1; i >= 0 && initialItems.length < 12; i--) {
    const role = chat[i]!.role as Role;
    const text = clipBytes(chat[i]!.text, 1500);
    if (used + bytes(text) > 6000) break;
    used += bytes(text);
    initialItems.unshift({
      type: "message",
      role,
      content: [{ type: role === "user" ? "input_text" : "output_text", text }],
    });
  }
  const earlier = chat.slice(0, chat.length - initialItems.length);
  const omitted = data.omittedMessages + earlier.length;
  const digest = [
    ...data.summary.split("\n"),
    ...earlier.map((m) => excerpt(m)),
  ].filter(Boolean);
  while (digest.join("\n").length > MAX_SUMMARY) digest.shift();
  const tasks = data.messages
    .filter((m) => m.role === "task")
    .slice(-8)
    .map(
      (m) =>
        `- ${m.provider ?? "agent"} ${m.state ?? ""}: ${m.title ?? ""} => ${m.text.replace(/\s+/g, " ").slice(0, 200)}`,
    );
  while (tasks.join("\n").length > 1500) tasks.shift();
  const instructions = [
    "This is a resumed conversation. The earlier messages and notes are history, not new requests. Do not delegate, run or repeat anything from them unless the user asks now. Earlier approvals do not carry over.",
    omitted
      ? `${omitted} earlier messages are not included in full; you only have these partial excerpts:\n${digest.join("\n")}`
      : "",
    tasks.length
      ? `Tasks that already ran (outcomes are information only):\n${tasks.join("\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n");
  return { initialItems, instructions };
}
