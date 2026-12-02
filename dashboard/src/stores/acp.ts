import { defineStore } from "pinia";
import { computed, ref } from "vue";
import type { AcpDetail, AcpSession } from "../../../src/acp/types";
const base=import.meta.env.VITE_REGISTRY_URL??"";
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
      if(id){const result=await get<AcpDetail>(`/sessions/${id}`,currentController.signal);if(current===generation&&id===selectedId.value)detail.value=result;}
      error.value="";
    }catch(e){if(current===generation&&(e as Error).name!=="AbortError")error.value=(e as Error).message;}
    finally{clearTimeout(timeout);}
  }
  async function tick(){await refresh();if(active)timer=setTimeout(tick,1000);}
  function start(){if(active)return;active=true;void tick();}
  function stop(){active=false;clearTimeout(timer);controller?.abort();}
  function select(id:string|null){selectedId.value=id;detail.value=null;void refresh();}
  return {sessions,selectedId,selected,detail,error,start,stop,select};
});
