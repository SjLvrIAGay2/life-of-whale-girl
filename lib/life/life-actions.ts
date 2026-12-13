import { z } from "zod";
import { routes } from "../../config/routes";
import { texts } from "../../config/texts";
import { numbers } from "../../config/numbers";
import { dayOf, residentId } from "../../content/initial";
import { all, one, stmt } from "../../db/connection";
import { memory } from "../../db/memories";
import { activityPage, play, publicActivity, record } from "../activities";
import { gameCatalog, repeatedPosition } from "../games";
import { arrange } from "../cabin-furniture";
import { incomingTime } from "../chat-timing";
import { prepareWorkEdit } from "../works";
import { setAlarm } from "../sleep";
import { drawingStatus, queuePainting } from "./painting-queue";
import { fragments } from "./context";
import { pendingPromises, byObservationTime, recall, recallScopes } from "./memory-recall";
import { catalog, available, type ToolName } from "./react-tools";
import {
  drowsiness,
  local,
  minute,
  peerOf,
  publicMailId,
  serial,
  type Acting,
  type Choice,
  type Candidate,
  type Receipt,
} from "./awake";
import { bookmarks, findReading, saveReading, startReading } from "./books";
import { deliveryWords, inbox, matchPause } from "./life-events";

async function friend(peer: string) {
  if (!peer.startsWith("qq-") || !(await one("SELECT 1 FROM channel_state WHERE id=?", "friend/" + peer)))
    throw Error("联系人不在通讯录中");
}
function dateAt(value: string) {
  const stamp = value.replace(" ", "T");
  const at = Date.parse(stamp + ":00+08:00");
  if (!Number.isFinite(at) || local(at) !== stamp.replace("T", " "))
    throw Error("请填写上海当地年月日和时分");
  return at;
}
function nowAt(t: Acting, place: "bed" | "desk") {
  if (!t.state.position) { t.state.place=place; t.state.inBed=place==="bed"; }
}
async function pause(
  t: Acting,
  kind: "rest" | "wait",
  a: z.infer<typeof catalog.wait.schema>,
): Promise<Receipt> {
  if (!!a.event !== !!a.ref) throw Error("等待事件需要类型和原编号");
  if (a.interruptPeer) {
    if (t.life.scope !== "self" && peerOf(t.life.scope) !== a.interruptPeer) throw Error("请选择当前联系人");
    await friend(a.interruptPeer);
  }
  if (a.minutes !== undefined && a.until !== undefined) throw Error("请选择时长或结束时刻之一");
  if (kind === "wait" && !a.event && !a.minutes && !a.until && !a.interruptPeer)
    throw Error("请选择等待时长、结束时间或事件");
  const settings = numbers.read(t.state.config);
  let targetDue = a.event === "alarm" && a.ref ? t.state.alarms?.[a.ref] : undefined;
  if (a.event === "promise") {
    const reminder = await one<{ due: number }>(
      `SELECT due FROM (${pendingPromises}) p WHERE id=? AND due IS NOT NULL AND audience IN ('public',?) AND (expires IS NULL OR expires>greatest(?,due))`,
      a.ref, t.life.scope, t.now,
    );
    if (!reminder) throw Error("这项约定没有可等待的提醒。可以自己着手做，或按时长休息。");
    targetDue = reminder.due;
  }
  const until = a.until
    ? dateAt(a.until)
    : a.minutes
      ? t.now + Math.ceil(a.minutes * minute)
      : t.now + (kind === "rest" && !a.event ? settings.restMinutes : settings.eventReviewMinutes) * minute;
  if (until <= t.now) throw Error("休息或等待的结束时间已经过去");
  const p = (t.life.pause = {
    kind,
    scope: t.life.scope,
    start: t.now,
    until,
    target: a.event && a.ref ? { kind: a.event, ref: a.ref } : undefined,
    targetDue,
    interruptPeer: a.interruptPeer,
    dozeAt: kind === "rest" && drowsiness(t.state, t.now) >= settings.dozePressure ? t.now + settings.dozeMinutes * minute : undefined,
  });
  const ready = await matchPause(p, t.now, t.state);
  t.state.nextAt = Math.min(until, p.dozeAt ?? Infinity, ready?.at ?? Infinity, Math.max(t.now, targetDue ?? Infinity));
  if (kind === "rest") {
    nowAt(t, "bed");
    record(t, { kind: "rest", description: t.state.inBed?"躺着歇一会儿。":"在原处歇一会儿。" });
  }
  const reason = a.event && { promise: "约定提醒", drawing: "画稿回执", mail: "来信", delivery: "投递回执", alarm: "闹钟" }[a.event];
  const action = kind === "rest" ? (t.state.inBed ? "躺下休息" : "原地休息") : "开始等待";
  return { text: ready?.interrupted ? "约好可以打断等待的好友来信了。" : ready ? "等待条件已经满足。" :
    action + (reason ? "，等" + reason : "") + "，最晚 " + local(until) + " 回来看一眼。" };
}
// Page boundaries are part of the persisted memory identifier.
const pageChars = 720;
async function openLetter(t: Acting, id: string, page: number): Promise<Receipt> {
  const m = await one<{
    id: string;
    peer: string;
    body: string;
    made: number;
    platform_at: Date | null;
    handled_at: number | null;
    sender: string | null;
    image_count: number;
    quoted_text: string | null;
    version: number; quoted_id: string | null; quoted_version: number | null;
  }>(
    `SELECT m.*,s.version,q.id AS quoted_id,qs.version AS quoted_version,c.value AS sender FROM messages m
     JOIN sources s ON s.id='message:'||m.id
     LEFT JOIN LATERAL (SELECT id FROM messages x WHERE x.peer=m.peer AND (x.qq_index=m.quoted_ref OR x.id IN (m.quoted_ref,'qq:'||m.quoted_ref))
       AND x.withheld=0 ORDER BY x.ordinal LIMIT 1) q ON true
     LEFT JOIN sources qs ON qs.id='message:'||q.id LEFT JOIN channel_state c ON c.id='name/'||m.peer
     WHERE m.id=? AND side='in' AND withdrawn=0 AND withheld=0 AND EXISTS(SELECT 1 FROM channel_state WHERE id='friend/'||m.peer)
       AND (?='self' OR 'chat:'||peer=?) AND EXISTS(SELECT 1 FROM life_events WHERE kind='mail' AND ref=m.id AND noticed IS NOT NULL)`,
    "qq:" + publicMailId(id),
    t.life.scope,
    t.life.scope,
  );
  if (!m) throw Error("这条来信不在当前可打开的通知中");
  t.life.scope = "chat:" + m.peer;
  t.writes.push(stmt("UPDATE messages SET handled_at=coalesce(handled_at,?) WHERE id=?", t.now, m.id));
  const full =
    m.body +
    (m.quoted_text ? "\n引用：" + m.quoted_text : "") +
    (m.image_count ? "\n附图 " + m.image_count + " 张。" : "");
  const characters = Array.from(full);
  const excerpt = characters.slice((page - 1) * pageChars, page * pageChars).join("");
  if (!excerpt) throw Error("来信没有这一页");
  const memoryId="chat-in-"+m.id+(page===1?"":"/"+page);
  const firstRead=!await one("SELECT 1 FROM memories WHERE id=?",memoryId);
  const refs={["message:"+m.id]:m.version,...(m.quoted_id ? {["message:"+m.quoted_id]:m.quoted_version!} : {})};
  return {
    candidates:[{kind:"letter",id:m.id,label:local(m.made)+" "+excerpt.slice(0,42),refs,page},
      ...(characters.length>page*pageChars?[{kind:"letterPage",id:m.id,label:"来信下一页",refs,page:page+1}]:[])],
    text:
      "QQ " +
      publicMailId(m.id) +
      " · " +
      incomingTime(m, t.now) +
      " " +
      (m.sender || m.peer) +
      " 的来信，第 " + page + " 页\n" +
      excerpt +
      (characters.length > page * pageChars ? "（可翻到下一页）" : ""),
    refs,
    perception:firstRead, perceivedText:excerpt,
    ref: publicMailId(m.id),
    scope: t.life.scope,
    query: true,
    memory: { kind: "conversation", id:memoryId, source: m.id },
  };
}
async function sendQQ(t: Acting, a: z.infer<typeof catalog.send_qq.schema>): Promise<Receipt> {
  const peer = peerOf(t.life.scope)!;
  await friend(peer);
  if (!a.text && !a.art) throw Error("没有可发送的文字或成稿");
  if (
    a.art &&
    !(await one("SELECT 1 FROM visible_drawings WHERE id=? AND scope IN ('public',?)", a.art, t.life.scope))
  )
    throw Error("这张成稿不在可分享范围内");
  const reply = a.replyTo ? "qq:" + publicMailId(a.replyTo) : null;
  if (
    reply &&
    !(await one(
      "SELECT 1 FROM messages WHERE id=? AND peer=? AND side='in' AND handled_at IS NOT NULL AND withheld=0 AND withdrawn=0",
      reply,
      peer,
    ))
  )
    throw Error("找不到当前好友已打开的这封信");
  const prior = await one<{ id: string; state: string }>(
    `SELECT m.id,coalesce(d.state,'queued') AS state FROM messages m
    LEFT JOIN deliveries d ON d.id=m.id WHERE m.side='out' AND peer=? AND art IS NOT DISTINCT FROM ? AND reply_to IS NOT DISTINCT FROM ?
    AND m.body=? AND m.withheld=0 AND (d.state IS NULL OR d.state IN ('preparing','sending','unknown','retry')
      OR (d.state='sent' AND (m.reply_to IS NOT NULL OR m.art IS NOT NULL)))
    ORDER BY m.ordinal DESC LIMIT 1`,
    peer,
    a.art ?? null,
    reply,
    a.text,
  );
  if (prior)
    return {
      text: "原投递 " + prior.id + "：" + (deliveryWords[prior.state] ?? prior.state) + "。",
      candidates:[{kind:"delivery",id:prior.id,label:"原投递 "+prior.id}],
      ref: prior.id,
      query: true,
    };
  if (
    a.fulfills &&
    !(await one(
      `SELECT 1 FROM (${pendingPromises}) p WHERE id=? AND audience=? AND (expires IS NULL OR expires>?)`,
      a.fulfills,
      t.life.scope,
      t.now,
    ))
  )
    throw Error("这项约定已在投递中，或已不在当前好友的待办里");
  const id = await serial(t, "R");
  if (a.fulfills)
    t.writes.push(stmt("UPDATE memories SET closed_by=? WHERE id=?", "chat-out-" + id, a.fulfills));
  t.writes.push(
    stmt(
      `INSERT INTO messages(id,peer,made,side,body,art,reply_to,batch_id,seq)
    SELECT ?,?,?,'out',?,?,?,?,coalesce(max(seq),0)+1 FROM messages WHERE reply_to=?`,
      id,
      peer,
      t.now,
      a.text,
      a.art ?? null,
      reply,
      id,
      reply,
    ),
  );
  return {
    text: id + " 已入列，送达待确认。" + (a.art ? "附件 " + a.art + "。" : ""),
    ref: id,
    candidates:[{kind:"delivery",id,label:"刚入列的投递"}],
    status: "queued",
    memory: { kind: "event", source: id },
  };
}
const workStates: Record<string,string> = { active:"进行中", done:"已完成", shelved:"已搁置" };
const jobQuery = `SELECT j.id,j.state,d.id AS art,j.work,j.detail,s.version,ws.version AS work_version,ds.version AS art_version
  FROM art_jobs j JOIN works w ON w.id=j.work AND w.scope=j.scope AND w.state<>'hidden'
  JOIN sources s ON s.id='job:'||j.id AND s.status='active'
  JOIN sources ws ON ws.id='work:'||w.id AND ws.status='active'
  LEFT JOIN visible_drawings d ON d.id=j.art AND d.scope=j.scope
  LEFT JOIN sources ds ON ds.id='drawing:'||d.id AND ds.status='active'`;
