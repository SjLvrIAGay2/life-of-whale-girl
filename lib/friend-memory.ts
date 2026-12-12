import type { Statement } from "../db/connection";
import { promiseDue } from "./promise-timing";
import { numbers } from "../config/numbers.ts";
import { friendMemoryErrors } from "../config/texts/errors.ts";
import { friendReview, promiseDate, profileInstructions } from "../config/prompts/tasks";
import { createHash } from "node:crypto";
import { dayOf, residentId } from "../content/initial";
import { all, one, stmt } from "../db/connection";
import { currentOverrides } from "../db/resident";
import { memory, type Memory } from "../db/memories";
import type { ChatLine } from "../db/messages";
import { styleReviewProgress, styleWrites } from "./expression-learning";
import { avoidedTerms, ruleVersion } from "./memory-control";
import { modelContext } from "./model-context";
import { identityFor, relatedPeers } from "./conversation";
import { think } from "./model";
import { shanghaiDate } from "./chat-timing";
export { shanghaiDate };

const text = (v: unknown, length: number) => typeof v === "string" ? v.trim().slice(0,length) : "";
export type SourceLine = Pick<ChatLine,"id"|"made"|"body"|"side"> & {peer?:string};
export async function friendCard(scope: string, now=Date.now()) {
  const facts = await all<Memory>(`SELECT * FROM (
    SELECT m.*, ROW_NUMBER() OVER(PARTITION BY topic ORDER BY m.made DESC,original.ordinal DESC,m.ordinal DESC) AS position
    FROM memories m LEFT JOIN messages original ON original.id=substr((m.evidence::jsonb#>>'{0}'),9)
    WHERE m.scope=? AND m.kind='profile' AND m.hidden=0 AND (m.expires IS NULL OR m.expires>?)
  ) WHERE position=1 AND resolved=0 ORDER BY topic='称呼' DESC,made DESC`,scope,now);
  const promises = await all<Memory>(`SELECT * FROM memories WHERE scope=? AND kind='promise' AND resolved=0 AND hidden=0
    ORDER BY due IS NULL,due,made`,scope);
  return {facts,promises};
}
export function cardContext(card: Awaited<ReturnType<typeof friendCard>>) {
  return { facts:card.facts.slice(0,32).map(m=>({topic:m.topic,value:m.body,category:m.category??undefined,until:m.expires?shanghaiDate(m.expires):undefined})),
    promises:card.promises.slice(0,24).map(m=>({id:m.id,what:m.body,when:m.quote || undefined,
      due:m.topic==="schedule" && m.due ? shanghaiDate(m.due) : undefined})) };
}
export async function visibleFriendCard(identity:string,offset=0,limit=64) {
  const scope="chat:"+identity, peers=await relatedPeers(identity);
  const card=await friendCard(scope);
  const facts=card.facts.slice(offset,offset+limit);
  const promises=facts.length<limit?await all<Memory>(`SELECT * FROM memories WHERE scope=? AND hidden=0 AND kind IN ('promise','episode','followup','occasion')
    ORDER BY resolved=0 DESC,made DESC,id LIMIT ? OFFSET ?`,scope,limit-facts.length,Math.max(0,offset-card.facts.length)):[];
  const items=[...facts,...promises];
  const evidence=(m:Memory):string[]=>[...new Set<string>([...JSON.parse(m.evidence),...(m.closed_by?[m.closed_by]:[])])];
  const ids=[...new Set(items.flatMap(evidence))];
  const sources=ids.length?await all<{ref:string;body:string;side:string;made:number}>(`SELECT CASE side WHEN 'in' THEN 'chat-in-' ELSE 'chat-out-' END || id AS ref,body,side,made
    FROM messages WHERE withheld=0 AND peer IN (${peers.map(()=>"?").join(",")}) AND ('chat-'||side||'-'||id) IN (SELECT value FROM jsonb_array_elements_text(?::jsonb))
    UNION ALL SELECT q.id,q.body,l.side,l.made FROM memories q JOIN messages l ON q.source='chat-'||l.side||'-'||l.id
      WHERE q.scope=? AND q.kind='source_quote' AND q.hidden=0 AND l.withdrawn=0 AND l.peer IN (SELECT value FROM jsonb_array_elements_text(?::jsonb))
        AND q.id IN (SELECT value FROM jsonb_array_elements_text(?::jsonb))`,...peers,JSON.stringify(ids),scope,JSON.stringify(peers),JSON.stringify(ids)):[];
  const sourceMap=new Map(sources.map(s=>[s.ref,s]));
  const pictures=await all<{id:string;title:string;ref:string}>(`SELECT DISTINCT d.id,d.title,'chat-in-'||j.origin AS ref FROM art_jobs j JOIN visible_drawings d ON d.id=j.art
    WHERE j.scope=? AND d.scope=? AND j.state='done' AND ('chat-in-'||j.origin) IN (SELECT value FROM jsonb_array_elements_text(?::jsonb))`,scope,scope,JSON.stringify(ids));
  return items.map(m=>({id:m.id,kind:m.kind,topic:m.topic,body:m.body,when:m.kind==="promise"?m.quote:null,
    due:m.due?shanghaiDate(m.due):null,status:m.resolved || (m.kind==="followup" && m.expires && m.expires<=Date.now()?3:0),category:m.category,expires:m.expires,
    art:pictures.filter(p=>evidence(m).includes(p.ref)).map(({id,title})=>({id,title})),
    sources:evidence(m).flatMap(id=>{ const s=sourceMap.get(id);return s?[{side:s.side,body:s.body,made:s.made}]:[]; })}));
}
export function profileWrites(scope: string, raw: unknown, lines: SourceLine[], limit=16) {
  const writes: Statement[] = [];
  if (!Array.isArray(raw)) return writes;
  for (const item of raw.slice(0,limit)) {
    if (!item || !Number.isInteger(item.source)) continue;
    const line = lines[item.source-1];
    const quote = text(item.quote,400), value = text(item.value,240);
    const statedTopic=text(item.topic,55).normalize("NFKC").replace(/\s+/g,"");
    let topic = statedTopic.replace(/(?:的偏好|偏好|喜好|喜恶)$/,"") || statedTopic;
    if (/^(?:名字|昵称|称谓|称呼偏好|姓名)$/.test(topic)) topic = "称呼";
    if (line?.side !== "in" || item.category==="joke" || !topic || !quote || !line.body.includes(quote) || (!value && item.remove !== true)) continue;
    // The source line ID also makes a repeated sleep pass idempotent.
    const id = "fact-" + createHash("sha256").update(line.id+"\n"+topic).digest("hex");
    const category = item.category==="temporary" || item.category==="habit" ? item.category : "stated";
    const when = text(item.when,120);
    let expires:number|null=null;
    if(category==="temporary") {
      const endOfDay=Date.parse(dayOf(line.made)+"T00:00:00+08:00")+86400000;
      const explicit=when && line.body.includes(when)?promiseDue(when,line.made,item.dueLocal):null;
      expires=explicit && explicit>line.made ? explicit : /今天|今日|今晚/.test(when)?endOfDay:line.made+86400000;
    }
    if (category==="habit") {
      writes.push(memory({id:id+"-observation",scope,kind:"habit_sample",body:quote,topic,quote,evidence:JSON.stringify(["chat-in-"+line.id])},line.made).write);
      writes.push(stmt(`INSERT INTO memories(id,made,scope,kind,body,topic,quote,category,evidence,source,resolved)
        SELECT ?,?,?, 'profile',?,?,?,'habit',jsonb_agg((evidence::jsonb#>>'{0}')),'',0 FROM memories
        WHERE scope=? AND kind='habit_sample' AND topic=? AND hidden=0 AND made<=?
        HAVING count(DISTINCT (to_timestamp(made/1000.0) AT TIME ZONE 'Asia/Shanghai')::date)>=2 ON CONFLICT DO NOTHING`,id,line.made,scope,"可能有这个习惯："+value,topic,quote,scope,topic,line.made));
      continue;
    }
    writes.push(memory({id,scope,kind:"profile",body:value || quote,category,expires,topic,quote,resolved:item.remove===true?1:0,
      evidence:JSON.stringify(["chat-in-"+line.id])},line.made).write);
  }
  return writes;
}

