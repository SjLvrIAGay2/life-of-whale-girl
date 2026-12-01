import type { Statement } from "../db/connection";
import { texts } from "../config/texts.ts";
import { all, stmt } from "../db/connection";
import type { State } from "../content/initial";
import type { Reading } from "../content/activity";
import { eventRelativeTime } from "./promise-timing";

// Called under the resident lease. The version, evidence corrections and archive epoch commit together.
export async function upgradeExperience(state: State) {
  const writes: Statement[] = [];
  const pairs = await all<{plan:string; promise:string; body:string; category:string; resolved:number; due:number|null; quote:string|null; made:number}>(`
    SELECT p.id AS plan,m.id AS promise,p.body,p.category,m.resolved,m.due,m.quote,p.made
    FROM memories p JOIN memories m ON m.made=p.made AND m.body=p.body
    WHERE p.kind='day_plan' AND p.scope IN ('public','self') AND p.hidden=0 AND m.kind='promise'
      AND m.scope='self' AND m.hidden=0 AND (m.details::jsonb#>>'{planId}') IS NULL
      AND (SELECT count(*) FROM memories x WHERE x.made=p.made AND x.body=p.body AND x.kind='day_plan' AND x.scope IN ('public','self'))=1
      AND (SELECT count(*) FROM memories x WHERE x.made=p.made AND x.body=p.body AND x.kind='promise' AND x.scope='self')=1`);
  for (const pair of pairs) {
    const flexible = eventRelativeTime(pair.quote || pair.body);
    const due = flexible && (pair.quote || (pair.due!==null && pair.due<pair.made)) ? null : pair.due;
    writes.push(stmt("UPDATE memories SET details=jsonb_set(coalesce(details,'{}'),'{planId}',to_jsonb(?::text)) WHERE id=?",pair.plan,pair.promise));
    const confirmed = pair.resolved && !["done","interrupted"].includes(pair.category);
    writes.push(stmt(`UPDATE memories SET category=?,due=?,quote=?,details=CASE WHEN ? THEN
      coalesce(details,'{}') || jsonb_build_object('reason','当时自己标记为完成。','selfConfirmed',true) ELSE details END WHERE id=?`,
      confirmed?"done":pair.category,due,pair.quote??(flexible?pair.body:null),confirmed?1:0,pair.plan));
  }

  const reads = await all<{id:string; detail:string; failure:string|null}>(`SELECT a.id,a.detail,
    (SELECT min(m.body) FROM memories m WHERE m.made=a.made AND m.scope='self' AND m.kind='access' AND m.hidden=0
      AND strpos(m.body,(a.detail::jsonb#>>'{detail,source}')||' 的 '||(a.detail::jsonb#>>'{detail,action}')||' 返回 ')=1
      GROUP BY m.made HAVING count(DISTINCT m.body)=1) AS failure
    FROM activities a WHERE (a.detail::jsonb#>>'{detail,kind}')='reading' AND (a.detail::jsonb#>>'{detail,status}') IS NULL
      AND (a.detail::jsonb#>>'{detail,action}')<>'archive'`);
  for (const row of reads) {
    const read: Reading = JSON.parse(row.detail).detail;
    const last = state.lastResult as {id?:string;status?:string} | undefined;
    let status = row.failure?.match(/ 返回 ([a-z_0-9-]{1,45})。$/)?.[1];
    if (!status && last?.id===row.id && typeof last.status==="string" && /^[a-z_0-9-]{1,45}$/.test(last.status)) status=last.status;
    if (!status && read.source==="bili" && ["subtitles","frames","comments"].includes(read.action) && read.level==="metadata") status="unverified";
    if (!status || status==="ok") continue;
    writes.push(stmt("UPDATE activities SET detail=jsonb_set(detail,'{detail,status}',to_jsonb(?::text)),until=least(made,until) WHERE id=?",status,row.id));
    if (state.currentActivity===row.id) {
      state.currentActivity=undefined;
      const copy=texts.read(state.config);
      state.activity=state.mode==="asleep"?copy.asleepStatus:state.inBed?copy.inBed:copy.atHome;
    }
  }
  // In previous versions attention was assigned exclusively by the media adapter.
  state.attention="";
  state.experienceVersion=1;
  state.shareEpoch=crypto.randomUUID();
  return writes;
}
