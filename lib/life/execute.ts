import { formatText } from "../../config/options";
import { configReceipts } from "../../config/texts/receipts";
import { lifeErrors } from "../../config/texts/errors.ts";
import { texts } from "../../config/texts";
import { numbers } from "../../config/numbers";
import { configure } from "../configuration";
import { activityHelp } from "../activity-instructions";
import type { ChatContact } from "../conversation";
import { dayOf } from "../../content/initial";
import { one, stmt } from "../../db/connection";
import type { Memory } from "../../db/memories";
import type { Setting } from "../../db/settings";
import { publicHome } from "../public-page";
import type { Observation } from "../media/reading";
import { actionProblem } from "../diagnostics";
import { shanghaiDate } from "../promise-timing";
import {
  browseOwnWorks,
  editWork,
  findOwnWork,
  prepareWorkEdit,
  workEvidenceChoices,
  WorkInputError,
} from "../works";
import { endActivity, play, record } from "../activities";
import { editSite } from "../studio";
import { setAlarm } from "../sleep";
import { chatOutcome, finishAction, type Outcome } from "../action-result";
import { browseActivityArchive } from "../action-archive";
import { changeTitles, type DeskTitle } from "../discovery";
import { currentRest, restContext } from "../rest";
import { reflectionActivities, reflectionTarget } from "../reflection";
import { hour, clip, siteScope, privateScope, scopeFor, type Turn, remember } from "./turn";
import { setMood } from "./mood";
import { arrange } from "../cabin-furniture";
import { actionSchema, type Action } from "./action-schema";
import { reviseSetting, restoreSetting } from "./settings";
import { queuePainting } from "./painting-queue";
import { leaveBed, goToSleep } from "./bedroom";
import { respond } from "./chat-response";
import { useRecipe, requestRemoteTool, useRemoteTool } from "./tool-actions";
import { useCabinObject } from "./object-action";
import { makeDayPlan, resolvePlan, recordPlanProgress } from "./plan-progress";
import { publish } from "./journal";
import { focusedRead, readForAction } from "./reading";

