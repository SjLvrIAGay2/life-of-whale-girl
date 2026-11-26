import { activityHelp, activityInstructions } from "../activity-instructions";
import { env } from "cloudflare:workers";
import { chatContacts } from "../conversation";
import { dayOf } from "../../content/initial";
import { all, one } from "../../db/connection";
import type { Setting } from "../../db/settings";
import { readingSources } from "../media/reading";
import { think } from "../model";
import { referenceChoices } from "../community-art";
import { shanghaiDate } from "../promise-timing";
import { deskWorks, workEvidenceChoices } from "../works";
import { cabinContext } from "../cabin-catalog";
import { leisureContext } from "../activities";
import { sleepContext } from "../sleep";
import { receiptForModel } from "../action-result";
import type { duePersonalPlans } from "../personal-plans";
import { personalReading } from "../reading-progress";
import { discoveryDesk } from "../discovery";
import { currentRest, restContext } from "../rest";
import { siteScope, privateScope, type Turn } from "./turn";
import { currentMood } from "./mood";
import { recall, remembered } from "./memory-recall";
import { persona, storedRecipe } from "./settings";
import { writingHabit } from "./journal";

export async function chooseAction(
  t: Turn, defs: Setting[], duePlans: Awaited<ReturnType<typeof duePersonalPlans>>,
) {
  const { state, now } = t;
  const routine = defs.find(v => v.name === "routine")?.value ??
    "作息随最近的生活慢慢形成。";
  const memories = await recall(
    [siteScope, privateScope],
    state.attention + " " + state.interests.join(" "),
    now,
  );
  const externalTools = await all<{ id: string; purpose: string; schema:string|null }>(
    "SELECT id,json_extract(value,'$.purpose') AS purpose,json_extract(value,'$.inputSchema') AS schema FROM channel_state WHERE id LIKE 'mcp/%' AND COALESCE(json_extract(value,'$.paused'),0)=0 ORDER BY id",
  );
  const contacts = await chatContacts(now);
  const sleep = await sleepContext(state, now);
  const rest = restContext(await currentRest(state,now),state,now);
  const visibleState = receiptForModel(state);
  const [leisure, readingProgress, previous]=await Promise.all([
    leisureContext(visibleState),personalReading(state.question,state.config),
    one<{at:number}>("SELECT json_extract(value,'$.at') AS at FROM channel_state WHERE id='activity-input/last-action'"),
  ]);
  const [desk, works, cabin]=await Promise.all([
    discoveryDesk(now,leisure.saves,state.config,state.interests),deskWorks(previous?.at??state.lastAction?.made??now,state.focusWork),cabinContext(visibleState),
  ]);
  const archive=["work","archive"].includes(state.lastAction?.action??"") && state.lastResult && typeof state.lastResult==="object" && "items" in state.lastResult ? state.lastResult : undefined;
  const help = state.lastAction?.action === "help" ? state.lastResult : undefined;
  const workRequest=(state.lastResult as {received?:{work?:{id?:unknown;action?:unknown}}}|undefined)?.received?.work;
  const workHelp=state.lastAction?.action==="work" && ["failed","skipped"].includes(state.lastAction.status)
    ? {usage:activityHelp.work,...await workEvidenceChoices(state.lastAction.ref ?? workRequest?.id,workRequest?.action)} : undefined;
  const config=state.lastAction?.action==="config" ? state.lastResult : undefined;
  if(config || archive || help || state.lastAction?.action==="object") leisure.latest=undefined;
  const resume=readingProgress.flatMap(item=>{
    const followingQuestion=state.question?.source===item.source && state.question.id===item.id;
    return item.paths.filter(media=>followingQuestion || !item.hasContent || (media.offset??0)>0 || (media.action==="comments" && (media.page??1)>1))
      .map(media=>({title:item.title,action:"read",media}));
  });
  const decision = {
    self: persona(defs), sleep, rest, desk:{titles:desk.titles,resume,change:desk.change,games:desk.games},readingProgress,works,cabin,help,archive,config,duePlans,
    workHelp,
    reflection:state.lastAction?.action==="reflect" && state.lastAction.status==="failed"
      ? {usage:activityHelp.reflect,activities:leisure.recent} : undefined,
    question:state.question?.source && !readingSources.includes(state.question.source) ? {text:state.question.text} : state.question??(state.attention?{text:state.attention}:undefined),
    lastAction: visibleState.lastAction && {...visibleState.lastAction,time:shanghaiDate(visibleState.lastAction.made)},
    routine,writingHabit:writingHabit(state,now),leisure,
    biliAccountLists: env.BILI_COOKIE ? ["history","watch_later"] : [],
    time: sleep.localTime,
    state:{name:state.name,mode:state.mode,interests:state.interests,attention:state.attention,activity:state.activity,mood:currentMood(state,now).label},moodState:currentMood(state,now),
    dayPlans:await all(`SELECT id,topic AS day,body,category,quote AS timing,evidence,json_extract(details,'$.action') AS activity,
      json_extract(details,'$.reason') AS reason,json_extract(details,'$.reading') AS readingTarget,due FROM memories WHERE kind='day_plan' AND scope IN ('public','self') AND hidden=0
      AND (topic=? OR (category='started' AND json_array_length(evidence)>0)) ORDER BY made DESC LIMIT 8`,dayOf(now)),
    memories: remembered(memories),
    today: remembered(t.newMem),
    alarms:state.room.filter(item=>item.kind==="alarm").map(({id})=>({id,time:state.alarms?.[id] ? shanghaiDate(state.alarms[id]) : null})),
    contacts: contacts.map((c,i) => ({
      contact: i + 1, alias:c.alias, relationship: c.owner ? "主人" : "好友",
      channel: "QQ",
      lastHeard: c.lastIn ? dayOf(c.lastIn) : undefined, hasDuePromise: c.followUp,
    })),
    references: referenceChoices,
    preferences: defs.filter(v => v.name !== "persona" && v.name !== "routine").map((v) => {
      if (!v.name.startsWith("tool-")) return { name: v.name, value: v.value.slice(0, 900) };
      const tool = storedRecipe(v.value);
      return { name: v.name, value: tool.definition?.description ?? tool.problem };
    }),
    mcp: externalTools.map(x => ({ name: x.id.slice(4), purpose: x.purpose, inputSchema:x.schema?JSON.parse(x.schema):undefined })),
  };
  const result = await think(activityInstructions, decision, now);
  return { result, previous: decision.lastAction, contacts, titles: desk.titles };
}
