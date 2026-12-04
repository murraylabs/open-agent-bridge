import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function run(contents?: string, override?: string) {
  const home = mkdtempSync(join(tmpdir(), "oab-env-"));
  homes.push(home);
  if (contents !== undefined) {
    mkdirSync(join(home, ".open-agent-bridge"));
    writeFileSync(join(home, ".open-agent-bridge", ".env"), contents);
  }
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.OAB_ENV_TEST_VALUE;
  if (override !== undefined) env.OAB_ENV_TEST_VALUE = override;
  const modulePath = fileURLToPath(new URL("../cli/lib/env.ts", import.meta.url));
  return execFileSync(process.execPath, [
    "--import", "tsx", "--import", modulePath,
    "--eval", "console.log(process.env.OAB_ENV_TEST_VALUE ?? 'missing')",
  ], { env, encoding: "utf8" }).trim();
}

it("loads the per-user file without requiring a CLI flag", () => {
  expect(run('OAB_ENV_TEST_VALUE="synthetic value"\n')).toBe("synthetic value");
});
it("preserves existing environment values", () => {
  expect(run("OAB_ENV_TEST_VALUE=file-value\n", "shell-value")).toBe("shell-value");
});
it("allows startup without a per-user file", () => {
  expect(run()).toBe("missing");
});
