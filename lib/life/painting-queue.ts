import { lifeErrors } from "../../config/texts/errors.ts";
import { texts } from "../../config/texts";
import { drawingReview } from "../../config/prompts/tasks";
import { numbers } from "../../config/numbers";
import { chatContacts } from "../conversation";
import { residentId } from "../../content/initial";
import { db, one, stmt } from "../../db/connection";
import { house } from "../../db/resident";
import type { Memory } from "../../db/memories";
import { think } from "../model";
import { drawImage } from "../atelier";
import { failureReason } from "../diagnostics";
import { findOwnWork, newWork, workStep } from "../works";
import { trace } from "../telemetry";
import { clip, siteScope, privateScope, type Turn, remember } from "./turn";
import { planEvidenceSql } from "./plan-progress";

async function paint(t: Turn, scope: string, idea: string, style: string, reference?: string,work?:string,origin?:string,baseArt?:string) {
  const started=Date.now();
  let previous:Uint8Array<ArrayBuffer>|undefined;
  if(baseArt) {
    const pic=await one<{png:number[]|Uint8Array|null;svg:string}>("SELECT png,svg FROM drawings WHERE id=? AND scope IN ('public',?)",baseArt,scope);
    if(!pic) throw Error(lifeErrors.missingOriginal);
    previous=pic.png?Uint8Array.from(pic.png):Uint8Array.from(await (await import("../png")).renderPNG(pic.svg));
  }
  let png = await drawImage(idea, style, t.now, previous?{image:previous,instruction:idea}:undefined, reference,t.state.config);
  const draft=png;
  let title = clip(idea, 60) || texts.read(t.state.config).drawingTitle;
  try {
    const review = await think(
      drawingReview,
      { idea },
      t.now,
      "activity",
      "data:image/png;base64," + Buffer.from(png).toString("base64"),
      "drawing_review",
    );
    title = clip(review.title, 60) || title;
    const instruction = clip(review.revision, numbers.read(t.state.config).drawingReviewChars);
    if (instruction)
      png = await drawImage(idea, style, t.now, { image: png, instruction }, reference,t.state.config);
  } catch (error) {
    remember(t, scope === siteScope ? privateScope : scope, "access",
      "动作 绘画复核或修订 未完成，已保留初稿，原因 " + failureReason(error) + "。");
  }
  t.now+=Math.max(0,Date.now()-started);
  const id = crypto.randomUUID();
  t.writes.push(
    stmt(
      "INSERT INTO drawings(id,made,scope,title,svg,png) VALUES(?,?,?,?,'',?)",
      id,
      t.now,
      scope,
      title,
      png,
    ),
  );
  const record=remember(t, scope, "drawing", "画了《" + title + "》", {
    source: "/picture/" + id,evidence:JSON.stringify(origin?["chat-in-"+origin]:[]),
  });
  if(work) {
    if(draft!==png) {
      const draftId=crypto.randomUUID();
      t.writes.push(stmt("INSERT INTO drawings(id,made,scope,title,svg,png) VALUES(?,?,?,?,'',?)",draftId,t.now,scope,title+" · 初稿",draft),
        workStep(work,scope,t.now,"初稿",{art:draftId,level:"draft"}));
    }
    t.writes.push(workStep(work,scope,t.now,title,{evidence:record.id,art:id,level:"drawing"}),
      stmt("UPDATE works SET updated=?,next='' WHERE id=? AND scope=? AND state='active'",t.now,work,scope));
  }
  return id;
}
type ArtJob={id:string;scope:string;peer:string|null;origin:string|null;work:string|null;idea:string;style:string;reference:string|null;attempts:number;promise_id:string|null;state:string;art:string|null};
export async function queuePainting(t:Turn,scope:string,idea:string,style:string,reference?:string,peer?:string,origin?:string,workId?:string,promiseId?:string) {
  let baseArt:string|null=null;
  let closeAfter=false;
  let adoptedId:string|undefined;
  let work:{id:string}|null=null;
  if(workId && peer) {
    const selected=await one<{id:string;state:string}>("SELECT id,state FROM works WHERE id=? AND scope=? AND kind='drawing' AND state IN ('active','done','shelved')",workId,scope);
    if(!selected) throw Error(lifeErrors.missingConversationArt);
    const paused=await one("SELECT id FROM art_jobs WHERE work=? AND scope=? AND state='paused'",workId,scope);
    if(paused) throw Error(lifeErrors.pausedDrawing);
    baseArt=(await one<{art:string}>(`SELECT art FROM (
      SELECT d.id AS art,s.made,s.rowid AS seq FROM work_steps s JOIN drawings d ON d.id=s.art AND d.scope=?
      WHERE s.work=? UNION ALL SELECT d.id,j.made,j.rowid FROM art_jobs j JOIN drawings d ON d.id=j.art AND d.scope=?
      WHERE j.work=? AND j.scope=?) ORDER BY made DESC,seq DESC LIMIT 1`,scope,workId,scope,workId,scope))?.art??null;
    if(selected.state==="done" && !baseArt) throw Error(lifeErrors.draftMissing);
    work=selected;
    closeAfter=selected.state==="done";
    if(selected.state!=="active") t.writes.push(stmt("UPDATE works SET state='active',updated=? WHERE id=? AND scope=?",t.now,workId,scope));
  }
  if(workId && !peer) {
    const selected=await findOwnWork(workId);
    if(!selected || selected.kind!=="drawing") throw Error(lifeErrors.workMissing);
    if(selected.scope==="self") scope="self";
    baseArt=selected.art ?? (await one<{art:string}>("SELECT art FROM work_steps WHERE work=? AND art IS NOT NULL ORDER BY made DESC,rowid DESC LIMIT 1",workId))?.art ?? null;
    if(selected.loose && scope===selected.scope) adoptedId=workId;
    const paused=selected.state==="shelved" && await one("SELECT 1 FROM art_jobs WHERE work=? AND state='paused'",workId);
    if(!selected.loose && !paused && scope===selected.scope) {
      work={id:workId};
      closeAfter=selected.state==="done";
      if(selected.state!=="active")
        t.writes.push(stmt("UPDATE works SET state='active',updated=? WHERE id=? AND scope=?",t.now,work.id,scope));
    }
  }
  if(work && await one("SELECT id FROM art_jobs WHERE work=? AND scope=? AND state IN ('pending','running','ready')",work.id,scope))
    throw Error(lifeErrors.draftPending);
  const created=work?null:newWork(scope,idea,"drawing","画第一稿",t.now,adoptedId);
  if(created) {
    t.writes.push(created.write);
    if(baseArt) t.writes.push(workStep(created.id,scope,t.now,"选作续画的原图",{art:baseArt,level:"reference"}));
  }
  const id=crypto.randomUUID();
  t.writes.push(stmt("INSERT INTO art_jobs(id,scope,peer,origin,work,idea,style,reference,state,made,due,promise_id) VALUES(?,?,?,?,?,?,?,?,'pending',?,?,?)",
    id,scope,peer??null,origin??null,work?work.id:created!.id,idea,style,reference??null,t.now,t.now,promiseId??null));
  if(created || closeAfter) t.writes.push(stmt("INSERT INTO channel_state VALUES(?,?)","standalone-art/"+id,created?.id??work!.id));
  if(baseArt) t.writes.push(stmt("INSERT INTO channel_state VALUES(?,?)","art-base/"+id,baseArt));
  return {id,scope,workId:work?.id??created!.id};
}
let painting:Promise<string>|undefined;
export function processPainting(now=Date.now()) {
  if(painting) return painting;
  painting=runPainting(now).finally(()=>{painting=undefined;});
  return painting;
}
async function runPainting(now:number) {
  // Release only jobs held by the retired quota, preserving other retry and delivery times.
  await stmt("UPDATE art_jobs SET due=MIN(due,?),detail=NULL WHERE state='pending' AND lease IS NULL AND detail='等待次日创作额度'",now).run();
  const job=await one<ArtJob>("SELECT * FROM art_jobs WHERE state IN ('pending','running','ready') AND due<=? ORDER BY due,made LIMIT 1",now);
  if(!job) return "idle";
  const lease=crypto.randomUUID();
  const claimed=await stmt("UPDATE art_jobs SET lease=?,state='running',due=?,attempts=attempts+(art IS NULL) WHERE id=? AND state IN ('pending','running','ready') AND due<=?",
    lease,now+600000,job.id,now).run();
  if(!claimed.meta.changes) return "busy";
  try {
    const t:Turn={state:(await house(now)).state,now,writes:[],newMem:[]};
    const base=await one<{value:string}>("SELECT value FROM channel_state WHERE id=?","art-base/"+job.id);
    const art=job.art??await paint(t,job.scope,job.idea,job.style,job.reference??undefined,job.work??undefined,job.origin??undefined,base?.value);
    const proof=t.newMem.find(m=>m.kind==="drawing")??await one<Memory>("SELECT * FROM memories WHERE scope=? AND kind='drawing' AND source=? AND hidden=0",job.scope,"/picture/"+art);
    if(!proof) throw Error(lifeErrors.hiddenArt);
    const identity=job.scope.slice(5);
    const promise=job.promise_id?await one<{due:number|null}>("SELECT due FROM memories WHERE id=? AND scope=? AND kind='promise' AND hidden=0 AND resolved=0",job.promise_id,job.scope):null;
    // A drawing requested from the retired site still belongs in its private archive.
    // Only a QQ address can queue a delivery or defer it until the next contact window.
    const destination=job.peer?.startsWith("qq-") ? job.peer : null;
    let peer=destination;
    if(promise?.due && promise.due>t.now) peer=null;
    else if(peer && (!job.origin || job.state==="ready" || job.art)) peer=(await chatContacts(t.now,identity))[0]?.peer??null;
    const deferred=!!destination && !peer;
    if(deferred && !job.art) t.writes.push(trace(job.scope,t.now,"drawing_waiting",{job:job.id,intent:"reminder",reason:"成图已保留，等待合适的联系时间和渠道"}));
    if(peer) {
      const original=job.origin && await one("SELECT 1 FROM messages WHERE id=? AND peer=? AND side='in' AND withheld=0",job.origin,peer);
      const replyTo=original?job.origin:null;
      const seq=replyTo?await one<{seq:number}>("SELECT COALESCE(max(seq),0)+1 AS seq FROM messages WHERE reply_to=?",replyTo):null;
      const id="art-"+job.id,body="画好了，给你看。";
      t.writes.push(stmt("INSERT INTO messages(id,peer,made,side,body,art,reply_to,seq,batch_id) VALUES(?,?,?,'out',?,?,?,?,?)",
        id,peer,t.now,body,art,replyTo,seq?.seq??1,id));
      if(job.promise_id) t.writes.push(stmt("UPDATE memories SET closed_by=?,resolved=?,evidence=json_insert(evidence,'$[#]',?) WHERE scope=? AND id=? AND kind='promise' AND resolved=0 AND hidden=0",
        "chat-out-"+id,0,proof.id,job.scope,job.promise_id));
      t.writes.push(trace(job.scope,t.now,"drawing_finished",{job:job.id,media:"image",intent:"reminder"},id));
    }
    // The NOT NULL constraint fences every artifact and reply in this transaction.
    t.writes.push(stmt("UPDATE works SET state='done' WHERE scope=? AND state='active' AND id=(SELECT value FROM channel_state WHERE id=?)",job.scope,"standalone-art/"+job.id));
    if(job.origin && !job.art) t.writes.push(stmt("UPDATE memories SET evidence=json_insert(evidence,'$[#]',?) WHERE id=? AND scope=? AND hidden=0",proof.id,"episode-"+job.origin,job.scope));
    t.writes.push(stmt(`UPDATE memories SET category=CASE WHEN category='started' AND json_extract(details,'$.continuingJob')=? THEN 'started' ELSE 'done' END,
      evidence=${planEvidenceSql} WHERE kind='day_plan' AND scope IN ('self',?)
      AND id=(SELECT value FROM channel_state WHERE id=?) AND
      (category='started' OR (category='done' AND json_extract(details,'$.selfConfirmed')=1))`,job.id,proof.id,proof.id,proof.id,job.scope,"art-plan/"+job.id));
    await db().batch([stmt(`UPDATE resident SET revision=CASE WHEN EXISTS
      (SELECT 1 FROM art_jobs WHERE id=? AND lease=? AND state='running') THEN revision+1 ELSE NULL END WHERE id=?`,job.id,lease,residentId),
      ...t.writes,stmt("UPDATE art_jobs SET state=?,art=?,due=?,lease=NULL WHERE id=? AND lease=?",deferred?"ready":"done",art,deferred?Math.max(t.now+5*60000,promise?.due??0):t.now,job.id,lease)]);
    return deferred?"ready":"done";
  } catch(error) {
    const entry=await one<{state:string;lease:string|null}>("SELECT state,lease FROM art_jobs WHERE id=?",job.id);
    if(entry?.lease!==lease) return entry?.state??"cancelled";
    const status=job.art?"ready":job.attempts>=2?"failed":"pending";
    const writes=[];
    if(status==="failed") writes.push(stmt(`UPDATE memories SET category='interrupted',details=json_set(details,'$.reason','绘图暂未成功')
      WHERE id=(SELECT value FROM channel_state WHERE id=?) AND kind='day_plan' AND category='started'
      AND EXISTS(SELECT 1 FROM art_jobs WHERE id=? AND lease=?)`,"art-plan/"+job.id,job.id,lease));
    writes.push(stmt("UPDATE art_jobs SET state=?,detail=?,due=?,lease=NULL WHERE id=? AND lease=?",status,failureReason(error),now+60000*(job.attempts+1),job.id,lease));
    await db().batch(writes);
    return status;
  }
}
