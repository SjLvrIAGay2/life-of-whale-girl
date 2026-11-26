import { texts } from "../../config/texts";
import { sleepReview } from "../../config/prompts/tasks";
import { numbers } from "../../config/numbers";
import { readingStyleBatch, styleWrites } from "../expression-learning";
import { modelContext } from "../model-context";
import { z } from "zod";
import type { State } from "../../content/initial";
import { one, stmt } from "../../db/connection";
import type { Memory } from "../../db/memories";
import type { Setting } from "../../db/settings";
import { think } from "../model";
import { actionProblem } from "../diagnostics";
import { reviewFriendBatch } from "../friend-memory";
import { endActivity, record } from "../activities";
import { beginSleep, wakeBody } from "../sleep";
import { finishAction } from "../action-result";
import { hour, clip, siteScope, privateScope, type Turn, remember } from "./turn";
import { setMood } from "./mood";
import { recall, remembered } from "./memory-recall";
import { persona } from "./settings";

export function observeBedroom(t:Turn) {
  const {state,now}=t;
  const due=Object.entries(state.alarms??{}).filter(([,at])=>at<=now).sort((a,b)=>a[1]-b[1]);
  // A sound that ended while the host was offline is history, not a new interruption.
  const audible=due.find(([,at])=>now-at<=2*60000);
  const session=state.sleepSession;
  let woke=false;
  if (state.mode==="asleep" && session && (now>=session.naturalAt || audible)) {
    const at=Math.min(session.naturalAt,audible?.[1]??Infinity);
    const cause=session.onsetUnknown?"resume_wake":at>=session.deadline?"limit_wake":at===session.naturalAt?"natural_wake":"alarm_wake";
    endActivity({...t,now:at});
    wakeBody(state,at);
    state.nextAt=now;
    const body={alarm_wake:"听到闹钟，醒了，还在床上。",limit_wake:"睡了很久，醒来还躺在床上。",
      natural_wake:"自然醒了，还在床上。",resume_wake:"小屋恢复时醒了，还在床上。"}[cause];
    const scope=session.visibility==="detail" && (state.sharing??"detail")==="detail"?siteScope:privateScope;
    const learn=cause==="natural_wake" && session.learn && at-session.started>=4*hour;
    const event=remember(t,scope,"event",body,{made:at,category:cause,details:JSON.stringify({learn})});
    finishAction(state,"wake",at,{status:"done",summary:body,ref:event.id},scope);
    woke=true;
  }
  for (const [id,at] of due) {
    delete state.alarms![id];
    state.lastBell={id,at,heard:now-at<=2*60000};
    remember(t,privateScope,"event","闹钟响了。",{id:"bell/"+id+"/"+at,made:at,category:"alarm_ring"});
  }
  if (audible && state.mode==="awake") state.nextAt=Math.min(now,state.nextAt);
  return woke || due.length>0;
}

export function leaveBed(t:Turn,scope:string) {
  if (!t.state.inBed) return;
  t.state.inBed=false;
  t.state.bedVisibility=undefined;
  t.state.sleepSession=undefined;
  return remember(t,scope,"event","起床了。",{category:"get_up"});
}

export async function applySleepInteraction(t:Turn,defs:Setting[],raw:unknown) {
  const choice=z.enum(["stay","sleep","wake","get_up"]).parse(raw??"stay");
  const state=t.state, before=state.mode, sessionStarted=state.sleepSession?.started;
  // Account for an alarm or natural waking that happened while the reply was being composed.
  observeBedroom(t);
  const visibility=state.sleepSession?.visibility??state.bedVisibility??state.sharing??"detail";
  const scope=visibility==="detail" && (state.sharing??"detail")==="detail"?siteScope:privateScope;
  if((choice==="wake" || choice==="get_up") && state.mode==="asleep") {
    endActivity(t);
    state.sleepSession!.learn=false;
    wakeBody(state,t.now);
    state.nextAt=t.now;
    remember(t,scope,"event","醒来，还躺在床上。",{category:"interaction_wake",details:JSON.stringify({learn:false})});
  }
  if(choice==="get_up") {
    leaveBed(t,scope);
    state.activity=texts.read(state.config).atHome;
  } else if(choice==="sleep" && state.mode==="awake") await goToSleep(t,defs,visibility);
  return {choice,before,after:state.mode,inBed:!!state.inBed,sessionStarted,at:t.now};
}

