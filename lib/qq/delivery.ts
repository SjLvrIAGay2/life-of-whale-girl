import { qqErrors } from "../../config/texts/errors.ts";
import { links } from "../../config/links.ts";
import { env } from "cloudflare:workers";
import { all, db, one, stmt } from "../../db/connection";
import { memory } from "../../db/memories";
import type { ChatLine } from "../../db/messages";
import { assetBytes, communitySticker } from "../community-art";
import { synthesize } from "../speech";
import { failureReason } from "../diagnostics";
import { qqPromiseChanges } from "../friend-memory";
import { identityFor } from "../conversation";
import { channelPreference, contactAllowed, contactPreferences, voicePreference } from "../contact-preferences";
import { qqToken } from "./credentials";

const qqQueue = ` FROM messages m LEFT JOIN deliveries d ON d.id=m.id
  WHERE m.peer LIKE 'qq-%' AND m.side='out'
  AND (d.id IS NULL OR (d.state='retry' AND d.attempt<3))
  AND NOT EXISTS(SELECT 1 FROM messages p LEFT JOIN deliveries pd ON pd.id=p.id
    WHERE p.peer=m.peer AND p.side='out' AND (p.made<m.made OR (p.made=m.made AND p.rowid<m.rowid))
    AND (pd.id IS NULL OR pd.state='sending' OR (pd.state='retry' AND pd.attempt<3)))`;
