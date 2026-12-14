import { routes } from "../../config/routes.ts";
import { randomBytes, sign } from "node:crypto";
import { all, one } from "../../db/connection";
import { house, houseSnapshot } from "../../db/resident";
import { projectHome, publicSeries } from "../../lib/public-page";
import { activityArchive } from "../../lib/activities";
import { visibleWorkSteps } from "../../lib/works";
import { healthRecord, reportFailure } from "./health.mjs";

const publicHistory = `${visibleWorkSteps} s JOIN works w ON w.id=s.work WHERE w.scope='public'`;

// A cursor catches inserts only. Compare the items behind the old cursors before appending to a public copy.
function archiveVisibility(cursors, sharing) {
  return one(`WITH items(kind,position,id,boundary) AS (
    SELECT 'art',ordinal,id,?::bigint FROM visible_drawings WHERE scope='public'
    UNION ALL SELECT 'step',s.position,s.id,?::bigint FROM ${publicHistory}
    UNION ALL SELECT 'post',ordinal,day,?::bigint FROM daily_posts
  ), keys AS (
    SELECT hashtextextended(json_build_array(kind,position,id)::text,0) AS key,position<=boundary AS prior FROM items
  )
  SELECT (bit_xor(key) FILTER (WHERE prior))::text AS previous,bit_xor(key)::text AS total,
    (SELECT count(*) FROM activities WHERE visibility<>'hidden' AND ?<>'hidden') AS activities,
    (SELECT coalesce(max(ordinal),0) FROM activities WHERE visibility<>'hidden' AND ?<>'hidden') AS cursor
  FROM keys`, cursors?.art??0,cursors?.history??0,cursors?.posts??0,sharing,sharing);
}

async function publicSnapshot(snapshot,cursors) {
  const base=cursors??{posts:0,art:0,history:0};
  const pageSize=96;
  const [home,posts,art,history,series,archive]=await Promise.all([projectHome(snapshot),
    all("SELECT ordinal AS position,day,body,made,sources,evidence FROM daily_posts WHERE ordinal>? ORDER BY ordinal LIMIT ?",base.posts,pageSize+1),
    all("SELECT ordinal AS position,id,made,title FROM visible_drawings WHERE scope='public' AND ordinal>? ORDER BY ordinal LIMIT ?",base.art,pageSize+1),
    all(`SELECT s.* FROM ${publicHistory} AND s.position>? ORDER BY s.position LIMIT ?`,base.history,pageSize+1),
    publicSeries(),
    activityArchive(snapshot.state,base.activities??0,48),
  ]);
  const more=archive.more || [posts,art,history].some(items=>items.length>pageSize);
  for(const items of [posts,art,history]) if(items.length>pageSize) items.pop();
  return {more,home:{...home,activityArchive:archive.items,series,posts:posts.map(p=>({...p,sources:JSON.parse(p.sources),evidence:JSON.parse(p.evidence)})),art,history,
    cursors:{activities:archive.cursor,posts:posts.at(-1)?.position??base.posts,art:art.at(-1)?.position??base.art,history:history.at(-1)?.position??base.history}}};
}

