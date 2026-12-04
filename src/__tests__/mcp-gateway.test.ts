import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocketServer } from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { expect, it } from "vitest";
it("exposes only gateway tools and tracks independent MCP callers through shutdown", async () => {
 const app=express(); app.use(express.json()); const entries=new Set<string>();
 app.get("/health",(_req,res)=>res.json({status:"ok"}));
 app.post("/agents",(req,res)=>{entries.add(req.body.agentId);res.status(201).json(req.body);});
 app.delete("/agents/:id",(req,res)=>{entries.delete(req.params.id);res.json({removed:true});});
 app.post("/agents/:id/heartbeat",(_req,res)=>res.json({ok:true}));
 const server=createServer(app);const ws=new WebSocketServer({server});
 ws.on("connection",socket=>socket.on("message",()=>{}));
 await new Promise<void>(r=>server.listen(0,"127.0.0.1",r));
 const home=mkdtempSync(join(tmpdir(),"oab-mcp-test-"));
 const env=Object.fromEntries(Object.entries({...process.env,HOME:home,USERPROFILE:home}).filter((entry): entry is [string,string]=>typeof entry[1]==="string"));
 const clients=[new Client({name:"codex",version:"test"}),new Client({name:"codex",version:"test"})];
 const transports=clients.map(()=>new StdioClientTransport({command:process.execPath,args:["--import","tsx",fileURLToPath(new URL("../cli/index.ts",import.meta.url)),"mcp","start","--no-auto","--registry-url",`http://127.0.0.1:${(server.address() as {port:number}).port}`],env,stderr:"pipe"}));
 const until=async (predicate:()=>boolean)=>{const deadline=Date.now()+5000;while(!predicate()&&Date.now()<deadline)await new Promise(r=>setTimeout(r,25));expect(predicate()).toBe(true);};
 try {
  await Promise.all(clients.map((client,i)=>client.connect(transports[i])));
  const names=(await clients[0].listTools()).tools.map(tool=>tool.name);
  expect(names).toContain("acp_delegate");expect(names).toContain("acp_team_create");
  expect(names).not.toContain("message_client_session");expect(names).not.toContain("channel_inbox");
  await until(()=>entries.size===2);
  await clients[0].close(); await until(()=>entries.size===1);
  expect((await clients[1].listTools()).tools.length).toBe(11);
 } finally {
  await Promise.all(clients.map(c=>c.close()));
  ws.clients.forEach(socket=>{ socket.terminate(); });await new Promise<void>(r=>ws.close(()=>r()));
  server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));rmSync(home,{recursive:true,force:true});
 }
},60000);
