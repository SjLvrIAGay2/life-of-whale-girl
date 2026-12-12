import { routes } from "../../config/routes.ts";
import { randomBytes, sign } from "node:crypto";
import { all, one } from "../../db/connection";
import { house } from "../../db/resident";
import { publicHome } from "../../lib/public-page";
import { activityArchive } from "../../lib/activities";
import { visibleWorkSteps } from "../../lib/works";
import { healthRecord, reportFailure } from "./health.mjs";

const publicHistory = `${visibleWorkSteps} s JOIN works w ON w.id=s.work WHERE w.scope='public'`;

// A cursor catches inserts only. Compare the items behind the old cursors before appending to a public copy.
function archiveVisibility(cursors) {
  return one(`WITH items(kind,position,id,boundary) AS (
    SELECT 'art',ordinal,id,?::bigint FROM visible_drawings WHERE scope='public'
    UNION ALL SELECT 'step',s.position,s.id,?::bigint FROM ${publicHistory}
  ), keys AS (
    SELECT hashtextextended(json_build_array(kind,position,id)::text,0) AS key,position<=boundary AS prior FROM items
  )
  SELECT (bit_xor(key) FILTER (WHERE prior))::text AS previous,bit_xor(key)::text AS total FROM keys`,
    cursors?.art??0,cursors?.history??0);
}

async function publicSnapshot(cursors) {
  const base=cursors??{posts:0,art:0,history:0};
  const {state}=await house();
  const pageSize=96;
  const [home,posts,art,history,series,archive]=await Promise.all([publicHome(),
    all("SELECT ordinal AS position,day,body,made,sources,evidence FROM daily_posts WHERE ordinal>? ORDER BY ordinal LIMIT ?",base.posts,pageSize+1),
    all("SELECT ordinal AS position,id,made,title FROM visible_drawings WHERE scope='public' AND ordinal>? ORDER BY ordinal LIMIT ?",base.art,pageSize+1),
    all(`SELECT s.* FROM ${publicHistory} AND s.position>? ORDER BY s.position LIMIT ?`,base.history,pageSize+1),
    all("SELECT id,title FROM works WHERE scope='public' AND state<>'hidden' ORDER BY updated DESC"),
    activityArchive(state,base.activities??0,48),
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
  let mirrorBase=null,mirroredVisibility=null,lastBeat=0,
    mirroring,
    dirty = false;
  return async function mirror(forceHeartbeat = false) {
    if (forceHeartbeat) lastBeat = 0;
    dirty = true;
    if (mirroring) return mirroring;
    mirroring = (async () => {
      while (dirty) {
        dirty = false;
        const {revision,state}=await house();
        const epoch=state.shareEpoch??"initial";
        if(mirrorBase && mirrorBase.epoch!==epoch) mirrorBase=null;
        if(mirrorBase?.revision===revision && Date.now()-lastBeat<60000) continue;
        const visibility=await archiveVisibility(mirrorBase?.cursors);
        if(mirrorBase && visibility.previous!==mirroredVisibility) mirrorBase=null;
        if(mirrorBase?.revision===revision && visibility.total===mirroredVisibility) {
          const result=await sendMirror(JSON.stringify({heartbeat:mirrorBase}));
          if(result.reset) {mirrorBase=null;dirty=true;continue;}
          if(result.ok!==true) throw Error("Mirror heartbeat failed");
          lastBeat=Date.now();await healthRecord("mirror",{status:"ok",revision});continue;
        }
        let base=mirrorBase,transfer=null;
        do {
          const {home,more} = await publicSnapshot(base?.cursors);
          // A multi-page transfer represents one revision. Restart if the actor changed it while we were uploading.
          if(home.revision!==revision || (await house()).revision!==revision) {mirrorBase=null;dirty=true;break;}
          if(more && !transfer) transfer=randomBytes(16).toString("hex");
          const body=JSON.stringify({home,base,...(transfer?{transfer,more}:{})});
          let response=await sendMirror(body);
          if(response.missing?.length) {
            for (const id of response.missing) {
              const row = await one("SELECT svg,png FROM visible_drawings WHERE scope='public' AND id=?",id);
              if (!row) throw Error("Unknown public drawing");
              const drawing = row.png ? {id,png:Buffer.from(row.png).toString("base64")} : {id,svg:row.svg};
              await sendMirror(JSON.stringify({ drawing }));
            }
            response = await sendMirror(body);
          }
          if(response.reset) {
            if(!mirrorBase) throw Error("Archive transfer lost its staging copy");
            mirrorBase=null;dirty=true;break;
          }
          if(response.ok!==true || (more && response.staged!==true)) throw Error("Public archive page was not accepted");
          base={revision:home.revision,cursors:home.cursors,epoch};
          if(more) continue;
          mirrorBase=base;mirroredVisibility=visibility.total;lastBeat=Date.now();
          await healthRecord("mirror",{status:"ok",revision:home.revision});
          break;
        } while(!isClosed());
      }
    })()
      .catch((error) => healthRecord("mirror",{status:"error",detail:reportFailure("public_sync", error)}))
      .finally(() => {
        mirroring = undefined;
      });
    return mirroring;
  };
}
