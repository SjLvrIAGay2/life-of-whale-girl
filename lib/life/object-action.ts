import type { State } from "../../content/initial";
import { publicHome } from "../public-page";
import { cabinAction } from "../cabin";
import { play, record, recordObjectReading } from "../activities";
import { editSite } from "../studio";
import { readingBookmark } from "../action-result";
import { privateScope, type Turn } from "./turn";
import type { Action } from "./action-schema";
import { queuePainting } from "./painting-queue";
import { perceive } from "./reading";

export async function useCabinObject(t: Turn, a: Action, ink: string, visibility: NonNullable<State["sharing"]>) {
  const s = t.state;
  const hostTurn:Turn={state:structuredClone(s),now:t.now,writes:[],newMem:[]};
  const run=await cabinAction(s,a.object,{
    read:async query=>{
      const result=await perceive(hostTurn,query);
      if(result.status==="ok") {
        const request={...query,...result.resolved};
        recordObjectReading(hostTurn,request,result);
        hostTurn.writes.push(readingBookmark(request,result,t.now));
      }
      return result;
    },
    draw:async idea=>(await queuePainting(hostTurn,privateScope,idea,ink)).id,
    website:async args=>{
      const edited=await editSite(args,t.now,publicHome,"resident");
      hostTurn.writes.push(...edited.writes);
      return edited.result;
    },
    game:async (save,game,args,objectVisibility)=>{
      const event=crypto.randomUUID();
      const result=await play(hostTurn,{...args,game,id:save},event);
      const share=objectVisibility==="hidden" || visibility==="hidden"?"hidden":
        objectVisibility==="summary" || visibility==="summary"?"summary":"detail";
      record(hostTurn,result,share,event);
      return result;
    },
  },t.now,s.sharing==="hidden" || visibility==="hidden"?"hidden":s.sharing==="summary"?"summary":visibility);
  if(run.outcome.status==="done") {
    t.writes.push(...hostTurn.writes);
    t.newMem.push(...hostTurn.newMem);
    if(hostTurn.state.currentActivity) {
      s.currentActivity=hostTurn.state.currentActivity;
      s.activity=hostTurn.state.activity;
    }
  }
  t.writes.push(...run.writes);
  // A deliberate furniture change can fulfil a room plan through the same object entrance.
  const op = (a.object as { op: string }).op;
  const roomChange = a.planId && run.outcome.status === "done" && run.writes.length &&
    ["move", "create", "stow", "remove"].includes(op);
  return { outcome: run.outcome, roomChange };
}
