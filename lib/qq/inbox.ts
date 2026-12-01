import { qqHelp } from "../../config/tool-guides/qq";
import { env, waitUntil } from "cloudflare:workers";
import { db, one, stmt } from "../../db/connection";
import { hearQQVoice, isQQVoice, type QQAudio } from "../qq-voice";
import { identityFor, messageReceiptWrites } from "../conversation";
import { imageWrites, isQQImage, maxImages, qqImages } from "../chat-images";
import { qqPreferences, setContactPreferences } from "../contact-preferences";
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
      await stmt(`INSERT OR IGNORE INTO messages(id,peer,made,side,body,handled_at,reviewed,withdrawn,withheld)
        SELECT ?,?,?,'in','',?,1,1,1 WHERE EXISTS(SELECT 1 FROM channel_state WHERE id=?)`,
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
        if (Number.isFinite(sent))
          receipts.push(stmt("UPDATE life_events SET detail=? WHERE id=? AND detail='' AND at=?",String(sent),"mail/qq:"+id,receivedAt));
        if (typeof author.username==="string" && author.username.trim())
          receipts.push(stmt("INSERT OR REPLACE INTO channel_state VALUES(?,?)","name/"+peer,author.username.trim().slice(0,40)));
        if (voice) {
          const heard = await hearQQVoice(voice);
          body = heard ? [body, heard].filter(Boolean).join("\n").slice(0, 6000) : [body, "〔这条语音没有听清〕"].filter(Boolean).join("\n");
        }
        const insert = stmt(
          "INSERT OR IGNORE INTO messages(id,peer,made,side,body,voice,image_count,qq_index,quoted_ref,quoted_text) VALUES(?,?,?,'in',?,?,?,?,?,?)",
          "qq:" + id, peer, receivedAt, body, voice ? 1 : 0, images, index, quotedRef, quotedText,
        );
        const current=await qqImages(attachments);
        const quoted=quotedText?await qqImages(x.d.msg_elements?.[0]?.attachments,maxImages-current.length):[];
        const [added]=await db().batch([insert,...imageWrites("qq:"+id,current,false,true),...imageWrites("qq:"+id,quoted,true,true),...receipts]);
        if(added.meta.changes && !voice && /^(?:QQ\s*)?(?:帮助|互动说明|使用说明)$/i.test(body.trim())) {
          await db().batch([
            stmt("UPDATE messages SET handled_at=?,reviewed=1 WHERE id=? AND withheld=0",receivedAt,"qq:"+id),
            stmt(`INSERT OR IGNORE INTO messages(id,peer,made,side,body,reply_to,batch_id)
              SELECT ?,?,?,'out',?,?,? WHERE EXISTS(SELECT 1 FROM messages WHERE id=? AND withheld=0)`,
              "help-"+id,peer,receivedAt,qqHelp,"qq:"+id,"help-"+id,"qq:"+id),
          ]);
          if(env.WHALE_SELF_HOSTED!=="1") waitUntil(deliverQQ());
          return;
        }
        const correction=!voice && body.match(/^(记错人了|以后别再提|现在变了)[：:\s]*(.*)$/);
        if(added.meta.changes && quotedRef && correction && (correction[1]!=="现在变了" || correction[2].trim())) {
          const original=await one<{id:string}>("SELECT id FROM messages WHERE peer=? AND (qq_index=? OR id='qq:'||?) AND id<>? LIMIT 1",peer,quotedRef,quotedRef,"qq:"+id);
          const result=original && await correctConversation(await identityFor(peer),peer,original.id,correction[1]==="现在变了"?"changed":correction[1]==="记错人了"?"wrong":"avoid",correction[2].trim().slice(0,240),receivedAt);
          if(result) {
            await stmt("UPDATE messages SET handled_at=?,reviewed=1,withheld=1 WHERE id=?",receivedAt,"qq:"+id).run();
            await stmt("INSERT OR IGNORE INTO messages(id,peer,made,side,body,reply_to,batch_id) VALUES(?,?,?,'out',?,?,?)","correct-"+id,peer,receivedAt,
              result==="ambiguous"?"这条消息里记下了几件事。再引用一次，用「记错人了 记忆原话」指出要改的那一件吧。":"好的，我改好了。","qq:"+id,"correct-"+id).run();
            if(env.WHALE_SELF_HOSTED!=="1") waitUntil(deliverQQ());
            return;
          }
        }
        const preference=!voice && qqPreferences(body);
        if(added.meta.changes && preference)
          await setContactPreferences(await identityFor(peer),preference).catch(()=>{});
        if (added.meta.changes && env.WHALE_SELF_HOSTED !== "1")
          waitUntil(import("../life/tick").then(({tick})=>tick()).then(()=>deliverQQ()));
      }
    }
  }
}
