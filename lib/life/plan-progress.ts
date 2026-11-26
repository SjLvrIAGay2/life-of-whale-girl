import { formatText } from "../../config/options";
import { texts } from "../../config/texts";
import { dayOf } from "../../content/initial";
import { one, stmt } from "../../db/connection";
import type { Observation } from "../media/reading";
import { planTiming } from "../promise-timing";
import type { Outcome } from "../action-result";
import { planReading, readingCompletion, type ReadingTarget } from "../personal-plans";
import { privateScope, type Turn, remember } from "./turn";
import type { Action } from "./action-schema";

const planKinds=["read","room","draw","play","writing"];
export const planEvidenceSql=`CASE WHEN ? IS NULL OR EXISTS(SELECT 1 FROM json_each(evidence) WHERE value=?)
  THEN evidence ELSE json_insert(evidence,'$[#]',?) END`;

export function makeDayPlan(t: Turn, a: Action, scope: string, copy: typeof texts.defaults): Outcome {
  const s = t.state;
  if (a.idea) {
    const {quote,due}=planTiming(a.idea,a.when,t.now,a.dueLocal);
    const plan=remember(t,scope,"day_plan",a.idea,{topic:dayOf(t.now),category:"planned",quote,due,
      details:JSON.stringify({action:planKinds.includes(a.name??"")?a.name:a.target || a.readingGoal?"read":null,
        reading:(a.name==="read" || a.readingGoal || a.target)?planReading(a.idea,a.readingGoal,a.target??a.media):undefined})});
    remember(t,privateScope,"promise",a.idea,{quote,due,category:"planned",details:JSON.stringify({planId:plan.id})});
    if(due!==null && due>t.now) s.nextAt=Math.min(s.nextAt,due);
    return {status:"planned",summary:formatText(copy.planSaved, {idea:a.idea!}),ref:plan.id};
  }
  return {status:"skipped",summary:copy.skipPlan};
}

export async function resolvePlan(t: Turn, a: Action, copy: typeof texts.defaults): Promise<Outcome> {
  const pending = a.evidenceId && await one<{planId:string|null}>(`SELECT json_extract(details,'$.planId') AS planId FROM memories
    WHERE (id=? OR json_extract(details,'$.planId')=?) AND kind='promise' AND scope='self' AND resolved=0 AND hidden=0`,a.evidenceId,a.evidenceId);
  if (pending) {
    if (pending.planId) {
      const reading=await one("SELECT 1 FROM memories WHERE id=? AND kind='day_plan' AND category IN ('planned','started') AND json_extract(details,'$.action')='read'",pending.planId);
      if(reading) {
        return {status:"skipped",summary:"这项阅读计划要用对应材料的阅读进度完成。",ref:pending.planId};
      }
      t.writes.push(stmt(`UPDATE memories SET category='done',details=json_set(details,'$.reason','自己标记为完成。','$.selfConfirmed',1)
        WHERE id=? AND kind='day_plan' AND scope IN ('self','public') AND category IN ('planned','started')`,pending.planId));
      return {status:"done",summary:copy.planConfirmed,ref:pending.planId};
    } else {
      t.writes.push(stmt("UPDATE memories SET resolved=1 WHERE id=? AND kind='promise' AND scope='self'",a.evidenceId));
      return {status:"done",summary:copy.promiseConfirmed,ref:a.evidenceId};
    }
  } else return {status:"skipped",summary:copy.promiseMissing};
}

export async function recordPlanProgress(
  t: Turn, a: Action, outcome: Outcome, planScope: string, planKind: string,
  progress?: { id: string; complete: boolean }, readResult?: Observation,
) {
  const plan = await one<{action:string|null;body:string;scope:string;reading:string|null}>(`SELECT json_extract(details,'$.action') AS action,body,scope,json_extract(details,'$.reading') AS reading FROM memories WHERE id=?
    AND kind='day_plan' AND scope IN ('self',?) AND hidden=0 AND category IN ('planned','started')`,a.planId,planScope);
  if(plan) {
    const fits=planKinds.includes(planKind) && (!plan.action || plan.action===planKind);
    const interrupt=a.planStatus==="interrupt" || (a.planStatus!=="continue" && !!a.planReason && (!plan.action || !fits));
    if(interrupt) t.writes.push(stmt("UPDATE memories SET category='interrupted',details=json_set(details,'$.reason',?) WHERE id=?",a.planReason??"收起了这项打算。",a.planId));
    else if(fits) {
      if(a.action==="read" && a.media && readResult && outcome.ref && outcome.status==="done") {
        const target:ReadingTarget=plan.reading?JSON.parse(plan.reading):planReading(plan.body);
        const complete=readingCompletion(target,a.media,readResult);
        if(complete!==undefined) {
          progress={id:outcome.ref,complete};
          t.writes.push(stmt("UPDATE memories SET details=json_set(coalesce(details,'{}'),'$.reading',json(?)) WHERE id=?",JSON.stringify(target),a.planId));
        }
      }
      if(a.action==="room" && outcome.ref && outcome.status==="done") progress={id:outcome.ref,complete:true};
      if(a.action==="object" && planKind==="room") progress={id:remember(t,plan.scope,"event","按打算整理了小屋。").id,complete:true};
      const queued=a.action==="draw" && outcome.status==="queued" && outcome.ref;
      if(queued || progress) {
        const id=progress?.id??null;
        const done=!queued && ((a.action!=="read" && a.planStatus==="finish") || (a.planStatus!=="continue" && progress?.complete));
        t.writes.push(stmt(`UPDATE memories SET category=?,evidence=${planEvidenceSql},
          details=json_set(coalesce(details,'{}'),'$.reason',?,'$.continuingJob',?) WHERE id=? AND category IN ('planned','started')`,
          done?"done":"started",id,id,id,a.planReason??null,queued && a.planStatus==="continue"?queued:null,a.planId));
        if(queued) t.writes.push(stmt("INSERT OR IGNORE INTO channel_state SELECT 'art-plan/'||id,? FROM art_jobs WHERE id=? AND state='pending'",a.planId,queued));
      }
    }
  }
}
