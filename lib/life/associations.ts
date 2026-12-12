import { createHash } from "node:crypto";
import { env } from "cloudflare:workers";
import { numbers } from "../../config/numbers";
import { texts } from "../../config/texts";
import { all, one, query, transaction } from "../../db/connection";
import { currentOverrides } from "../../db/resident";
import { memory, type Memory } from "../../db/memories";
import { dayOf, residentId, type State } from "../../content/initial";
import { think } from "../model";
import { associated, associationRefs, cueKey } from "./cues";
import { combineRefs, fence, type SourceRefs } from "./context";
import { recall, recallScopes } from "./memory-recall";
import { log, type Acting, type Note } from "./awake";
import { nextBell } from "../sleep";
import { wakeLetter } from "./life-events";

export async function perceptionHint(t:Acting,note:Note,previousScope:string) {
  if (!note.perception || !note.refs) return;
  const scope=t.life.scope;
  const prior=previousScope===scope?await one<{data:string;seq:number}>(`SELECT l.data,l.seq FROM life_log l
    WHERE l.session=? AND l.at>=? AND coalesce(l.data->>'resultScope',l.scope)=?
      AND l.data->>'perception'='true' AND l.data->'redacted' IS NULL AND l.data#>>'{memory,id}' IS DISTINCT FROM ?
      AND refs_current(coalesce(l.data->'refs','{}'))
      AND NOT EXISTS(SELECT 1 FROM life_log n WHERE n.session=l.session AND n.seq>l.seq AND n.kind='turn'
        AND n.scope<>n.data->>'resultScope') ORDER BY l.seq DESC LIMIT 1`,
    t.life.id,t.now-600000,scope,note.memory?.id??""):null;
  const older=prior?JSON.parse(prior.data) as Note:undefined;
  const hits=await associated(await recallScopes(["public",scope]),note.perceivedText??note.text,older?.perceivedText??older?.text,t.now);
  const hit=hits[0];
  if (!hit) return;
  if (prior && await one("SELECT 1 FROM life_log WHERE session=? AND seq>? AND data->>'hintTarget'=? AND coalesce(data->>'resultScope',scope)=?",
    t.life.id,prior.seq,hit.id,scope)) return;
  const refs=combineRefs([older?.refs??{},note.refs,associationRefs(hit)]);
  t.writes.push(log(t.life.id,t.now,"sense",scope,{
    text:"你想起了："+hit.body.slice(0,110)+"〔记忆 "+hit.id+"，出处 "+Object.keys(associationRefs(hit)).join("、")+"〕",
    refs,hintTarget:hit.id,
  }));
}

