import { numbers } from "../config/numbers.ts";
import { routes } from "../config/routes.ts";
import { historyPage, historyPageSize } from "../content/archive";
import { all, one, stmt } from "../db/connection";
import { memory, type Memory } from "../db/memories";

export type Work = {id:string;scope:string;title:string;kind:string;state:string;made:number;updated:number;next:string};
export type WorkStep = {id:string;made:number;body:string;evidence:string|null;art:string|null;url:string|null;level:string|null};
const short=(v:unknown,n:number)=>typeof v==="string"?v.trim().slice(0,n):"";
// A reading attached to a work refers back to the activity, so changing its visibility also retracts that step.
// Older saves also contain everyday events copied into drawing histories without a picture or material.
export const visibleWorkSteps = `(SELECT s.ordinal AS position,s.* FROM work_steps s JOIN works w ON w.id=s.work
  WHERE w.state<>'hidden'
  AND (s.art IS NULL OR EXISTS (SELECT 1 FROM visible_drawings d WHERE d.id=s.art AND d.scope IN ('public',w.scope)))
  AND (s.evidence IS NULL OR EXISTS (SELECT 1 FROM available_memories m WHERE m.id=s.evidence AND m.scope IN ('public',w.scope)))
  AND (w.kind<>'drawing' OR s.art IS NOT NULL OR s.url IS NOT NULL OR
    (s.level IS DISTINCT FROM 'get_up' AND NOT EXISTS (SELECT 1 FROM memories m WHERE m.id=s.evidence AND m.kind='event')))
  AND (s.url IS NULL OR s.url NOT LIKE '/activity/%' OR EXISTS
    (SELECT 1 FROM activities a JOIN resident r ON r.id='whale'
      WHERE a.id=substr(s.url,11) AND (w.scope='self' OR
        (w.scope='public' AND a.visibility='detail' AND COALESCE((r.state::jsonb#>>'{sharing}'),'detail')='detail')))))`;
export async function attachReading(work: string, activity: string, scope:string, now: number, next?: string) {
  const target=await one<Work>("SELECT * FROM works WHERE id=? AND scope IN ('self','public') AND state='active'",work);
  if (!target) return {attached:false,reason:"找不到这件进行中的作品。",writes:[]};
  if (target.scope==="public" && scope!=="public") return {attached:false,reason:"这次私人阅读只能归入私人作品。",writes:[]};
  return {attached:true,writes:[
    stmt("INSERT INTO work_steps(id,work,made,body,url,level) VALUES(?,?,?,'留下了这次阅读进度。',?,'reading') ON CONFLICT DO NOTHING",
      "reading-"+activity,work,now,routes.activity+activity),
    stmt("UPDATE works SET updated=?,next=COALESCE(?,next) WHERE id=?",now,typeof next==="string"?short(next,240):null,work),
  ]};
}
export async function workList(scope:string, limit=8, offset=0, {includeLastDone=false}={}) {
  // The public shelf keeps the latest finished work even when all its other slots
  // are occupied. Fetch the job state and visible steps in the same round trip.
  const rows=await all<Omit<Work,"scope"> & {job:string|null;steps:string}>(`
    WITH recent AS (
      SELECT * FROM works WHERE scope=? AND state<>'hidden'
      ORDER BY state='active' DESC,updated DESC,id LIMIT ? OFFSET ?
    ), finished AS (
      SELECT * FROM works WHERE ? AND scope=? AND state='done' ORDER BY updated DESC,id LIMIT 1
    ), shelf AS (
      SELECT *,false AS extra FROM recent UNION ALL
      SELECT *,true FROM finished f WHERE NOT EXISTS(SELECT 1 FROM recent r WHERE r.id=f.id)
    )
    SELECT w.id,w.title,w.kind,w.state,w.made,w.updated,w.next,
      CASE WHEN w.kind='drawing' THEN (SELECT state FROM art_jobs WHERE work=w.id AND scope=w.scope
        ORDER BY made DESC,ordinal DESC LIMIT 1) END AS job,
      (SELECT coalesce(jsonb_agg(s ORDER BY made DESC,position DESC),'[]'::jsonb) FROM (
        SELECT position,id,made,substr(body,1,280) AS body,evidence,art,url,level
        FROM ${visibleWorkSteps} steps WHERE work=w.id ORDER BY made DESC,position DESC LIMIT 8
      ) s) AS steps
    FROM shelf w ORDER BY extra,w.state='active' DESC,w.updated DESC,w.id`,scope,limit,offset,includeLastDone,scope);
  return rows.map(({job,steps,...row})=>({
    ...row,...(row.kind==="drawing"?{drawingState:job??undefined}:{}),
    steps:JSON.parse(steps) as (WorkStep & {position:number})[],
  }));
}
export async function workHistory(scope:string,id:string,before=Number.MAX_SAFE_INTEGER,limit=32) {
  return all<WorkStep & {position:number}>(`SELECT s.* FROM ${visibleWorkSteps} s JOIN works w ON w.id=s.work
    WHERE w.scope=? AND w.id=? AND w.state<>'hidden' AND s.position<? ORDER BY s.position DESC LIMIT ?`,scope,id,before,limit);
}

