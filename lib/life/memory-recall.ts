import { numbers } from "../../config/numbers";
import { dayOf } from "../../content/initial";
import { currentOverrides } from "../../db/resident";
import { all, one } from "../../db/connection";
import type { Memory } from "../../db/memories";
import { shanghaiDate } from "../promise-timing";
import { associated } from "./cues";
import { semanticHits, type TimeRange } from "../semantic-memory";
import { savedFailure } from "../action-result";
import { timeMemory } from "../telemetry";
import { hour } from "./turn";

function words(s: string) {
  const t = s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  return new Set(Array.from({ length: Math.min(170, Math.max(0, t.length - 1)) }, (_, i) => t.slice(i, i + 2)));
}
function similarTerms(a: Set<string>, b: Set<string>, ratio: number) {
  return a.size > 5 && [...a].filter(k => b.has(k)).length / Math.max(a.size, b.size) > ratio;
}
// Only a unique QQ pairing may surface an older web conversation.
export const pendingPromises = `SELECT m.*,coalesce(f.audience,m.scope) AS audience
  FROM recallable_memories m LEFT JOIN (
    SELECT 'chat:'||substr(id,8) audience FROM channel_state WHERE id LIKE 'friend/qq-%'
  ) f ON canonical_scope(f.audience)=canonical_scope(m.scope)
  WHERE m.kind='promise' AND (m.scope IN ('public','self') OR f.audience IS NOT NULL)
    AND NOT EXISTS(SELECT 1 FROM messages o LEFT JOIN deliveries d ON d.id=o.id
      WHERE 'chat-out-'||o.id=m.closed_by AND coalesce(d.state,'queued') IN ('queued','preparing','sending','unknown','retry'))`;

export async function openingPromise(at: number, n = numbers.defaults) {
  type Reminder = Pick<Memory,"id"|"scope"|"body"|"due"> & {content_version: number; audience: string};
  const [pending, shown] = await Promise.all([
    all<Reminder>(`SELECT id,scope,body,due,content_version,audience FROM (${pendingPromises}) m
      WHERE (due IS NULL OR due<=?) AND (expires IS NULL OR expires>greatest(?,due))
      ORDER BY due IS NULL,abs(due-?),made DESC,id`, at + n.promiseLookaheadHours * hour, at, at),
    all<{ id: string; scope: string; body: string; at: number }>(`
      SELECT m.id,m.scope,m.body,max(l.at) at FROM life_log l
      JOIN available_memories m ON m.id=coalesce(l.data->>'openingPromise',l.data#>>'{candidates,0,id}')
      WHERE l.kind='sense' AND l.at BETWEEN ? AND ? AND m.kind='promise' AND
        (l.data->>'openingPromise' IS NOT NULL OR l.data->>'text' LIKE '想起和%还有约定 %')
        AND coalesce((l.data->'refs'->>('memory:'||m.id))::int,m.content_version)=m.content_version
      GROUP BY m.id,m.scope,m.body`, at - n.promiseRepeatHours * hour, at),
  ]);
  return pending.find(m => !shown.some(s => s.scope === m.scope &&
    !(m.due != null && s.at < m.due && m.due <= at) &&
    (s.id === m.id || s.body === m.body || similarTerms(words(s.body), words(m.body), n.similarMemoryRatio))));
}

