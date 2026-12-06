import { numbers } from "../config/numbers.ts";
import type { Overrides } from "../config/options.ts";
import { currentOverrides } from "../db/resident";
import { createHash } from "node:crypto";
import { all, one, stmt } from "../db/connection";
import type { ChatLine } from "../db/messages";
import { channelPreference, contactAllowed, contactPreferences } from "./contact-preferences";

// Linked QQ accounts keep their original private memory scope after the site inbox closes.
// Only the QQ peer is a delivery address. Historical peers are for scoped recall.
export async function identityFor(peer: string) {
  if (!peer.startsWith("qq-")) return peer;
  const row=await one<{scope:string}>("SELECT canonical_scope(?) AS scope","chat:"+peer);
  return row!.scope.slice(5);
}
export async function relatedPeers(identity: string) {
  if (!identity.startsWith("web-")) return [identity];
  const peers = await all<{ id: string }>(
    "SELECT id FROM channel_state WHERE id LIKE 'friend/qq-%' AND value=? ORDER BY id",
    identity,
  );
  return peers.length===1 ? [identity,peers[0].id.slice(7)] : [identity];
}

export const chatPause = numbers.defaults.chatPauseMs;
export const maxBurst = numbers.defaults.chatBurstMs;
const unread = "peer LIKE 'qq-%' AND EXISTS (SELECT 1 FROM channel_state WHERE id='friend/'||messages.peer) AND side='in' AND handled_at IS NULL AND withheld=0";
export function interactionText(body:string) {
  const text=body.trim();
  return text.startsWith("*") ? text.slice(1).trim() : "";
}
export async function messageReceiptWrites(id:string,body:string) {
  const state=await one<{mode:string;started:number|null}>(`SELECT (state::jsonb#>>'{mode}') AS mode,
    (state::jsonb#>>'{sleepSession,started}')::bigint AS started FROM resident WHERE id='whale'`);
  const received={receivedMode:state?.mode??"unknown",sleepStarted:state?.mode==="asleep"?state.started:null};
  const keys=["message-receipt/"+id,...(interactionText(body)?["interaction/"+id]:[])];
  return keys.map(key=>stmt(`INSERT INTO channel_state(id,value)
    SELECT ?,? WHERE EXISTS(SELECT 1 FROM messages WHERE id=? AND side='in' AND withheld=0) ON CONFLICT DO NOTHING`,
    key,JSON.stringify(received),id));
}
export function inboxWhere(sleepOnly=false) {
  // The text fallback also accepts unread messages saved before interaction metadata existed.
  return unread+(sleepOnly ? ` AND (EXISTS(SELECT 1 FROM channel_state WHERE id='interaction/'||messages.id)
    OR (voice=0 AND substr(trim(body),1,1)='*' AND length(btrim(substr(trim(body),2),chr(9)||chr(10)||chr(13)||' '))>0))` : "");
}
export async function interactionContext(inbox:ChatLine[]) {
  const rows=await all<{id:string;value:string}>("SELECT id,value FROM channel_state WHERE id IN (SELECT 'interaction/'||value FROM jsonb_array_elements_text(?::jsonb))",
    JSON.stringify(inbox.map(m=>m.id)));
  const saved=new Map(rows.map(r=>[r.id,JSON.parse(r.value) as {receivedMode:string;sleepStarted:number|null}]));
  return inbox.flatMap((line,index)=>{
    const mark=saved.get("interaction/"+line.id);
    return mark || (!line.voice && interactionText(line.body)) ? [{source:index+1,...(mark??{receivedMode:"unknown",sleepStarted:null})}] : [];
  });
}
const pauseSQL = `CASE WHEN trim(body) LIKE '等等%' OR trim(body) LIKE '等一下%' OR trim(body) LIKE '我还没说完%' OR trim(body) LIKE '等我一下%' THEN ?::bigint
  WHEN image_count>0 AND trim(body)='' THEN ?::bigint
  WHEN image_count=0 AND length(trim(body))>5 AND right(trim(body),1) IN ('？','?','！','。') THEN ?::bigint ELSE ?::bigint END`;
function pauses(n:typeof numbers.defaults) {
  return [n.chatWaitingMs,n.chatImagePauseMs,n.chatPunctuatedMs,n.chatPauseMs];
}
export async function nextInbox(peer?: string, sleepOnly=false, overrides?:Overrides) {
  const n=numbers.read(overrides ?? await currentOverrides());
  return one<{ peer: string; due: number }>(
    `WITH pending AS (
       SELECT peer,made,batch_id,ordinal AS position,${pauseSQL} AS pause,
         LEAD(made) OVER timeline AS following, LEAD(batch_id) OVER timeline AS linked
       FROM messages WHERE ${inboxWhere(sleepOnly)} AND (?::text IS NULL OR peer=?)
       WINDOW timeline AS (PARTITION BY peer ORDER BY made,ordinal)
     ) SELECT peer,LEAST(MIN(made)+?,MIN(CASE WHEN following IS NULL OR (following-made>pause AND linked IS NULL) THEN made+pause END)) AS due
     FROM pending GROUP BY peer ORDER BY due,MIN(position) LIMIT 1`,
    ...pauses(n), peer ?? null, peer ?? null, n.chatBurstMs,
  );
}
export async function readBurst(peer: string, wokeAt = 0, sleepOnly=false, overrides?:Overrides) {
  const n=numbers.read(overrides ?? await currentOverrides());
  const rows = await all<ChatLine & {pause:number}>("SELECT *, "+pauseSQL+" AS pause FROM messages WHERE " + inboxWhere(sleepOnly) + " AND peer=? ORDER BY made,ordinal LIMIT 25", ...pauses(n),peer);
  const batch: ChatLine[] = [];
  let chars = 0;
  for (const row of rows) {
    const previous = rows[batch.length-1];
    // A retried inference keeps its explicitly marked correction even across the usual pause.
    if (previous && (
      (row.made > wokeAt && row.made - previous.made > previous.pause && !row.batch_id) ||
      batch.length === 24 || row.made - batch[0].made > n.chatBurstMs || chars + row.body.length > 12000
    )) break;
    batch.push(row);
    chars += row.body.length;
  }
  return { batch, allPending: batch.length === rows.length };
}
export function isOpenerEnabled(identity: string) {
  return one("SELECT id FROM channel_state WHERE id=?", "chat-quiet/" + identity).then(row => !row);
}

