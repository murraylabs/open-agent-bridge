import { defineStore } from "pinia";
import { computed, onScopeDispose, reactive, ref } from "vue";
import { activityBars, addActivity, emptyActivity, type SessionActivity } from "@/lib/acp-activity";
import { dashboardChannelRuntime } from "@/lib/channel-runtime";
import type { AcpDetail, AcpSession } from "../../../src/acp/types";
const base=import.meta.env.VITE_REGISTRY_URL??"";
const MAX_TRACKED_SESSIONS=100;
export const useAcpStore=defineStore("acp",()=>{
  const sessions=ref<AcpSession[]>([]);
  const selectedId=ref<string|null>(null);
  const detail=ref<AcpDetail|null>(null);
  const error=ref("");
  let timer: ReturnType<typeof setTimeout>|undefined;
  let active=false;
  let generation=0;
  let controller: AbortController|undefined;
  const selected=computed(()=>sessions.value.find(s=>s.id===selectedId.value));
  const activity=reactive(new Map<string,SessionActivity>());
  const now=ref(Date.now());
  let clock: ReturnType<typeof setInterval>|undefined;
  function observe(id:string,event:{at:number;kind:string;text:string},source:"live"|"polled"){
    let entry=activity.get(id);
    if(!entry){
      if(activity.size>=MAX_TRACKED_SESSIONS)activity.delete(activity.keys().next().value!);
      activity.set(id,emptyActivity());
      entry=activity.get(id)!;
    }
    addActivity(entry,event,source,Date.now());
  }
  // One shared websocket covers every session, so no per-session polling is needed.
  const unsubscribe=dashboardChannelRuntime.on("registry",message=>{
    if(message.type!=="task.update"||message.data.skillId!=="acp")return;
    const payload=message.data.payload as {sessionId?:unknown;kind?:unknown;text?:unknown}|undefined;
    if(typeof payload?.sessionId!=="string"||typeof payload.kind!=="string"||typeof payload.text!=="string")return;
    observe(payload.sessionId,{at:Date.parse(message.data.timestamp),kind:payload.kind,text:payload.text},"live");
    now.value=Date.now();
  });
  const bars=(id:string)=>activityBars(activity.get(id),now.value);
  const latest=(id:string)=>activity.get(id)?.latest;
  onScopeDispose(()=>{unsubscribe();stop();});
  async function get<T>(path: string, signal: AbortSignal): Promise<T> {
    const response=await fetch(`${base}/acp${path}`,{headers:{"X-OAB-ACP":"1"},signal});
    if(!response.ok)throw new Error(response.status===404?"Restart the gateway to enable ACP session monitoring.":`ACP status unavailable (${response.status})`);
    return response.json();
  }
  async function refresh() {
    const current=++generation;
    controller?.abort();
    const currentController = new AbortController();
    controller=currentController;
    const timeout=setTimeout(()=>currentController.abort(),10000);
    try{
      const list=await get<AcpSession[]>("/sessions",currentController.signal);
      if(current!==generation)return;
      sessions.value=list;
      const id=selectedId.value;
      if(id){const result=await get<AcpDetail>(`/sessions/${id}`,currentController.signal);if(current===generation&&id===selectedId.value){detail.value=result;for(const event of result.activity)observe(id,event,"polled");}}
      error.value="";
    }catch(e){if(current===generation&&(e as Error).name!=="AbortError")error.value=(e as Error).message;}
    finally{clearTimeout(timeout);}
  }
  async function tick(){await refresh();if(active)timer=setTimeout(tick,1000);}
  function start(){if(active)return;active=true;now.value=Date.now();clock=setInterval(()=>{now.value=Date.now();},1000);void tick();}
  function stop(){active=false;clearInterval(clock);clearTimeout(timer);controller?.abort();}
  function select(id:string|null){selectedId.value=id;detail.value=null;void refresh();}
  return {sessions,selectedId,selected,detail,error,now,bars,latest,start,stop,select};
});