export function createMirror(site, mirrorPrivate, isClosed) {
  async function sendMirror(body) {
    const ts = String(Date.now());
    const signature = sign(null, Buffer.from(ts + "\n" + body), mirrorPrivate).toString("hex");
    const r = await fetch(site + routes.mirror, {
      method: "POST",
      redirect: "error",
      headers: {
        "x-whale-timestamp": ts,
        "x-whale-signature": signature,
        "Content-Type": "application/json",
      },
      body,
      signal: AbortSignal.timeout(45000),
    });
    if (!r.ok) throw Error("Mirror HTTP " + r.status);
    return r.json();
  }
  let mirrorBase=null,mirroredVisibility=null,lastBeat=null,
    mirroring,
    dirty = false;
  async function mirror(forceHeartbeat = false) {
    if(isClosed()) return mirroring;
    if (forceHeartbeat) lastBeat = null;
    dirty = true;
    if (mirroring) return mirroring;
    mirroring = (async () => {
      while (dirty && !isClosed()) {
        dirty = false;
        // Read each page in one MVCC snapshot. Release the connection before
        // signing, waiting for the website or uploading image bytes.
        const plan=await houseSnapshot(async snapshot=>{
          const {revision,state}=snapshot;
          const sharing=state.sharing??"detail";
          const epoch=state.shareEpoch??"initial";
          if(mirrorBase && (mirrorBase.epoch!==epoch || mirroredVisibility.sharing!==sharing)) mirrorBase=null;
          if(mirrorBase?.revision===revision && lastBeat!==null && Date.now()-lastBeat<60000) return;
          const visibility=await archiveVisibility(mirrorBase?.cursors,sharing);
          if(mirrorBase && (visibility.previous!==mirroredVisibility.total ||
              visibility.activities<mirroredVisibility.activities)) mirrorBase=null;
          const unchanged=mirrorBase?.revision===revision && visibility.total===mirroredVisibility.total &&
            visibility.cursor===mirroredVisibility.cursor && visibility.activities===mirroredVisibility.activities;
          return {revision,epoch,visibility:{...visibility,sharing},
            page:unchanged?null:await publicSnapshot(snapshot,mirrorBase?.cursors)};
        });
        if (!plan) continue;
        const {revision,epoch,visibility}=plan;
        if (!plan.page) {
          const result=await sendMirror(JSON.stringify({heartbeat:mirrorBase}));
          if(result.reset) {mirrorBase=null;dirty=true;continue;}
          if(result.ok!==true) throw Error("Mirror heartbeat failed");
          lastBeat=Date.now();await healthRecord("mirror",{status:"ok",revision});continue;
        }
        let base=mirrorBase,transfer=null,page=plan.page;
        do {
          const {home,more} = page;
          // A multi-page transfer represents one revision. Restart if the actor changed it while we were uploading.
          if(home.revision!==revision || (await house()).revision!==revision) {mirrorBase=null;dirty=true;break;}
          if(more && !transfer) transfer=randomBytes(16).toString("hex");
          const body=JSON.stringify({home,base,expectedActivities:visibility.activities,...(transfer?{transfer,more}:{})});
          let response=await sendMirror(body);
          if(response.missing?.length) {
            for (const id of response.missing) {
              const row = await one("SELECT svg,png FROM visible_drawings WHERE scope='public' AND id=?",id);
              if (!row) throw Error("Unknown public drawing");
              const drawing = row.png ? {id,png:Buffer.from(row.png).toString("base64")} : {id,svg:row.svg};
              const uploaded=await sendMirror(JSON.stringify({ drawing }));
              if (!uploaded.ok) throw Error("Public drawing was not accepted");
            }
            if ((await house()).revision!==revision) {dirty=true;break;}
            response = await sendMirror(body);
          }
          if(response.reset) {
            if(!mirrorBase) throw Error("Archive transfer lost its staging copy");
            mirrorBase=null;dirty=true;break;
          }
          if(response.ok!==true || (more && response.staged!==true)) throw Error("Public archive page was not accepted");
          base={revision:home.revision,cursors:home.cursors,epoch};
          if(more) {
            page=await houseSnapshot(snapshot=>publicSnapshot(snapshot,base.cursors));
            continue;
          }
          mirrorBase=base;mirroredVisibility=visibility;lastBeat=Date.now();
          await healthRecord("mirror",{status:"ok",revision:home.revision});
          break;
        } while(!isClosed());
      }
    })()
      .catch(async (error) => {
        const detail=reportFailure("public_sync", error);
        await healthRecord("mirror",{status:"error",detail}).catch(e=>reportFailure("mirror_health",e));
      })
      .finally(() => {
        mirroring = undefined;
      });
    return mirroring;
  }
  return Object.assign(mirror,{drain:()=>mirroring});
}
