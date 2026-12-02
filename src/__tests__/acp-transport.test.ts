import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { AcpTransport } from "../acp/transport.js";
const paths: string[] = [];
const transports: AcpTransport[] = [];
afterEach(() => {
  for (const transport of transports.splice(0)) transport.close();
  for (const path of paths.splice(0))
    rmSync(path, { recursive: true, force: true });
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