export function rankMemories(
  rows: Memory[],
  cue: string,
  now: number,
  limit = numbers.defaults.memoryCount,
  semantic = new Map<string,number>(),
  relevantOnly = false,
  n = numbers.defaults,
) {
  const keys = words(cue);
  const score = (m: Memory) => {
    const age = Math.max(0, now - m.made) / hour;
    let overlap = 0;
    const searchText=m.kind==="episode"?[m.body,m.quote,m.details].filter(Boolean).join(" "):m.body;
    for (const t of words(searchText)) if (keys.has(t)) overlap++;
    const semanticScore = Math.max(0, (semantic.get(m.id) ?? 0) - n.memorySimilarity) * n.semanticWeight;
    if (relevantOnly && !overlap && !semanticScore) return 0;
    const weight = m.kind === "event" && /^(等待|休息)回执 ·/.test(m.body) &&
      !/等待|休息|等了|歇了|多久|几分钟/.test(cue) ? 0.1 : 1;
    return weight * (
      Math.min(overlap, n.keywordLimit) * n.keywordWeight + semanticScore +
      n.recencyWeight / (1 + age / n.recencyHours) +
      (m.kind === "promise" && !m.resolved ? n.promiseWeight : 0) +
      (m.kind === "understanding" ? 1 : 0)
    );
  };
  const ranked= rows
    .filter((m) => !m.hidden && (!m.expires || m.expires>now) && !["profile","habit_sample","source_quote","style"].includes(m.kind) && !(["promise","followup","occasion"].includes(m.kind) && m.resolved))
    .map((m) => ({ m, v: score(m) }))
    .filter(({ v }) => v > 0)
    .sort((a, b) => b.v - a.v)
    .map((x) => x.m);
  const chosen:Memory[]=[], fingerprints:Set<string>[]=[];
  for(const m of ranked) {
    const terms=words(m.body);
    if(chosen.some((other,i)=>other.body===m.body || (other.kind===m.kind && similarTerms(terms,fingerprints[i],n.similarMemoryRatio)))) continue;
    chosen.push(m);fingerprints.push(terms);
    if(chosen.length>=limit) break;
  }
  return chosen;
}
const dayMs=86400000;
function daysOrWeeks(raw:string) {
  if (/^\d+$/.test(raw)) return Number(raw);
  const digits="零一二三四五六七八九", number=raw.replace("两","二");
  if (number.length===1 && number!=="十") return digits.indexOf(number);
  const tens=number.match(/^([一二三四五六七八九]?)十([一二三四五六七八九]?)$/);
  return tens?(tens[1]?digits.indexOf(tens[1]):1)*10+(tens[2]?digits.indexOf(tens[2]):0):-1;
}
export const byObservationTime = (text: string) => /看到|看见|读到|打开|感知/.test(text);
export function recallDate(text:string, now:number) {
  const midnight=Date.parse(dayOf(now)+"T00:00:00+08:00");
  const match=text.match(/(上上周|上周|这周|本周|上星期|这星期)([一二三四五六日天])|今天|今日|昨天|昨日|前天|大前天|(\d{4})[-年](\d{1,2})[-月](\d{1,2})日?|(\d{1,2})月(\d{1,2})[日号]|(差不多|大约|大概|约)?([一两二三四五六七八九十\d]+)(天|周|星期)前/);
  if (!match) return {cue:text};
  const [raw,week,weekday,year,month,date,monthOnly,dayOnly,approx,number,unit]=match;
  let from=midnight;
  if (week) {
    const today=(new Date(midnight+8*3600000).getUTCDay()+6)%7;
    from+=(("一二三四五六日".indexOf(weekday==="天"?"日":weekday))-today-(week==="上上周"?14:week.startsWith("上")?7:0))*dayMs;
  } else if (month || monthOnly) {
    const iso=(year||dayOf(now).slice(0,4))+"-"+(month||monthOnly).padStart(2,"0")+"-"+(date||dayOnly).padStart(2,"0");
    from=Date.parse(iso+"T00:00:00+08:00");
    if (!Number.isFinite(from) || dayOf(from)!==iso) return {cue:text};
  } else if (number) {
    const n=daysOrWeeks(number);
    if (!Number.isSafeInteger(n) || n<0 || n>36000) return {cue:text};
    from-=n*(unit==="天"?1:7)*dayMs;
  } else from-=({昨天:1,昨日:1,前天:2,大前天:3}[raw]??0)*dayMs;
  return {cue:text.replace(raw,"").replace(/那天|当天|发生了什么(?:事)?|做了什么|有什么事|有哪些事|我哪天发的|你哪天看到的|[？?，,]/g,"").trim(),
    range:{from:from-(approx?2*dayMs:0),until:from+(approx?3:1)*dayMs,observed:byObservationTime(text)} satisfies TimeRange};
}

