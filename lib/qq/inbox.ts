import { qqHelp } from "../../config/tool-guides/qq";
import { env, waitUntil } from "cloudflare:workers";
import { batch, one, stmt, transaction } from "../../db/connection";
import { hearQQVoice, isQQVoice, type QQAudio } from "../qq-voice";
import { identityFor, messageReceiptWrites } from "../conversation";
import { imageWrites, isQQImage, maxImages, qqImages } from "../chat-images";
import { ZodError } from "zod";
import { ContactPreferenceError, qqPreferences, setContactPreferences } from "../contact-preferences";
import { correctConversation, withdrawMessage } from "../memory-control";
import { pairFriend } from "./pairing";
import { deliverQQ } from "./delivery";

type QQMessageContent = { content?: unknown; attachments?: QQAudio[] };
type QQIncoming = QQMessageContent & {
  message_scene?: { ext?: string[] };
  message_type?: number;
  msg_elements?: (QQMessageContent & { msg_idx?: string })[];
  message_reference?: { message_id?: string };
};

function qqText(content: unknown, limit: number) {
  if (typeof content !== "string") return "";
  return content.replace(/<faceType=\d+,faceId="[^"]*",ext="([^"]*)">/g, (_, ext: string) => {
    try {
      const label = JSON.parse(Buffer.from(ext, "base64").toString("utf8")).text;
      if (typeof label === "string" && label.trim()) return "〔表情·" + label.trim().slice(0, 40) + "〕";
    } catch { /* Some QQ faces carry no readable name. */ }
    return "〔QQ 表情〕";
  }).replace(/\[<face,id=\d+\/?>\]/g, "〔QQ 表情〕").trim().slice(0, limit);
}

function qqImageCount(attachments?: QQAudio[]) {
  return Array.isArray(attachments) ? attachments.filter(isQQImage).length : 0;
}

function qqReferences(event: QQIncoming) {
  const ext = Array.isArray(event.message_scene?.ext) ? event.message_scene.ext : [];
  const field = (prefix: string) => ext.find(s => typeof s === "string" && s.startsWith(prefix))?.slice(prefix.length).trim();
  const ref = field("ref_msg_idx=") || event.message_reference?.message_id;
  const isQuote = event.message_type === 103 || !!ref;
  const element = isQuote ? event.msg_elements?.[0] : undefined;
  let quotedText = null;
  if (isQuote) {
    const images = qqImageCount(element?.attachments);
    const voice = Array.isArray(element?.attachments) && element.attachments.some(isQQVoice);
    quotedText = [qqText(element?.content, 800), images && "〔图片〕", voice && "〔语音〕"]
      .filter(Boolean).join(" ") || "原消息不可用";
  }
  return { index: field("msg_idx=") || null, quotedRef: element?.msg_idx || ref || null, quotedText };
}

export async function acceptQQ(x: any) {
  if(x.op===0 && x.t==="C2C_MESSAGE_RECALL") {
    const user=x.d?.author?.user_openid??x.d?.user_openid;
    const id=x.d?.message_id;
    if(typeof user==="string" && /^[\w-]{5,100}$/.test(user) && typeof id==="string" && id.length>0 && id.length<=150) {
      const peer="qq-"+user,now=Date.now();
      // A recall can beat the original event or its attachment download.
      await stmt(`INSERT INTO messages(id,peer,made,side,body,handled_at,reviewed,withdrawn,withheld)
        SELECT ?,?,?,'in','',?,1,1,1 WHERE EXISTS(SELECT 1 FROM channel_state WHERE id=?) ON CONFLICT DO NOTHING`,
        "qq:"+id,peer,now,now,"friend/"+peer).run();
      await withdrawMessage("qq-"+user,"qq:"+id);
    }
    return;
  }
  if (x.op === 0 && x.t === "C2C_MESSAGE_CREATE") {
    const { author, id, content, attachments } = x.d ?? {};
    const user = author?.user_openid;
    if (
      typeof user === "string" &&
      /^[\w-]{5,100}$/.test(user) &&
      typeof id === "string" && id.length>0 && id.length<=150
    ) {
      const peer = "qq-" + user;
      let body = qqText(content, 1600);
      const voice: QQAudio | undefined = Array.isArray(attachments) ? attachments.find(isQQVoice) : undefined;
      const images = qqImageCount(attachments);
      const { index, quotedRef, quotedText } = qqReferences(x.d);
      if (!voice && body.startsWith("配对 ")) {
        await pairFriend(peer, id, body.slice(3).trim());
      } else if (
        (body || voice || images || quotedText) &&
        (await one("SELECT id FROM channel_state WHERE id=?", "friend/" + peer))
      ) {
        if (await one("SELECT id FROM messages WHERE id=?", "qq:" + id)) return;
        const receivedAt = Date.now();
        const receipts=await messageReceiptWrites("qq:"+id,body);
        const sent=typeof x.d.timestamp==="string" ? Date.parse(x.d.timestamp) : NaN;
        if (typeof author.username==="string" && author.username.trim())
          receipts.push(stmt("INSERT INTO channel_state VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value","name/"+peer,author.username.trim().slice(0,40)));
        if (voice) {
          const heard = await hearQQVoice(voice);
          body = heard ? [body, heard].filter(Boolean).join("\n").slice(0, 6000) : [body, "〔这条语音没有听清〕"].filter(Boolean).join("\n");
        }
        const insert = stmt(
          "INSERT INTO messages(id,peer,made,side,body,voice,image_count,qq_index,quoted_ref,quoted_text,platform_at) VALUES(?,?,?,'in',?,?,?,?,?,?,?) ON CONFLICT DO NOTHING",
          "qq:" + id, peer, receivedAt, body, voice ? 1 : 0, images, index, quotedRef, quotedText, Number.isFinite(sent) ? new Date(sent) : null,
        );
        const current=await qqImages(attachments);
        const quoted=quotedText?await qqImages(x.d.msg_elements?.[0]?.attachments,maxImages-current.length):[];
        const added = await transaction(async () => {
          const added = await insert.run();
          if (added.changes && quotedRef) {
            const blocked=await stmt(`UPDATE messages SET quoted_text=NULL,withheld=1,reviewed=1,handled_at=?
              WHERE id=? AND EXISTS(SELECT 1 FROM messages q WHERE q.peer=? AND q.withheld=1 AND
                (q.qq_index=? OR q.id IN (?, 'qq:'||?)))`,receivedAt,"qq:"+id,peer,quotedRef,quotedRef,quotedRef).run();
            if (blocked.changes) return {changes:0};
          }
          if (!added.changes) return added;
          await batch([...imageWrites("qq:"+id,current),...imageWrites("qq:"+id,quoted,true),...receipts]);
          const preference=!voice && qqPreferences(body);
          if (preference) {
            try {
              await setContactPreferences(await identityFor(peer),preference);
            } catch (error) {
              if (!(error instanceof ZodError || error instanceof ContactPreferenceError)) throw error;
              const message=error instanceof ZodError ? "时间或日期无效，请检查后再试。" : error.message;
              await stmt("UPDATE messages SET handled_at=?,reviewed=1 WHERE id=?",receivedAt,"qq:"+id).run();
              await stmt("INSERT INTO messages(id,peer,made,side,body,reply_to,batch_id) VALUES(?,?,?,'out',?,?,?)",
                "preference-"+id,peer,receivedAt,message,"qq:"+id,"preference-"+id).run();
            }
          }
          return added;
        });
        if(added.changes && !voice && /^(?:QQ\s*)?(?:帮助|互动说明|使用说明)$/i.test(body.trim())) {
          await batch([
            stmt("UPDATE messages SET handled_at=?,reviewed=1 WHERE id=? AND withheld=0",receivedAt,"qq:"+id),
            stmt(`INSERT INTO messages(id,peer,made,side,body,reply_to,batch_id)
              SELECT ?,?,?,'out',?,?,? WHERE EXISTS(SELECT 1 FROM messages WHERE id=? AND withheld=0) ON CONFLICT DO NOTHING`,
              "help-"+id,peer,receivedAt,qqHelp,"qq:"+id,"help-"+id,"qq:"+id),
          ]);
          if(env.WHALE_SELF_HOSTED!=="1") waitUntil(deliverQQ());
          return;
        }
        const correction=!voice && body.match(/^(记错人了|以后别再提|现在变了)[：:\s]*(.*)$/);
        if(added.changes && quotedRef && correction && (correction[1]!=="现在变了" || correction[2].trim())) {
          const original=await one<{id:string}>("SELECT id FROM messages WHERE peer=? AND (qq_index=? OR id='qq:'||?) AND id<>? LIMIT 1",peer,quotedRef,quotedRef,"qq:"+id);
          const result=original && await correctConversation(await identityFor(peer),peer,original.id,correction[1]==="现在变了"?"changed":correction[1]==="记错人了"?"wrong":"avoid",correction[2].trim().slice(0,240),receivedAt,"qq:"+id);
          if(result) {
            await stmt("UPDATE messages SET handled_at=?,reviewed=1,withheld=? WHERE id=?",receivedAt,correction[1]==="现在变了" && result!== "ambiguous"?0:1,"qq:"+id).run();
            await stmt("INSERT INTO messages(id,peer,made,side,body,reply_to,batch_id) VALUES(?,?,?,'out',?,?,?) ON CONFLICT DO NOTHING","correct-"+id,peer,receivedAt,
              result==="ambiguous"?"这条消息里记下了几件事。再引用一次，用「记错人了 记忆原话」指出要改的那一件吧。":"好的，我改好了。","qq:"+id,"correct-"+id).run();
            if(env.WHALE_SELF_HOSTED!=="1") waitUntil(deliverQQ());
            return;
          }
        }
        if (added.changes && env.WHALE_SELF_HOSTED !== "1")
          waitUntil(import("../life/tick").then(({tick})=>tick()).then(()=>deliverQQ()));
      }
    }
  }
}
