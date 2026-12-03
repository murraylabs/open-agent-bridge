import { defineStore } from "pinia";
import { computed, markRaw, onScopeDispose, reactive, ref } from "vue";
import { activityBars, addActivity, emptyActivity, observedBars, RANGES, RETENTION_MS, type ObservedSpan, type RangeMinutes, type SessionActivity } from "@/lib/acp-activity";
import { dashboardChannelRuntime } from "@/lib/channel-runtime";
import { useRegistryStore } from "@/stores/registry";
import type { AcpDetail, AcpSession } from "../../../src/acp/types";
const base=import.meta.env.VITE_REGISTRY_URL??"";
const MAX_TRACKED_SESSIONS=100;
const RANGE_KEY="oab.dashboard.activity-range.v1";
const FLASH_GAP_MS=2000;
function savedRange():RangeMinutes{
  try{const value=Number(localStorage.getItem(RANGE_KEY));return RANGES.find(r=>r===value)??5;}catch{return 5;}
}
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
      const created=emptyActivity();
      markRaw(created.records);
      activity.set(id,created);
      entry=activity.get(id)!;
    }
    addActivity(entry,event,source,Date.now());
    // Throttled so streaming output highlights a card periodically rather than strobing.
    if(source==="live"&&Date.now()-(entry.flashAt??0)>=FLASH_GAP_MS)entry.flashAt=Date.now();
  }
  const range=ref<RangeMinutes>(savedRange());
  function setRange(value:RangeMinutes){range.value=value;try{localStorage.setItem(RANGE_KEY,String(value));}catch{/* Selection still applies. */}}
  const spans=ref<ObservedSpan[]>(useRegistryStore().status==="connected"?[{start:Date.now()}]:[]);
  const unsubscribeStatus=dashboardChannelRuntime.on("status",status=>{
    const at=Date.now();
    const open=spans.value.find(span=>span.end===undefined);
    if(status==="connected"){if(!open)spans.value.push({start:at});}
    else if(open)open.end=at;
    spans.value=spans.value.filter(span=>(span.end??at)>at-RETENTION_MS);
    now.value=at;
  });
  // One shared websocket covers every session, so no per-session polling is needed.
  const unsubscribe=dashboardChannelRuntime.on("registry",message=>{
    if(message.type!=="task.update"||message.data.skillId!=="acp")return;
    const payload=message.data.payload as {sessionId?:unknown;kind?:unknown;text?:unknown}|undefined;
    if(typeof payload?.sessionId!=="string"||typeof payload.kind!=="string"||typeof payload.text!=="string")return;
    observe(payload.sessionId,{at:Date.parse(message.data.timestamp),kind:payload.kind,text:payload.text},"live");
    now.value=Date.now();
  });
  const bars=(id:string)=>activityBars(activity.get(id),now.value,range.value);
  const observed=computed(()=>observedBars(spans.value,now.value,range.value));
  const latest=(id:string)=>activity.get(id)?.latest;
  const lastAt=(id:string)=>activity.get(id)?.lastAt;
  const flashAt=(id:string)=>activity.get(id)?.flashAt;
  onScopeDispose(()=>{unsubscribe();unsubscribeStatus();stop();});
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
  return {sessions,selectedId,selected,detail,error,now,range,setRange,bars,observed,latest,lastAt,flashAt,start,stop,select};
});
