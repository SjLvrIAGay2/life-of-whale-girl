import type { Statement } from "../db/connection";
import { texts } from "../config/texts.ts";
import { all, one, stmt } from "../db/connection";
import type { Memory } from "../db/memories";
import type { State } from "../content/initial";
import { activityById, experienceLabel, videoPart, type Experience, type GameActivity, type PublicActivity, type Reading, type Visibility } from "../content/activity";
import { gameCatalog, legalMoves, playGame, type Game, type GameCommand } from "./games";
import { isBiliAccountRead, type Observation, type ReadRequest } from "./media/reading";
import { reflectionActivities } from "./reflection";
type Row = { id: string; made: number; until: number; visibility: Visibility; detail: string };
type Turn = { state: State; now: number; writes: Statement[] };
function insertActivity(id:string, made:number, until:number, visibility:Visibility, detail:Experience, readingTarget?:string) {
  return stmt("INSERT INTO activities(id,made,until,visibility,detail) VALUES(?,?,?,?,?)",
    id,made,until,visibility,JSON.stringify({detail,readingTarget}));
}
export function endActivity(t: Turn) {
  if (t.state.currentActivity)
    t.writes.push(
      stmt("UPDATE activities SET until=LEAST(until,?) WHERE id=?", t.now, t.state.currentActivity),
    );
  t.state.currentActivity = undefined;
}
export function record(
  t: Turn,
  detail: Experience,
  visibility?: Visibility,
  id: string = crypto.randomUUID(),
  readingTarget?: string,
) {
  endActivity(t);
  t.state.currentActivity = id;
  t.state.activity = experienceLabel(detail,texts.read(t.state.config));
  const until=detail.kind==="reading" && detail.status && detail.status!=="ok" ? t.now : Math.max(t.now,t.state.nextAt);
  t.writes.push(insertActivity(id,t.now,until,visibility??t.state.sharing??"detail",detail,readingTarget));
  return id;
}