// An archived conversation may already have a profile review from an earlier version.
// Only genuine incoming conversation records participate in the historical style pass.
export const pendingFriendLetters = `FROM messages l LEFT JOIN memories c ON c.id='chat-in-'||l.id
  LEFT JOIN channel_state p ON p.id='style-review/chat-in-'||l.id
  WHERE l.withheld=0 AND l.withdrawn=0 AND l.handled_at IS NOT NULL AND l.side='in' AND COALESCE(c.hidden,0)=0
  AND (l.reviewed=0 OR (c.kind='conversation' AND COALESCE(p.value,'0')<>'-1'))`;

export async function reviewFriendBatch(now: number) {
  const first = await one<{peer:string;reviewed:number}>("SELECT l.peer,l.reviewed "+pendingFriendLetters+" ORDER BY l.reviewed,l.made,l.ordinal LIMIT 1");
  if (!first) return [];
  const identity = await identityFor(first.peer), scope = "chat:"+identity;
  const [peers,overrides,avoid,epoch] = await Promise.all([relatedPeers(identity),currentOverrides(),avoidedTerms(scope),ruleVersion(scope)]);
  const n=numbers.read(overrides), reviewProfile=first.reviewed===0;
  const rows = await all<SourceLine & {offset:number}>("SELECT l.id,l.made,l.side,l.body,GREATEST(0,CAST(COALESCE(p.value,'0') AS INTEGER)) AS offset "+pendingFriendLetters+
    " AND l.reviewed=? AND l.peer IN (SELECT value FROM jsonb_array_elements_text(?::jsonb)) ORDER BY l.made,l.ordinal LIMIT ?",
    first.reviewed,JSON.stringify(peers),n.friendReviewCount);
  if (!rows.length) return [];
  const card = reviewProfile ? cardContext(await friendCard(scope,now)).facts : [];
  const input = {reviewProfile,lessonLimit:n.sleepLessonCount,card:JSON.parse(modelContext(card,Math.floor(n.textContextChars/3))),
    lines:[] as {source:number;date:string;text:string;continued?:boolean}[]};
  const offsets=new Map<string,number>(), completed:string[]=[];
  let room = n.textContextChars-JSON.stringify(input).length;
  for (const row of rows) {
    const line = {source:input.lines.length+1,date:shanghaiDate(row.made),text:row.body.slice(row.offset),continued:row.offset>0 || undefined};
    const cost=JSON.stringify(line).length+1;
    if (cost>room && input.lines.length) break;
    // An unusually long letter can occupy several batches at a small configured budget.
    // Six wire characters suffice for every JSON-escaped UTF-16 unit.
    if (cost>room) {
      line.text=line.text.slice(0,Math.floor((room-JSON.stringify({...line,text:""}).length-1)/6)).replace(/[\uD800-\uDBFF]$/u,"");
      offsets.set("chat-in-"+row.id,row.offset+line.text.length);
      input.lines.push(line);
      break;
    }
    completed.push(row.id);
    offsets.set("chat-in-"+row.id,-1);
    input.lines.push(line);
    room-=cost;
  }
  const answer=await think(friendReview+(reviewProfile?profileInstructions:""),input,now,"activity",undefined,"friend_review");
  if (!Array.isArray(answer?.expressions) || (reviewProfile && !Array.isArray(answer.profile)))
    throw Error(friendMemoryErrors.invalidReview);
  if (await ruleVersion(scope)!==epoch) return [];
  const lines=input.lines.map((line,i)=>({...rows[i],body:line.text}));
  const samples=input.lines.map((line,i)=>({evidence:"chat-in-"+lines[i].id,kind:"private_message" as const,text:line.text}));
  return [
    stmt(`UPDATE resident SET revision=CASE WHEN (SELECT count(*) FROM memory_rules WHERE scope=?)=?
      THEN revision ELSE NULL END WHERE id=?`,scope,epoch,residentId),
    ...(reviewProfile ? profileWrites(scope,answer.profile,lines,n.friendReviewCount) : []),
    ...styleWrites(scope,answer.expressions,samples,now,n.sleepLessonCount,avoid),
    stmt("UPDATE messages SET reviewed=1 WHERE id IN (SELECT value FROM jsonb_array_elements_text(?::jsonb))",JSON.stringify(completed)),
    styleReviewProgress(offsets),
  ];
}

