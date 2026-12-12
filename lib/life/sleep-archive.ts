import type { Statement } from "../../db/connection";
import { all, batch, one, stmt, transaction } from "../../db/connection";
import { numbers } from "../../config/numbers";
import { frame } from "./context";
import { memory } from "../../db/memories";
import { record } from "../activities";
import { beginSleep } from "../sleep";
import { accrue, local, log, type Acting, type ActionLog, type LogRow, type Note } from "./awake";

// Only committed actions and observed results can become a wake-up note. A new
// session should not keep repeating the same (or an older) piece of progress.
export async function lastProgress(at: number, days = numbers.defaults.progressHistoryDays): Promise<Note | undefined> {
  const row = await one<{ seq: number; at: number; summary: string; refs: string }>(`
    SELECT l.seq,l.at, CASE
      WHEN l.data->>'name'='site_publish' THEN '网站改动已经发布。'
      WHEN l.data->>'name'='post' THEN '已写下当天的公开动态。'
      WHEN picture.id IS NOT NULL THEN '在书桌看到了完成的画稿《'||left(d.title,72)||'》。'
      WHEN b.id IS NOT NULL THEN '读完《'||b.title||'》第 '||(l.data#>>'{reading,part}')||' 段。'
      ELSE left(split_part(l.data->>'text',chr(10),1),160) END summary,
      coalesce(l.data->'refs','{}') || jsonb_build_object(s.id,s.version) ||
      CASE WHEN picture.id IS NOT NULL THEN jsonb_build_object(picture.id,picture.version)
        WHEN w.id IS NOT NULL THEN jsonb_build_object(w.id,w.version)
        WHEN book.id IS NOT NULL THEN b.evidence || jsonb_build_object(book.id,book.version)
        ELSE '{}'::jsonb END AS refs
    FROM life_log l JOIN life_sessions e ON e.id=l.session
    JOIN sources s ON s.id='log:life/'||l.session||'/'||l.seq AND s.status='active'
    LEFT JOIN life_events ev ON ev.id=l.data#>>'{memory,source}' AND ev.kind='drawing' AND ev.detail='done'
    LEFT JOIN art_jobs job ON job.id=ev.ref AND job.state='done' AND job.scope=ev.scope
    LEFT JOIN visible_drawings d ON d.id=job.art AND d.scope=job.scope AND d.scope IN ('self','public')
    LEFT JOIN sources picture ON picture.id='drawing:'||d.id AND picture.status='active' AND picture.scope=d.scope
    LEFT JOIN works work ON l.data->>'name'='edit_work' AND work.id=l.data->>'ref' AND work.scope=s.scope
      AND work.state IN ('active','done') AND coalesce(l.data#>>'{args,op}','') NOT IN ('shelve','resume')
    LEFT JOIN sources w ON w.id='work:'||work.id AND w.status='active' AND w.scope=s.scope
    LEFT JOIN life_bookmarks b ON b.id=l.data#>>'{reading,book}' AND b.scope=s.scope AND refs_current(b.evidence)
      AND (l.data#>>'{reading,part}')::int BETWEEN 1 AND b.position
    LEFT JOIN sources book ON book.id='book:'||b.id AND book.status='active' AND book.scope=b.scope
    WHERE l.at BETWEEN ? AND ? AND e.ended<=? AND l.scope IN ('self','public')
      AND l.seq > coalesce((SELECT max((data->>'openingProgress')::bigint) FROM life_log
        WHERE kind='sense' AND data->>'openingProgress' IS NOT NULL),0)
      AND s.scope IN ('self','public') AND l.data->'redacted' IS NULL AND refs_current(coalesce(l.data->'refs','{}'))
      AND coalesce(l.data->>'status','done') IN ('done','started') AND (
        (l.kind='turn' AND (l.data->>'name' IN ('site_publish','post') OR w.id IS NOT NULL)
          AND coalesce((l.data->>'query')::boolean,false)=false)
        OR (l.kind='sense' AND (picture.id IS NOT NULL OR book.id IS NOT NULL
          -- Older observations only stored the receipt and its excerpt.
          OR (l.data->'reading' IS NULL AND l.data#>>'{memory,kind}'='observation'
            AND l.data->>'text' LIKE '阅读回执 · %读完《%'))))
    ORDER BY l.at DESC,l.seq DESC LIMIT 1`, at - days * 86400000, at, at);
  if (row) return {
    openingProgress: row.seq,
    text: local(row.at) + " 留下的进度 · " + row.summary,
    refs: JSON.parse(row.refs),
  };
}