// The archive includes older pictures that predate works. A picture inside a hidden work
// must never reappear as an independent picture.
const ownArchive = `WITH archive AS (
  SELECT w.id,w.scope,w.title,w.kind,w.state,w.updated,w.next,j.id AS job,j.state AS "jobState",d.id AS art,d.title AS "artTitle",0 AS loose
  FROM works w LEFT JOIN art_jobs j ON j.id=(
    SELECT a.id FROM art_jobs a WHERE a.work=w.id AND a.scope=w.scope AND a.peer IS NULL ORDER BY a.made DESC,a.ordinal DESC LIMIT 1)
  LEFT JOIN visible_drawings d ON d.id=j.art AND d.scope=w.scope
  WHERE w.scope IN ('public','self') AND w.state<>'hidden'
  UNION ALL
  SELECT 'picture/'||d.id,d.scope,d.title,'drawing','done',d.made,'',NULL,NULL,d.id,d.title,1
  FROM visible_drawings d WHERE d.scope IN ('public','self')
    AND NOT EXISTS(SELECT 1 FROM work_steps s JOIN works sw ON sw.id=s.work WHERE s.art=d.id AND
      (sw.state='hidden' OR sw.scope=d.scope OR s.level<>'reference'))
    AND NOT EXISTS(SELECT 1 FROM art_jobs j WHERE j.art=d.id)
)`;
type ArchiveRow = Pick<Work,"id"|"scope"|"title"|"kind"|"state"|"updated"|"next"> &
  {job:string|null;jobState:string|null;art:string|null;artTitle:string|null;loose:number};

export async function browseOwnWorks(query:string,offset:number) {
  const rows=await all<Pick<ArchiveRow,"id"|"scope"|"kind"|"state"|"title"|"artTitle">>(ownArchive+`
    SELECT id,scope,kind,state,title,"artTitle" FROM archive WHERE
    strpos(lower(title||' '||coalesce("artTitle",'')),lower(?))>0 ORDER BY updated DESC,id LIMIT 9 OFFSET ?`,query,offset);
  return {items:rows.slice(0,8),nextOffset:rows.length>8?offset+8:undefined};
}

export function findOwnWork(id:string) {
  return one<ArchiveRow>(ownArchive+" SELECT * FROM archive WHERE id=?",id);
}

const drawingForWork = `m.kind='drawing' AND EXISTS (
  SELECT 1 FROM visible_drawings d WHERE m.source='/picture/'||d.id AND d.scope=m.scope
  AND (EXISTS (SELECT 1 FROM work_steps s WHERE s.work=w.id AND s.art=d.id AND s.level IS DISTINCT FROM 'reference')
    OR EXISTS (SELECT 1 FROM art_jobs j WHERE j.work=w.id AND j.art=d.id)))`;