export async function execute(
  t: Turn,
  defs: Setting[],
  a: Action,
  contacts: ChatContact[],
  titles: DeskTitle[],
) {
  const s = t.state;
  const n = numbers.read(s.config), copy=texts.read(s.config);
  const continuingRest = a.action === "rest" ? await currentRest(s,t.now) : undefined;
  endActivity(t);
  s.activity = copy.atHome;
  const ink =
    defs.find((v) => v.name === "style")?.value || copy.drawingStyle;
  const startName = s.name;
  const interactive=["config","help","play","read","change_titles","site","archive","object"].includes(a.action) || (a.action==="work" && (a.work as {action?:string})?.action==="browse");
  const quick=interactive && a.minutes===undefined && (s.quickSteps??0)<n.quickSteps;
  s.quickSteps=quick ? (s.quickSteps??0)+1 : 0;
  s.nextAt=t.now+(quick ? n.quickDelayMs : (a.minutes??(a.action==="rest"?n.restMinutes:interactive?n.interactiveMinutes:n.idleMinutes))*60000);
  const visibility=a.visibility??s.sharing??"detail";
  const scope=visibility==="detail" && !["summary","hidden"].includes(s.sharing??"detail")?siteScope:privateScope;
  if (a.action!=="sleep" && a.action!=="get_up") {
    if (a.posture==="in_bed") {
      s.inBed=true;
      s.bedVisibility=visibility;
    } else if (a.posture==="up" || a.action==="room") leaveBed(t,scope);
  }
  if (s.inBed) {
    s.activity=copy.inBed;
    if (a.visibility==="hidden") s.bedVisibility="hidden";
  }
  let outcome: Outcome;
  let readResult:Observation|undefined;
  let receiptScope=["config","help","change_titles","object","archive","site","revise","rollback","request_mcp","use_mcp","use_tool","alarm","chat"].includes(a.action) ? privateScope : scope;
  let progress:{id:string;complete:boolean}|undefined;
  let planKind:string=a.action;
  let planScope=scope;
  switch (a.action) {
    case "config": {
      const result = await configure(s, a.config, t.now, t.writes);
      outcome = {status:"done", summary:configReceipts[a.config!.op], result};
      break;
    }
    case "help": {
      const name = a.name && actionSchema.shape.action.parse(a.name);
      const result = name ? { name, usage: activityHelp[name],
        ...(name==="reflect"?{activities:await reflectionActivities()}: {}),
        ...(name==="work"?await workEvidenceChoices((a.work as {id?:unknown})?.id ?? s.focusWork): {}) } : { actions: actionSchema.shape.action.options };
      outcome = { status: "done", summary: formatText(copy.helpRead, {action:name ?? copy.dailyActions}), result };
      break;
    }
    case "play": {
      if(!a.play) throw Error(lifeErrors.gameCommand);
      const id=crypto.randomUUID();
      const result=await play(t,a.play,id);
      record(t,result,a.visibility,id);
      if(["start","restart","next"].includes(a.play.op) || (a.play.op==="move" && result.moved))
        progress={id,complete:!!result.game.result};
      outcome={status:result.moved===false?"skipped":"done",summary:a.play.op==="look"?copy.gameSaveViewed:result.game.feedback,ref:id,
        result:{id,activityId:id,save:result.save,saveId:result.save,feedback:result.game.feedback,result:result.game.result}};
      break;
    }
    case "share":
      s.shareEpoch=crypto.randomUUID();
      if(!a.visibility) throw Error(lifeErrors.visibility);
      if(a.evidenceId) {
        if(!await one("SELECT 1 FROM activities WHERE id=?",a.evidenceId)) throw Error(lifeErrors.activityMissing);
        t.writes.push(stmt("UPDATE activities SET visibility=? WHERE id=?",a.visibility,a.evidenceId));
      } else s.sharing=a.visibility;
      outcome={status:"done",summary:a.evidenceId ? copy.changedItemVisibility : copy.changedDefaultVisibility,ref:a.evidenceId,
        result:{visibility:a.visibility,id:a.evidenceId}};break;
    case "reflect": {
      const target = await reflectionTarget(a.evidenceId,a.idea);
      s.shareEpoch=crypto.randomUUID();
      t.writes.push(stmt("UPDATE activities SET detail=json_set(detail,'$.remark',?) WHERE id=?",a.idea!.trim(),target));
      outcome={status:"done",summary:copy.reflected,ref:target,result:{annotated:target,remark:a.idea!.trim()}};
      if (a.question===null && s.question) remember(t,privateScope,"understanding",
        "曾经的问题："+s.question.text+"\n自己留下的看法："+a.idea!.trim(),{evidence:JSON.stringify([target])});
      break;
    }
    case "archive": {
      if(!a.archive) throw Error(lifeErrors.archiveKind);
      const {kind,query,date,offset}=a.archive;
      outcome={status:"done",summary:copy.archiveViewed,result:await browseActivityArchive(kind,query??"",date,offset)};
      break;
    }
    case "object": {
      const object = await useCabinObject(t, a, ink, visibility);
      outcome = object.outcome;
      if (object.roomChange) planKind = "room";
      break;
    }
    case "site": {
      const edited=await editSite(a.site,t.now,publicHome,"resident");
      t.writes.push(...edited.writes);
      outcome={status:"done",summary:formatText(copy.siteEdited, {operation:a.site!.op}),result:edited.result};
      break;
    }
    case "journal": {
      const everyDays=a.journal==="habit"?a.everyDays:s.journalHabit?.everyDays??n.fallbackJournalDays;
      if(everyDays===undefined || !a.journal) throw Error(lifeErrors.journalChoice);
      const publication=a.journal==="write"?await publish(t,defs):undefined;
      planKind="writing";
      if(publication==="published") progress={id:dayOf(t.now),complete:true};
      s.journalHabit={everyDays,nextDay:dayOf(t.now+Math.max(everyDays,1)*24*hour)};
      const skipped = a.journal==="skip" || publication==="already_written";
      const summary = publication==="published" ? copy.journalPublished : publication==="already_written" ? copy.journalExists :
        a.journal==="skip" ? copy.skippedJournal : copy.changedJournalHabit;
      outcome={status:skipped?"skipped":"done",summary,result:{journal:a.journal,everyDays,publication}}; break;
    }
    case "chat": {
      const contact = typeof a.contact==="string" ? contacts.find(c=>c.alias===a.contact) : contacts[(a.contact ?? 0) - 1];
      if (!contact) throw Error(lifeErrors.contactMissing);
      const response = await respond(t, contact.peer, [], defs, a.idea);
      receiptScope=scopeFor(contact.identity);
      outcome = chatOutcome(response.status,response.id);
      break;
    }
    case "change_titles": {
      if (!a.target) throw Error(lifeErrors.titleSource);
      const changed=await changeTitles(a.target,titles,t.writes,s.config);
      outcome={status:changed?"done":"skipped",summary:changed?copy.changedTitles:copy.noTitlesToChange};
      break;
    }
    case "read": {
      const reading = await readForAction(t, a, scope, copy);
      outcome = reading.outcome;
      readResult = reading.observation;
      receiptScope = reading.receiptScope;
      break;
    }
    case "draw": {
      const idea=a.idea || copy.drawingIdea;
      const job=await queuePainting(t,scope,idea,ink,a.reference,undefined,undefined,a.name);
      planScope=receiptScope=job.scope;
      record(t,{kind:"draw",description:copy.drawStatus},a.visibility,job.id);
      outcome={status:"queued",summary:formatText(copy.drawingQueued, {idea}),ref:job.id,result:{jobId:job.id,workId:job.workId,activityId:job.id}};
      break;
    }
    case "room":
      {
        const moved = await arrange(s, a.move);
        const what=moved.summary;
        t.writes.push(...moved.writes);
        remember(t, scope, "event", what + "。");
        const id=record(t,{kind:"room",description:copy.arrangeStatus},a.visibility);
        outcome={status:"done",summary:what+"。",ref:id};
      }
      break;
    case "rename":
      {
        const name = clip(a.name, 40);
        if (!name) throw Error(lifeErrors.emptyName);
        s.name = name;
        const event=remember(
          t,
          siteScope,
          "event",
          formatText(copy.siteRenamed, {old:startName,name}),
        );
        outcome={status:"done",summary:event.body,ref:event.id};
      }
      break;
    case "plan":
      outcome = makeDayPlan(t, a, scope, copy);
      break;
    case "work": {
      const request=a.work as {action?:string;id?:string;query?:string;offset?:number}|undefined;
      if(request?.action==="browse") {
        receiptScope=privateScope;
        const offset=Number.isSafeInteger(request.offset) && request.offset!>=0?request.offset!:0;
        const result=await browseOwnWorks(clip(request.query,100),offset);
        outcome={status:"done",summary:result.items.length?copy.foundWorks:copy.emptyWorks,result};
        break;
      }
      const selected=typeof request?.id==="string" && await findOwnWork(request.id.trim());
      if(selected && selected.scope===privateScope) planScope=receiptScope=privateScope;
      const edited=await prepareWorkEdit(planScope,a.work,t.now,t.newMem);
      if ("field" in edited && edited.field) throw new WorkInputError(edited.field,edited.summary,edited.ref);
      t.writes.push(...edited.writes);
      planKind="writing";
      if("manuscript" in edited && edited.manuscript) progress={id:edited.manuscript,complete:request?.action==="finish"};
      outcome=edited;
      break;
    }
    case "share_dream": {
      const dream=await one<Memory>("SELECT * FROM memories WHERE id=? AND kind='dream' AND scope='self'",a.evidenceId??"");
      if(dream && !dream.hidden && !await one("SELECT 1 FROM memories WHERE id=?","shared-"+dream.id)) {
        const shared=remember(t,siteScope,"shared_dream",dream.body,{id:"shared-"+dream.id});
        outcome={status:"done",summary:copy.sharedDream,ref:shared.id};
      } else outcome={status:"skipped",summary:dream?copy.dreamAlreadyShared:copy.dreamMissing};
      break;
    }
    case "resolve":
      outcome = await resolvePlan(t, a, copy);
      break;
    case "alarm": {
      if (!a.alarm) throw Error(lifeErrors.alarmCommand);
      const summary=setAlarm(s,a.alarm,t.now);
      const event=remember(t,privateScope,"event",summary);
      outcome={status:"done",summary,ref:event.id};
      break;
    }
    case "get_up": {
      const event=leaveBed(t,scope);
      s.activity=copy.atHome;
      outcome=event?{status:"done",summary:event.body,ref:event.id}:{status:"skipped",summary:copy.alreadyUp};
      break;
    }
    case "sleep": {
      let bell="";
      if (a.alarm) {
        try { bell=setAlarm(s,a.alarm,t.now); }
        catch (error) { bell="闹钟没有调好。"+actionProblem(error); }
      }
      const slept=await goToSleep(t,defs,visibility);
      outcome={status:slept?"started":"skipped",summary:(slept?copy.fellAsleep:copy.stillAwake)+bell,ref:s.currentActivity};
      break;
    }
    case "revise":
      outcome = await reviseSetting(t, a, copy);
      break;
    case "rollback":
      outcome = await restoreSetting(t, a, copy);
      break;
    case "use_tool":
      outcome = await useRecipe(t, a, defs, scope, ink, copy);
      break;
    case "request_mcp":
      outcome = requestRemoteTool(t, a, copy);
      break;
    case "use_mcp":
      outcome = await useRemoteTool(t, a, copy);
      break;
    case "rest": {
      const description=s.inBed?copy.inBed:copy.resting;
      const posture=s.inBed?"in_bed" as const:"up" as const;
      const since=continuingRest?.posture===posture?continuingRest.since:t.now;
      const minutes=(s.nextAt-t.now)/60000;
      const rest={since,posture,minutes,timing:a.minutes===undefined?"default" as const:"chosen" as const};
      const ref=record(t,{kind:"rest",description,rest},a.visibility);
      const elapsed=Math.floor(Math.max(0,t.now-since)/60000);
      outcome={status:"started",summary:description+"。"+(elapsed?formatText(copy.continuedRest, {elapsed}):"")+
        (a.minutes===undefined?copy.defaultRestLead:copy.chosenRestLead)+formatText(copy.nextThought, {minutes,time:shanghaiDate(s.nextAt)}),
        ref,result:{rest:{...restContext({since,posture},s,t.now),minutes,timing:rest.timing}}};
      break;
    }
  }
  finishAction(s,a.action,t.now,outcome,receiptScope);
  if (a.work && a.action==="room" && scope===siteScope) {
    const source=t.newMem.filter(m=>m.scope===siteScope && m.kind==="event").at(-1);
    if(source) t.writes.push(...await editWork(siteScope,{...a.work as object,action:"advance",evidence:source.id},t.now,t.newMem));
  }
  if (a.planId) await recordPlanProgress(t, a, outcome, planScope, planKind, progress, readResult);
  if(a.attention!==undefined || a.question!==undefined) {
    s.attentionScope=receiptScope;
    s.attentionActivity=s.currentActivity;
  }
  const material=a.action==="read"?focusedRead(a.media):undefined;
  if(a.question!==undefined) {
    const link=a.question?.source && a.question.id?{source:a.question.source,id:a.question.id,page:a.question.page}:material;
    s.question=a.question?{text:a.question.text,...link}:undefined;
    s.attention=s.question?.text??"";
  } else if(a.attention!==undefined) {
    const text=a.attention.trim();
    if(text!==s.question?.text || material) s.question=text && material?{text,...material}:undefined;
    s.attention=text;
  }
  if(a.focusWork!==undefined) s.focusWork=a.focusWork && await findOwnWork(a.focusWork)?a.focusWork:undefined;
  if(a.mood && (s.currentActivity || t.newMem.some(m=>m.kind!=="access" && m.scope===siteScope))) setMood(s,a.mood,t.now);
  if (a.thought) remember(t, privateScope, "thought", a.thought);
}