export async function seal(
  t: Acting,
  reason: "overwork" | "sleep" | "dozed",
  budget?: { input: number; budget: number },
) {
  if (reason === "overwork") {
    t.now = Math.max(t.now, t.clock());
    accrue(t.state,t.now);
  }
  const { state, life, now } = t;
  const handoff = {
    last: state.lastAction,
    lastScope: state.lastActionScope,
    pause: life.pause,
    place: state.place,
    alarms: state.alarms ?? {},
    budget,
  };
  const text =
    local(now) +
    (reason === "overwork"
      ? " · 窗口已到红线，身体确认因过劳入睡。"
      : reason === "dozed"
        ? " · 休息途中睡着了。"
        : " · 身体确认睡着了。");
  if (budget) t.writes.push(frame(life.id,"not_sent",life.scope,now,life.turns+1,0,budget));
  t.writes.push(
    log(life.id, now, "end", "self", { text, memory: { kind: "event" } }),
    stmt(`UPDATE life_sessions SET handoff=?::jsonb || jsonb_build_object(
      'bookmarks',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'position',position) ORDER BY id),'[]') FROM life_bookmarks),
      'works',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'state',state,'next',next) ORDER BY id),'[]') FROM works WHERE state<>'hidden'),
      'jobs',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'state',state,'art',art) ORDER BY id),'[]') FROM art_jobs WHERE state NOT IN ('done','failed')),
      'promises',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',id,'scope',scope,'due',due,'quote',quote) ORDER BY id),'[]') FROM available_memories WHERE kind='promise' AND resolved=0),
      'outbox',(SELECT coalesce(jsonb_agg(jsonb_build_object('id',m.id,'peer',m.peer,'art',m.art,'state',coalesce(d.state,'queued')) ORDER BY m.ordinal),'[]')
        FROM messages m LEFT JOIN deliveries d ON d.id=m.id WHERE m.side='out' AND coalesce(d.state,'queued') IN ('queued','preparing','sending','retry','unknown')))
      WHERE id=? AND ended IS NULL`, JSON.stringify(handoff),life.id),
    stmt(`SELECT append_frame(id,'handoff','internal',?, ?,0,handoff,coalesce((
      SELECT jsonb_object_agg(id,version) FROM sources WHERE status='active' AND id IN (
        SELECT key FROM life_context_frames f CROSS JOIN LATERAL jsonb_object_keys(f.refs) key WHERE f.session_id=life_sessions.id
        UNION SELECT 'memory:'||id FROM available_memories WHERE kind='promise' AND resolved=0)), '{}'))
      FROM life_sessions WHERE id=?`,now,life.turns,life.id),
    stmt("UPDATE life_sessions SET ended=?,reason=? WHERE id=? AND ended IS NULL",now,reason,life.id),
    stmt("SELECT seal_context(?)",life.id),
  );
  // The previous physiological episode has ended, even if she never got out of bed.
  delete state.sleepSession;
  await beginSleep(state, now, state.sharing ?? "detail");
  if (reason === "overwork") state.sleepSession!.learn = false;

  state.sleepId = life.id;
  record(t, { kind: "sleep", description: state.inBed?"在床上睡觉。":"在原处睡着了。" });
  for(const screen of Object.values(state.deviceScreens??{})){screen.app="locked"; screen.version++;}
  delete state.life;
}

// One bounded, restartable pass. Archive rows remain immutable. The source ID and cursor
// commit with the derived evidence, so two memory workers can safely overlap.
export async function recycleSleep(at = Date.now(), limit = 16) {
  return transaction(async () => {
  const session = await one<{ id: string; memory_cursor: number }>(
    "SELECT id,memory_cursor FROM life_sessions WHERE ended IS NOT NULL AND recycled IS NULL ORDER BY ended,ordinal LIMIT 1 FOR UPDATE SKIP LOCKED",
  );
  if (!session) return false;
  const count = Math.max(1, Math.min(limit, 32));
  const rows = await all<LogRow>(
    "SELECT * FROM life_log WHERE session=? AND seq>? ORDER BY seq LIMIT ?",
    session.id,
    session.memory_cursor,
    count,
  );
  const writes: Statement[] = [];
  for (const row of rows) {
    const data: Note & Partial<ActionLog> = JSON.parse(row.data);
    if (!data.memory || !(await one("SELECT 1 FROM sources WHERE id=? AND status='active'", "log:life/"+session.id+"/"+row.seq))) continue;
    const source = "life/" + session.id + "/" + row.seq;
    const scope = data.resultScope ?? row.scope;
    writes.push(
      memory(
        {
          id: data.memory.id ?? source,
          scope: scope === "body" ? "self" : scope,
          kind: data.memory.kind,
          category: data.memory.category,
          body: data.text,
          source: data.memory.source ?? source,
          evidence: JSON.stringify([source, ...(data.memory.evidence ?? [])]),
          details: JSON.stringify({ session: session.id, sequence: row.seq, learn: data.memory.learn }),
        },
        row.at,
      ).write,
    );
  }
  const cursor = rows.at(-1)?.seq ?? session.memory_cursor;
  writes.push(
    stmt(
      `UPDATE life_sessions SET memory_cursor=greatest(memory_cursor,?),
    recycled=CASE WHEN NOT EXISTS(SELECT 1 FROM life_log WHERE session=? AND seq>?) THEN coalesce(recycled,?) ELSE recycled END WHERE id=?`,
      cursor,
      session.id,
      cursor,
      at,
      session.id,
    ),
  );
  writes.push(stmt(`UPDATE memory_tasks SET progress=?,status=CASE WHEN s.recycled IS NULL THEN 'ready' ELSE 'done' END
    FROM life_sessions s WHERE s.id=? AND memory_tasks.id='archive/'||s.id`,cursor,session.id));
  await batch(writes);
  return true;
  });
}
