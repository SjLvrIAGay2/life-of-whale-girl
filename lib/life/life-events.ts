import { all, one, stmt } from "../../db/connection";
import type { State } from "../../content/initial";
import { loadCabin } from "../cabin-store";
import { pendingPromises } from "./memory-recall";
import { Physical,appKind } from "./physical";
import { fragments, type SourceRefs } from "./context";
import { type Candidate,type Receipt,hhmm, local, peerOf, type Acting, type Pause } from "./awake";

type Event = {
  id: string; device:string|null;installation:string|null;message_version:number|null;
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
    AND (e.kind<>'promise' OR EXISTS(SELECT 1 FROM (${pendingPromises}) m
      WHERE m.id=e.ref AND m.due=e.at AND m.audience=e.scope AND (m.expires IS NULL OR m.expires>?)))
    AND (e.scope NOT LIKE 'chat:%' OR EXISTS(SELECT 1 FROM channel_state f WHERE f.id='friend/'||substr(e.scope,6)))`;
const unread =
  " AND (e.kind<>'mail' OR EXISTS(SELECT 1 FROM messages m WHERE m.id=e.ref AND m.handled_at IS NULL))";
const select = "SELECT e.*,(SELECT version FROM sources WHERE id='message:'||e.ref) AS message_version,c.value AS sender,(SELECT version FROM sources WHERE id='event:'||e.id) AS version" + events;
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
      "。"
    );
  }
  if (e.kind === "alarm") return hhmm(e.at) + " · 闹钟 " + e.ref + " 响了。";
  if (e.kind === "drawing")
    return (
      "书桌 · 画稿任务 " + e.ref + " 在 " + hhmm(e.at) + (e.detail === "done" ? " 已完成。"
        : e.detail === "unavailable" ? " 未完成，画具暂时连不上。画稿要求还在，可以晚些再续画。" : " 未完成。")
    );
  if (e.kind === "delivery")
    return "投递回执 · " + e.ref + " 在 " + hhmm(e.at) + " " + (deliveryWords[e.detail] ?? e.detail) + "。";
  return "小屋提醒 · " + e.detail;
}
export function perceptionDevices(p: Physical) {
  const receiver = p.cabin.items.get(p.cabin.roles.phone);
  const audible = !!receiver && [p.root, p.inventory].includes(p.cabin.path(receiver).at(-1)!);
  const phone = p.held?.type === "phone" ? p.held : undefined;
  const active = !p.state.life?.device || p.state.life.device === phone?.id;
  const qq = phone && p.apps(phone).filter((i) => appKind(i) === "qq");
  const front = p.state.deviceScreens?.[phone?.id ?? ""]?.app;
  return {
    audible,
    phone: active ? phone?.id : undefined,
    apps: active && qq ? qq.map((i) => i.id) : [],
    qq: active && qq?.some((i) => i.id === front),
  };
}
function eventNote(e: Event) {
  const refs: SourceRefs = { ["event:" + e.id]: e.version };
  if (e.kind === "mail" && e.message_version) refs["message:" + e.ref] = e.message_version;
  const candidate: Candidate = {
    kind: e.kind,
    id: e.ref,
    label: description(e),
    event: e.id,
    refs,
    device: e.device ?? undefined,
    app: e.installation ?? undefined,
  };
  const candidates = [candidate];
  if (e.kind === "mail")
    candidates.push({ kind: "peer", id: peerOf(e.scope)!, label: e.sender || peerOf(e.scope)!, refs });
  return { refs, candidates, text: description(e) };
}
export async function pendingSenses(state: State, at: number, physical?: Physical) {
  const p = physical ?? new Physical(await loadCabin(state), state),
    scope = state.life!.scope;
  const { audible, phone, apps, qq } = perceptionDevices(p);
  const rows = await all<Event>(
    select +
      ` AND e.at<=? AND e.noticed IS NULL ${unread}
    AND (e.scope IN ('body','public',?) OR (?='self' AND e.kind IN ('mail','delivery','promise','drawing')))
    AND (e.kind<>'drawing' OR ?::boolean) AND (e.kind<>'delivery' OR ?::boolean)
    AND (e.kind<>'mail' OR (e.device=? AND e.installation=ANY(?::text[]) AND ?<>'public'))
    ORDER BY e.at,e.ordinal LIMIT 12`,
    at, at,
    scope,
    scope,
    p.near("desk").length > 0,
    !!qq,
    phone ?? null,
    apps,
    scope,
  );
  const visible = rows.map((e) => ({
    id: e.id,
    kind: e.kind,
    ref: e.ref,
    scope: e.scope,
    sound: false,
    note: {
      ...eventNote(e),
      perception: e.kind !== "mail",
      memory: { kind: "event", source: e.id, id: "perception/" + e.id },
      atHome: true,
    },
  }));
  if (audible && visible.length < 12) {
    const sounds = await all<Event>(
      select +
        unread +
        ` AND e.kind='mail' AND e.at<=? AND e.device=? AND e.noticed IS NULL
      AND e.heard IS NULL AND NOT(e.id=ANY(?::text[])) ORDER BY e.at,e.ordinal LIMIT 1`,
      at, at,
      p.cabin.roles.phone,
      rows.map((e) => e.id),
    );
    for (const s of sounds)
      visible.push({
        id: s.id,
        kind: "sound",
        ref: "",
        scope: "body",
        sound: true,
        note: {
          text: "你听见手机发出了一声提醒。",
          refs: {},
          candidates: [],
          perception: false,
          atHome: false,
          memory: { kind: "event", source: "", id: "sound/" + s.at },
        },
      });
  }
  return visible;
}
export function acknowledgeEvents(rows: { id: string; sound?: boolean }[], session: string, at: number) {
  return rows.map((e) =>
    e.sound
      ? stmt("UPDATE life_events SET heard=? WHERE id=? AND heard IS NULL", at, e.id)
      : stmt("UPDATE life_events SET noticed=?,session=? WHERE id=? AND noticed IS NULL", at, session, e.id),
  );
}
export async function inbox(t: Acting, page: number): Promise<Receipt> {
  const scope = t.life.scope;
  const rows = await all<Event>(
    select +
      unread +
      " AND e.kind='mail' AND e.at<=? AND (e.scope=? OR ?='self') ORDER BY e.at DESC,e.ordinal DESC LIMIT 8 OFFSET ?",
    t.now, t.now,
    scope,
    scope,
    (page - 1) * 8,
  );
  const notes = rows.map(eventNote);
  return {
    ...fragments(notes, "这一页没有未打开的来信。"),
    candidates: notes.flatMap((n) => n.candidates),
    query: true,
  };
}
export async function matchPause(p: Pause, now: number, state: State) {
  const target = p.target,
    peer = p.interruptPeer;
  if (!target && !peer && p.kind !== "idle") return;
  const physical = new Physical(await loadCabin(state), state, p.scope),
    sensors = perceptionDevices(physical);
  // A contact is a subscription to new mail, never a message identifier.
  const sender = target?.kind === "mail" ? target.ref : undefined;
  const row = await one<{ at: number; kind: string; scope: string }>(
    `SELECT e.at,e.kind,e.scope` +
      events +
      ` AND e.at<=? AND (
    (e.kind<>'mail' AND e.kind=? AND e.ref=? AND (?::bigint IS NULL OR e.at=?))
    OR (e.kind='mail' AND e.scope=ANY(?::text[]) AND e.at>=? AND e.noticed IS NULL ${unread})
    OR (?='idle' AND e.ordinal>? AND e.noticed IS NULL ${unread}))
    AND (e.kind<>'drawing' OR ?::boolean) AND (e.kind<>'delivery' OR ?::boolean)
    AND (e.kind<>'mail' OR (e.device=? AND ?::boolean AND (e.heard IS NULL OR e.device=? AND e.installation=ANY(?::text[]))))
    AND (e.scope IN ('public','body',?) OR (?='self' AND e.kind IN ('delivery','mail','promise','drawing'))
      OR (?='idle' AND e.kind='mail' AND e.heard IS NULL))
    ORDER BY e.at LIMIT 1`,
    now, now,
    target?.kind ?? "",
    target?.ref ?? "",
    p.targetDue ?? p.alarmDue ?? null,
    p.targetDue ?? p.alarmDue ?? null,
    [sender, peer].filter(Boolean).map(id => "chat:" + id),
    p.start,
    p.kind,
    p.eventAfter ?? 0,
    physical.near("desk").length > 0,
    !!sensors.qq,
    physical.cabin.roles.phone,
    sensors.audible,
    sensors.phone ?? null,
    sensors.apps,
    p.scope,
    p.scope,
    p.kind,
  );
  if (row) return {
    at: Math.max(p.start, row.at),
    interrupted: row.kind === "mail" && !!peer && row.scope !== "chat:" + sender,
  };
}
export async function wakeLetter(peer: string | undefined, since: number, now: number, state: State) {
  if (!peer) return;
  const p = new Physical(await loadCabin(state), state);
  if (!perceptionDevices(p).audible) return;
  return (
    await one<{ at: number }>(
      "SELECT e.at" +
        events +
        " AND e.kind='mail' AND e.scope=? AND e.device=? AND e.at>=? AND e.at<=? AND e.noticed IS NULL" +
        unread +
        " ORDER BY e.at LIMIT 1",
      now, "chat:" + peer,
      p.cabin.roles.phone,
      since,
      now,
    )
  )?.at;
}
export function schedulePromises(at: number) {
  return stmt(
    `INSERT INTO life_events(id,kind,ref,scope,at,detail)
    SELECT 'promise/'||id||'/'||due,'promise',id,audience,due,'约定 '||id||' 到了回看的时间。'
    FROM (${pendingPromises}) p WHERE due<=? AND (expires IS NULL OR expires>?)
    ON CONFLICT DO NOTHING`,
    at, at,
  );
}
export async function nextPromise(at: number) {
  return (
    await one<{ due: number | null }>(
      `SELECT min(due) AS due FROM (${pendingPromises}) p WHERE due>? AND (expires IS NULL OR expires>due)`,
      at,
    )
  )?.due;
}
