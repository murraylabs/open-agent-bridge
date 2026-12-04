import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { AcpTransport } from "../acp/transport.js";
import { spawn } from "node:child_process";
vi.mock("node:child_process", { spy: true });
const paths: string[] = [];
const transports: AcpTransport[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const transport of transports.splice(0)) transport.close();
  for (const path of paths.splice(0))
    await vi.waitFor(() => rmSync(path, { recursive: true, force: true }));
});
it("hides adapter consoles without enabling a shell", async () => {
  const h = make(`process.stdin.once('data',()=>{process.stdin.destroy();});`);
  expect(spawn).toHaveBeenLastCalledWith(process.execPath, expect.any(Array), expect.objectContaining({ windowsHide: true, stdio: "pipe", detached: process.platform !== "win32" }));
  const options = vi.mocked(spawn).mock.calls.at(-1)?.[2];
  expect(options?.shell).toBeUndefined();
  await expect(h.transport.call("initialize", {})).rejects.toThrow(/exited/);
});
it("keeps stderr out of errors by default", async () => {
  vi.stubEnv("OAB_ACP_INCLUDE_STDERR", "0");
  const h = make(`process.stdin.once('data',()=>{process.stderr.write('private diagnostic');process.exitCode=1;process.stdin.destroy();});`);
  await expect(h.transport.call("initialize", {})).rejects.toThrow(/^ACP process exited \(1\)$/);
});
it("includes a bounded stderr tail on exit when explicitly enabled", async () => {
  vi.stubEnv("OAB_ACP_INCLUDE_STDERR", "1");
  const h = make(`process.stdin.once('data',()=>{process.stderr.write('discarded-prefix'+'x'.repeat(9000)+'quota exhausted',()=>{process.exitCode=1;process.stdin.destroy();});});`);
  const error = await h.transport.call("initialize", {}).catch((error: Error) => error);
  expect(error.message).toContain("quota exhausted");
  expect(error.message).not.toContain("discarded-prefix");
  expect(error.message.length).toBeLessThan(8300);
});
it("includes opt-in diagnostics when a request times out", async () => {
  vi.stubEnv("OAB_ACP_INCLUDE_STDERR", "1");
  const h = make(`process.stdin.on('data',()=>process.stderr.write('waiting for provider'));`);
  await expect(h.transport.call("initialize", {}, 1000)).rejects.toThrow(/initialize timed out[\s\S]*waiting for provider/);
});
it("reports adapter exit even when a descendant keeps stdio open", async () => {
  const h = make(`import {spawn} from 'node:child_process';process.stdin.once('data',()=>{const child=spawn(process.execPath,['-e','setTimeout(()=>{},10000)'],{stdio:['ignore',process.stdout,process.stderr]});child.unref();process.stdout.write(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{pid:child.pid}})+'\\n',()=>process.exit(1));});`);
  try {
    await expect(h.transport.call("initialize", {}, 3000)).rejects.toThrow(/ACP process exited \(1\)/);
    // The adapter exit is reported before the descendant closes the pipes.
    expect(h.callbacks.exited).toHaveBeenCalledTimes(1);
  } finally {
    const pid = h.callbacks.update.mock.calls[0]?.[0]?.pid;
    if (pid) { try { process.kill(pid); } catch { /* Already exited. */ } }
  }
});
function make(script: string) {
  const dir = mkdtempSync(join(tmpdir(), "acp-transport-"));
  paths.push(dir);
  const file = join(dir, "fake.mjs");
  writeFileSync(file, script);
  const callbacks = {
    update: vi.fn(),
    permission: vi.fn(async () => ({ outcome: { outcome: "cancelled" } })),
    exited: vi.fn(),
  };
  const transport = new AcpTransport(process.execPath, [file], dir, callbacks);
  transports.push(transport);
  return { transport, callbacks };
}
it("handles streamed ACP notifications, permission callbacks, and matching response IDs", async () => {
  const h = make(
    `import {createInterface} from 'node:readline';let promptId;const send=v=>process.stdout.write(JSON.stringify(v)+'\\n');createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(m.method==='initialize')send({jsonrpc:'2.0',id:m.id,result:{protocolVersion:1}});else if(m.method==='session/prompt'){promptId=m.id;send({jsonrpc:'2.0',method:'session/update',params:{update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'hello'}}}});send({jsonrpc:'2.0',id:900,method:'session/request_permission',params:{options:[]}});}else if(m.id===900)send({jsonrpc:'2.0',id:promptId,result:{stopReason:'end_turn'}});});`,
  );
  expect(await h.transport.call("initialize", {})).toEqual({
    protocolVersion: 1,
  });
  expect(await h.transport.call("session/prompt", {})).toEqual({
    stopReason: "end_turn",
  });
  expect(h.callbacks.update).toHaveBeenCalled();
  expect(h.callbacks.permission).toHaveBeenCalled();
});
it("fails malformed protocol output without hanging the caller", async () => {
  const h = make(
    `process.stdin.once('data',()=>process.stdout.write('not json\\n'));`,
  );
  await expect(h.transport.call("initialize", {})).rejects.toThrow(
    /invalid ACP JSON/,
  );
  expect(h.callbacks.exited).toHaveBeenCalled();
});
it("rejects outstanding requests when stopped and terminates the agent process", async () => {
  const h = make(
    `import {createInterface} from 'node:readline';createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(m.method==='initialize')process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{pid:process.pid}})+'\\n');});`,
  );
  const { pid } = await h.transport.call("initialize", {});
  const pending = h.transport.call("session/prompt", {});
  const rejection = expect(pending).rejects.toThrow(/stopped/);
  h.transport.close();
  await rejection;
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow());
});