export async function goToSleep(t: Turn, defs: Setting[], visibility:NonNullable<State["sharing"]>) {
  const s = t.state;
  const previousSession=s.sleepSession;
  if (!await beginSleep(s,t.now,visibility)) {
    record(t,{kind:"rest",description:texts.read(s.config).inBed},visibility);
    return false;
  }
  if (previousSession && s.sleepSession===previousSession) {
    record(t,{kind:"sleep",description:"又眯了一会儿"},visibility);
    return true;
  }
  const scope = privateScope, n = numbers.read(s.config);
  const cue = s.attention + " " + s.interests.join(" ");
  const [own, previous, batch] = await Promise.all([
    recall([siteScope,scope],cue,t.now,[],false,cue,n.dreamEvidenceCount),
    one<Memory>("SELECT * FROM memories WHERE scope='self' AND kind='dream' AND hidden=0 ORDER BY made DESC LIMIT 1"),
    readingStyleBatch(n.sleepSampleCount,t.now),
  ]);
  const fresh = t.newMem.filter(m=>m.scope===scope || m.scope===siteScope);
  const evidence = [...new Map([...fresh,...own].map(m=>[m.id,m])).values()].slice(0,n.dreamEvidenceCount);
  const input = modelContext({
    self: persona(defs), preference: defs.find(x=>x.name==="reflection")?.value,
    mood:s.mood,oldInterests:s.interests,previousDream:previous?.body,lessonLimit:n.sleepLessonCount,
    records:remembered(evidence),
    samples:batch.samples.map(({kind,text,context},i)=>({source:i+1,kind,text,context})),
  },n.textContextChars);
  const result = await think(sleepReview,input,t.now,"activity",undefined,"sleep_review").catch(error=>{
    remember(t,scope,"access","睡前整理暂缓。"+actionProblem(error));
  }) ?? {};
  // A reduced budget may have omitted whole records. Only acknowledge material actually sent.
  const sent = JSON.parse(input) as {records?:{id:string}[];samples?:{source:number}[]};
  const cited = (ids:unknown)=>(sent.records ?? []).filter(m=>Array.isArray(ids) && ids.includes(m.id)).map(m=>m.id);
  const sleepId = crypto.randomUUID();
  const insights = Array.isArray(result.insights) ? result.insights : [{memory:result.memory,ids:result.ids}];
  const seen = new Set<string>();
  for (const insight of insights) {
    const body=clip(insight?.memory), ids=cited(insight?.ids);
    if (!body || !ids.length || seen.has(body)) continue;
    seen.add(body);
    remember(t,scope,"understanding",body,{evidence:JSON.stringify(ids)});
    if (seen.size>=n.sleepLessonCount) break;
  }
  if (clip(result.dream)) remember(t,scope,"dream",clip(result.dream),{id:sleepId+"-dream",evidence:JSON.stringify(cited(result.ids))});
  if (Array.isArray(result.expressions)) {
    const sources = new Set(sent.samples?.map(sample=>sample.source));
    const presented = batch.samples.map((sample,i)=>sources.has(i+1) ? sample : undefined);
    t.writes.push(...styleWrites(scope,result.expressions,presented,t.now,n.sleepLessonCount),
      batch.advance(presented.filter(sample=>sample!==undefined)));
  }
  try { t.writes.push(...await reviewFriendBatch(t.now)); }
  catch(error) { remember(t,"self","access","好友记忆整理暂缓。"+actionProblem(error)); }
  if(clip(result.mood,50)) setMood(s,{label:clip(result.mood,50),cause:clip(result.cause,120)||"睡前整理",strength:0.5,hours:12},t.now);
  s.sleepId = sleepId;
  s.activity = texts.read(s.config).asleepStatus;
  if (Array.isArray(result.interests))
    s.interests = result.interests
      .map((v: unknown) => clip(v, 36))
      .filter(Boolean)
      .slice(0, 8);
  // Forget routine detail gradually. Evidence cited by a post or a retained understanding remains recoverable.
  t.writes.push(
    stmt(
      "DELETE FROM memories WHERE kind IN ('thought','access','working') AND made<? AND NOT EXISTS (SELECT 1 FROM memories r WHERE instr(r.evidence,memories.id)>0) AND NOT EXISTS (SELECT 1 FROM daily_posts p WHERE instr(p.evidence,memories.id)>0)",
      t.now - numbers.read(t.state.config).memoryTopicDays*24*hour,
    ),
  );
  record(t,{kind:"sleep",description:texts.read(s.config).sleeping},visibility);
  return true;
}
