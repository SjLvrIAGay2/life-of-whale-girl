import { numbers } from "../../config/numbers";
import { dayOf } from "../../content/initial";
import { all, one } from "../../db/connection";
import { currentOverrides } from "../../db/resident";
import type { Memory } from "../../db/memories";
import { shanghaiDate } from "../promise-timing";
import { semanticHits } from "../semantic-memory";
import { savedFailure } from "../action-result";
import { hour } from "./turn";

export function rankMemories(
  rows: Memory[],
  cue: string,
  now: number,
  limit = numbers.defaults.memoryCount,
  semantic = new Map<string,number>(),
  relevantOnly = false,
  n = numbers.defaults,
) {
  const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const words = (s: string) => {
    const t = norm(s);
    return new Set(
      Array.from({ length: Math.min(170, Math.max(0, t.length - 1)) }, (_, i) =>
        t.slice(i, i + 2),
      ),
    );
  };
  const keys = words(cue);
  const score = (m: Memory) => {
    const age = Math.max(0, now - m.made) / hour;
    let overlap = 0;
    const searchText=m.kind==="episode"?[m.body,m.quote,m.details].filter(Boolean).join(" "):m.body;
    for (const t of words(searchText)) if (keys.has(t)) overlap++;
    const semanticScore = Math.max(0, (semantic.get(m.id) ?? 0) - n.memorySimilarity) * n.semanticWeight;
    if (relevantOnly && !overlap && !semanticScore) return 0;
    return (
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
    if(chosen.some((other,i)=>other.body===m.body || (other.kind===m.kind && terms.size>5 &&
      [...terms].filter(k=>fingerprints[i].has(k)).length/Math.max(terms.size,fingerprints[i].size)>n.similarMemoryRatio))) continue;
    chosen.push(m);fingerprints.push(terms);
    if(chosen.length>=limit) break;
  }
  return chosen;
}
export async function recall(scopes: string[], cue: string, now: number, excludeIds: string[] = [], relevantOnly = false, timeCue=cue, count?:number) {
  const placeholders = scopes.map(() => "?").join(",");
  const candidateCount = Math.max(90,count ?? 0);
  const sql = "SELECT * FROM memories WHERE hidden=0 AND (expires IS NULL OR expires>?) AND kind NOT IN ('profile','habit_sample','source_quote','style') AND scope IN (" + placeholders + ")" +
    (excludeIds.length ? " AND id NOT IN (SELECT value FROM json_each(?))" : "");
  const bindings = [now,...scopes,...(excludeIds.length?[JSON.stringify(excludeIds)]:[])];
  const anchor=timeCue.match(/(?:上次|那次)(.{2,18}?)(之前|以前|之后|以后|前|后)/);
  let temporal:Memory[]=[];
  if(anchor) {
    const parts=anchor[1].match(/书桌|电脑|书架|搬家|画完|《[^》]+》|[\p{L}\p{N}]{2,}/gu)??[];
    const term=anchor[1].match(/书桌|电脑|书架|小屋|画册/)?.[0] || parts.at(-1) || anchor[1];
    const event=await one<Memory>(sql+" AND kind IN ('event','episode','drawing','observation') AND instr(body,?)>0 ORDER BY made DESC LIMIT 1",...bindings,term);
    if(event) {
      const before=/前/.test(anchor[2]);
      const nearest=await all<Memory>(sql+" AND kind IN ('conversation','episode','drawing','observation','event','manuscript') AND made"+
        (before?"<? ORDER BY made DESC":">? ORDER BY made")+" LIMIT 30",...bindings,event.made);
      const wantsMedia=/看|追|读|番剧|分镜|电影|访谈/.test(timeCue.slice((anchor.index??0)+anchor[0].length));
      const matching=wantsMedia?nearest.filter(m=>m.kind==="observation" || /在看|追番|在追|读到|正在读|分镜|画集|字幕|《/.test(m.body)):[];
      temporal=[...new Map([...matching,...nearest].map(m=>[m.id,m])).values()].slice(0,4);
    }
  }
  const cueTokens = Array.from(
    new Set(
      (cue.match(/[\u3400-\u9fff]{2,12}|[A-Za-z0-9]{3,30}/g) ?? []).flatMap(
        (x) => [x, x.slice(0, 2), x.slice(-2)],
      ),
    ),
  ).slice(0, 8);
  const [recent, older, pending, semantic] = await Promise.all([
    all<Memory>(sql + " ORDER BY made DESC,rowid DESC LIMIT ?", ...bindings,candidateCount),
    cueTokens.length
      ? all<Memory>(
          sql +
            " AND (" +
            cueTokens.map(() => "instr(body,?)>0").join(" OR ") +
            ") ORDER BY made DESC,rowid DESC LIMIT ?",
          ...bindings,
          ...cueTokens,candidateCount,
        )
      : [],
    all<Memory>(
      sql + " AND kind='promise' AND resolved=0 ORDER BY due LIMIT 24",
      ...bindings,
    ),
    semanticHits(scopes, cue, excludeIds).catch(() => []),
  ]);
  const n=numbers.read(await currentOverrides());
  const limit=count ?? n.memoryCount;
  const ranked=rankMemories(
    [
      ...new Map(
        [...recent, ...older, ...pending,...semantic.map(hit=>hit.memory)].map((m) => [m.id, m]),
      ).values(),
    ],
    cue,
    now,
    limit, new Map(semantic.map(hit=>[hit.memory.id,hit.score])), relevantOnly, n,
  );
  return [...new Map([...temporal,...ranked].map(m=>[m.id,m])).values()].slice(0,limit);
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