// Each option carries an actual memory ID and the operations it can substantiate.
// Filter by the selected work's scope before putting any text into the decision.
export async function workEvidenceChoices(id:unknown, action?:unknown) {
  const work=await one<Work>("SELECT * FROM works WHERE id=? AND scope IN ('public','self') AND state<>'hidden'",short(id,100));
  if(!work) return {evidence:[]};
  const picture=`EXISTS(SELECT 1 FROM visible_drawings d WHERE m.source='/picture/'||d.id AND d.scope IN ('public',w.scope))`;
  const advance=`CASE WHEN w.kind='drawing' THEN ${drawingForWork}
    ELSE m.kind IN ('observation','episode','event') OR (m.kind='drawing' AND ${picture}) END`;
  const finish=`(${advance} OR (w.kind='writing' AND m.kind='manuscript' AND EXISTS
    (SELECT 1 FROM work_steps s WHERE s.work=w.id AND s.level='draft' AND s.evidence=m.id)))`;
  const rows=await all<Pick<Memory,'id'|'kind'|'made'|'body'|'source'> & {advance:number;finish:number}>(`WITH candidates AS (
    SELECT m.id,m.kind,m.made,substr(m.body,1,240) AS body,m.source,${advance} AS advance,${finish} AS finish
    FROM available_memories m JOIN works w ON w.id=? WHERE m.hidden=0 AND m.scope IN ('public',w.scope))
    SELECT * FROM candidates WHERE CASE ? WHEN 'advance' THEN advance WHEN 'finish' THEN finish ELSE advance OR finish END
    ORDER BY made DESC,id LIMIT 12`,work.id,short(action,20));
  return {target:{id:work.id,title:work.title,kind:work.kind,state:work.state},evidence:rows.map(row=>({
    evidenceId:row.id,kind:row.kind,date:new Date(row.made+numbers.defaults.shanghaiOffsetMs).toISOString().slice(0,16).replace('T',' '),
    description:row.body,source:row.source || undefined,
    actions:[...(row.advance?["advance"]:[]),...(row.finish?["finish"]:[])],
  }))};
}

export function artForConversation(scope:string,peers:string[],cue:string,memories:Memory[]) {
  const terms=[...new Set((cue.slice(0,420).toLowerCase().match(/[\p{Script=Han}]{2,}|[a-z\d]{3,}/gu)??[])
    .flatMap(word=>word.length<3?[word]:[word,...Array.from({length:word.length-1},(_,i)=>word.slice(i,i+2))]))].slice(0,100);
  const records=JSON.stringify(memories.map(m=>m.id));
  return all<{id:string;title:string;series:string|null;lastUse:string|null}>(`WITH RECURSIVE sources(id) AS (
    SELECT value FROM jsonb_array_elements_text(?::jsonb) UNION SELECT e.value FROM sources s JOIN memories m ON m.id=s.id
      CROSS JOIN jsonb_array_elements_text(m.evidence::jsonb) e WHERE m.hidden=0 AND m.scope IN ('public',?)),
    candidates AS (SELECT d.id,d.made,d.title,w.title AS series,j.idea,
      (SELECT substr(m.body,1,120) FROM messages m WHERE m.art=d.id AND m.withheld=0
       AND m.peer IN (SELECT value FROM jsonb_array_elements_text(?::jsonb)) ORDER BY m.made DESC LIMIT 1) AS "lastUse",
      EXISTS(SELECT 1 FROM sources s JOIN memories m ON m.id=s.id WHERE m.hidden=0 AND m.scope IN ('public',?) AND m.source='/picture/'||d.id)
        OR ('chat-in-'||j.origin) IN (SELECT id FROM sources) AS linked
      FROM visible_drawings d LEFT JOIN art_jobs j ON j.art=d.id LEFT JOIN works w ON w.id=j.work AND w.state<>'hidden'
      WHERE d.scope IN ('public',?))
    SELECT id,title,series,"lastUse" FROM candidates ORDER BY COALESCE(linked,false) DESC,
      (SELECT count(*) FROM jsonb_array_elements_text(?::jsonb) term WHERE strpos(lower(title||coalesce(series,'')||coalesce(idea,'')||coalesce("lastUse",'')),term.value)>0) DESC,
      made DESC,id LIMIT 16`,records,scope,JSON.stringify(peers),scope,scope,JSON.stringify(terms));
}
export function newWork(scope:string, title:string, kind:string, next:string, now:number, id=crypto.randomUUID() as string) {
  return {id,write:stmt("INSERT INTO works(id,scope,title,kind,state,made,updated,next) VALUES(?,?,?,?,'active',?,?,?) ON CONFLICT DO NOTHING",
    id,scope,short(title,100),kind,now,now,short(next,240))};
}
export function workStep(work:string,scope:string,now:number,body:string,source:Partial<WorkStep>={},id=crypto.randomUUID() as string) {
  return stmt(`INSERT INTO work_steps(id,work,made,body,evidence,art,url,level)
    SELECT ?,id,?,?,?,?,?,? FROM works WHERE id=? AND scope=? AND state<>'hidden'
    AND (?::text IS NULL OR EXISTS(SELECT 1 FROM available_memories m WHERE m.id=? AND m.scope IN ('public',?)))
    AND (?::text IS NULL OR EXISTS(SELECT 1 FROM visible_drawings d WHERE d.id=? AND d.scope IN ('public',?))) ON CONFLICT DO NOTHING`,
    id,now,short(body,1800),source.evidence??null,source.art??null,source.url??null,source.level??null,work,scope,
    source.evidence??null,source.evidence??null,scope,source.art??null,source.art??null,scope);
}
type WorkInputField = "work.action" | "work.title" | "work.id" | "work.evidence";
function skippedWork(summary:string, ref?:string, field?:WorkInputField) {
  return {writes:[], status:"skipped" as const, summary, ref, field};
}
function manuscriptStep(work:Pick<Work,"id"|"scope"|"title">,draft:string,finished:boolean,now:number,origins:string[]) {
  const version=memory({scope:work.scope,kind:"manuscript",topic:work.title,evidence:JSON.stringify(origins),
    body:"《"+work.title+"》"+(finished?"完稿":"新稿")+"\n"+draft},now);
  return {id:version.row.id,writes:[version.write,workStep(work.id,work.scope,now,draft,{level:"draft",evidence:version.row.id})]};
}

