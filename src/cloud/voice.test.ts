import { describe, it, expect } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { voiceMessage, readVoiceAuth } from "./voice.js";
describe("cloud voice", () => {
  it("accepts only bounded signaling messages, never paths or arbitrary commands", () => {
    const base = {
      type: "start",
      connectionId: "11111111-1111-4111-8111-111111111111",
      sdp: "v=0\r\n",
    };
    expect(voiceMessage.safeParse(base).success).toBe(true);
    expect(voiceMessage.safeParse({ ...base, voice: "juniper" }).success).toBe(
      true,
    );
    expect(
      voiceMessage.safeParse({ ...base, voice: "unsupported" }).success,
    ).toBe(false);
    expect(
      voiceMessage.safeParse({ ...base, command: "execute" }).success,
    ).toBe(false);
    expect(
      voiceMessage.safeParse({ ...base, sdp: "v=0" + "a".repeat(64000) })
        .success,
    ).toBe(false);
    expect(
      voiceMessage.safeParse({ ...base, connectionId: "../other" }).success,
    ).toBe(false);
  });
  it("requires current OAuth credentials and does not accept an API key fallback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oab-voice-"));
    const file = join(dir, "auth.json");
    try {
      await writeFile(file, JSON.stringify({ OPENAI_API_KEY: "unused" }));
      await expect(readVoiceAuth(file)).rejects.toThrow("Codex ChatGPT login");
      const token = (exp: number) =>
        "header." +
        Buffer.from(JSON.stringify({ exp })).toString("base64url") +
        ".signature";
      await writeFile(
        file,
        JSON.stringify({
          tokens: { access_token: token(1), account_id: "test" },
        }),
      );
      await expect(readVoiceAuth(file)).rejects.toThrow("Codex ChatGPT login");
      await writeFile(
        file,
        JSON.stringify({
          tokens: {
            access_token: token(Date.now() / 1000 + 3600),
            account_id: "test",
          },
        }),
      );
      expect((await readVoiceAuth(file)).account_id).toBe("test");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