// Old versions assigned every commitment a 24-hour deadline. Only the
// original friend's exchange can supply a replacement for that guessed date.
export async function reviewLegacyPromise(now:number) {
  const p=await one<Memory>("SELECT * FROM memories WHERE hidden=0 AND scope LIKE 'chat:%' AND kind='promise' AND topic IS NULL AND resolved=0 ORDER BY made,ordinal LIMIT 1");
  if(!p) return [];
  const peers=await relatedPeers(p.scope.slice(5));
  const lines=await all<SourceLine>("SELECT id,side,body,made FROM messages WHERE withheld=0 AND peer IN ("+peers.map(()=>"?").join(",")+
    ") AND (('chat-out-'||id) IN (SELECT value FROM jsonb_array_elements_text(?::jsonb)) OR (made<=? AND made>=?)) ORDER BY ABS(made-?),ordinal LIMIT 12",
    ...peers,p.evidence,p.made,p.made-6*3600000,p.made);
  const original=new Set<string>(JSON.parse(p.evidence));
  let when:string|null=null, due:number|null=null;
  if(lines.some(l=>l.side==="out" && original.has("chat-out-"+l.id))) {
    const answer=await think(promiseDate,{
      promise:p.body,lines:lines.map((l,i)=>({source:i+1,side:l.side,date:shanghaiDate(l.made),text:l.body.slice(0,900)})),
    },now);
    const line=lines[Number(answer.source)-1], phrase=text(answer.when,120);
    if(line && phrase && line.body.includes(phrase)){when=phrase;due=promiseDue(phrase,line.made,answer.dueLocal);}
    if(when && line) original.add((line.side==="in"?"chat-in-":"chat-out-")+line.id);
  }
  return [stmt("UPDATE memories SET topic='schedule',due=?,quote=?,evidence=? WHERE id=? AND scope=? AND topic IS NULL",
    due,when,JSON.stringify([...original]),p.id,p.scope)];
}

