import { lifeErrors } from "../../config/texts/errors.ts";
import { texts } from "../../config/texts";
import { drawingReview } from "../../config/prompts/tasks";
import { numbers } from "../../config/numbers";
import { residentId } from "../../content/initial";
import { batch, db, one, stmt, transaction } from "../../db/connection";
import { house } from "../../db/resident";
import { think } from "../model";
import { drawImage, DrawingRequestError } from "../atelier";
import { failureReason } from "../diagnostics";
import { newWork, workStep } from "../works";
import { clip, siteScope, privateScope, type Turn, remember } from "./turn";

async function paint(t: Turn, scope: string, idea: string, style: string, work: string, baseArt?: string) {
  const started = Date.now();
  let previous: Uint8Array<ArrayBuffer> | undefined;
  if (baseArt) {
    const pic = await one<{ png: number[] | Uint8Array | null; svg: string }>(
      "SELECT png,svg FROM visible_drawings WHERE id=? AND scope IN ('public',?)",
      baseArt,
      scope,
    );
    if (!pic) throw Error(lifeErrors.missingOriginal);
    previous = pic.png
      ? Uint8Array.from(pic.png)
      : Uint8Array.from(await (await import("../png")).renderPNG(pic.svg));
  }
  let png = await drawImage(
    idea,
    style,
    t.now,
    previous ? { image: previous, instruction: idea } : undefined,
    undefined,
    t.state.config,
  );
  const draft = png;
  let title = clip(idea, 60) || texts.read(t.state.config).drawingTitle;
  try {
    const review = await think(
      drawingReview,
      { idea },
      t.now,
      "activity",
      "data:image/png;base64," + Buffer.from(png).toString("base64"),
      "drawing_review",
    );
    title = clip(review.title, 60) || title;
    const instruction = clip(review.revision, numbers.read(t.state.config).drawingReviewChars);
    if (instruction)
      png = await drawImage(idea, style, t.now, { image: png, instruction }, undefined, t.state.config);
  } catch (error) {
    remember(
      t,
      scope === siteScope ? privateScope : scope,
      "access",
      "动作 绘画复核或修订 未完成，已保留初稿，原因 " + failureReason(error) + "。",
    );
  }
  t.now += Math.max(0, Date.now() - started);
  const id = crypto.randomUUID();
  t.writes.push(
    stmt(
      "INSERT INTO drawings(id,made,scope,title,svg,png) VALUES(?,?,?,?,'',?)",
      id,
      t.now,
      scope,
      title,
      png,
    ),
  );
  const record = remember(t, scope, "drawing", "画了《" + title + "》", {
    source: "/picture/" + id,
  });
  if (draft !== png) {
    const draftId = crypto.randomUUID();
    t.writes.push(
      stmt(
        "INSERT INTO drawings(id,made,scope,title,svg,png) VALUES(?,?,?,?,'',?)",
        draftId,
        t.now,
        scope,
        title + " · 初稿",
        draft,
      ),
      workStep(work, scope, t.now, "初稿", { art: draftId, level: "draft" }),
    );
  }
  t.writes.push(
    workStep(work, scope, t.now, title, { evidence: record.id, art: id, level: "drawing" }),
  );
  return id;
}
type ArtJob = { id: string; scope: string; work: string; idea: string; style: string; attempts: number };
const transportRetryKey = "art-transport-retry-at";
const offlineBackoffMinutes = [5, 15, 30];
const offline = (detail?: string | null) => /^(ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|TimeoutError|UND_ERR_(CONNECT_TIMEOUT|HEADERS_TIMEOUT|BODY_TIMEOUT|SOCKET))$/.test(detail ?? "");
// Drawing results are joined when a diary entry is read. Publish the new cursor
// even when the original request has already left the recent activities list.
function publishDrawing(id:string) {
  return stmt("UPDATE activities SET detail=detail WHERE id=? AND visibility<>'hidden' AND detail#>>'{detail,kind}'='draw'",id);
}

