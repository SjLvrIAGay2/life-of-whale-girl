import { all, one, stmt } from "../../db/connection";
import type { State } from "../../content/initial";
import { hhmm, local, peerOf, publicMailId, type Acting, type Pause } from "./awake";

type Event = {
  id: string;
  kind: string;
  ref: string;
  scope: string;
  at: number;
  detail: string;
  sender: string | null; version:number;
};
const events = ` FROM life_events e LEFT JOIN channel_state c ON c.id='name/'||substr(e.scope,6)
  WHERE (e.kind<>'mail' OR EXISTS(SELECT 1 FROM messages m
    WHERE m.id=e.ref AND m.withdrawn=0 AND m.withheld=0))
    AND (e.scope NOT LIKE 'chat:%' OR EXISTS(SELECT 1 FROM channel_state f WHERE f.id='friend/'||substr(e.scope,6)))`;
const unread =
  " AND (e.kind<>'mail' OR EXISTS(SELECT 1 FROM messages m WHERE m.id=e.ref AND m.handled_at IS NULL))";
const select = "SELECT e.*,c.value AS sender,(SELECT version FROM sources WHERE id='event:'||e.id) AS version" + events;
export const deliveryWords: Record<string, string> = {
  sent: "QQ 平台已确认送达",
  unknown: "平台结果待核实",
  failed: "投递失败",
  rejected: "平台拒收",
  suppressed: "投递已取消",
  skipped: "已跳过",
  retry: "等待重试",
  preparing: "准备附件",
  sending: "投递中",
  queued: "已入列，送达待确认",
};
function description(e: Event) {
  if (e.kind === "mail") {
    const sent = Number(e.detail);
    const stamp = sent > 0 ? hhmm(sent) + " 发出，" + hhmm(e.at) + " 到达" : hhmm(e.at) + " 到达";
    return (
      "手机通知 · " +
      (e.sender || peerOf(e.scope)) +
      " 的来信 " +
      stamp +
      "，编号 " +
      publicMailId(e.ref) +
      "，锁屏只显示发信人。"
    );
  }
  if (e.kind === "alarm") return hhmm(e.at) + " · 闹钟 " + e.ref + " 响了。";
  if (e.kind === "drawing")
    return (
      "书桌 · 画稿任务 " + e.ref + " 在 " + hhmm(e.at) + (e.detail === "done" ? " 已完成。" : " 未完成。")
    );
  if (e.kind === "delivery")
    return "投递回执 · " + e.ref + " 在 " + hhmm(e.at) + " " + (deliveryWords[e.detail] ?? e.detail) + "。";
  return "小屋提醒 · " + e.detail;
}
export async function pendingSenses(state: State, at: number) {
  const scope = state.life!.scope;
  const rows = await all<Event>(
    select +
      ` AND e.at<=? AND e.noticed IS NULL ${unread}
    AND (e.scope IN ('body','public',?) OR (?='self' AND e.kind IN ('mail','delivery','promise','drawing')))
    AND (e.kind<>'drawing' OR ?='desk')
    ORDER BY e.at,e.ordinal LIMIT 12`,
    at,
    scope,
    scope,
    state.place ?? "bed",
  );
  return rows.map((e) => ({
    id: e.id,
    scope: e.scope,
    note: {
      perception:e.kind!=="mail",
      refs:{["event:"+e.id]:e.version},
      text: local(at) + " 看见：" + description(e),
      memory: { kind: "event", source: e.id, id: "perception/" + e.id },
      atHome: ["mail", "delivery", "promise", "drawing"].includes(e.kind),
    },
  }));
}
export function acknowledgeEvents(rows: { id: string }[], session: string, at: number) {
  return rows.map((e) =>
    stmt("UPDATE life_events SET noticed=?,session=? WHERE id=? AND noticed IS NULL", at, session, e.id),
  );
}
export async function inbox(t: Acting, page: number) {
  const scope = t.life.scope;
  const rows = await all<Event>(
    select +
      unread +
      " AND e.kind='mail' AND (e.scope=? OR ?='self') ORDER BY e.at DESC,e.ordinal DESC LIMIT 8 OFFSET ?",
    scope,
    scope,
    (page - 1) * 8,
  );
  t.writes.push(...acknowledgeEvents(rows, t.life.id, t.now));
  return rows.map(description).join("\n") || "这一页没有未打开的来信。";
}
export async function matchPause(p: Pause, now: number, place: State["place"]) {
  const target = p.target,
    peer = p.interruptPeer;
  if (!target && !peer && p.kind !== "idle") return;
  const ref = target?.kind === "mail" && !target.ref.startsWith("qq:") ? "qq:" + target.ref : target?.ref;
  const row = await one<{ at: number }>(
    `SELECT e.at` +
      events +
      ` AND e.at<=? AND (
    (e.kind=? AND e.ref=?) OR (e.kind='mail' AND e.scope=? AND e.noticed IS NULL ${unread})
    OR (?='idle' AND e.ordinal>? AND e.noticed IS NULL ${unread} AND (e.kind<>'drawing' OR ?='desk')))
    AND (e.scope IN ('public','body',?) OR (?='self' AND e.kind IN ('delivery','mail','promise','drawing')))
    ORDER BY e.at LIMIT 1`,
    now,
    target?.kind ?? "",
    ref ?? "",
    "chat:" + (peer ?? ""),
    p.kind,
    p.eventAfter ?? 0,
    place ?? "bed",
    p.scope,
    p.scope,
  );
  return row ? Math.max(p.start, row.at) : undefined;
}
export async function wakeLetter(peer: string | undefined, since: number, now: number) {
  if (!peer) return;
  return (
    await one<{ at: number }>(
      "SELECT e.at" +
        events +
        " AND e.kind='mail' AND e.scope=? AND e.at>=? AND e.at<=? AND e.noticed IS NULL" +
        unread +
        " ORDER BY e.at LIMIT 1",
      "chat:" + peer,
      since,
      now,
    )
  )?.at;
}
export function schedulePromises(at: number) {
  return stmt(
    `INSERT INTO life_events(id,kind,ref,scope,at,detail)
    SELECT 'promise/'||id||'/'||due,'promise',id,scope,due,'约定 '||id||' 到了回看的时间。'
    FROM memories WHERE kind='promise' AND resolved=0 AND hidden=0 AND due<=? ON CONFLICT DO NOTHING`,
    at,
  );
}
export async function nextPromise(at: number) {
  return (
    await one<{ due: number | null }>(
      "SELECT min(due) AS due FROM memories WHERE kind='promise' AND resolved=0 AND hidden=0 AND due>?",
      at,
    )
  )?.due;
}