export async function prepareWorkEdit(scope:string, raw:any, now:number, newEvidence:Memory[]=[], origins:string[]=[]) {
  if(!raw || typeof raw.action!=="string") return skippedWork("请选择作品操作。",undefined,"work.action");
  const title=short(raw.title,100), next=short(raw.next,240);
  const draft=short(raw.draft,1800);
  if(raw.action==="start") {
    if(!title) return skippedWork("新作品缺少标题（work.title）。",undefined,"work.title");
    const request=typeof raw.request==="string" && /^[a-f0-9-]{36}$/i.test(raw.request)?raw.request:"";
    const work=newWork(scope,title,["reading","drawing","writing"].includes(raw.kind)?raw.kind:"writing",next,now,
      request?scope+"/work/"+request:undefined);
    if(request && !origins.length && await one("SELECT 1 FROM works WHERE id=?",work.id))
      return skippedWork("这件作品已经建过了。",work.id);
    const writes=[work.write];
    if(origins.length) {
      const intent=memory({id:"intent-"+work.id,scope,kind:"work_intent",body:next||title,evidence:JSON.stringify(origins)},now);
      writes.push(intent.write,workStep(work.id,scope,now,next||title,{level:"intention",evidence:intent.row.id},"start-"+work.id));
    }
    const firstDraft=draft && (!raw.kind || raw.kind==="writing") ? manuscriptStep({id:work.id,scope,title},draft,false,now,origins) : undefined;
    if(firstDraft) writes.push(...firstDraft.writes);
    return {writes,status:"started" as const,ref:work.id,manuscript:firstDraft?.id,summary:"新建了作品《"+title+"》"+(firstDraft?"并保存了第一稿。":"。")};
  }
  if(!["advance","finish","shelve","resume"].includes(raw.action)) return skippedWork("无法识别这项作品操作。",undefined,"work.action");
  const id=short(raw.id,100);
  if(!id) return skippedWork("没有给出要修改的作品编号（work.id）。",undefined,"work.id");
  const work=await one<Work>("SELECT * FROM works WHERE scope=? AND id=? AND state<>'hidden'",scope,id);
  if(!work) return skippedWork("在这里找不到与这个编号对应的作品（work.id）。",undefined,"work.id");
  if(work.kind==="drawing" && raw.kind==="writing" && (raw.action==="advance" || raw.action==="finish"))
    return skippedWork("《"+work.title+"》是画作，请在书桌选择续画。",id,"work.id");
  if((raw.action==="advance" || raw.action==="finish") && work.state!=="active")
    return skippedWork("《"+work.title+"》"+(work.state==="shelved"?"已搁置":"已结束")+"，本次没有添加进度。",id);
  const writes=[];
  let state=work.state;
  let manuscript:string|undefined;
  if (raw.action==="shelve" && work.state!=="active") return skippedWork("只有进行中的作品可以搁置。",id);
  if (raw.action==="resume" && work.state==="active") return skippedWork("这件作品已经在进行中。",id);
  if(raw.action==="shelve") state="shelved";
  else if(raw.action==="resume") state="active";
  else {
    const evidenceId=typeof raw.evidence==="string"?raw.evidence.trim():"";
    if(!(draft && work.kind==="writing") && raw.evidence!=null && !evidenceId)
      return skippedWork("请填写进度记录编号。",id,"work.evidence");
    let evidence: Memory | null | undefined;
    if(work.kind==="drawing" && (evidenceId || raw.action==="finish")) {
      evidence=await one<Memory>(`SELECT m.* FROM available_memories m JOIN works w ON w.id=?
        WHERE m.hidden=0 AND m.scope IN ('public',w.scope) AND (?='' OR m.id=?)
        AND ${drawingForWork} ORDER BY m.made DESC,m.ordinal DESC LIMIT 1`,work.id,evidenceId,evidenceId);
      if(!evidence) return skippedWork(evidenceId?"请引用《"+work.title+"》自己的画稿记录。":
        "《"+work.title+"》还没有已保存的成图。",id,evidenceId?"work.evidence":undefined);
    } else if(evidenceId) {
      evidence=newEvidence.find(m=>m.id===evidenceId && !m.hidden && ["public",scope].includes(m.scope)) ??
        await one<Memory>("SELECT * FROM available_memories WHERE id=? AND scope IN ('public',?)",evidenceId,scope);
    }
    if(draft && work.kind==="writing") {
      const version=manuscriptStep(work,draft,raw.action==="finish",now,origins);
      writes.push(...version.writes);
      manuscript=version.id;
    }
    else if(work.kind==="writing" && raw.action==="finish" && evidence?.kind==="manuscript" &&
      await one("SELECT 1 FROM work_steps WHERE work=? AND level='draft' AND evidence=?",work.id,evidence.id))
      manuscript=evidence.id;
    else if(evidence && ["observation","drawing","episode","event"].includes(evidence.kind)) {
      if(evidence.kind==="drawing" && !await one("SELECT 1 FROM visible_drawings WHERE ?='/picture/'||id AND scope IN ('public',?)",evidence.source,scope))
        return skippedWork("这条绘画记录没有可用的成图。",id,"work.evidence");
      writes.push(workStep(work.id,scope,now,evidence.body,{evidence:evidence.id,
        url:evidence.source.startsWith("https://")?evidence.source:null,
        art:evidence.kind==="drawing"?evidence.source.split("/").pop():null,level:evidence.category??evidence.kind}));
    }
    else {
      if(evidenceId && !evidence) return skippedWork("当前范围找不到这条进度记录。",id,"work.evidence");
      if(evidence?.kind==="day_plan" || evidence?.kind==="promise")
        return skippedWork("这条记录写的是打算，《"+work.title+"》还没有增加实际进度。",id,"work.evidence");
      if(evidence) return skippedWork("所引用的记录没有可归入《"+work.title+"》的作品进展。",id,"work.evidence");
      if(work.kind==="drawing" && draft)
        return skippedWork("这次收到的是文字草稿。《"+work.title+"》没有新增画面，也没有画稿入队。",id);
      return skippedWork(work.kind==="writing"?"请填写新稿正文。":
        "请选择一条进度记录。",id,"work.evidence");
    }
    state=raw.action==="finish"?"done":"active";
  }
  if(state==="shelved" || raw.action==="resume") {
    const pause=state==="shelved";
    writes.push(stmt(`WITH changed AS (UPDATE art_jobs SET ${pause?"state='paused',lease=NULL":"state='pending',due=?"}
      WHERE work=? AND scope=? AND ${pause?"state IN ('pending','running')":"state='paused'"} RETURNING id)
      UPDATE activities SET detail=detail WHERE id IN (SELECT id FROM changed) AND visibility<>'hidden'`,
      ...(pause ? [] : [now]), work.id, scope));
  }
  writes.push(stmt("UPDATE works SET updated=?,state=?,next=? WHERE id=? AND scope=? AND state<>'hidden'",now,state,
    raw.action==="finish"?"":typeof raw.next==="string"?next:work.next,work.id,scope));
  const change=raw.action==="finish"?"已完成":raw.action==="advance"?"已记下新进展":raw.action==="shelve"?"已搁置":"已恢复进行";
  return {writes,status:"done" as const,ref:work.id,manuscript,summary:"《"+work.title+"》"+change+"。"};
}