export function drawingStatus(state: string, detail?: string | null) {
  if (offline(detail) && (state === "failed" || state === "pending"))
    return state === "pending" ? "画具暂时连不上，画稿要求已保留，小屋会稍后重试。"
      : "上次画具没连上，画稿要求已保留。想继续时可以回到原作续画。";
  const labels: Record<string, string> = { pending: "已排队", running: "绘制中", done: "已完成", failed: "未能完成，画稿要求已保留", paused: "已暂存", cancelled: "已取消" };
  return labels[state] ?? state;
}
export async function queuePainting(
  t: Turn,
  scope: string,
  idea: string,
  style: string,
  workId?: string,
  baseArt?: string,
) {
  if (baseArt && !(await one("SELECT 1 FROM visible_drawings WHERE id=? AND scope IN ('public',?)", baseArt, scope)))
    throw Error("当前创作范围没有这张参考图");
  const retry = await one<{ value: string }>("SELECT value FROM channel_state WHERE id=?", transportRetryKey);
  const retryAt = Math.max(t.now, Number(retry?.value ?? 0));
  const waiting = retryAt > t.now;
  if (workId) {
    if (
      !(await one(
        "SELECT 1 FROM works WHERE scope=? AND id=? AND kind='drawing' AND state IN ('active','done')",
        scope,
        workId,
      ))
    )
      throw Error("当前范围没有这件可续画的作品");
    const pending = await one<{ id: string }>(
      "SELECT id FROM art_jobs WHERE work=? AND scope=? AND state IN ('pending','running')",
      workId,
      scope,
    );
    if (pending) return { id: pending.id, workId, existing: true, waiting };
    baseArt ??= (
      await one<{ art: string }>(
        "SELECT art FROM work_steps WHERE work=? AND art IS NOT NULL ORDER BY level IS NOT DISTINCT FROM 'reference',made DESC,ordinal DESC LIMIT 1",
        workId,
      )
    )?.art;
    t.writes.push(stmt("UPDATE works SET state='active',updated=? WHERE id=?", t.now, workId));
  } else {
    const same = await one<{ id: string; work: string }>(`SELECT j.id,j.work FROM art_jobs j
      LEFT JOIN channel_state b ON b.id='art-base/'||j.id
      WHERE j.scope=? AND j.idea=? AND j.style=? AND j.peer IS NULL AND j.state IN ('pending','running')
        AND b.value IS NOT DISTINCT FROM ? ORDER BY j.ordinal LIMIT 1`, scope, idea, style, baseArt ?? null);
    if (same) return { id: same.id, workId: same.work, existing: true, waiting };
    const work = newWork(scope, idea, "drawing", "画第一稿", t.now);
    t.writes.push(work.write);
    workId = work.id;
  }
  const id = crypto.randomUUID();
  t.writes.push(
    stmt(
      "INSERT INTO art_jobs(id,scope,work,idea,style,state,made,due) VALUES(?,?,?,?,?,'pending',?,?)",
      id,
      scope,
      workId,
      idea,
      style,
      t.now,
      retryAt,
    ),
  );
  if (baseArt) t.writes.push(stmt("INSERT INTO channel_state VALUES(?,?)", "art-base/" + id, baseArt));
  return { id, workId, existing: false, waiting };
}
const paintings = new WeakMap<ReturnType<typeof db>, Promise<string>>();
export function processPainting(now = Date.now()) {
  const pool = db();
  let painting = paintings.get(pool);
  if (!painting) {
    painting = runPainting(now).finally(() => paintings.delete(pool));
    paintings.set(pool, painting);
  }
  return painting;
}
async function runPainting(now: number) {
  const lease = crypto.randomUUID();
  const job = await one<ArtJob>(`WITH next_job AS (
    SELECT j.id FROM art_jobs j JOIN works w ON w.id=j.work AND w.scope=j.scope
    WHERE j.state IN ('pending','running') AND j.due<=? AND w.state='active'
      AND coalesce((SELECT value FROM channel_state WHERE id=?),'0')::bigint<=?
    ORDER BY j.due,j.made,j.ordinal LIMIT 1 FOR UPDATE OF j SKIP LOCKED
  ) UPDATE art_jobs j SET lease=?,state='running',due=?,attempts=attempts+1
    FROM next_job n WHERE j.id=n.id RETURNING j.id,j.scope,j.work,j.idea,j.style,j.attempts`,
    now,transportRetryKey,now,lease,now+numbers.defaults.drawingLeaseMs);
  if (!job) return "idle";
  const started = Date.now();
  const t: Turn = { state: (await house(now)).state, now, writes: [], newMem: [] };
  const base = await one<{ value: string }>(
    "SELECT value FROM channel_state WHERE id=?",
    "art-base/" + job.id,
  );
  let art: string;
  try {
    art = await paint(t, job.scope, job.idea, job.style, job.work, base?.value);
  } catch (error) {
    const detail = failureReason(error);
    const disconnected = offline(detail);
    const temporary = disconnected || (error instanceof DrawingRequestError &&
      (error.status === 408 || error.status === 429 || error.status >= 500));
    const status = temporary && job.attempts < offlineBackoffMinutes.length ? "pending" : "failed";
    const at = now + Math.max(0, Date.now() - started);
    const retryMinutes = disconnected
      ? offlineBackoffMinutes[Math.min(job.attempts,offlineBackoffMinutes.length)-1]
      : job.attempts;
    const retryAt = at + retryMinutes * 60000;
    return transaction(async () => {
      const saved = await stmt(
        "UPDATE art_jobs SET state=?,detail=?,due=?,lease=NULL WHERE id=? AND state='running' AND lease=?",
        status, detail, status === "pending" ? retryAt : at, job.id, lease,
      ).run();
      if (!saved.changes) return "cancelled";
      if (disconnected) await stmt(`INSERT INTO channel_state(id,value) VALUES(?,?)
        ON CONFLICT(id) DO UPDATE SET value=greatest(channel_state.value::bigint,excluded.value::bigint)::text`,
        transportRetryKey, String(retryAt)).run();
      if (status === "failed") {
        if((await publishDrawing(job.id).run()).changes)
          await stmt("UPDATE resident SET revision=revision+1 WHERE id=?",residentId).run();
        await stmt(`INSERT INTO life_events(id,kind,ref,scope,at,detail)
          VALUES(?,'drawing',?,?,?,?) ON CONFLICT DO NOTHING`,
          "drawing/" + job.id + "/failed", job.id, job.scope, at, disconnected ? "unavailable" : "failed").run();
      }
      return status;
    });
  }

  return transaction(async () => {
    const owned = await one(`SELECT 1 FROM art_jobs j JOIN works w ON w.id=j.work AND w.scope=j.scope
      WHERE j.id=? AND j.lease=? AND j.state='running' AND w.state='active' FOR UPDATE OF j,w`, job.id, lease);
    if (!owned) return "cancelled";
    if (base && !await one("SELECT 1 FROM visible_drawings WHERE id=? AND scope IN ('public',?)",base.value,job.scope)) {
      await stmt("UPDATE art_jobs SET state='cancelled',lease=NULL WHERE id=?",job.id).run();
      if((await publishDrawing(job.id).run()).changes)
        await stmt("UPDATE resident SET revision=revision+1 WHERE id=?",residentId).run();
      return "cancelled";
    }
    await batch([
      stmt("UPDATE resident SET revision=revision+1 WHERE id=?", residentId),
      ...t.writes,
      stmt("UPDATE art_jobs SET state='done',art=?,due=?,lease=NULL,detail='' WHERE id=?", art, t.now, job.id),
      publishDrawing(job.id),
      stmt("UPDATE works SET state='done',next='',updated=? WHERE id=?", t.now, job.work),
      stmt("INSERT INTO life_events(id,kind,ref,scope,at,detail) VALUES(?,'drawing',?,?,?,'done')",
        "drawing/" + job.id + "/done", job.id, job.scope, t.now),
    ]);
    return "done";
  });
}
