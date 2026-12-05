import { describe, it, expect, vi } from "vitest";
import { mkdtemp, readFile, stat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  cloudOrigin,
  saveCredentials,
  readCredentials,
  cloudLogout,
} from "./login.js";
describe("cloud credential storage", () => {
  it("requires a safe HTTPS origin", () => {
    expect(cloudOrigin("https://deck.example/")).toBe("https://deck.example");
    for (const url of [
      "http://deck.example",
      "https://user:pass@deck.example",
      "https://deck.example/path",
      "https://deck.example/?token=x",
      "https://deck.example/#x",
    ])
      expect(() => cloudOrigin(url)).toThrow();
  });
  it("stores private credentials, refuses overwrite and reads them back", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oab-cloud-"));
    try {
      const file = join(dir, "cloud.json");
      expect(await readCredentials(file)).toBe(null);
      const c = {
        serviceUrl: "https://deck.example",
        token: "a".repeat(64),
        device: {
          id: "dcdde8bc-68e5-4cd6-8b96-cd712ebdf8d6",
          name: "Test gateway",
          platform: "linux",
          expires: Date.now() + 10000,
          status: "paired" as const,
        },
      };
      await saveCredentials(c, file);
      expect(await readCredentials(file)).toEqual(c);
      await expect(
        saveCredentials({ ...c, token: "b".repeat(64) }, file),
      ).rejects.toThrow();
      expect(JSON.parse(await readFile(file, "utf8")).token).toBe(c.token);
      if (process.platform !== "win32")
        expect((await stat(file)).mode & 0o777).toBe(0o600);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

it("keeps credentials on network failure but clears already revoked credentials", async () => {
  const dir = await mkdtemp(join(tmpdir(), "oab-cloud-logout-"));
  const file = join(dir, "cloud.json");
  try {
    const c = {
      serviceUrl: "https://deck.example",
      token: "a".repeat(64),
      device: {
        id: "dcdde8bc-68e5-4cd6-8b96-cd712ebdf8d6",
        name: "Test gateway",
        platform: "linux",
        expires: Date.now() + 10000,
        status: "paired" as const,
      },
    };
    await saveCredentials(c, file);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    await expect(cloudLogout(file)).rejects.toThrow("offline");
    expect(await readCredentials(file)).toEqual(c);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ error: "Revoked" }), { status: 401 }),
        ),
    );
    await cloudLogout(file);
    expect(await readCredentials(file)).toBe(null);
  } finally {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  }
});
