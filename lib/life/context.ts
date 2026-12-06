import { all, one, stmt, transaction } from "../../db/connection";
import type { Note } from "./awake";

export type SourceRefs = Record<string, number>;
export type Fragment = { text: string; refs: SourceRefs };

export function combineRefs(items: SourceRefs[]): SourceRefs {
  const refs: SourceRefs = {};
  for (const item of items) for (const [id, version] of Object.entries(item)) {
    if (refs[id] !== undefined && refs[id] !== version) throw Error("记忆出处已改变");
    refs[id] = version;
  }
  return refs;
}
export function fragments(parts: Fragment[], empty: string): Note {
  return { text: parts.map(p => p.text).join("\n") || empty, refs: combineRefs(parts.map(p => p.refs)), fragments: parts };
}
export function fence(refs: SourceRefs) {
  return stmt("SELECT require_sources(?::jsonb)", JSON.stringify(refs));
}
export function frame(session: string, kind: string, scope: string, now: number, turn: number, attempt: number,
                      payload: unknown, refs: SourceRefs = {}) {
  return stmt("SELECT append_frame(?,?,?,?,?,?,?::jsonb,?::jsonb)",session,kind,scope,now,turn,attempt,JSON.stringify(payload),JSON.stringify(refs));
}
export function beginAttempt(
  session: string,
  scope: string,
  now: number,
  turn: number,
  body: unknown,
  messageRefs: SourceRefs[],
  messageFragments: (Fragment[] | null)[],
  window: {
    window: number;
    margin: number;
    output: number;
    budget: number;
    estimatedInput: number;
    tools?: { policy: string; count: number; bytes: number; originalCount: number; originalBytes: number };
  },
  bindings?: unknown,
) {
  return transaction(async () => {
    const sessionRow = await one(
      "SELECT id FROM life_sessions WHERE id=? AND ended IS NULL FOR UPDATE",
      session,
    );
    if (!sessionRow) throw Error("清醒会话已经结束");
    const last = await one<{ n: number }>(
      "SELECT coalesce(max(attempt_no),0)+1 AS n FROM life_context_frames WHERE session_id=? AND turn_no=? AND kind='request'",
      session,
      turn,
    );
    await frame(
      session,
      "request",
      scope,
      now,
      turn,
      last!.n,
      { body, messageRefs, messageFragments, window, bindings },
      combineRefs(messageRefs),
    ).run();
    return last!.n;
  });
}

type Part = {kind:string;scope:string;at:number;turn_no:number;attempt_no:number;part_no:number;payload:string};
export async function replaySnapshot(session: string, view: string | null) {
  // null is reserved for the resident's internal recovery command.
  return transaction(async () => {
    const snapshot = await one<{part_count:number;checksum:string;valid:boolean}>(
      "SELECT h.*,checksum=snapshot_digest(session_id) AS valid FROM life_context_snapshots h WHERE session_id=?",session);
    if (!snapshot) return null;
    const bad = await one("SELECT 1 FROM life_context_snapshot_parts WHERE session_id=? AND checksum<>block_digest(kind,scope,at,turn_no,attempt_no,payload,refs) LIMIT 1",session);
    const total = await one<{n:number}>("SELECT count(*) n FROM life_context_snapshot_parts WHERE session_id=?",session);
    if (bad || !snapshot.valid || total?.n!==snapshot.part_count) throw Error("快照校验失败");
    const rows = await all<Part>(`SELECT session_id,part_no,kind,scope,at,turn_no,attempt_no,checksum,
      project_context_part(kind,payload,refs,?) AS payload,
      (SELECT coalesce(jsonb_object_agg(s.id,r.value),'{}') FROM jsonb_each(refs) r JOIN sources s ON s.id=r.key
        WHERE ?::text IS NULL OR scope_allows(?,s.scope)) AS refs FROM life_context_snapshot_parts p WHERE session_id=?
      AND (?::text IS NULL OR (scope_allows(?,scope) AND scope<>'internal' AND refs_current(refs)))
      ORDER BY part_no`,view,view,view,session,view,view);
    const parts = rows.map(row => {
      const payload = JSON.parse(row.payload);
      if (view && row.kind==="log" && payload.kind==="turn" && payload.scope!==view && !["public","body"].includes(payload.scope))
        return {...row,payload:{...payload,data:{text:payload.data.text,call:payload.data.call}}};
      return {...row,payload};
    });
    return {snapshot,parts};
  },true);
}
