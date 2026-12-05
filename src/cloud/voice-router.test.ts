import { describe, expect, it } from "vitest";
import type { AcpSession } from "../acp/types.js";
import { validateLoopbackRegistryUrl } from "./acp-client.js";
import {
  chunkContextAppend,
  classifyRunOutcome,
  discoveryPlan,
  extractDelegation,
  resolveRoute,
  type CatalogModel,
} from "./voice-router.js";

const catalog: CatalogModel[] = [
  {
    provider: "antigravity",
    modelId: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
  },
  { provider: "antigravity", modelId: "gemini-4-neon", name: "Gemini 4 Neon" },
  {
    provider: "antigravity",
    modelId: "gemini-3.8-flash",
    name: "Gemini 3.8 Flash",
  },
  {
    provider: "antigravity",
    modelId: "claude-opus-5-5",
    name: "Claude Opus 5.5",
  },
  { provider: "claude", modelId: "opus", name: "Opus 5.5" },
  { provider: "claude", modelId: "default", name: "Default (recommended)" },
];
const allowed = ["antigravity", "claude", "codex"] as const;
const session = (extra: Partial<AcpSession> = {}): AcpSession => ({
  id: "22222222-2222-4222-8222-222222222222",
  provider: "claude",
  cwd: "/w",
  identity: "cloud-voice:d",
  title: "t",
  resumable: true,
  state: "idle",
  createdAt: 1,
  updatedAt: 1,
  ...extra,
});
const route = (
  text: string,
  extra: Partial<Parameters<typeof resolveRoute>[0]> = {},
) => resolveRoute({ text, catalog, allowed, sessions: [], ...extra });