const instruction=`你在睡眠中整理自己的经历。这次材料和往事各有编号。找出实际有依据的联系，包括一个线索、必须同时出现的多个线索和同一作品的进展。
返回 {"relations":[{"kind":"association 或 progress","cues":["本次原文中的必需线索"],"target":"旧记忆编号","evidence":[{"id":"本次片段编号","quote":"逐字原句"},{"id":"目标记忆编号","quote":"旧事原句"}]}]}。
只选有方向的联系，偶然同时出现不能证明偏好。没有依据返回空数组。`;
type Job={id:string;session_id:string;scope:string;progress:number;revision:number};
type Material={id:string;source:string;version:number;text:string;refs:SourceRefs;kind:string;at:number;confirmed?:string|null;outgoing?:boolean};
type Proposal={kind?:unknown;cues?:unknown;target?:unknown;evidence?:unknown};
type Evidence={id?:unknown;quote?:unknown};
const live=new Map<string,AbortController>();
const businessIds=(s:string):string[]=>s.match(/\b(?:[WAJRP]\d+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\b/gi)??[];
function explicitClue(quote:string,cues:string[]) {
  if (/不(?:会|再|是|能)?(?:想|记|联)|没(?:有)?(?:想|记|联)|无关|没关系/.test(quote)) return false;
  const link=/想起|记得|说过|让我想到|约好|改成|改为|就是那/.exec(quote);
  if (!link) return;
  let before=cueKey(quote.slice(0,link.index));
  if (!cues.every(c=>before.includes(c))) return false;
  for (const cue of cues) before=before.replaceAll(cue,"");
  // An explicit joint condition cannot establish one of its parts as a sufficient trigger.
  const remainder=before.replace(/每当|每次|看见|看到|翻到|提到|遇到|想到了|那把|一把|那本|这本|带着|撑着|同时|一起|还有|只要|时候|我们|我|又|了|时|就|会|在|和|与|及|当|一|撑|带|拿|着|的|那|这|总/gu,"")
    .replace(/[^\p{L}\p{N}]/gu,"");
  return remainder.length===0;
}
export function cancelSleepReview(sleep:string|undefined) {
  if (sleep) live.get(sleep)?.abort();
}
async function sleeper(now:number) {
  const row=await one<{state:string}>("SELECT state FROM resident WHERE id=? FOR UPDATE",residentId);
  if (!row) return;
  const state:State=JSON.parse(row.state);
  if (state.mode!=="asleep" || !state.sleepId || Math.min(state.wakeAt,nextBell(state))<=now ||
    await wakeLetter(state.wakePeer,state.sleepAt,now,state)!==undefined) return;
  return state;
}
async function support(job:Job,proposal:Proposal,inputs:Material[],targets:Material[]) {
  if (!["association","progress"].includes(String(proposal.kind)) || !Array.isArray(proposal.cues) ||
    !proposal.cues.length || proposal.cues.length>4 || !proposal.cues.every(x=>typeof x==="string" && x.trim().length>=2 && x.length<=60) ||
    !Array.isArray(proposal.evidence) || proposal.evidence.length<2 || proposal.evidence.length>8) return false;
  const target=targets.find(m=>m.id===proposal.target);
  if (!target) return false;
  const citations=[];
  for (const value of proposal.evidence as Evidence[]) {
    const item=[...inputs,target].find(m=>m.id===value?.id);
    if (!item || typeof value.quote!=="string" || value.quote.trim().length<2 || !item.text.includes(value.quote)) return false;
    citations.push({item,quote:value.quote,offset:item.text.indexOf(value.quote)});
  }
  const old=citations.find(c=>c.item===target);
  if (!old) return false;
  const cues=[...new Set(proposal.cues.map(cueKey))].sort();
  const previousIds=businessIds(old.quote+" "+target.id);
  const current=citations.filter(c=>{
    if (c.item===target || c.item.source===target.source || !cues.every(k=>cueKey(c.quote).includes(k))) return false;
    if (proposal.kind!=="progress") return true;
    const ref=c.item.confirmed;
    return !!ref && c.item.at>=target.at && previousIds.includes(ref) && businessIds(c.quote).includes(ref);
  });
  if (!current.length) return false;
  const targetTerms=old.quote.match(/[\p{Script=Han}]{2,}|[A-Za-z][\w/-]{2,}/gu)??[];
  const sharesTarget=(quote:string)=>quote.includes(target.id)||targetTerms.some(term=>
    Array.from({length:Math.max(1,term.length-2)},(_,i)=>term.slice(i,i+3)).some(key=>quote.includes(key)));
  const a=await one<{id:number}>(`INSERT INTO memory_associations(scope,kind,cue_keys,target_memory_id,target_version)
    VALUES(?,?,?,?,?) ON CONFLICT(scope,kind,cue_keys,target_memory_id) DO UPDATE SET target_version=excluded.target_version RETURNING id`,
    job.scope,proposal.kind,cues,target.id,target.version);
  for (const c of current) {
    const confirmed=proposal.kind==="progress";
    const object=confirmed ? c.item.confirmed : businessIds(c.quote).find(id=>previousIds.includes(id));
    const prefix=c.item.text.slice(0,c.offset).split(/[。！？\n]/u).at(-1)??"";
    const stated=c.item.kind==="open_letter"?explicitClue(prefix+c.quote,cues):undefined;
    const direct=confirmed || (stated===true && sharesTarget(c.quote));
    const independent=direct || (stated!==false && (sharesTarget(c.quote)||!!object));
    await query(`INSERT INTO memory_association_sources(association_id,source_id,source_version,experience,quote,quote_offset,direct,target_quote,target_offset)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(association_id,experience,source_id) DO NOTHING`,
      [a!.id,c.item.source,c.item.version,independent?c.item.source:"",c.quote,c.offset,direct,old.quote,old.offset]);
    if (confirmed && dayOf(c.item.at)!==dayOf(target.at)) {
      const refs=[target.source,c.item.source];
      const key=createHash("sha256").update(JSON.stringify([job.scope,refs,target.version,c.item.version])).digest("hex");
      await memory({id:"progress/"+key,scope:job.scope,kind:"episode",category:"progress",source:target.source,
        body:object+" · "+dayOf(target.at)+" "+(target.kind==="conversation"?(target.outgoing?"自己发出的消息":"好友原话"):"先前记录")+"："+old.quote+
          "\n"+dayOf(c.item.at)+" 已确认的回执："+c.quote,evidence:JSON.stringify(refs),
        details:JSON.stringify({object,from:target.at,until:c.item.at})},c.item.at).write.run();
    }
  }
  await query(`UPDATE memory_associations SET enabled=(SELECT coalesce(bool_or(e.direct),false) OR count(DISTINCT nullif(e.experience,''))>=2
    FROM memory_association_sources e JOIN sources s ON s.id=e.source_id AND s.version=e.source_version AND s.status='active'
    WHERE e.association_id=?) WHERE id=?`,[a!.id,a!.id]);
  return true;
}

export async function reviewSleeping(clock:()=>number=Date.now) {
  if (!env.WHALE_DEEPSEEK_API_KEY) return false;
  const token=crypto.randomUUID();
  const claim=await transaction(async()=>{
    const state=await sleeper(clock());
    if (!state || live.has(state.sleepId!)) return;
    const job=await one<Job>(`SELECT t.*,h.revision FROM memory_tasks t JOIN life_context_snapshots h ON h.session_id=t.session_id
      WHERE t.kind='associate' AND (t.status='ready' OR (t.status='leased' AND t.lease_until<=now()))
      AND NOT EXISTS(SELECT 1 FROM memory_tasks busy WHERE busy.sleep_id=? AND busy.status='leased' AND busy.lease_until>now())
      ORDER BY t.created,t.id LIMIT 1 FOR UPDATE OF t SKIP LOCKED`,state.sleepId);
    if (!job) return;
    const budget=await one<{calls:number;tokens:number}>("SELECT calls,tokens FROM sleep_review_budget WHERE sleep_id=?",state.sleepId);
    if ((budget?.calls??0)>=8 || (budget?.tokens??0)>=64000) return;
    await query("UPDATE memory_tasks SET status='leased',sleep_id=?,token=?,lease_until=now()+interval '3 minutes',attempts=attempts+1 WHERE id=?",
      [state.sleepId,token,job.id]);
    return {sleep:state.sleepId!,job};
  });
  if (!claim) return false;
  const {sleep,job}=claim,controller=new AbortController();
  live.set(sleep,controller);
  try {
    const rows=await all<{part_no:number;payload:string;refs:string;at:number}>(`SELECT part_no,payload,refs,at FROM life_context_snapshot_parts
      WHERE session_id=? AND part_no>? AND scope=? AND kind='log' AND refs_current(refs)
      ORDER BY part_no LIMIT 6`,job.session_id,job.progress,job.scope);
    const inputs:Material[]=[];
    for (const row of rows) {
      const {data,seq,kind}=JSON.parse(row.payload);
      if (data.redacted || data.hintTarget || !data.text || data.status==="failed" || data.status==="skipped") continue;
      const action=["edit_work","resolve_promise","arrange","draw","game"].includes(data.name) && !data.query;
      if (!data.perception && !action) continue;
      const refs:SourceRefs=JSON.parse(row.refs);
      const observedSource=data.memory?.source;
      const source=data.name==="open_letter"?"message:"+observedSource:
        (observedSource && refs["event:"+observedSource]?"event:"+observedSource:"log:life/"+job.session_id+"/"+seq);
      const s=await one<{version:number;confirmed:string|null}>(`SELECT s.version,e.ref AS confirmed
        FROM sources s LEFT JOIN life_events e ON s.id='event:'||e.id AND s.scope=e.scope
          AND ((e.kind='delivery' AND e.detail='sent') OR (e.kind='drawing' AND e.detail='done'))
        WHERE s.id=? AND s.status='active' AND scope_allows(?,s.scope)`,source,job.scope);
      if (s) inputs.push({id:"part/"+row.part_no,source,version:s.version,confirmed:s.confirmed,at:row.at,text:(data.perceivedText??data.text).slice(0,1600),kind:data.name??kind,refs:{...refs,[source]:s.version}});
    }
    const scopes=await recallScopes(["public",job.scope]);
    const memories=inputs.length?await recall(scopes,inputs.map(x=>x.text).join(" ").slice(0,700),clock(),[],false,""):[];
    const ids=[...new Set(inputs.flatMap(x=>businessIds(x.text)))].slice(0,8);
    const related=ids.length?await all<Memory>(`SELECT m.* FROM available_memories m WHERE m.scope=ANY(?::text[])
      AND (m.expires IS NULL OR m.expires>?) AND (m.id=ANY(?::text[]) OR m.source=ANY(?::text[]) OR EXISTS(
        SELECT 1 FROM unnest(?::text[]) k WHERE m.search_document @@ plainto_tsquery('simple',lower(k))))
      ORDER BY m.made DESC,m.id LIMIT 12`,scopes,clock(),ids,ids,ids):[];
    const targets:Material[]=[...new Map([...related,...memories].map(m=>[m.id,m])).values()]
      .filter(m=>!["profile","habit_sample","source_quote","dream","reflection"].includes(m.kind) && m.category!=="progress" &&
        !inputs.some(x=>x.source==="memory:"+m.id || (m.source && (x.source===m.source || x.source.endsWith(":"+m.source)))))
      .slice(0,8).map(m=>({id:m.id,source:"memory:"+m.id,text:m.body.slice(0,600),kind:m.kind,outgoing:m.time_basis==="action" || m.id.startsWith("chat-out-"),at:m.made,version:m.content_version!,refs:{["memory:"+m.id]:m.content_version!}}));
    const refs=combineRefs([...inputs,...targets].map(m=>m.refs));
    let proposals:Proposal[]=[];
    const data={fragments:inputs.map(({id,text})=>({id,text})),memories:targets.map(({id,text})=>({id,text}))};
    const model=env.WHALE_MODEL||texts.defaults.modelName;
    const key=createHash("sha256").update(JSON.stringify([job.id,job.revision,job.progress,rows.at(-1)?.part_no,model,"relations-v1",refs])).digest("hex");
    if (inputs.length && targets.length) {
      const reserve=new TextEncoder().encode(JSON.stringify(data)+instruction).length+numbers.read(await currentOverrides()).sleepReviewTokens;
      const permitted=await transaction(async()=>{
        if ((await sleeper(clock()))?.sleepId!==sleep) return false;
        await fence(refs).run();
        return !!await one(`INSERT INTO sleep_review_budget(sleep_id,calls,tokens) SELECT ?,1,?::int WHERE ?::int<=64000
          ON CONFLICT(sleep_id) DO UPDATE SET calls=sleep_review_budget.calls+1,tokens=sleep_review_budget.tokens+excluded.tokens
          WHERE sleep_review_budget.calls<8 AND sleep_review_budget.tokens+excluded.tokens<=64000 RETURNING sleep_id`,sleep,reserve,reserve);
      });
      if (!permitted) return false;
      const result=await think(instruction,data,clock(),"activity",undefined,"sleep_associations",controller.signal);
      if (!Array.isArray(result?.relations)) throw Error("睡眠整理返回格式无效");
      proposals=result.relations.slice(0,12);
    }
    return await transaction(async()=>{
      if ((await sleeper(clock()))?.sleepId!==sleep) return false;
      const owned=await one(`SELECT 1 FROM memory_tasks t JOIN life_context_snapshots h ON h.session_id=t.session_id
        WHERE t.id=? AND token=? AND lease_until>now() AND h.revision=? FOR UPDATE OF t`,job.id,token,job.revision);
      if (!owned) return false;
      await fence(refs).run();
      let accepted=0;
      for (const p of proposals) if (p && await support(job,p,inputs,targets)) accepted++;
      await query("UPDATE memory_tasks SET progress=?,status=?,token=NULL,lease_until=NULL,result=? WHERE id=?",
        [rows.at(-1)?.part_no??job.progress,rows.length<6?"done":"ready",JSON.stringify({key,accepted,invalid:proposals.length-accepted}),job.id]);
      return true;
    });
  } finally {
    live.delete(sleep);
    await query("UPDATE memory_tasks SET lease_until=now()+interval '15 seconds',token=NULL WHERE id=? AND token=?",[job.id,token]);
  }
}
