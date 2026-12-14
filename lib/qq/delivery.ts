import { qqErrors } from "../../config/texts/errors.ts";
import { links } from "../../config/links.ts";
import { env } from "cloudflare:workers";
import { all, batch, one, stmt, transaction } from "../../db/connection";
import type { ChatLine } from "../../db/messages";
import { assetBytes, communitySticker } from "../community-art";
import { synthesize } from "../speech";
import { failureReason } from "../diagnostics";
import { identityFor } from "../conversation";
import { channelPreference, contactAllowed, contactPreferences, voicePreference } from "../contact-preferences";
import { qqToken } from "./credentials";

const qqQueue = ` FROM messages m LEFT JOIN deliveries d ON d.id=m.id
  WHERE m.peer LIKE 'qq-%' AND m.side='out'
  AND (d.id IS NULL OR (d.state='retry' AND d.attempt<3))
  AND NOT EXISTS(SELECT 1 FROM messages p LEFT JOIN deliveries pd ON pd.id=p.id
    WHERE p.peer=m.peer AND p.side='out' AND (p.made<m.made OR (p.made=m.made AND p.ordinal<m.ordinal))
    AND (pd.id IS NULL OR pd.state IN ('preparing','sending') OR (pd.state='retry' AND pd.attempt<3)))`;
export function nextQQDelivery() {
  return one<{ due: number | null }>("SELECT MIN(COALESCE(d.next_try,0)) AS due" + qqQueue);
}
function deliveryEvent(id:string,status:string,at:number) {
  return stmt(`INSERT INTO life_events(id,kind,ref,scope,at,detail)
    SELECT 'delivery/'||m.id||'/'||d.state,'delivery',m.id,'chat:'||m.peer,?,d.state
    FROM messages m JOIN deliveries d ON m.id=d.id WHERE m.id=? AND d.state=? ON CONFLICT DO NOTHING`,at,id,status);
}