describe("voice routing", () => {
  it("routes ping Gemini Hydrogen without any preselection", () => {
    expect(route("Ping Gemini Hydrogen.")).toMatchObject({
      ok: true,
      provider: "antigravity",
      modelId: "gemini-4-hydrogen",
    });
    expect(route("fix the default value with Hydrogen")).toMatchObject({
      modelId: "gemini-4-hydrogen",
    });
  });
  it("uses a named provider to settle shared model names", () => {
    expect(route("ask Claude Opus to say hi")).toMatchObject({
      ok: true,
      provider: "claude",
      modelId: "opus",
    });
    expect(route("ask Claude Opus on antigravity")).toMatchObject({
      provider: "antigravity",
      modelId: "claude-opus-5-5",
    });
  });
  it("asks instead of guessing", () => {
    expect(route("ask hydrogen or neon")).toMatchObject({ ok: false });
    expect(
      route("ping Gemini Helium", { defaults: { provider: "claude" } }),
    ).toMatchObject({ ok: false });
    expect(route("do the thing")).toMatchObject({ ok: false });
  });
  it("treats a spoken Gemini as Antigravity unless another provider is chosen", () => {
    const bridged = (
      provider: CatalogModel["provider"],
      modelId: string,
      name: string,
    ) => ({ provider, modelId, name });
    const multi: CatalogModel[] = [
      ...catalog,
      bridged(
        "opencode",
        "openrouter/google/gemini-4-hydrogen",
        "openrouter/Gemini 4 Hydrogen",
      ),
      bridged(
        "opencode",
        "openrouter/~google/gemini-hydrogen-latest",
        "openrouter/Gemini Hydrogen Latest",
      ),
      bridged("devin", "gemini-4-hydrogen", "Gemini 4 Hydrogen"),
    ];
    const everyone = ["antigravity", "claude", "opencode", "devin"] as const;
    const ask = (
      text: string,
      extra: Partial<Parameters<typeof resolveRoute>[0]> = {},
    ) =>
      resolveRoute({
        text,
        catalog: multi,
        allowed: everyone,
        sessions: [],
        ...extra,
      });
    const spoken =
      "Please ask Gemini Hydrogen to reply with hello from Hydrogen. Do not change any files.";
    expect(ask(spoken)).toMatchObject({
      ok: true,
      provider: "antigravity",
      modelId: "gemini-4-hydrogen",
    });
    expect(ask("ping Gemini Hydrogen on Devin")).toMatchObject({
      provider: "devin",
    });
    // Explicit OpenCode wins; its two Hydrogen variants still need a choice.
    const opencode = ask("ping Gemini Hydrogen on OpenCode");
    expect(opencode).toMatchObject({ ok: false });
    expect(JSON.stringify(opencode)).not.toContain("on antigravity");
    expect(ask(spoken, { target: { provider: "devin" } })).toMatchObject({
      provider: "devin",
    });
    expect(
      ask(spoken, {
        target: {
          provider: "opencode",
          modelId: "openrouter/google/gemini-4-hydrogen",
        },
      }),
    ).toMatchObject({
      provider: "opencode",
      modelId: "openrouter/google/gemini-4-hydrogen",
    });
    const selected = session({ provider: "devin" });
    expect(
      ask(spoken, {
        sessions: [selected],
        target: { sessionId: selected.id },
      }),
    ).toMatchObject({ provider: "devin", sessionId: selected.id });
    expect(ask("ping Hydrogen")).toMatchObject({ ok: false });
    expect(ask(spoken, { allowed: ["opencode", "devin"] })).toMatchObject({
      ok: false,
      message: expect.stringContaining("not enabled"),
    });
    expect(
      ask(spoken, {
        catalog: multi.filter((m) => m.provider !== "antigravity"),
      }),
    ).toMatchObject({
      ok: false,
      message: expect.stringContaining("No Gemini models"),
    });
    expect(
      discoveryPlan({
        text: spoken,
        catalog: multi.filter((m) => m.provider === "opencode"),
        allowed: everyone,
        sessions: [],
      }),
    ).toEqual({ providers: ["antigravity"] });
  });
  it("clarifies a spoken brand the selected agent does not offer", () => {
    const target = { provider: "claude" as const };
    expect(route("ping Gemini Helium", { target })).toMatchObject({
      ok: false,
    });
    expect(
      route("ping Gemini Helium", {
        sessions: [session()],
        target: { sessionId: session().id },
      }),
    ).toMatchObject({ ok: false });
    expect(route("add a test", { target })).toMatchObject({ ok: true });
  });
  it("accepts a structured handoff but ignores paths and commands", () => {
    const result = route(
      JSON.stringify({
        task: "say hi",
        provider: "antigravity",
        modelId: "gemini-4-neon",
        cwd: "/etc",
        registryUrl: "http://evil.test",
      }),
    );
    expect(result).toMatchObject({ ok: true, modelId: "gemini-4-neon" });
    expect(JSON.stringify(result)).not.toContain("etc");
    expect(route('{"task":"x","provider":"shell"}')).toMatchObject({
      ok: false,
    });
    expect(
      route('{"task":"x","provider":"claude","modelId":"nope"}'),
    ).toMatchObject({ ok: false });
  });
  it("follows up on owned sessions and starts anew on a provider switch", () => {
    const sessions = [session()];
    const target = { sessionId: sessions[0]!.id };
    expect(route("now add a test", { sessions, target })).toMatchObject({
      ok: true,
      sessionId: target.sessionId,
    });
    expect(
      route("follow up and add a test", {
        sessions,
        lastSessionId: target.sessionId,
      }),
    ).toMatchObject({ sessionId: target.sessionId });
    expect(
      route("ping Gemini Hydrogen", { sessions, target }),
    ).not.toHaveProperty("sessionId");
    expect(route("continue", { target })).toMatchObject({ ok: false });
    expect(
      route("add a test", {
        sessions: [session({ activeRunId: "x", state: "running" })],
        target,
      }),
    ).toMatchObject({ ok: false });
    const stale = route("add a test", {
      sessions: [session({ state: "stopped", resumable: false })],
      target,
    });
    expect(stale).toMatchObject({ ok: true, provider: "claude" });
    expect(stale).toHaveProperty("note");
    expect(stale).not.toHaveProperty("sessionId");
  });
  it("never reports a non-end_turn completion as success", () => {
    const run = (stopReason: string | undefined, response = "text") =>
      classifyRunOutcome({ state: "completed", stopReason, response }).state;
    expect(run("end_turn")).toBe("completed");
    expect(run("end_turn", " ")).toBe("completed_empty");
    expect(run("max_tokens")).toBe("incomplete");
    expect(run("max_turn_requests")).toBe("incomplete");
    expect(run("refusal")).toBe("refused");
    for (const state of ["failed", "cancelled", "interrupted"] as const)
      expect(classifyRunOutcome({ state, response: "" }).state).toBe(state);
  });
  it("chunks UTF-8 at 500 bytes and bounds the total", () => {
    const text = "a\u{1F600}漢".repeat(150);
    const chunks = chunkContextAppend(text);
    expect(chunks.join("")).toBe(text);
    expect(chunks.every((c) => Buffer.byteLength(c) <= 500)).toBe(true);
    const long = chunkContextAppend("漢".repeat(5000));
    expect(long.every((c) => Buffer.byteLength(c) <= 500)).toBe(true);
    expect(Buffer.byteLength(long.join(""))).toBeLessThanOrEqual(2000);
    expect(long.join("")).toContain("Truncated");
    expect(long.join("")).not.toContain("�");
  });
  it("reads only the subscription client delegation shape", () => {
    const event = {
      type: "delegation.created",
      item: {
        id: "item_1",
        type: "delegation",
        target: "client",
        content: [{ type: "input_text", text: "ping" }],
      },
    };
    expect(extractDelegation(event)).toEqual({ id: "item_1", text: "ping" });
    expect(
      extractDelegation({ ...event, type: "session.delegation.created" }),
    ).toBeUndefined();
  });
  it("only accepts a plain loopback http registry", () => {
    expect(validateLoopbackRegistryUrl("http://localhost:4999")).toBe(
      "http://localhost:4999",
    );
    for (const url of [
      "https://127.0.0.1:4999",
      "http://example.com",
      "http://user@127.0.0.1",
      "http://127.0.0.1/acp",
      "http://127.0.0.1?x=1",
    ])
      expect(() => validateLoopbackRegistryUrl(url)).toThrow();
  });
});
