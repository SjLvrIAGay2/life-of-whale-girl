import { all, db, one, stmt } from "../../db/connection";
import { memory } from "../../db/memories";
import { record } from "../activities";
import { beginSleep } from "../sleep";
import { accrue, local, log, type Acting, type ActionLog, type LogRow, type Note } from "./awake";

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
  t.writes.push(
    log(life.id, now, "end", "self", { text, memory: { kind: "event" } }),
    // Snapshot world rows inside the same transaction as sleep. A racing QQ receipt
    // then belongs unambiguously to one side of the handoff.
    stmt(
      `UPDATE life_sessions SET ended=?,reason=?,handoff=json_set(?,
      '$.bookmarks',json((SELECT json_group_array(json_object('id',id,'position',position)) FROM life_bookmarks)),
      '$.works',json((SELECT json_group_array(json_object('id',id,'state',state,'next',next)) FROM works WHERE state<>'hidden')),
      '$.jobs',json((SELECT json_group_array(json_object('id',id,'state',state,'art',art)) FROM art_jobs WHERE state NOT IN ('done','failed'))),
      '$.promises',json((SELECT json_group_array(json_object('id',id,'scope',scope,'due',due,'quote',quote)) FROM memories
        WHERE kind='promise' AND resolved=0 AND hidden=0)),
      '$.outbox',json((SELECT json_group_array(json_object('id',m.id,'peer',m.peer,'art',m.art,'state',coalesce(d.state,'queued')))
        FROM messages m LEFT JOIN deliveries d ON d.id=m.id WHERE m.side='out' AND coalesce(d.state,'queued') IN
        ('queued','preparing','sending','retry','unknown'))))
      WHERE id=? AND ended IS NULL`,
      now,
      reason,
      JSON.stringify(handoff),
      life.id,
    ),
  );
  // The previous physiological episode has ended, even if she never got out of bed.
  delete state.sleepSession;
  await beginSleep(state, now, state.sharing ?? "detail");
  if (reason === "overwork") state.sleepSession!.learn = false;
  state.place = "bed";
  state.sleepId = life.id;
  record(t, { kind: "sleep", description: "在床上睡觉。" });
  delete state.life;
}

// One bounded, restartable pass. Archive rows remain immutable. The source ID and cursor
// commit with the derived evidence, so two memory workers can safely overlap.
export async function recycleSleep(at = Date.now(), limit = 16) {
  const session = await one<{ id: string; memory_cursor: number }>(
    "SELECT id,memory_cursor FROM life_sessions WHERE ended IS NOT NULL AND recycled IS NULL ORDER BY ended,rowid LIMIT 1",
  );
  if (!session) return false;
  const count = Math.max(1, Math.min(limit, 32));
  const rows = await all<LogRow>(
    "SELECT * FROM life_log WHERE session=? AND seq>? ORDER BY seq LIMIT ?",
    session.id,
    session.memory_cursor,
    count,
  );
  const writes: D1PreparedStatement[] = [];
  for (const row of rows) {
    const data: Note & Partial<ActionLog> = JSON.parse(row.data);
    if (!data.memory) continue;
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
      `UPDATE life_sessions SET memory_cursor=max(memory_cursor,?),
    recycled=CASE WHEN NOT EXISTS(SELECT 1 FROM life_log WHERE session=? AND seq>?) THEN coalesce(recycled,?) ELSE recycled END WHERE id=?`,
      cursor,
      session.id,
      cursor,
      at,
      session.id,
    ),
  );
  await db().batch(writes);
  return true;
}