// Use with the messages alias m. Pending or rejected QQ text is not shared history.
export const deliveredChatLine = `(m.side<>'out' OR m.peer NOT LIKE 'qq-%' OR EXISTS
  (SELECT 1 FROM deliveries receipt WHERE receipt.id=m.id AND receipt.state='sent'))`;

export function nextFriendPromise(now=Date.now()) {
  return one<{id: string; scope: string; body: string; due: number}>(`SELECT m.id,m.scope,m.body,
    GREATEST(m.due,COALESCE(CAST(c.value AS bigint),0)) AS due FROM memories m
    LEFT JOIN channel_state c ON c.id='promise-check/'||m.id
    WHERE m.kind IN ('promise','followup','occasion') AND m.scope LIKE 'chat:%' AND (m.kind<>'promise' OR m.topic='schedule') AND m.resolved=0 AND m.hidden=0
      AND EXISTS (SELECT 1 FROM channel_state p WHERE p.id LIKE 'friend/qq-%'
        AND canonical_scope('chat:'||substr(p.id,8))=canonical_scope(m.scope))
      AND m.due IS NOT NULL AND m.closed_by IS NULL AND NOT EXISTS
      (SELECT 1 FROM channel_state WHERE id='chat-quiet/'||substr(m.scope,6))
      AND (m.expires IS NULL OR m.expires>?)
      AND NOT EXISTS(SELECT 1 FROM art_jobs j WHERE j.scope=m.scope AND j.promise_id=m.id AND j.state IN ('pending','running','ready','paused'))
      AND (m.kind<>'followup' OR COALESCE(m.category,'')<>'awaiting')
    ORDER BY GREATEST(m.due,COALESCE(CAST(c.value AS bigint),0)),m.made,m.id LIMIT 1`,now);
}

export type ChatContact = { alias:string; identity: string; peer: string; owner: boolean; followUp: boolean; lastIn: number | null };
export async function chatContacts(now: number, reminderFor?: string): Promise<ChatContact[]> {
  // Several existing QQ bindings can share one friend and one set of contact limits.
  const rows = await all<{ identity: string; peer: string; owner: number; followUp: number; lastIn: number | null }>(
    `WITH channels(peer,identity) AS (
      SELECT substr(id,8),substr(canonical_scope('chat:'||substr(id,8)),6)
      FROM channel_state WHERE id LIKE 'friend/qq-%'
    ), activity AS (
      SELECT c.identity,c.peer,MAX(CASE WHEN m.side='in' THEN m.made END) AS "lastIn",
        MAX(CASE WHEN m.side='out' AND m.reply_to IS NULL AND d.state IN ('sent','unknown') THEN m.made END) AS "lastOpener",
        MAX(CASE WHEN m.side='in' AND m.handled_at IS NULL THEN 1
          WHEN m.side='out' AND (d.id IS NULL OR d.state IN ('sending','retry')) THEN 1 ELSE 0 END) AS waiting
      FROM channels c LEFT JOIN messages m ON m.peer=c.peer LEFT JOIN deliveries d ON d.id=m.id GROUP BY c.identity,c.peer
    ), ranked AS (
      SELECT identity,peer,
        ROW_NUMBER() OVER(PARTITION BY identity ORDER BY "lastIn" DESC NULLS LAST,peer) AS rank,
        MAX("lastIn") OVER(PARTITION BY identity) AS "lastIn",
        MAX("lastOpener") OVER(PARTITION BY identity) AS "lastOpener",
        MAX(waiting) OVER(PARTITION BY identity) AS waiting FROM activity
    )
    SELECT identity,peer,"lastIn",identity=COALESCE((SELECT value FROM channel_state WHERE id='owner-peer'),'') AS owner,
      EXISTS(SELECT 1 FROM memories WHERE scope='chat:'||identity AND kind IN ('promise','followup','occasion') AND hidden=0 AND resolved=0 AND due<=? AND closed_by IS NULL) AS "followUp"
    FROM ranked WHERE rank=1 AND waiting=0 ${reminderFor ? "AND identity=?" : ""}
    AND NOT EXISTS(SELECT 1 FROM channel_state WHERE id='chat-quiet/'||identity)
    ORDER BY "followUp" DESC,"lastOpener" IS NOT NULL,"lastOpener",owner DESC,"lastIn" DESC,identity`,
    now, ...(reminderFor ? [reminderFor] : []),
  );
  const contacts=[];
  for (const row of rows) {
    const prefs = await contactPreferences(row.identity,now);
    if (channelPreference(prefs,!!reminderFor) !== "web" && contactAllowed(prefs,now,!!reminderFor))
      contacts.push({...row,alias:"好友-"+createHash("sha256").update(row.identity).digest("hex").slice(0,10),owner:!!row.owner,followUp:!!row.followUp});
    if (contacts.length===12) break;
  }
  return contacts;
}
