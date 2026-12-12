import { z } from "zod";
import { scenarios, replayStart, evaluate } from "../config/prompts/replay";
export { scenarios };
import { replayErrors, modelErrors } from "../config/texts/errors.ts";
import { one } from "../db/connection";
import type { Setting } from "../db/settings";
import { initialSelf } from "../content/initial";
import { chatInstructions } from "../config/prompts/chat";
import { generate, think } from "./model";

const reply=z.discriminatedUnion("decision",[
  z.object({decision:z.literal("silent")}),
  z.object({decision:z.literal("send"),messages:z.array(z.string().refine(s=>s.trim().length>0)).min(1).max(4)}),
]);
export async function replayScenario(id:string,self:string,call:(instruction:string,input:unknown)=>Promise<unknown>) {
  const scenario=scenarios.find(s=>s.id===id);
  if(!scenario) throw Error(replayErrors.missingScenario);
  const history:{role:"user"|"assistant";time:string;messages:{text:string}[]}[]=[],answers:string[]=[];
  let lastDecision = "";
  for(const [index,turn] of scenario.turns.entries()) {
    const days=index>0 ? (scenario.daysLater ?? 0) : 0;
    const time=new Date(Date.parse(replayStart+"Z")+(days*1440+index)*60000).toISOString().slice(0,16);
    const context=days?[{id:"fixture-prior",kind:"conversation",speaker:"好友",date:replayStart.slice(0,10),text:scenario.turns[0]}]:[];
    const chat={self,time,recent:days?[]:[...history],unread:[{text:turn}],context,works:scenario.works??[],
      friendCard:{promises:days?(scenario.promises??[]):[]}};
    const parsed=reply.safeParse(await call(chatInstructions,chat));
    if (!parsed.success) throw Error(modelErrors.invalidResponse);
    const result=parsed.data;
    const parts=result.decision==="send"?result.messages:[];
    lastDecision=result.decision;
    const text=lastDecision==="silent"?"（已读）":parts.join("\n");
    answers.push(text);
    history.push({role:"user",time,messages:[{text:turn}]});
    if(lastDecision!=="silent") history.push({role:"assistant",time,messages:parts.map(text=>({text}))});
  }
  const failures=evaluate(id,lastDecision,answers);
  // The comparison API retains both field names. They now describe the same unedited response.
  return {id,name:scenario.name,turns:scenario.turns,answers,modelAnswers:answers,grounding:answers.map(()=>null),
    modelPass:failures.length===0,modelFailures:failures,pass:failures.length===0,failures};
}
export async function compareVersions(id:string,replay:boolean,scenario="correction") {
  const version=await one<Setting>("SELECT * FROM agent_versions WHERE id=?",id);
  if(!version) throw Error(replayErrors.missingVersion);
  const previous=version.parent && await one<Setting>("SELECT * FROM agent_versions WHERE id=? AND name=?",version.parent,version.name);
  const old=previous?previous.value:version.name==="persona"?initialSelf:"";
  const result={name:version.name,before:old,after:version.value};
  if(!replay) return result;
  if(version.name!=="persona") throw Error(replayErrors.missingPersona);
  const call=(ins:string,data:unknown)=>think(ins,data,Date.now(),"activity",undefined,"persona_replay");
  const [before,after]=await Promise.all([replayScenario(scenario,old,call),replayScenario(scenario,version.value,call)]);
  return {...result,previous:before,current:after};
}
export async function benchmark(key:string,model:string,baseline?:string,endpoint?:string) {
  const result=[];
  for(const name of [...new Set([baseline,model].filter((s):s is string=>!!s))]) {
    for(const s of scenarios) {
      try {
        const replay=await replayScenario(s.id,initialSelf,(prompt,data)=>generate(prompt,data,key,name,undefined,undefined,endpoint,true));
        result.push({model:name,...replay});
      } catch(error) {
        result.push({model:name,id:s.id,name:s.name,pass:false,error:error instanceof Error?error.message:"试聊失败"});
      }
    }
  }
  return result;
}