export async function editWork(scope:string, raw:unknown, now:number, newEvidence:Memory[]=[], origins:string[]=[]) {
  return (await prepareWorkEdit(scope,raw,now,newEvidence,origins)).writes;
}

export async function publicRoom() {
  const [works, dream, plans]=await Promise.all([
    workList("public",8,0,{includeLastDone:true}),
    one<{body:string;made:number}>("SELECT body,made FROM available_memories WHERE scope='public' AND kind='shared_dream' ORDER BY made DESC LIMIT 1"),
    all<{body:string;category:string;made:number;reason:string|null}>("SELECT body,category,made,(details::jsonb#>>'{reason}') AS reason FROM available_memories WHERE scope='public' AND kind='day_plan' AND topic=? ORDER BY made LIMIT 5",
      new Date(Date.now()+numbers.defaults.shanghaiOffsetMs).toISOString().slice(0,10)),
  ]);
  return {works:works.map(w=>({...w,steps:historyPage(w.steps).steps})),dream,plans};
}
// Earlier posts cite memory IDs. Current posts cite public activities instead.
// Only follow a drawing back to an activity when its details are still public.
export const publicPostWork = `EXISTS (
  SELECT 1 FROM ${visibleWorkSteps} s JOIN works w ON w.id=s.work
  CROSS JOIN LATERAL jsonb_array_elements_text(p.evidence) e
  WHERE w.id=? AND w.scope='public' AND (
    s.evidence=e.value OR s.url='/activity/'||e.value OR
    (s.art IS NOT NULL AND EXISTS (
      SELECT 1 FROM art_jobs j JOIN activities a ON a.id=j.id
      JOIN resident r ON r.id='whale'
      WHERE j.id=e.value AND j.art=s.art AND j.work=s.work
        AND j.state='done' AND j.scope='public' AND j.peer IS NULL
        AND a.visibility='detail' AND a.detail#>>'{detail,kind}'='draw'
        AND coalesce(r.state->>'sharing','detail')='detail'))))`;

export async function artProcess(scope:string,id:string) {
  const work=await one<{id:string;title:string}>(`SELECT w.id,w.title FROM ${visibleWorkSteps} s JOIN works w ON w.id=s.work
    JOIN visible_drawings d ON d.id=s.art WHERE s.art=? AND w.scope=? AND d.scope=?
    ORDER BY s.level IS NOT DISTINCT FROM 'reference',s.ordinal LIMIT 1`,id,scope,scope);
  if(!work) return null;
  const steps=await workHistory(scope,work.id,undefined,historyPageSize+1);
  const posts=scope==="public"?await all<{day:string}>(`SELECT day FROM daily_posts p WHERE ${publicPostWork} ORDER BY day DESC LIMIT 8`,work.id):[];
  return {...work,...historyPage(steps),days:posts.map(p=>p.day)};
}