export function nextQQDelivery() {
  return one<{ due: number | null }>("SELECT MIN(COALESCE(d.next_try,0)) AS due" + qqQueue);
}
export async function recoverQQDeliveries() {
  // Older residents marked these exact inputs handled without asking the model. Reopen only those turns.
  if (!await one("SELECT 1 FROM channel_state WHERE id='migration/qq-reply-decisions'")) {
    await db().batch([
      stmt(`UPDATE messages AS m SET handled_at=NULL WHERE side='in' AND withdrawn=0 AND withheld=0
        AND EXISTS (SELECT 1 FROM channel_state f JOIN reply_turns t
          ON t.scope='chat:'||CASE WHEN f.value LIKE 'web-%' THEN f.value ELSE m.peer END
          WHERE f.id='friend/'||m.peer AND t.made=m.handled_at AND t.status='reply_expired')
        AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.reply_to=m.id)`),
      stmt(`UPDATE deliveries SET state='retry',attempt=0,next_try=0 WHERE state IN ('skipped','reply_expired')
        AND id IN (SELECT m.id FROM messages m JOIN messages original ON original.id=m.reply_to AND original.peer=m.peer
          WHERE m.withheld=0 AND original.withdrawn=0 AND EXISTS(SELECT 1 FROM messages p JOIN deliveries d ON d.id=p.id
            WHERE (p.id=m.id OR (p.batch_id=m.batch_id AND p.seq<m.seq)) AND d.state='reply_expired'))`),
      stmt("INSERT OR IGNORE INTO channel_state VALUES('migration/qq-reply-decisions','1')"),
    ]);
  }
  // A process exit cannot tell us whether QQ accepted an in-flight POST.
  await db().batch([stmt("UPDATE deliveries SET state='unknown' WHERE state='sending'"),
    ...["episode-receipt/","occasion-receipt/","followup-receipt/"].map(prefix=>stmt("DELETE FROM channel_state WHERE id IN (SELECT ?||id FROM deliveries WHERE state='unknown')",prefix)),
    stmt("DELETE FROM channel_state WHERE id IN (SELECT 'qq-promises/'||id FROM deliveries WHERE state='unknown')"),
    stmt("UPDATE memories SET closed_by=NULL WHERE kind='promise' AND resolved=0 AND closed_by IN (SELECT 'chat-out-'||id FROM deliveries WHERE state='unknown')"),
    stmt(`DELETE FROM memories WHERE kind='conversation' AND id IN
      (SELECT 'chat-out-'||m.id FROM messages m LEFT JOIN deliveries d ON d.id=m.id
       WHERE m.peer LIKE 'qq-%' AND m.side='out' AND COALESCE(d.state,'queued')<>'sent')`)]);
}
export async function deliverQQ(now=Date.now()) {
  const rows = await all<ChatLine & { attempts: number }>(
    "SELECT m.*,COALESCE(d.attempt,0) AS attempts" + qqQueue + " AND COALESCE(d.next_try,0)<=? ORDER BY m.made,m.rowid LIMIT 3", now,
  );
  for (const m of rows) {
    const claimed = await stmt(
      "INSERT INTO deliveries(id,state,attempt) VALUES(?,'sending',1) ON CONFLICT(id) DO UPDATE SET state='sending',attempt=attempt+1 WHERE state='retry' AND attempt<3",
      m.id,
    ).run();
    if (!claimed.meta.changes) continue;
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
      const token = await qqToken();
      const base =
        links.defaults.qqUsers +
        encodeURIComponent(m.peer.slice(3));
      const headers = {
        "Content-Type": "application/json",
        Authorization: "QQBot " + token,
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
          "SELECT svg,png FROM drawings WHERE id=?",
          m.art,
        );
        if (image) {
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
      }
      status = "unknown";
      // Preparing audio or uploading an image can outlive a source withdrawal.
      const sendable=async()=>{
        const at=now+Math.max(0,Date.now()-started);
        if (await one("SELECT 1 FROM messages WHERE id=? AND withheld=1",m.id)) return false;
        if (m.reply_to) {
          // Switching transport keeps the original recipient and the intent of this reply.
          return !!await one(`SELECT 1 FROM messages WHERE id=? AND peer=? AND side='in' AND withdrawn=0
            AND EXISTS(SELECT 1 FROM channel_state WHERE id='friend/'||messages.peer)`,m.reply_to,m.peer);
        }
        return permitsQQOpener(m,at);
      };
      const send = async () => {
        if (!await sendable()) return "suppressed";
        httpStatus=undefined; code=undefined;
        const r = await fetch(base + "/messages", {method:"POST",headers,body:JSON.stringify(payload),signal:AbortSignal.timeout(10000)});
        httpStatus=r.status;
        const receipt = await r.json<{code?:number|string; err_code?:number|string; id?:string; ext_info?:{ref_idx?:string}}>().catch(()=>null);
        const rawCode=receipt?.err_code ?? receipt?.code;
        code=rawCode===undefined ? undefined : Number(rawCode);
        if (r.ok && (code === undefined || code === 0)) {
          sentIndex=receipt?.ext_info?.ref_idx || receipt?.id;
          return "sent";
        }
        return r.status===429 ? "retry" : r.status>=500 ? "unknown" : "rejected";
      };
      if(m.voice && payload.media && voicePreference(await contactPreferences(await identityFor(m.peer)),now+Math.max(0,Date.now()-started))==="text") {
        delete payload.media;payload.msg_type=0;payload.content=m.body;
      }
      sending=Date.now();
      // Retry only an explicitly refused reference or media format. An ambiguous POST is never repeated.
      for (;;) {
        status="unknown";
        status = await send();
        if (status !== "rejected") break;
        if (withReference && [304026,304027,304103,40034005,40034024,40034026,40034128].includes(code ?? 0)) {
          withReference=false; delete payload.msg_id; delete payload.msg_seq;
        } else if (m.voice && payload.media && [400,413,415,422].includes(httpStatus ?? 0)) {
          console.error(JSON.stringify({operation:"qq_voice_fallback",status:httpStatus}));
          delete payload.media; payload.msg_type=0; payload.content=m.body;
        } else break;
      }
    } catch {
      /* Preserve the delivery stage for safe retry or inspection. */
    } finally {
      const saveDelivery = stmt(
        "UPDATE deliveries SET state=?,next_try=? WHERE id=?",
        status === "retry" && m.attempts >= 2 ? "failed" : status,
        status === "retry" ? Date.now() + 5000 * (m.attempts + 1) : 0, m.id,
      );
      const writes = [saveDelivery,stmt("INSERT OR REPLACE INTO channel_state VALUES(?,?)","delivery-time/"+m.id,
        JSON.stringify({preparation:sending?Math.max(0,sending-started):Math.max(0,Date.now()-started),transport:sending?Math.max(0,Date.now()-sending):null,attempt:m.attempts+1,httpStatus,code,mode:withReference?"reply":"proactive"}))];
      const confirmed = status === "sent";
      const occasion="occasion-receipt/"+m.id;
      const episode="episode-receipt/"+m.id, followup="followup-receipt/"+m.id;
      if(confirmed) writes.push(
        stmt(`UPDATE memories SET evidence=json_insert(evidence,'$[#]',?),details=json_set(details,'$.resident',(SELECT json_extract(value,'$.quote') FROM channel_state WHERE id=?))
          WHERE id=(SELECT json_extract(value,'$.id') FROM channel_state WHERE id=?) AND kind='episode' AND hidden=0`,"chat-out-"+m.id,episode,episode),
        stmt("UPDATE memories SET category='awaiting' WHERE id=(SELECT value FROM channel_state WHERE id=?) AND kind='followup' AND hidden=0",followup));
      if(confirmed) writes.push(stmt(`UPDATE memories SET due=(SELECT json_extract(value,'$.next') FROM channel_state WHERE id=?) WHERE id=(SELECT json_extract(value,'$.id') FROM channel_state WHERE id=?) AND kind='occasion' AND hidden=0`,occasion,occasion));
      if(status!=="retry" || m.attempts>=2) writes.push(stmt("DELETE FROM channel_state WHERE id IN (?,?,?)",occasion,episode,followup));
      if (typeof sentIndex === "string" && sentIndex) {
        writes.push(stmt("UPDATE messages SET qq_index=? WHERE id=?", sentIndex, m.id));
      }
      const scope = "chat:" + await identityFor(m.peer);
      if (status !== "retry" || m.attempts >= 2) writes.push(...await qqPromiseChanges(m.id, confirmed, scope));
      if (confirmed) {
        writes.push(memory({id:"chat-out-"+m.id,scope,kind:"conversation",body:m.body || "发了一张表情。"},m.made).write,
          stmt("UPDATE memories SET resolved=1 WHERE kind='promise' AND resolved=0 AND closed_by=?","chat-out-"+m.id));
      } else if(status!=="retry" || m.attempts>=2) writes.push(stmt("UPDATE memories SET closed_by=NULL WHERE kind='promise' AND resolved=0 AND closed_by=?","chat-out-"+m.id));
      await db().batch(writes);
    }
  }
}
async function permitsQQOpener(line:ChatLine,now:number) {
  const identity=await identityFor(line.peer);
  const [friend,quiet,prefs,turn]=await Promise.all([
    one("SELECT 1 FROM channel_state WHERE id=?","friend/"+line.peer),
    one("SELECT 1 FROM channel_state WHERE id=?","chat-quiet/"+identity),contactPreferences(identity,now),
    one<{intent:string}>("SELECT json_extract(details,'$.intent') AS intent FROM reply_turns WHERE id=?",line.batch_id),
  ]);
  const reminder=turn?.intent==="reminder";
  return !!friend && !quiet && channelPreference(prefs,reminder)!=="web" && contactAllowed(prefs,now,reminder);
}
