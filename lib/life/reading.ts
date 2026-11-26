import { lifeErrors } from "../../config/texts/errors.ts";
import { texts } from "../../config/texts";
import { storyboard } from "../../config/prompts/tasks";
import { env } from "cloudflare:workers";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { State } from "../../content/initial";
import { one } from "../../db/connection";
import { isBiliAccountRead, type ReadRequest, type Observation } from "../media/reading";
import { readWithDesk as readMedia } from "../media-bridge";
import { think } from "../model";
import { attachReading } from "../works";
import { readExperience, record } from "../activities";
import { readingBookmark, type Outcome } from "../action-result";
import { resumeRead } from "../reading-progress";
import { readingOutcome, sourceNames } from "../../content/activity";
import { clip, privateScope, type Turn, remember } from "./turn";
import type { Action } from "./action-schema";

export const focusedRead=(q?:ReadRequest)=>q?.id && ["open","frames","subtitles","comments","image"].includes(q.action)
  ? {source:q.source,id:q.id,page:q.action==="comments"?undefined:q.page} : undefined;
export const mediaAccess = (state:State) => ({
  overrides:state.config,
  biliCookie: env.BILI_COOKIE,
  heyCookie: env.HEYBOX_COOKIE,
});

export async function perceive(t: Turn, q: ReadRequest, scope=privateScope) {
  const result = await readMedia(q, mediaAccess(t.state));
  const picture=q.action==="frames"?result.frames?.[0]:undefined;
  if(result.status==="ok" && picture) {
    try {
      const view=await think(storyboard,
        {title:result.items[0].title},t.now,"activity",picture,"storyboard_vision");
      if(clip(view.description)) {
        result.level="storyboard_viewed";
        result.items[0].body=clip(view.description,800);
        result.nextOffset=(q.offset??0)+1;
      }
    } catch { /* The title survives a failed visual observation. */ }
    if(result.level!=="storyboard_viewed") result.status="frames_unseen";
  }
  if (result.status !== "ok") {
    remember(
      t,
      scope,
      "access",
      "在" + sourceNames[q.source] + readingOutcome({ ...q, ...result }) + "。",
    );
    return result;
  }
  // A row in the account's library is not an action taken by the resident.
  if (isBiliAccountRead(q)) return result;
  for (const item of result.items.slice(0, 4)) {
    const passages = [
      item.title,
      item.body,
      ...(result.comments ?? []).map((c) => "评论 #" + c.id + " · " + c.text),
    ].filter(Boolean);
    const heading = `${q.source} / ${result.level} · ${item.id}\n`;
    const passage = passages.join("\n");
    const body = heading + (q.source==="heybox" && result.level==="article" ? passage : passage.slice(0,3200));
    const fingerprint = result.comments?.length ? heading + passage : body;
    const id =
      "seen-" + createHash("sha256").update(scope===privateScope?fingerprint:scope+"\n"+fingerprint).digest("hex").slice(0, 32);
    if (!(await one("SELECT id FROM memories WHERE id=?", id))) {
      const progress={page:result.resolved?.page??q.page??1,offset:q.offset??0,excerpt:clip(item.body,3200).slice(-120),comments:result.comments};
      remember(t, scope, "observation", body, { id, source: item.url,category:result.level,details:JSON.stringify(progress) });
    }
  }
  return result;
}

export async function readForAction(t: Turn, a: Action, scope: string, copy: typeof texts.defaults): Promise<{
  outcome: Outcome; observation?: Observation; receiptScope: string;
}> {
  const s = t.state;
  if (!a.media) throw Error(lifeErrors.mediaMissing);
  // Plans and work attachments request their own evidence, including a fresh read of an old passage.
  const request=a.planId || a.work ? a.media : await resumeRead(a.media);
  if (!request) return { outcome: { status: "skipped", summary: copy.noReadingContinuation }, receiptScope: scope };
  a.media=request;
  const result = await perceive(t, a.media);
  if(result.resolved) a.media={...a.media,...result.resolved};
  const receiptScope = isBiliAccountRead(a.media) ? privateScope : scope;
  const detail=readExperience(a.media,result);
  const id=detail?record(t,detail,a.visibility,undefined,a.media.id):undefined;
  if (result.status!=="ok") {
    s.currentActivity=undefined;
    s.activity=s.inBed?copy.inBed:copy.atHome;
  }
  const work=z.object({id:z.string().max(100),next:z.string().max(240).optional()}).safeParse(a.work);
  const attached = a.work===undefined ? undefined : id && result.status==="ok" && work.success ?
    await attachReading(work.data.id,id,scope,t.now,work.data.next) : {attached:false,reason:"需要成功阅读的活动和有效的 work.id。",writes:[]};
  if(attached) t.writes.push(...attached.writes);
  if (result.status==="ok" || result.nextPage) t.writes.push(readingBookmark(a.media,result,t.now,attached?.attached?work.data?.id:undefined));
  const first = !isBiliAccountRead(a.media) && result.items[0]?.title;
  const fact = isBiliAccountRead(a.media) && result.status==="ok" ? (a.media.action==="history"?copy.readHistory:copy.readLater) :
    readingOutcome({source:a.media.source,action:a.media.action,level:result.level,status:result.status});
  const outcome: Outcome = {status:result.status==="ok"?"done":"failed",ref:id,summary:sourceNames[a.media.source]+" · "+fact+"。"+(first?"《"+first+"》":"")+(attached ? attached.attached?" 已归入作品。":" 未归档。"+attached.reason:""),
    result:{id,level:result.level,status:result.status,items:result.items.map(i=>({...i,body:result.status==="ok"?i.body.slice(0,["article","subtitles"].includes(result.level)?3200:1000):""})),
      work:attached && {attached:attached.attached,reason:attached.reason},comments:detail?.comments,filteredCount:result.filteredCount,coverage:result.coverage,nextOffset:result.nextOffset,atEnd:result.atEnd,nextCursor:result.nextCursor,nextPage:result.nextPage}};
  if (isBiliAccountRead(a.media)) {
    s.activity = result.status === "ok" ? (a.media.action === "history" ? copy.historyStatus : copy.watchLaterStatus) : copy.atHome;
  }
  return { outcome, observation: result, receiptScope };
}