type JobRow = {
  id:string; state:string; art:string|null; work:string; detail:string;
  version:number; work_version:number; art_version:number|null;
};
function jobNote(j: JobRow) {
  const refs: Record<string,number> = { ["job:"+j.id]:j.version, ["work:"+j.work]:j.work_version };
  if (j.art && j.art_version) refs["drawing:"+j.art]=j.art_version;
  return {text:"画稿任务 "+j.id+"："+drawingStatus(j.state,j.detail)+(j.art ? "，成稿 "+j.art : ""),refs};
}
async function works(t: Acting, page: number): Promise<Receipt> {
  const offset = (page - 1) * 6, scope = t.life.scope;
  const [art, work, jobs] = await Promise.all([
    all<{ id:string; title:string; version:number }>(
      `SELECT d.id,d.title,s.version FROM visible_drawings d JOIN sources s ON s.id='drawing:'||d.id AND s.status='active'
        WHERE d.scope IN ('public',?) ORDER BY d.made DESC,d.ordinal DESC LIMIT 6 OFFSET ?`,scope,offset),
    all<{ id:string; title:string; kind:string; scope:string; state:string; next:string; version:number }>(
      `SELECT w.id,w.title,w.kind,w.scope,w.state,w.next,s.version FROM works w
        JOIN sources s ON s.id='work:'||w.id AND s.status='active'
        WHERE w.scope IN ('public',?) AND w.state<>'hidden' ORDER BY w.updated DESC,w.id LIMIT 6 OFFSET ?`,scope,offset),
    all<JobRow>(jobQuery+" WHERE j.scope IN ('public',?) ORDER BY j.made DESC,j.ordinal DESC LIMIT 6 OFFSET ?", scope, offset),
  ]);
  const entries = [
    ...art.map(x => ({
      text:"成稿 "+x.id+"《"+x.title+"》"+(peerOf(scope)?"，可发给当前好友。":"。"),
      refs:{["drawing:"+x.id]:x.version},
      candidate:{kind:"art",id:x.id,label:x.title},
    })),
    ...work.map(x => ({
      text:(x.kind==="drawing"?"画作 ":"作品 ")+x.id+"《"+x.title+"》"+(workStates[x.state]??x.state)+(x.next?" · "+x.next:""),
      refs:{["work:"+x.id]:x.version},
      candidate:{kind:"work",id:x.id,label:x.title,type:x.kind,state:x.state,scope:x.scope},
    })),
    ...jobs.map(x=>({...jobNote(x),candidate:{kind:"drawing",id:x.id,label:"画稿 "+x.id,work:x.work,state:x.state}})),
  ];
  return {
    candidates:entries.map(({candidate,refs})=>({...candidate,refs})),
    ...fragments(entries.map(({text,refs})=>({text,refs})),"书桌上还没有作品。"),
    query:true,
  };
}
export async function checkReceipt(t: Acting, id: string,kind?:"delivery"|"drawing"): Promise<Receipt> {
  const scope = t.life.scope;
  const m = kind!=="drawing" && await one<{ state: string; at: number | null; body:string;peer:string;version:number }>(
    `SELECT m.body,m.peer,(SELECT version FROM sources WHERE id='message:'||m.id) AS version,coalesce(d.state,'queued') AS state,
    (SELECT max(at) FROM life_events WHERE kind='delivery' AND ref=m.id) AS at FROM messages m
    LEFT JOIN deliveries d ON m.id=d.id WHERE m.id=? AND side='out' AND m.withheld=0 AND ('chat:'||peer=? OR ?='self')`,
    id,
    scope,
    scope,
  );
  if (m)
    return {
      candidates:m.state==="sent" && scope==="chat:"+m.peer?[{kind:"outgoing",id,label:m.body.slice(0,80),refs:{["message:"+id]:m.version}}]:[],
      refs:{["message:"+id]:m.version},
      text: id + " " + (deliveryWords[m.state] ?? m.state) + (m.at ? "（" + local(m.at) + "）" : "") + "。",
      query: true,
    };
  if (kind==="delivery") throw Error("当前视图找不到这条投递");
  const j = await one<JobRow>(jobQuery+" WHERE j.id=? AND (j.scope IN ('public',?) OR ?='self')",id,scope,scope);
  if (!j) throw Error("当前视图找不到这个编号");
  return { ...jobNote(j), candidates:j.art?[{kind:"art",id:j.art,label:"完成的画稿"}]:[], query:true };
}
type Handlers = {
  [K in ToolName]: (t: Acting, args: z.infer<(typeof catalog)[K]["schema"]>) => Promise<Receipt>;
};
async function publicActivityChoices(t: Acting) {
  const recent = await activityPage(t.state, 0, 4);
  if (!recent.length) return t.state.sharing === "hidden"
    ? "小屋目前隐藏日常，没有可引用的公开活动。"
    : "目前没有可引用的公开日常。";
  return "可引用的公开日常\n" + recent.map((x) => local(x.made) + " " + x.label + " · " + x.id).join("\n");
}
const handlers: Handlers = {
  async look(t, a) {
    if (a.place) nowAt(t, a.place);
    return {
      text:
        (t.state.place === "desk" ? "你在书桌前。" : "你在床边。") +
        "眼前有" +
        t.state.room.map((x) => x.id + "（" + x.x + "," + x.y + "）").join("、") +
        "。" +
        (t.life.scope === "public" ? "\n" + await publicActivityChoices(t) : ""),
      query: true,
    };
  },
  bookmarks: (t, a) => bookmarks(t, a.page ?? 1),
  read_next: (t, a) => startReading(t, a.id, a.after),
  find_reading: (t, a) => findReading(t, a.source, a.query, a.page ?? 1),
  save_reading: (t, a) => saveReading(t, {
    source: a.source,
    id: a.id,
    action: a.material ?? (a.source === "bili" ? "subtitles" : "open"),
  }, a.question ?? ""),
  async contacts(t, a) {
    const rows = await all<{ peer: string; name: string | null }>(
      `SELECT substr(f.id,8) AS peer,c.value AS name FROM channel_state f
      LEFT JOIN channel_state c ON c.id='name/'||substr(f.id,8) WHERE f.id LIKE 'friend/qq-%' ORDER BY f.id LIMIT 8 OFFSET ?`,
      ((a.page ?? 1) - 1) * 8,
    );
    return {
      candidates:rows.map(x=>({kind:"peer",id:x.peer,label:x.name??x.peer})),
      text: rows.map((x) => (x.name ?? "QQ 好友") + " " + x.peer).join("\n") || "这一页没有联系人。",
      query: true,
    };
  },
  async inbox(t, a) {
    return inbox(t,a.page??1);
  },
  open_letter: (t, a) => openLetter(t, a.id, a.page ?? 1),
  async focus(t, a) {
    if (!["public", "self"].includes(a.audience)) {
      if (t.life.scope !== "self" && peerOf(t.life.scope) !== a.audience)
        throw Error("先回到自己的视图再选联系人");
      await friend(a.audience);
      t.life.scope = "chat:" + a.audience;
    } else t.life.scope = a.audience;
    const choices = t.life.scope === "public" ? "\n" + await publicActivityChoices(t) : "";
    return { text: "你现在可以使用 " + t.life.scope + " 范围里的记录。" + choices, scope: t.life.scope, query: true };
  },
  async chat_history(t, a) {
    // Paginate the pages actually perceived. Reopening a page must neither
    // duplicate it nor reveal a later page that has never been read.
    const rows = await all<{
      id: string; peer: string; made: number; platform_at: Date | null; side: "in" | "out";
      read_at: number; page: number | null; body: string; version: number; refs: string | null;
    }>(
      `SELECT m.id,m.peer,m.made,m.platform_at,m.side,s.version,opened.page,opened.refs,
        coalesce(opened.at,m.handled_at) AS read_at,
        CASE WHEN m.side='out' THEN m.body ELSE coalesce(opened.excerpt,historical.body) END AS body
      FROM messages m JOIN sources s ON s.id='message:'||m.id AND s.status='active'
      LEFT JOIN LATERAL (
        SELECT DISTINCT ON (page) coalesce((l.data#>>'{args,page}')::int,1) AS page, l.at,
          l.data->'refs' AS refs,coalesce(l.data->>'perceivedText',l.data->>'text') AS excerpt
        FROM life_log l WHERE l.data->>'name'='open_letter' AND l.data#>>'{memory,source}'=m.id
          AND l.data->'redacted' IS NULL AND refs_current(coalesce(l.data->'refs','{}'))
        ORDER BY page,l.seq
      ) opened ON m.side='in'
      LEFT JOIN available_memories historical ON historical.id='chat-in-'||m.id AND historical.kind='conversation'
        AND scope_allows('chat:'||m.peer,historical.scope)
      LEFT JOIN deliveries d ON d.id=m.id WHERE ('chat:'||m.peer)=ANY(?::text[]) AND m.withheld=0 AND m.withdrawn=0
      AND ((m.side='in' AND m.handled_at IS NOT NULL AND coalesce(opened.excerpt,historical.body) IS NOT NULL) OR (m.side='out' AND d.state='sent'))
      ORDER BY m.made DESC,m.ordinal DESC,opened.page DESC LIMIT 5 OFFSET ?`,
      await recallScopes([t.life.scope]),
      ((a.page ?? 1) - 1) * 5,
    );
    const candidates: Candidate[] = [];
    const parts = rows.reverse().map(m => {
      const refs = { ...(m.refs && JSON.parse(m.refs)), ["message:" + m.id]: m.version };
      const incoming = m.side === "in";
      const label = local(m.made) + " " + m.body.slice(0,42);
      if (m.peer === peerOf(t.life.scope)) {
        if (incoming && m.page) candidates.push({kind:"historyLetter",id:m.id,page:m.page,label,refs});
        if (!incoming) candidates.push({kind:"outgoing",id:m.id,label,refs}, {kind:"delivery",id:m.id,label:"原投递 "+m.id,refs});
      }
      const when = incoming ? incomingTime(m,m.read_at) : local(m.made) + " 写下";
      return {text: when + " · " + (incoming ? "好友" : "我") + "〔" + publicMailId(m.id) +
        (m.page ? " 第 " + m.page + " 页" : "") + "〕" + m.body, refs};
    });
    return { candidates, ...fragments(parts,"这里还没有已读的谈话。"), query:true };
  },
  async read_memory(t, a) {
    const m = await one<{ body: string; source: string; made: number; content_version:number }>(
      `SELECT body,source,made,content_version FROM available_memories WHERE scope=ANY(?::text[]) AND id=? AND hidden=0
        AND kind NOT IN ('profile','habit_sample','source_quote') AND (kind NOT IN ('promise','followup','occasion') OR resolved=0) AND (expires IS NULL OR expires>?)`,
      await recallScopes(["public",t.life.scope]),
      a.id,
      t.now,
    );
    if (!m) throw Error("当前视图没有这条记忆");
    const page = a.page ?? 1;
    const characters = Array.from(m.body);
    return {
      candidates:characters.length>page*pageChars?[{kind:"memory",id:a.id,label:"原文下一页",page:page+1,refs:{["memory:"+a.id]:m.content_version}}]:[],
      refs:{["memory:"+a.id]:m.content_version},
      text:
        local(m.made) +
        "〔来源 " +
        (m.source || a.id) +
        "〕" +
        characters.slice((page - 1) * pageChars, page * pageChars).join("") +
        (characters.length > page * pageChars ? "（可翻到下一页）" : ""),
      query: true,
    };
  },
  async recall(t, a) {
    const page = a.page ?? 1;
    const pageSize = Math.min(4, numbers.read(t.state.config).memoryCount);
    const rows = await recall(
      [...new Set(["public", t.life.scope])],
      a.cue,
      t.now,
      [],
      true,
      a.cue,
      page * pageSize,
    );
    const observed = byObservationTime(a.cue);
    const visible = rows.slice((page-1)*pageSize,page*pageSize);
    return {
      candidates:visible.map(m=>({kind:"memory",id:m.id,label:m.body.slice(0,48),refs:{["memory:"+m.id]:m.content_version!}})),
      ...fragments(visible.map(m => ({
        text:local((observed?m.observed_at:m.occurred_at)?.getTime()??m.made)+
          " · "+(m.kind==="historical"?"当时的记录 · ":"")+(observed?"看到 · ":m.time_basis==="received"?"收信 · ":m.time_basis==="platform"?"发信 · ":"")+m.id+" "+m.body.slice(0,320)+"〔来源 "+(m.source||m.id)+"〕",
        refs:{["memory:"+m.id]:m.content_version!},
      })), "这页没找到相关的回忆。"),
      query: true,
    };
  },
  async promises(t, a) {
    const rows = await all<{ id: string; body: string; quote: string; content_version:number }>(
      `SELECT id,body,quote,content_version FROM (${pendingPromises}) p WHERE audience=?
      AND (expires IS NULL OR expires>?) ORDER BY due,made,id LIMIT 8 OFFSET ?`,
      t.life.scope,
      t.now,
      ((a.page ?? 1) - 1) * 8,
    );
    return {
      candidates:rows.map(m=>({kind:"promise",id:m.id,label:m.body.slice(0,48),refs:{["memory:"+m.id]:m.content_version}})),
      ...fragments(rows.map(m=>({text:m.id+" "+m.body+" · "+(m.quote??"有机会再看"),refs:{["memory:"+m.id]:m.content_version}})),texts.read(t.state.config).promiseMissing),
      query: true,
    };
  },
  async remember_promise(t, a) {
    const due = a.due ? dateAt(a.due) : null,
      peer = peerOf(t.life.scope);
    if (
      peer &&
      !(await one(
        `SELECT 1 FROM messages m JOIN deliveries d ON d.id=m.id WHERE m.id=? AND peer=?
      AND side='out' AND m.withheld=0 AND d.state='sent' AND strpos(m.body,?)>0`,
        a.outgoing ?? "",
        peer,
        a.text,
      ))
    )
      throw Error("好友约定需要引用已确认发出的原话");
    const source = a.outgoing ?? t.life.id;
    const m = memory(
      {
        scope: t.life.scope,
        kind: "promise",
        body: a.text,
        quote: a.when,
        due,
        source,
        evidence: JSON.stringify([source]),
      },
      t.now,
    );
    t.writes.push(m.write);
    return { candidates:[{kind:"promise",id:m.row.id,label:a.text}],text: "记下了 " + m.row.id + "，" + a.when + " 再回看。", ref: m.row.id };
  },
  async resolve_promise(t, a) {
    if (
      !(await one(
        `SELECT 1 FROM (${pendingPromises}) p WHERE id=? AND audience=? AND (expires IS NULL OR expires>?)`,
        a.id,
        t.life.scope,
        t.now,
      ))
    )
      throw Error("没有这项未了的约定");
    t.writes.push(stmt("UPDATE memories SET resolved=1 WHERE id=?", a.id));
    return { text: texts.read(t.state.config).promiseConfirmed, ref: a.id };
  },
  works: (t, a) => works(t, a.page ?? 1),
  async edit_work(t, a) {
    const r = await prepareWorkEdit(t.life.scope, { ...a, kind: "writing", action: a.op }, t.now);
    if (r.status === "skipped") throw Error(r.summary);
    t.writes.push(...r.writes);
    return { text: r.summary, ref: r.ref, query: !r.writes.length,candidates:r.ref?[{kind:"work",id:r.ref,label:a.title??r.ref}]:[] };
  },
  async draw(t, a) {
    const job = await queuePainting(t, t.life.scope, a.idea, a.style ?? "", a.work, a.baseArt);
    const candidates:Candidate[]=[{kind:"work",id:job.workId,label:a.idea},{kind:"drawing",id:job.id,label:a.idea,work:job.workId}];
    const notice = job.waiting ? "画具暂时连不上，已留好画稿要求，小屋会稍后重试。" : "";
    if (job.existing) return { candidates,text: "这件作品已有画稿 " + job.id + " 在队列里。" + notice, ref: job.id, query: true };
    if (t.life.scope === "public") record(t, { kind: "draw", description: job.waiting ? "留好了画稿要求，等画具恢复。" : "画稿已排队。" }, undefined, job.id);
    return {
      candidates,
      text: "画稿 " + job.id + " 已排队，作品编号 " + job.workId + "。" + notice,
      ref: job.id,
      status: "queued",
      memory: { kind: "event", source: job.id },
    };
  },
  check_receipt: (t, a) => checkReceipt(t, a.id),
  send_qq: sendQQ,
  async game(t, a) {
    const result = await play(t, a);
    const { game, replay } = result;
    const rules = ["start", "look", "resume"].includes(a.op) ? gameCatalog[game.kind].rules : "";
    const visits = replay && (result.moved || a.op === "resume") && !game.result ? repeatedPosition(replay) : 0;
    const hint = visits > 1
      ? "你和箱子都回到了之前的位置，这个局面已出现 " + visits + " 次。想想从哪一侧能推动箱子，试试不同的路线。"
      : "";
    return {
      text: ["棋局 " + result.save, rules, ...game.board, rules.includes(game.feedback) ? "" : game.feedback,
        game.result, hint].filter(Boolean).join("\n"),
      ref: result.save,
      candidates:[{kind:"game",id:result.save,label:result.game.feedback}],
      query: a.op === "look",
    };
  },
  async arrange(t, a) {
    t.writes.push(...(await arrange(t.state, a)).writes);
    record(t, { kind: "room", description: "调整了小屋里的家具。" });
    return { text: "家具已摆好。", memory: { kind: "event" } };
  },
  async share(t, a) {
    t.state.sharing = a.visibility;
    t.state.shareEpoch = crypto.randomUUID();
    return { text: "公开日常的可见程度已设为" + ({hidden:"隐藏",summary:"仅摘要",detail:"详细内容"})[a.visibility] + "。" };
  },
  async post(t, a) {
    const day = dayOf(t.now);
    if (await one("SELECT 1 FROM daily_posts WHERE day=?", day))
      return { text: texts.read(t.state.config).journalExists, ref: day, status: "skipped", query: true };
    const source = await publicActivity(t.state, a.source);
    if (!source) throw Error("这条活动当前不可引用，请用 look 查看公开日常并选择编号");
    t.writes.push(
      stmt(
        "INSERT INTO daily_posts(day,resident,made,body,evidence,sources) VALUES(?,?,?,?,?,?) ON CONFLICT(day) DO NOTHING",
        day,
        residentId,
        t.now,
        a.text,
        JSON.stringify([source.id]),
        JSON.stringify([{ name: source.label, url: routes.activity + encodeURIComponent(source.id) }]),
      ),
    );
    return { text: texts.read(t.state.config).journalPublished, ref: day, memory: { kind: "event", source: source.id } };
  },
  wait: (t, a) => pause(t, "wait", a),
  rest: (t, a) => pause(t, "rest", a),
  async set_alarm(t, a) {
    return { text: setAlarm(t.state, { op: "set", time: a.time }, t.now), memory: { kind: "event" } };
  },
  async try_sleep(t, a) {
    if (a.wakePeer) {
      if (t.life.scope !== "self" && peerOf(t.life.scope) !== a.wakePeer) throw Error("请选择当前联系人");
      await friend(a.wakePeer);
    }
    t.state.wakePeer = a.wakePeer;
    nowAt(t, "bed");
    t.state.nextAt = t.now + numbers.read(t.state.config).sleepAttemptMinutes * minute;
    t.life.pause = { kind: "settle", scope: t.life.scope, start: t.now, until: t.state.nextAt };
    return { text: (t.state.inBed?"你躺下来":"你在原处")+"试着入睡，身体还醒着。" };
  },
};
export async function act(t: Acting, choice: Choice) {
  if (!Object.hasOwn(catalog, choice.name) || !available(choice.name as ToolName, t.life.scope))
    throw Error("当前受众没有这个工具");
  const name = choice.name as ToolName;
  const args = catalog[name].schema.parse(choice.args);
  // The indexed pair has already been matched and validated above.
  return (handlers[name] as (t: Acting, a: typeof args) => Promise<Receipt>)(t, args);
}
