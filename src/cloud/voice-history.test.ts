import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resumeContext,
  TranscriptRecorder,
  VoiceHistory,
} from "./voice-history.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "oab-history-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const store = (device = "device-a") =>
  new VoiceHistory(device, undefined, root);
const delta = (role: "input" | "output", id: string, text: string) => ({
  type: `${role}_transcript.added`,
  item: { id, text },
});
const done = (id: string, role: string, transcript: string) => ({
  type: "turn.done",
  turn: { id, role, transcript },
});
const texts = (c: { data: { messages: { role: string; text: string }[] } }) =>
  c.data.messages.map((m) => `${m.role}: ${m.text}`);

describe("voice history", () => {
  it("reconciles interleaved roles in the observed event order", () => {
    const conversation = store().create();
    const recorder = new TranscriptRecorder(conversation);
    for (const event of [
      delta("input", "i1", "What was"),
      delta("input", "i2", " the codename"),
      delta("input", "i2", " the codename"),
      delta("output", "o1", "Violet"),
      delta("output", "o2", " Bad"),
      delta("output", "o3", "ger"),
      done("t1", "user", "What was the codename"),
      { type: "turn.created", turn: { id: "t2", role: "assistant" } },
      done("t2", "assistant", "Violet Badger."),
      done("t2", "assistant", "Violet Badger."),
      // The last delta arriving after its turn finished is not a new message.
      delta("output", "o4", "."),
    ])
      recorder.handle(event);
    recorder.close();
    expect(texts(conversation)).toEqual([
      "user: What was the codename",
      "assistant: Violet Badger.",
    ]);
    expect(conversation.data.title).toBe("What was the codename");
  });
  it("emits one stable caption per turn when roles interleave", () => {
    const bubbles: { role: string; turn: string; text: string }[] = [];
    const recorder = new TranscriptRecorder(
      store().create(),
      ({ role, turn, text, final }) => {
        const bubble = bubbles.find((b) => b.turn === turn);
        if (!bubble) bubbles.push({ role, turn, text });
        else bubble.text = final ? text : bubble.text + text;
      },
    );
    for (const event of [
      delta("input", "i1", "What was it"),
      delta("output", "o1", "Violet"),
      delta("input", "i2", "?"),
      delta("output", "o2", " Badger"),
      done("t1", "user", "What was it?"),
      done("t2", "assistant", "Violet Badger."),
      done("t2", "assistant", "Violet Badger."),
      delta("output", "o3", "."),
      delta("input", "i3", "Thanks."),
      delta("input", "i4", " Bye"),
      delta("output", "o4", "Welcome."),
      done("t3", "user", "Thanks."),
      done("t4", "assistant", "Welcome."),
      done("t5", "user", "Bye."),
    ])
      recorder.handle(event);
    expect(bubbles.map((b) => `${b.role}: ${b.text}`)).toEqual([
      "user: What was it?",
      "assistant: Violet Badger.",
      "user: Thanks.",
      "assistant: Welcome.",
      // Split from "Thanks." only when that turn finished, as saved history does.
      "user: Bye.",
    ]);
    expect(new Set(bubbles.map((b) => b.turn)).size).toBe(5);
  });
  it("keeps partial text and the next turn's early fragments", () => {
    const conversation = store().create();
    const recorder = new TranscriptRecorder(conversation);
    recorder.handle(delta("input", "i1", "First."));
    recorder.handle(delta("input", "i2", " Second"));
    recorder.handle(done("t1", "user", "First."));
    recorder.handle(delta("output", "o1", "Half an ans"));
    recorder.close();
    recorder.handle(done("t3", "assistant", "too late"));
    expect(texts(conversation)).toEqual([
      "user: First.",
      "user: Second",
      "assistant: Half an ans",
    ]);
  });
  it("persists privately across restarts, isolated by device and UUID", () => {
    const conversation = store().create();
    conversation.add({ role: "user", text: "codeword copper-owl-42" });
    const directory = join(root, "device-a");
    expect(readdirSync(directory)).toEqual([`${conversation.id}.json`]);
    expect(
      statSync(join(directory, `${conversation.id}.json`)).mode & 0o777,
    ).toBe(0o600);
    expect(statSync(directory).mode & 0o777).toBe(0o700);
    expect(texts(store().load(conversation.id)!)).toEqual([
      "user: codeword copper-owl-42",
    ]);
    expect(store("device-b").load(conversation.id)).toBeUndefined();
    expect(() => store("../x")).toThrow();
    expect(store().load("../../cloud")).toBeUndefined();
    writeFileSync(join(directory, `${conversation.id}.json`), "{broken");
    expect(store().list().items).toEqual([]);
  });
  it("bounds files, digests old turns and pages within the frame limit", () => {
    const conversation = store().create();
    for (let i = 0; i < 230; i++)
      conversation.add({ role: "user", text: `message ${i}` });
    expect(conversation.data.messages).toHaveLength(200);
    expect(conversation.data.omittedMessages).toBe(30);
    expect(conversation.data.summary).toContain("message 29");
    for (let i = 0; i < 20; i++)
      conversation.add({ role: "assistant", text: '漢"\n'.repeat(3000) });
    expect(
      statSync(join(root, "device-a", `${conversation.id}.json`)).size,
    ).toBeLessThanOrEqual(96_000);
    const seen: number[] = [];
    let before: number | undefined;
    do {
      const page = conversation.page(before);
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
        14_000,
      );
      expect(page.messages.length).toBeGreaterThan(0);
      seen.unshift(...page.messages.map((m) => m.at));
      before = page.nextBefore;
    } while (before);
    expect(seen).toEqual(conversation.data.messages.map((m) => m.at));
  });
  it("resumes with bounded history that is marked as past", () => {
    const conversation = store().create();
    for (let i = 0; i < 30; i++)
      conversation.add({
        role: i % 2 ? "assistant" : "user",
        text: `turn ${i} ${"x".repeat(100)}`,
      });
    conversation.add({ role: "user", text: "codeword copper-owl-42" });
    conversation.finishTask("run", {
      provider: "antigravity",
      state: "completed",
      text: "done",
    });
    const { initialItems, instructions } = resumeContext(conversation);
    expect(initialItems).toHaveLength(12);
    expect(initialItems.at(-1)).toEqual({
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "codeword copper-owl-42" }],
    });
    expect(initialItems.at(-2)!.content[0]!.type).toBe("output_text");
    expect(instructions).toContain("19 earlier messages");
    expect(instructions).toContain("not new requests");
    expect(instructions).toContain("antigravity completed");
    expect(resumeContext(store().create()).initialItems).toEqual([]);
  });
  it("lists newest first and keeps at most fifty", () => {
    const history = store();
    let last = "";
    for (let i = 0; i < 52; i++) {
      const c = history.create();
      c.add({ role: "user", text: `conversation ${i}` });
      last = c.id;
    }
    history.prune(last);
    const first = history.list();
    expect(first.items).toHaveLength(20);
    expect(readdirSync(join(root, "device-a"))).toHaveLength(50);
    expect(history.load(last)).toBeDefined();
    expect(history.list(40).items).toHaveLength(10);
  });
  it("deletes one conversation and stops late writers bringing it back", () => {
    const history = store();
    const keep = history.create();
    keep.add({ role: "user", text: "keep me" });
    const doomed = history.create();
    doomed.add({ role: "user", text: "delete me" });
    const recorder = new TranscriptRecorder(doomed);
    recorder.handle(delta("input", "i1", "half a sentence"));
    expect(history.delete(doomed.id)).toBe(true);
    expect(readdirSync(join(root, "device-a"))).toEqual([`${keep.id}.json`]);
    // Late writers: the closing recorder and a task watcher.
    recorder.close();
    doomed.add({ role: "assistant", text: "too late" });
    doomed.finishTask("run", { state: "completed", text: "late" });
    expect(() => doomed.beginTask("voice:new")).toThrow("deleted");
    expect(readdirSync(join(root, "device-a"))).toEqual([`${keep.id}.json`]);
    expect(history.load(doomed.id)).toBeUndefined();
    expect(history.list().items.map((i) => i.id)).toEqual([keep.id]);
    expect(history.delete(doomed.id)).toBe(false);
    expect(history.delete("../../x")).toBe(false);
    // Another device's conversation of the same id is out of reach.
    const other = store("device-b").create();
    other.add({ role: "user", text: "someone else" });
    expect(history.delete(other.id)).toBe(false);
    expect(store("device-b").load(other.id)).toBeDefined();
    expect(texts(store().load(keep.id)!)).toEqual(["user: keep me"]);
  });
});