export async function recallScopes(views:string[]) {
  const rows=await all<{scope:string}>(`WITH peers AS (SELECT substr(id,8) peer FROM channel_state WHERE id LIKE 'friend/qq-%'),
    choices(scope) AS (SELECT unnest(?::text[]) UNION SELECT 'chat:'||peer FROM peers UNION SELECT canonical_scope('chat:'||peer) FROM peers)
    SELECT DISTINCT scope FROM choices WHERE canonical_scope(scope) IN (SELECT canonical_scope(s) FROM unnest(?::text[]) s)`,views,views);
  return rows.map(r=>r.scope);
}
export async function recall(views:string[], cue:string, now:number, excludeIds:string[]=[], relevantOnly=false,timeCue=cue,count?:number) {
  if (!views.length || (relevantOnly && !cue.trim())) return [];
  const scopes=await recallScopes(views), {range,cue:words}=recallDate(timeCue,now);
  const search=range?words:cue.trim(), limit=Math.min(48,count??numbers.read(await currentOverrides()).memoryCount);
  const column=(range?.observed??byObservationTime(timeCue))?"observed_at":"occurred_at";
  const history=!!range || /当时|当初|原来|那时|以前|之前|上次/.test(cue);
  const current=/现在|目前|当前|最新/.test(cue);
  const base=`FROM ${history?"available_memories":"recallable_memories"} m WHERE m.scope=ANY($1::text[]) AND m.id<>ALL($2::text[])
    ${history?"AND m.kind NOT IN ('profile','habit_sample','source_quote') AND (m.kind NOT IN ('promise','followup','occasion') OR m.resolved=0)":""}
    ${current?"AND m.details->>'validUntil' IS NULL":""}
    AND m.kind<>'style' AND (m.expires IS NULL OR m.expires>$3)
    AND ($4::timestamptz IS NULL OR (m.${column}>=$4 AND m.${column}<$5))`;
  const args=[scopes,excludeIds,now,range?new Date(range.from):null,range?new Date(range.until):null];
  const anchor=cue.match(/(?:上次|那次)(.{2,18}?)(之前|以前|之后|以后|前|后)/);
  const anchorHits:Memory[]=[];
  if (anchor) {
    const term=anchor[1].replace(/^(?:走到|回到|来到|在|去|到|打开|看过|读过|翻到)/,"").trim() || anchor[1];
    const e=await one<Memory>(`SELECT m.* ${base} AND kind IN ('event','episode','drawing','observation') AND strpos(body,$6)>0 ORDER BY m.${column} DESC,m.id LIMIT 1`,...args,term);
    if (e) anchorHits.push(...await all<Memory>(`SELECT m.* ${base} AND m.${column}${/前/.test(anchor[2])?"<":">"}$6 ORDER BY
      (kind='observation' AND $7::boolean) DESC,m.${column} ${/前/.test(anchor[2])?"DESC":"ASC"},m.id LIMIT 4`,...args,e[column],/看|读|追|电影|分镜/.test(cue)));
  }
  const [lexical,semantic,relations,dated]=await Promise.all([
    search?timeMemory("text",all<Memory>(`WITH terms AS (SELECT DISTINCT t FROM memory_tokens($6) t LIMIT 96),
      q AS (SELECT to_tsquery('simple',string_agg(quote_literal(t),' | ')) AS ts FROM terms),
      -- Reserve ranked matches for each individual clue before applying a global candidate limit.
      hits AS (SELECT found.id,count(*) AS matches FROM terms CROSS JOIN LATERAL (
        SELECT m.id ${base} AND m.search_document @@ plainto_tsquery('simple',terms.t)
        ORDER BY ts_rank_cd(m.search_document,plainto_tsquery('simple',terms.t)) DESC,m.${column} DESC,m.id LIMIT 48) found GROUP BY found.id)
      , phrases AS (SELECT m.id,max(length(p)) AS length FROM unnest($7::text[]) p CROSS JOIN LATERAL (
        SELECT m.id ${base} AND m.search_document @@ plainto_tsquery('simple',(SELECT string_agg(t,' ') FROM memory_tokens(p) t))
        AND (strpos(lower(m.body),p)>0 OR strpos(lower(coalesce(m.quote,'')),p)>0)
        ORDER BY m.${column} DESC,m.id LIMIT 48) m GROUP BY m.id)
      SELECT m.* ${base} AND (m.id IN (SELECT id FROM hits) OR m.id IN (SELECT id FROM phrases))
      ORDER BY (strpos(lower(m.body),lower($6))>0 OR strpos(lower(coalesce(m.quote,'')),lower($6))>0) DESC,
        (SELECT length FROM phrases WHERE phrases.id=m.id) DESC NULLS LAST,(SELECT matches FROM hits WHERE hits.id=m.id) DESC NULLS LAST,ts_rank_cd(m.search_document,(SELECT ts FROM q)) DESC,m.${column} DESC,m.id LIMIT 96`,...args,search,(search.toLowerCase().match(/[\p{L}\p{N}]{3,50}/gu)??[]).slice(0,8))):[],
    semanticHits(scopes,search,excludeIds,undefined,range,now),
    timeMemory("association",associated(scopes,search,"",now)),
    (range&&!search)||!relevantOnly?timeMemory("date",all<Memory>(`SELECT m.* ${base} ORDER BY m.${column} DESC,m.id LIMIT 96`,...args)):[],
  ]);
  const linked=relations.length?await all<Memory>(`SELECT m.* ${base} AND id=ANY($6::text[]) ORDER BY array_position($6::text[],id)`,...args,relations.map(r=>r.id)):[];
  const scores=new Map<string,{memory:Memory;score:number}>();
  for (const list of [lexical,semantic.map(h=>h.memory),linked,dated]) list.forEach((m,i)=>{
    if (current && m.details && JSON.parse(m.details)?.validUntil) return;
    const hit=scores.get(m.id)??{memory:m,score:0};
    hit.score+=1/(60+i+1);scores.set(m.id,hit);
  });
  const seen=new Set<string>();
  return [...anchorHits,...[...scores.values()].sort((a,b)=>b.score-a.score ||
    Number(current && b.memory.category==="corrected")-Number(current && a.memory.category==="corrected") ||
    b.memory.made-a.memory.made || a.memory.id.localeCompare(b.memory.id)).map(x=>x.memory)]
    .filter(m=>{const key=m.scope+"\n"+m.body;if(seen.has(key))return false;seen.add(key);return true;}).slice(0,limit);
}

export function remembered(rows: Memory[]) {
  return rows.filter(m => m.kind !== "access" || !m.body.startsWith("动作 ")).map((m) => ({
    id: m.id,
    kind: m.kind,
    date: dayOf(m.made),
    ...(m.kind === "access" ? {time:shanghaiDate(m.made)} : {}),
    text: m.kind === "access" ? savedFailure(m.body) : m.body,
    source: m.source || undefined,
    category:m.category || undefined,
    ...(m.kind==="day_plan" ? {when:m.quote, evidence:JSON.parse(m.evidence)} : {}),
    ...(m.kind==="promise" && m.scope==="self" && m.details ? {planId:JSON.parse(m.details)?.planId,when:m.quote} : {}),
  }));
}