type Reschedule = {id:string; due:number|null; when:string; evidence:string};
type QQPromiseChanges = {create?:Memory; reschedule?:Reschedule[]};

function applyReschedule(scope:string, change:Reschedule) {
  return [
    stmt("UPDATE memories SET due=?,quote=?,evidence=evidence || jsonb_build_array(?::text) WHERE id=? AND scope=? AND kind='promise' AND resolved=0",
      change.due,change.when,change.evidence,change.id,scope),
    stmt("DELETE FROM channel_state WHERE id=?", "promise-check/" + change.id),
    stmt("UPDATE art_jobs SET due=COALESCE(?,due) WHERE scope=? AND promise_id=? AND state IN ('pending','ready')",change.due,scope,change.id),
  ];
}

export async function qqPromiseChanges(messageId:string, confirmed:boolean, scope:string) {
  const key = "qq-promises/" + messageId;
  const saved = await one<{value:string}>("SELECT value FROM channel_state WHERE id=?",key);
  if (!saved) return [];
  const writes = [stmt("DELETE FROM channel_state WHERE id=?",key)];
  if (confirmed) {
    const changes:QQPromiseChanges = JSON.parse(saved.value);
    if (changes.create) {
      writes.push(memory({...changes.create,scope},changes.create.made).write);
      // Painting can finish while QQ is still confirming the original promise.
      const completed=`SELECT j.art,m.id,m.peer,d.state FROM art_jobs j JOIN messages m ON m.id='art-'||j.id
        LEFT JOIN deliveries d ON d.id=m.id WHERE j.scope=? AND j.promise_id=? AND j.state='done' AND m.withheld=0`;
      writes.push(stmt(`WITH finished AS (${completed}) UPDATE memories SET
        closed_by=(SELECT 'chat-out-'||id FROM finished),
        resolved=(SELECT CASE WHEN peer LIKE 'qq-%' AND COALESCE(state,'')<>'sent' THEN 0 ELSE 1 END FROM finished),
        evidence=evidence || jsonb_build_array((SELECT proof.id FROM finished f JOIN memories proof ON proof.source='/picture/'||f.art WHERE proof.scope=? AND proof.hidden=0 LIMIT 1))
        WHERE id=? AND scope=? AND hidden=0 AND resolved=0 AND EXISTS(SELECT 1 FROM finished WHERE peer NOT LIKE 'qq-%' OR state IS NULL OR state IN ('sending','retry','sent'))`,
        scope,changes.create.id,scope,changes.create.id,scope));
    }
    for (const change of changes.reschedule ?? []) writes.push(...applyReschedule(scope,change));
  }
  return writes;
}