// Both the HTTP response and a later authenticated bridge receipt settle the original operation.
export async function confirmQQDelivery(id:string,peer:string,platformId:string,at=Date.now()) {
  if (![id,peer,platformId].every(s=>typeof s==="string" && s.length>0 && s.length<=180)) return false;
  return transaction(async () => {
    const target = await one<{ state:string; qq_index:string|null }>(`SELECT d.state,m.qq_index
      FROM messages m JOIN deliveries d ON m.id=d.id
      WHERE m.id=? AND m.peer=? AND m.side='out' AND d.state IN ('sending','unknown','sent')
      FOR UPDATE OF m,d`,id,peer);
    if (!target || (target.qq_index !== null && target.qq_index !== platformId)) return false;
    if (target.state === "sent" && target.qq_index === platformId) return true;
    const scope="chat:"+await identityFor(peer);
    await batch([
      stmt("UPDATE deliveries SET state='sent',next_try=0,token=NULL WHERE id=?",id),
      stmt("UPDATE messages SET qq_index=? WHERE id=? AND qq_index IS NULL",platformId,id),
      deliveryEvent(id,"sent",at),
      stmt(`INSERT INTO memories(id,made,scope,kind,body,source,evidence)
        SELECT 'chat-out-'||id,?,?, 'conversation',coalesce(nullif(body,''),'发了一张图片。'),id,jsonb_build_array('delivery/'||id||'/sent')
        FROM messages WHERE id=? AND withheld=0 ON CONFLICT DO NOTHING`,at,scope,id),
      stmt("UPDATE memories SET resolved=1 WHERE kind='promise' AND closed_by=? AND scope IN (?,?)",
        "chat-out-"+id,scope,"chat:"+peer),
    ]);
    return true;
  });
}
export async function recoverQQDeliveries() {
  // Uploading with srv_send_msg=false has no recipient-visible effect. Once the message
  // POST was authorized, a lost response is ambiguous and must never initiate another POST.
  await batch([
    stmt("UPDATE deliveries SET state='retry',attempt=greatest(0,attempt-1),next_try=0,token=NULL WHERE state='preparing'"),
    stmt(`INSERT INTO life_events(id,kind,ref,scope,at,detail)
      SELECT 'delivery/'||m.id||'/unknown','delivery',m.id,'chat:'||m.peer,?,'unknown'
      FROM deliveries d JOIN messages m ON m.id=d.id WHERE d.state='sending' ON CONFLICT DO NOTHING`,Date.now()),
    stmt("UPDATE deliveries SET state='unknown',token=NULL WHERE state='sending'"),
  ]);
}
export async function deliverQQ(now=Date.now()) {
  const rows = await all<ChatLine>(
    "SELECT m.*" + qqQueue + " AND COALESCE(d.next_try,0)<=? ORDER BY m.made,m.ordinal LIMIT 3", now,
  );
  let events=0;
  for (const m of rows) {
    const token=crypto.randomUUID();
    const claimed = await one<{ attempt: number }>(
      `INSERT INTO deliveries(id,state,attempt,token) VALUES(?,'preparing',1,?)
       ON CONFLICT(id) DO UPDATE SET state='preparing',attempt=deliveries.attempt+1,token=excluded.token
       WHERE deliveries.state='retry' AND deliveries.attempt<3 AND COALESCE(deliveries.next_try,0)<=?
       RETURNING attempt`,
      m.id,token,now,
    );
    if (!claimed) continue;
    let status = "retry";
    let sentIndex: string | undefined;
    const started=Date.now();
    let sending=0, httpStatus:number|undefined, code:number|undefined;
    let withReference = !!m.reply_to;
    try {
      if(m.withheld) {status="suppressed";continue;}
      if (m.seq > 1 && await one(
        "SELECT 1 FROM messages p JOIN deliveries d ON d.id=p.id WHERE p.batch_id=? AND p.seq<? AND d.state<>'sent' LIMIT 1",
        m.batch_id, m.seq,
      )) { status = "skipped"; continue; }
      if (!m.reply_to && !await permitsQQOpener(m,now)) {status="suppressed";continue;}
      const access = await qqToken();
      const base =
        links.defaults.qqUsers +
        encodeURIComponent(m.peer.slice(3));
      const headers = {
        "Content-Type": "application/json",
        Authorization: "QQBot " + access,
      };
      const payload: Record<string, unknown> = {
        content: m.body,
        msg_type: 0,
        ...(m.reply_to ? { msg_id: m.reply_to.slice(3), msg_seq: m.seq } : {}),
      };
      if (m.voice && env.WHALE_QQ_VOICE && voicePreference(await contactPreferences(await identityFor(m.peer),now),now)!=="text") {
        try {
          const silk = await env.WHALE_QQ_VOICE.toSilk(await synthesize(m.body));
          const upload = await fetch(base + "/files", {
            method: "POST", headers,
            body: JSON.stringify({ file_type: 3, srv_send_msg: false, file_data: Buffer.from(silk).toString("base64") }),
            signal: AbortSignal.timeout(20000),
          });
          if (!upload.ok) throw Error("QQ 语音上传失败 (" + upload.status + ")");
          const file = await upload.json<{ file_info?: string }>();
          if (!file.file_info) throw Error(qqErrors.voiceToken);
          delete payload.content;
          payload.msg_type = 7;
          payload.media = { file_info: file.file_info };
        } catch (error) {
          console.error(JSON.stringify({ operation: "qq_voice_fallback", detail: failureReason(error) }));
        }
      } else if (m.art) {
        const sticker = communitySticker(m.art);
        const image = sticker ? { png: assetBytes(sticker.data), svg: "" } : await one<{ svg: string; png: Uint8Array | number[] | null }>(
          "SELECT svg,png FROM visible_drawings WHERE id=? AND scope IN ('public',?,?)",
          m.art,"chat:"+m.peer,"chat:"+await identityFor(m.peer),
        );
        if (!image) {status="suppressed";continue;}
        const data = image.png
          ? Buffer.from(image.png)
          : await (await import("../png")).renderPNG(image.svg);
        const upload = await fetch(base + "/files", {
          method: "POST",
          headers,
          body: JSON.stringify({
            file_type: 1,
            srv_send_msg: false,
            file_data: data.toString("base64"),
          }),
          signal: AbortSignal.timeout(10000),
        });
        if (!upload.ok) throw Error(qqErrors.uploadImage);
        const file = await upload.json<{ file_info: string }>();
        if (!file.file_info) throw Error(qqErrors.imageToken);
        payload.msg_type = 7;
        payload.media = { file_info: file.file_info };
      }
      // Preparing audio or uploading an image can outlive a source withdrawal.
      const sendable=async()=>{
        const at=now+Math.max(0,Date.now()-started);
        if (!await one("SELECT 1 FROM messages WHERE id=? AND peer=? AND withheld=0 AND withdrawn=0",m.id,m.peer)) return false;
        if (m.art && !communitySticker(m.art) && !await one(
          "SELECT 1 FROM visible_drawings WHERE id=? AND scope IN ('public',?,?)",
          m.art,"chat:"+m.peer,"chat:"+await identityFor(m.peer),
        )) return false;
        if (m.reply_to) {
          // Switching transport keeps the original recipient and the intent of this reply.
          return !!await one(`SELECT 1 FROM messages WHERE id=? AND peer=? AND side='in' AND withdrawn=0 AND withheld=0
            AND EXISTS(SELECT 1 FROM channel_state WHERE id='friend/'||messages.peer)`,m.reply_to,m.peer);
        }
        return permitsQQOpener(m,at);
      };
      const send = async () => {
        const authorized=await transaction(async()=>{
          if (!await sendable()) return false;
          if(m.voice && payload.media && voicePreference(await contactPreferences(await identityFor(m.peer)),now+Math.max(0,Date.now()-started))==="text") {
            delete payload.media;payload.msg_type=0;payload.content=m.body;
          }
          const fence=await stmt(`UPDATE deliveries d SET state='sending' FROM messages m WHERE d.id=? AND d.token=?
            AND d.state IN ('preparing','sending') AND m.id=d.id AND m.withheld=0 AND m.withdrawn=0 AND NOT EXISTS(
              SELECT 1 FROM outgoing_sources o JOIN sources s ON s.id=o.source_id WHERE o.message_id=m.id AND
                (s.status<>'active' OR s.version<>o.source_version))`,m.id,token).run();
          return fence.changes>0;
        });
        if(!authorized) return "suppressed";
        status = "unknown";
        httpStatus=undefined; code=undefined;
        const r = await fetch(base + "/messages", {method:"POST",headers,body:JSON.stringify(payload),signal:AbortSignal.timeout(10000)});
        httpStatus=r.status;
        const receipt = await r.json<{code?:number|string; err_code?:number|string; id?:string; ext_info?:{ref_idx?:string}}>().catch(()=>null);
        const rawCode=receipt?.err_code ?? receipt?.code;
        code=rawCode===undefined ? undefined : Number(rawCode);
        if (r.ok && (code === undefined || code === 0)) {
          sentIndex=receipt?.ext_info?.ref_idx || receipt?.id;
          return typeof sentIndex==="string" && sentIndex.length && sentIndex.length<=180 ? "sent" : "unknown";
        }
        return r.status===429 ? "retry" : r.status>=500 ? "unknown" : "rejected";
      };
      sending=Date.now();
      // Retry only an explicitly refused reference or media format. An ambiguous POST is never repeated.
      for (;;) {
        status="retry";
        status = await send();
        if (status !== "rejected") break;
        if (withReference && [304026,304027,304103,40034005,40034024,40034026,40034128].includes(code ?? 0)) {
          withReference=false; delete payload.msg_id; delete payload.msg_seq;
        } else if (m.voice && payload.media && [400,413,415,422].includes(httpStatus ?? 0)) {
          console.error(JSON.stringify({operation:"qq_voice_fallback",status:httpStatus}));
          delete payload.media; payload.msg_type=0; payload.content=m.body;
        } else break;
      }
    } catch (error) {
      console.error(JSON.stringify({operation:"qq_delivery",status,detail:failureReason(error)}));
    } finally {
      if (status==="sent" && sentIndex) {
        if (await confirmQQDelivery(m.id,m.peer,sentIndex)) events++;
        else status="unknown";
      }
      if (status!=="sent") {
        const finalState=status==="retry" && claimed.attempt>=3 ? "failed" : status;
        const next=finalState==="retry"?Date.now()+5000*claimed.attempt:0;
        const writes=[stmt("UPDATE deliveries SET state=?,next_try=?,token=NULL WHERE id=? AND token=?",finalState,next,m.id,token)];
        if (finalState!=="retry") writes.push(deliveryEvent(m.id,finalState,Date.now()));
        const saved=await batch(writes);
        if (finalState!=="retry" && saved[0].changes) events++;
      }
      await stmt("INSERT INTO channel_state VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value","delivery-time/"+m.id,
        JSON.stringify({preparation:Math.max(0,(sending||Date.now())-started),transport:sending?Math.max(0,Date.now()-sending):null,
          attempt:claimed.attempt,httpStatus,code,mode:withReference?"reply":"proactive"})).run();
    }
  }
  return events;
}
async function permitsQQOpener(line:ChatLine,now:number) {
  const identity=await identityFor(line.peer);
  const [friend,quiet,prefs,reminderRecord]=await Promise.all([
    one("SELECT 1 FROM channel_state WHERE id=?","friend/"+line.peer),
    one("SELECT 1 FROM channel_state WHERE id=?","chat-quiet/"+identity),contactPreferences(identity,now),
    one(`SELECT 1 FROM recallable_memories WHERE kind='promise' AND closed_by=? AND scope IN (?,?)
        AND (expires IS NULL OR expires>?)
      UNION ALL SELECT 1 FROM reply_turns WHERE id=? AND details::jsonb->>'intent'='reminder' LIMIT 1`,
      "chat-out-"+line.id,"chat:"+identity,"chat:"+line.peer,now,line.batch_id),
  ]);
  const reminder=!!reminderRecord;
  return !!friend && !quiet && channelPreference(prefs,reminder)!=="web" && contactAllowed(prefs,now,reminder);
}