// A successful read inside a cabin object contributes to personal progress. The object owns its public activity.
export function recordObjectReading(t:Turn, request:ReadRequest, result:Observation) {
  if (!request.id || result.status!=="ok" || !["open","subtitles","frames","comments"].includes(request.action)) return;
  const detail=readExperience(request,result);
  if (detail) t.writes.push(insertActivity(crypto.randomUUID(),t.now,t.now,"hidden",detail,request.id));
}
function partLink(url: string, part?: number) {
  if (!part || part < 2) return url;
  try {
    const link = new URL(url);
    link.searchParams.set("p", String(part));
    return link.href;
  } catch { return url; }
}
export function readExperience(q: ReadRequest, result: Observation): Reading | undefined {
  if (isBiliAccountRead(q) || (!result.items.length && result.status==="ok")) return;
  const level = result.level;
  return {
    kind: "reading",
    source: q.source,
    action: q.action,
    level,
    status: result.status,
    nextOffset:result.nextOffset, nextPage:result.nextPage, atEnd:result.atEnd, filteredCount:result.filteredCount, coverage:result.coverage,
    items: result.items
      .slice(0, 8)
      .map(({ id, title, url, body, image }) => ({
        id,
        title,
        url: partLink(url, videoPart({ ...q, level })),
        body: result.status!=="ok" || [
          "title",
          "feed",
          "search_titles",
          "storyboard_available",
          "discussion",
          "filtered_comments",
        ].includes(level)
          ? ""
          : body.slice(0, 3400),
        ...(image ? { image } : {}),
      })),
    ...(q.page || ["subtitles", "frames", "comments"].includes(q.action) ? { page: q.page ?? 1 } : {}),
    ...(["subtitles", "frames"].includes(q.action) || q.offset!==undefined ? { offset: q.offset ?? 0 } : {}),
    ...(q.root ? { root: q.root } : {}),
    ...(result.comments?.length ? { comments: result.comments.slice(0, 24) } : {}),
  };
}
export async function play(t: Turn, command: GameCommand): Promise<GameActivity> {
  const saved =
    command.op === "start"
      ? null
      : await one<{ id: string; position: string }>(
          "SELECT id,position FROM play_saves WHERE kind=? AND (?::text IS NULL OR id=?) ORDER BY updated DESC,ordinal DESC LIMIT 1",
          command.game,
          command.id ?? null,
          command.id ?? null,
        );
  const prior: Game | undefined = saved ? JSON.parse(saved.position) : undefined;
  const game = playGame(prior, command);
  const id = saved?.id ?? crypto.randomUUID();
  const result: GameActivity = { kind: "game", game, save: id, op: command.op };
  if (command.op === "look") return result;

  // Keep a stable activity per game. Never append private moves to a public replay,
  // even if sharing switches back to detail later in the same game.
  const visibility = t.state.sharing ?? "detail";
  const last = saved && await one<Row>(
    `SELECT * FROM activities WHERE detail#>>'{detail,kind}'='game' AND detail#>>'{detail,save}'=?
      ORDER BY ordinal DESC LIMIT 1`, id,
  );
  const previous: GameActivity | undefined = last && last.visibility === visibility
    ? JSON.parse(last.detail).detail : undefined;
  const continuing = last && previous && prior && previous.game.kind === game.kind &&
    previous.game.level === game.level && previous.game.steps === prior.steps &&
    previous.game.board.join("\n") === prior.board.join("\n") &&
    command.op !== "restart" && command.op !== "next";
  const activityId = continuing ? last.id : crypto.randomUUID();
  if (continuing && previous.previousSteps) result.previousSteps = previous.previousSteps;
  if (command.op === "move") {
    result.input = command.move;
    result.moved = game.steps !== prior?.steps;
    const placed = game.moves[prior?.moves.length ?? 0];
    if (placed?.note) placed.origin = activityId;
  }
  if (game.kind === "sokoban") {
    result.replay = (continuing && previous.replay) || {
      start: command.op === "move" ? prior!.board : game.board,
      moves: [],
    };
    if (result.moved && command.move) result.replay.moves.push(command.move);
  }
  t.writes.push(
    stmt(
      "INSERT INTO play_saves(id,kind,updated,position) VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,position=excluded.position",
      id,
      game.kind,
      t.now,
      JSON.stringify(game),
    ),
  );
  if (game.kind === "gomoku" && prior && command.op !== "restart") {
    // Keep the complete save, but only publish the move sequence of this sharing interval.
    const start = prior.steps - (continuing ? previous.game.moves.length : 0);
    if (start > 0) result.game = { ...game, moves: game.moves.slice(start) };
  }
  if (continuing) {
    if (t.state.currentActivity !== activityId) endActivity(t);
    t.state.currentActivity = activityId;
    t.state.activity = experienceLabel(result, texts.read(t.state.config));
    // Updating the row also advances its publication cursor. Preserve remarks and other metadata.
    t.writes.push(stmt(
      "UPDATE activities SET made=?,until=?,detail=jsonb_set(detail,'{detail}',?::jsonb) WHERE id=?",
      t.now, Math.max(t.now, t.state.nextAt), JSON.stringify(result), activityId,
    ));
  } else record(t, result, visibility, activityId);
  return result;
}
function accountContext(value: unknown) {
  const saved=value as Partial<Observation> | null;
  if (!saved || !["history","watch_later"].includes(saved.level??"") || !Array.isArray(saved.items)) return value;
  return {...saved,progressSource:"B站账号历史记录",items:saved.items.map(({playback,...item})=>({...item,accountPlayback:playback}))};
}
export async function leisureContext(state: State) {
  const saves = await all<{ id: string; kind: Game["kind"]; updated: number; position: string }>(
    "SELECT * FROM play_saves ORDER BY updated DESC,ordinal DESC LIMIT 12",
  );
  const recent = await reflectionActivities();
  const bookmarks = await all<{value:string}>("SELECT value FROM channel_state WHERE id LIKE 'reading-progress/%' AND (whale_json(value)#>>'{source}') IN ('bili','heybox') ORDER BY ordinal DESC LIMIT 6");
  return {
    latest: state.lastAction ? accountContext(state.lastResult) : undefined,
    reading: bookmarks.map(row => accountContext(JSON.parse(row.value))),
    recent,
    games: gameCatalog,
    saves: saves.map(({ id, updated, position }) => {
      const g: Game = JSON.parse(position);
      return {
        id,
        kind: g.kind,
        updated,
        level: g.level,
        board: g.board,
        feedback: g.feedback,
        result: g.result,
        paused: g.paused,
        last: g.moves.at(-1),
        legal: legalMoves(g),
      };
    }),
    sharing: state.sharing ?? "detail",
  };
}
async function project(rows: Row[], preference: Visibility, overrides?: State["config"]): Promise<PublicActivity[]> {
  if (preference === "hidden") return [];
  const copy=texts.read(overrides);
  const notes = new Set<string>();
  const result = rows
    .filter((r) => r.visibility !== "hidden")
    .map((row) => {
      const { detail, remark } = JSON.parse(row.detail) as { detail: Experience; remark?: string };
      const full = preference === "detail" && row.visibility === "detail";
      if (detail.kind==="reading" && detail.status && detail.status!=="ok") {
        detail.items=detail.items.map(({id,title,url})=>({id,title,url,body:""}));
        delete detail.comments;
      }
      if (full && detail.kind === "reading" && detail.action === "archive")
        for (const item of detail.items) item.url = partLink(item.url, videoPart(detail));
      if (full && detail.kind === "game")
        for (const move of detail.game.moves) if (move.origin) notes.add(move.origin);
      return {
        id: row.id,
        made: row.made,
        until: row.until,
        kind: detail.kind,
        label: experienceLabel(detail,copy),
        ...(full ? { detail, ...(remark ? { remark } : {}) } : {}),
      };
    });
  const visible = new Set(
    notes.size
      ? (
          await all<{ id: string }>(
            "SELECT id FROM activities WHERE visibility='detail' AND id IN (SELECT value FROM jsonb_array_elements_text(?::jsonb))",
            JSON.stringify([...notes]),
          )
        ).map((r) => r.id)
      : [],
  );
  for (const a of result)
    if (a.detail?.kind === "game") {
      for (const move of a.detail.game.moves) {
        if (move.origin && !visible.has(move.origin)) delete move.note;
        delete move.origin;
      }
    }
  const drawingIds=result.filter(a=>a.kind==="draw").map(a=>a.id);
  if (drawingIds.length) {
    const paintings=await all<{id:string;state:string;art:string|null;title:string|null}>(`SELECT a.id,min(j.state) AS state,min(d.id) AS art,min(d.title) AS title
      FROM activities a JOIN art_jobs j ON j.peer IS NULL AND j.scope='public'
        AND (j.id=a.id OR (j.made=a.made AND NOT EXISTS(SELECT 1 FROM art_jobs exact WHERE exact.id=a.id)
          AND (SELECT count(*) FROM art_jobs same WHERE same.made=a.made AND same.scope='public' AND same.peer IS NULL)=1
          AND (SELECT count(*) FROM activities same WHERE same.made=a.made AND (same.detail#>>'{detail,kind}')='draw')=1))
      JOIN works w ON w.id=j.work AND w.scope='public' AND w.state<>'hidden'
      LEFT JOIN visible_drawings d ON d.id=j.art AND d.scope='public' AND j.state='done'
      WHERE a.id IN (SELECT value FROM jsonb_array_elements_text(?::jsonb))
      GROUP BY a.id HAVING count(*)=1`,JSON.stringify(drawingIds));
    const byId=new Map(paintings.map(p=>[p.id,p]));
    const labels:Record<string,string>={done:"完成了一幅画。",failed:"这次画稿未能完成。",paused:"暂时搁下了画稿。",cancelled:"取消了这次绘画。"};
    for (const a of result) {
      const p=byId.get(a.id);
      if(!p) continue;
      a.label=labels[p.state]??a.label;
      if(a.detail?.kind==="draw") {
        a.detail.description=a.label;
        if(p.title && p.art) { a.detail.title=p.title; a.detail.art=p.art; }
      }
    }
  }
  return result;
}
export async function activityPage(state: State, offset: number, limit: number) {
  if (state.sharing === "hidden") return [];
  const rows = await all<Row>(
    "SELECT * FROM activities WHERE visibility<>'hidden' ORDER BY made DESC,ordinal DESC LIMIT ? OFFSET ?",
    limit,
    offset,
  );
  return project(rows, state.sharing ?? "detail",state.config);
}
export async function publicActivity(state: State, id: string) {
  if (state.sharing === "hidden") return;
  const row = await one<Row>("SELECT * FROM activities WHERE id=? AND visibility<>'hidden'", id) ??
    await one<Row>(`SELECT * FROM activities WHERE visibility='detail' AND detail#>>'{detail,kind}'='game'
      AND jsonb_exists(detail#>'{detail,previousSteps}',?)`, id);
  if (row) return activityById(await project([row], state.sharing ?? "detail",state.config), id);
}
export async function activityArchive(state: State, cursor: number, limit: number) {
  const rows =
    state.sharing === "hidden"
      ? []
      : await all<Row & { position: number }>(
          "SELECT ordinal AS position,* FROM activities WHERE visibility<>'hidden' AND ordinal>? ORDER BY ordinal LIMIT ?",
          cursor,
          limit + 1,
        );
  const more = rows.length > limit;
  if (more) rows.pop();
  return {
    items: await project(rows, state.sharing ?? "detail",state.config),
    cursor: rows.at(-1)?.position ?? cursor,
    more,
  };
}
export async function publicActivities(state: State, pins: string[] = []) {
  if (state.sharing === "hidden") return [];
  const rows = await all<Row>(
    `SELECT * FROM activities WHERE id IN
    (SELECT id FROM activities WHERE visibility<>'hidden' ORDER BY made DESC,ordinal DESC LIMIT 48)
    OR id IN (SELECT value FROM jsonb_array_elements_text(?::jsonb)) ORDER BY made DESC,ordinal DESC`,
    JSON.stringify(pins),
  );
  return project(rows, state.sharing ?? "detail",state.config);
}
// Old observation memories have a structured first line followed by title and observed text.
export function legacyReading(
  m: Pick<Memory, "body" | "category" | "source" | "details">,
): Experience | undefined {
  const [head, title, ...lines] = m.body.split("\n");
  const match = /^(news|bili|heybox) \/ ([a-z_]+) · (.+)$/.exec(head);
  if (!match || !title || !/^https:\/\//.test(m.source)) return;
  let p: { page?: number; offset?: number } = {};
  try {
    p = JSON.parse(m.details || "{}") ?? {};
  } catch {
    /* An early memory can lack structured progress. */
  }
  const level = m.category || match[2];
  const comments = lines.flatMap((line) => {
    const c = /^评论 #(\S+) · (.+)$/.exec(line);
    return c ? [{ id: c[1], text: c[2], parent: "" }] : [];
  });
  return {
    kind: "reading",
    source: match[1] as Reading["source"],
    action: "archive",
    level,
    items: [
      { id: match[3], title, url: m.source, body: lines.filter((l) => !l.startsWith("评论 #")).join("\n") },
    ],
    ...(Number.isInteger(p.page) ? { page: p.page } : {}),
    ...(Number.isInteger(p.offset) ? { offset: p.offset } : {}),
    ...(comments.length ? { comments } : {}),
  };
}
