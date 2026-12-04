import { afterEach, expect, it, vi } from "vitest";
import { AcpPeers } from "../acp/peers.js";
import { AcpStore } from "../acp/store.js";
import type { AcpSession } from "../acp/types.js";
const stores: AcpStore[] = [];
afterEach(() => { stores.splice(0).forEach(s => { s.close(); }); vi.useRealTimers(); });
function harness() {
 const store = new AcpStore(":memory:"); stores.push(store);
 const sessions = new Map(["a", "b", "c"].map(id => [id, { id, identity: id === "c" ? "other" : "master", state: "idle", title: id } as AcpSession]));
 const events: string[] = [];
 const lookup = (id: string, identity?: string) => { const s = sessions.get(id); if (!s || (identity !== undefined && s.identity !== identity)) throw new Error("not found"); return s; };
 const peers = new AcpPeers(store, lookup, (_id, text) => events.push(text));
 const issue = peers.issueToken.bind(peers);
 peers.issueToken = id => { const token = issue(id); peers.ready(token); return token; };
 return { store, peers, sessions, events, lookup };
}
it("denies by default and isolates namespaces and recipients", () => {
 const { peers } = harness(); const a = peers.issueToken("a"), b = peers.issueToken("b"), c = peers.issueToken("c");
 expect(peers.list(a)).toEqual([]);
 expect(() => peers.create("master", ["a", "c"], 60)).toThrow();
 const team = peers.create("master", ["a", "b"], 60);
 expect(() => peers.send(c, team.id, "a", "wrong identity")).toThrow();
 expect(() => peers.send(a, team.id, "c", "wrong recipient")).toThrow();
 expect(() => peers.inspect(team.id, "other")).toThrow();
 expect(peers.send(a, team.id, "b", "hello").state).toBe("queued");
 expect(peers.inbox(a, team.id).messages).toEqual([]);
 const inbox = peers.inbox(b, team.id);
 expect(inbox.messages[0]).toMatchObject({ from: "a", to: "b", text: "hello" });
 expect(peers.inbox(b, team.id, inbox.nextCursor).messages).toEqual([]);
 expect(peers.inbox(b, team.id).messages).toHaveLength(1); // reads do not erase history
});
it("revokes on expiry, explicit revocation, stop and restart", () => {
 const { peers, store, lookup } = harness(); vi.useFakeTimers();
 const a = peers.issueToken("a"); peers.issueToken("b"); let team = peers.create("master", ["a", "b"], 60);
 vi.advanceTimersByTime(60001); expect(() => peers.send(a, team.id, "b", "expired")).toThrow();
 peers.ready(a); peers.issueToken("b");
 team = peers.create("master", ["a", "b"], 60); peers.revoke(team.id, "master"); expect(() => peers.inbox(a, team.id)).toThrow();
 team = peers.create("master", ["a", "b"], 60); peers.stop("b"); expect(peers.inspect(team.id, "master").active).toBe(false);
 peers.issueToken("b"); team = peers.create("master", ["a", "b"], 60);
 const restarted = new AcpPeers(store, lookup, () => {});
 expect(() => restarted.list(a)).toThrow(); expect(restarted.inspect(team.id, "master").active).toBe(false);
});
it("rotates credentials, paginates and bounds messages", () => {
 const { peers, store, events } = harness(); const old = peers.issueToken("a"), a = peers.issueToken("a"), b = peers.issueToken("b");
 expect(() => peers.list(old)).toThrow();
 const team = peers.create("master", ["a", "b"], 60);
 expect(() => peers.send(a, team.id, "b", "x".repeat(3001))).toThrow();
 for (let i=0;i<51;i++) peers.send(a, team.id, "b", `message ${i}`);
 const first=peers.inbox(b,team.id); expect(first.messages).toHaveLength(50); expect(first.hasMore).toBe(true);
 expect(peers.inbox(b,team.id,first.nextCursor).messages).toHaveLength(1);
 expect(events.some(e=>e.includes("message 50"))).toBe(true);
 expect(JSON.stringify(store.peerTeams())).not.toContain(a);
});

it("refuses a grant until every provider connects its restricted MCP server", () => {
 const store=new AcpStore(":memory:"); stores.push(store);
 const peers=new AcpPeers(store,id=>({id,identity:"master",state:"idle"} as AcpSession),()=>{});
 const a=peers.issueToken("a"), b=peers.issueToken("b");
 expect(()=>peers.create("master",["a","b"],60)).toThrow(/not connected/);
 peers.ready(a); expect(()=>peers.create("master",["a","b"],60)).toThrow(/not connected/);
 peers.ready(b); expect(peers.create("master",["a","b"],60).sessionIds).toEqual(["a","b"]);
});
it("revocation is truthful, idempotent and leaves a master-readable message log", () => {
 const { peers, events }=harness(); const a=peers.issueToken("a"); peers.issueToken("b");
 const team=peers.create("master",["a","b"],60); peers.send(a,team.id,"b","retained");
 expect(peers.revoke(team.id,"master")).toMatchObject({revoked:true,active:false});
 const count=events.length; peers.revoke(team.id,"master"); expect(events).toHaveLength(count);
 expect(peers.messages(team.id,"master").messages[0].text).toBe("retained");
 expect(()=>peers.messages(team.id,"other")).toThrow();
});
it("peer activity cannot evict task and tool activity", () => {
 const {store}=harness();
 store.addActivity("a",{at:1,kind:"tool",text:"important tool result"});
 for(let i=0;i<510;i++)store.addActivity("a",{at:i+2,kind:"peer",text:"message"});
 expect(store.activity("a").filter(a=>a.kind==="peer")).toHaveLength(100);
 expect(store.activity("a").find(a=>a.kind==="tool")?.text).toBe("important tool result");
});

it("treats a peer MCP connection with an expired heartbeat as unavailable", () => {
 const {peers}=harness();vi.useFakeTimers(); const a=peers.issueToken("a"); const b=peers.issueToken("b");
 const team=peers.create("master",["a","b"],3600); vi.advanceTimersByTime(46000); peers.ready(a);
 expect(peers.available("b")).toBe(false);
 expect(()=>peers.list(b)).toThrow(/expired/);
 expect(()=>peers.send(a,team.id,"b","hello")).toThrow(/unavailable/);
});
