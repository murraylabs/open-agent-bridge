import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import { resolveAcpCommand } from "../acp/command.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});
function fixture(command: string, packageName: string, local = false, stringBin = false) {
  const prefix = mkdtempSync(join(tmpdir(), "oab adapter & spaces-"));
  directories.push(prefix);
  const binDir = local ? join(prefix, "node_modules", ".bin") : prefix;
  const root = join(prefix, "node_modules", packageName);
  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(root, "dist"), { recursive: true });
  writeFileSync(join(binDir, `${command}.cmd`), "must not execute this wrapper");
  writeFileSync(join(root, "package.json"), JSON.stringify({ bin: stringBin ? "dist/main.js" : { [command]: "dist/main.js" } }));
  const script = join(root, "dist", "main.js");
  writeFileSync(script, "");
  return { binDir, script, root };
}
it.each([
  ["codex-acp", "@agentclientprotocol/codex-acp"],
  ["claude-agent-acp", "@agentclientprotocol/claude-agent-acp"],
  ["pi-acp", "pi-acp"],
])("resolves global %s with Node and preserves literal arguments", (command: string, pkg: string) => {
  const f = fixture(command, pkg);
  const args = ["--name", "literal & $(value)"];
  expect(resolveAcpCommand(command, args, "win32", { Path: f.binDir })).toEqual([process.execPath, [f.script, ...args]]);
});
it("supports local npm bins, quoted PATH entries and string bin declarations", () => {
  const f = fixture("pi-acp", "pi-acp", true, true);
  expect(resolveAcpCommand("pi-acp", [], "win32", { PATH: `"${f.binDir}"` })).toEqual([process.execPath, [f.script]]);
});
it("preserves native executables and PATH precedence", () => {
  const first = fixture("pi-acp", "pi-acp");
  const second = fixture("pi-acp", "pi-acp");
  writeFileSync(join(first.binDir, "pi-acp.exe"), "");
  expect(resolveAcpCommand("pi-acp", ["x"], "win32", { PATH: `${first.binDir};${second.binDir}` })).toEqual([join(first.binDir, "pi-acp.exe"), ["x"]]);
});
it("reports missing adapters and broken shims without silently selecting a later installation", () => {
  expect(() => resolveAcpCommand("pi-acp", [], "win32", {})).toThrow(/Install pi-acp/);
  const first = fixture("pi-acp", "pi-acp");
  const second = fixture("pi-acp", "pi-acp");
  rmSync(first.script);
  expect(() => resolveAcpCommand("pi-acp", [], "win32", { PATH: `${first.binDir};${second.binDir}` })).toThrow(/Reinstall pi-acp/);
});
it("leaves Unix commands, explicit paths and native providers unchanged", () => {
  for (const platform of ["linux", "darwin"] as const) expect(resolveAcpCommand("pi-acp", [], platform, {})).toEqual(["pi-acp", []]);
  expect(resolveAcpCommand("agy", ["acp", "--stdio"], "win32", {})).toEqual(["agy", ["acp", "--stdio"]]);
  expect(resolveAcpCommand("C:/custom/adapter.exe", [], "win32", {})).toEqual(["C:/custom/adapter.exe", []]);
});