export function commitmentWrites(scope:string, response:any, active:Memory[], incoming:SourceLine[], outgoing:SourceLine[], now:number, actionEvidence:Memory[],drawingJob?:string) {
  const writes:Statement[]=[];
  const staged = new Map<string,QQPromiseChanges>();
  function forReceipt(line:SourceLine) {
    if (line.side !== "out" || !line.peer?.startsWith("qq-")) return;
    const changes = staged.get(line.id) ?? {};
    staged.set(line.id,changes);
    return changes;
  }
  for (const update of Array.isArray(response.promiseUpdates)?response.promiseUpdates.slice(0,6):[]) {
    if (!active.some(p=>p.id===update?.id) || !["complete","cancel","reschedule"].includes(update.status)) continue;
    const quote=text(update.quote,400);
    if(!quote) continue;
    const source = [...incoming,...outgoing].find(l=>l.body.includes(quote));
    const action = actionEvidence.find(m=>m.id===update.actionId && m.kind==="drawing" && m.scope===scope);
    if (!source && !action) continue;
    const evidence=source ? (source.side==="in"?"chat-in-":"chat-out-")+source.id : action!.id;
    if(update.status==="reschedule") {
      const when=text(update.when,120);
      if(!source || !when || !source.body.includes(when)) continue;
      const change = {id:update.id,due:promiseDue(when,source.made,update.dueLocal),when,evidence};
      const pending = forReceipt(source);
      if (pending) (pending.reschedule ??= []).push(change);
      else writes.push(...applyReschedule(scope,change));
    } else {
      if(update.status==="cancel" && source?.side!=="in") continue;
      if(update.status==="complete" && source?.side==="out" && !action &&
          /(?:我会|我打算|我准备|我之后|等我|稍后再|待会儿再)/.test(quote)) continue;
      const promise=active.find(p=>p.id===update.id)!;
      if(update.status==="complete" && source?.side==="out" && /画[一张幅个]|绘制|画.*(?:头像|表情|插画)/.test(promise.body) &&
          !actionEvidence.some(m=>m.kind==="drawing" && m.scope===scope)) continue;
      const pendingQQ=source?.side==="out" && source.peer?.startsWith("qq-");
      writes.push(stmt("UPDATE memories SET resolved=?,closed_by=? WHERE id=? AND scope=? AND kind='promise' AND resolved=0",
        update.status==="complete"?(pendingQQ?0:1):2,evidence,update.id,scope));
      if(update.status==="cancel") writes.push(
        stmt("UPDATE art_jobs SET state='cancelled',lease=NULL WHERE promise_id=? AND scope=? AND state IN ('pending','running','paused','ready')",update.id,scope),
        stmt(`UPDATE messages SET withheld=1 WHERE id IN (SELECT 'art-'||j.id FROM art_jobs j WHERE j.promise_id=? AND j.scope=?)
          AND peer LIKE 'qq-%' AND NOT EXISTS(SELECT 1 FROM deliveries d WHERE d.id=messages.id AND d.state='sent')`,update.id,scope));
    }
  }
  const p = response.promise;
  const body = text(p?.what,400), quote = text(p?.quote,400), when = text(p?.when,120);
  const sent = outgoing.find(l => quote && l.body.includes(quote));
  if (body && sent && !active.some(m=>m.body===body)) {
    const timeLine = when && [...incoming,...outgoing].find(l=>l.body.includes(when));
    const ids = ["chat-out-"+sent.id];
    if (timeLine) ids.push((timeLine.side==="in"?"chat-in-":"chat-out-")+timeLine.id);
    const promise = memory({scope,kind:"promise",body,topic:"schedule",quote:timeLine?when:null,
      due:timeLine?promiseDue(when,timeLine.made,p.dueLocal):null,evidence:JSON.stringify([...new Set(ids)])},now);
    if(drawingJob && /画|绘|头像|插图/.test(body))
      writes.push(stmt("UPDATE art_jobs SET promise_id=? WHERE id=? AND scope=? AND promise_id IS NULL",promise.row.id,drawingJob,scope));
    const pending = forReceipt(sent);
    if (pending) pending.create = promise.row;
    else writes.push(promise.write);
  }
  for (const [id,changes] of staged)
    writes.push(stmt("INSERT INTO channel_state VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value","qq-promises/"+id,JSON.stringify(changes)));
  return writes;
}

export { numberCN, eventRelativeTime, planTiming, promiseDue } from "./promise-timing";
