import { lifeErrors } from "../../config/texts/errors.ts";
import { texts } from "../../config/texts";
import { drawingReview } from "../../config/prompts/tasks";
import { numbers } from "../../config/numbers";
import { residentId } from "../../content/initial";
import { batch, one, stmt } from "../../db/connection";
import { house } from "../../db/resident";
import { think } from "../model";
import { drawImage } from "../atelier";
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
    stmt("UPDATE works SET updated=?,next='' WHERE id=? AND scope=? AND state='active'", t.now, work, scope),
  );
  return id;
}
type ArtJob = { id: string; scope: string; work: string; idea: string; style: string; attempts: number };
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
    if (pending) return { id: pending.id, workId, existing: true };
    baseArt ??= (
      await one<{ art: string }>(
        "SELECT art FROM work_steps WHERE work=? AND art IS NOT NULL ORDER BY level IS NOT DISTINCT FROM 'reference',made DESC,ordinal DESC LIMIT 1",
        workId,
      )
    )?.art;
    t.writes.push(stmt("UPDATE works SET state='active',updated=? WHERE id=?", t.now, workId));
  } else {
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
      t.now,
    ),
  );
  if (baseArt) t.writes.push(stmt("INSERT INTO channel_state VALUES(?,?)", "art-base/" + id, baseArt));
  return { id, workId, existing: false };
}
let painting: Promise<string> | undefined;
export function processPainting(now = Date.now()) {
  if (!painting)
    painting = runPainting(now).finally(() => {
      painting = undefined;
    });
  return painting;
}
async function runPainting(now: number) {
  const job = await one<ArtJob>(
    "SELECT * FROM art_jobs WHERE state IN ('pending','running') AND due<=? ORDER BY due,made LIMIT 1",
    now,
  );
  if (!job) return "idle";
  const lease = crypto.randomUUID();
  const claimed = await stmt(
    "UPDATE art_jobs SET lease=?,state='running',due=?,attempts=attempts+1 WHERE id=? AND state IN ('pending','running') AND due<=?",
    lease,
    now + 600000,
    job.id,
    now,
  ).run();
  if (!claimed.changes) return "busy";
  try {
    const t: Turn = { state: (await house(now)).state, now, writes: [], newMem: [] };
    const base = await one<{ value: string }>(
      "SELECT value FROM channel_state WHERE id=?",
      "art-base/" + job.id,
    );
    const art = await paint(t, job.scope, job.idea, job.style, job.work, base?.value);
    // Finishing a job saves an image and puts an event on the desk. Only a separate
    // send_qq decision can put that image in a friend's outbox.
    await batch([
      stmt(
        `UPDATE resident SET revision=CASE WHEN EXISTS
      (SELECT 1 FROM art_jobs WHERE id=? AND lease=? AND state='running') THEN revision+1 ELSE NULL END WHERE id=?`,
        job.id,
        lease,
        residentId,
      ),
      ...t.writes,
      stmt("UPDATE art_jobs SET state='done',art=?,due=?,lease=NULL WHERE id=?", art, t.now, job.id),
      stmt("UPDATE works SET state='done',next='',updated=? WHERE id=?", t.now, job.work),
      stmt(
        "INSERT INTO life_events(id,kind,ref,scope,at,detail) VALUES(?,'drawing',?,?,?,'done')",
        "drawing/" + job.id + "/done",
        job.id,
        job.scope,
        t.now,
      ),
    ]);
    return "done";
  } catch (error) {
    const status = job.attempts >= 2 ? "failed" : "pending",
      at = Date.now();
    const writes = [
      stmt(
        "UPDATE art_jobs SET state=?,detail=?,due=?,lease=NULL WHERE id=? AND lease=?",
        status,
        failureReason(error),
        at + 60000 * (job.attempts + 1),
        job.id,
        lease,
      ),
    ];
    if (status === "failed")
      writes.push(
        stmt(
          `INSERT INTO life_events(id,kind,ref,scope,at,detail)
      SELECT ?,'drawing',id,scope,?,'failed' FROM art_jobs WHERE id=? AND state='failed' ON CONFLICT DO NOTHING`,
          "drawing/" + job.id + "/failed",
          at,
          job.id,
        ),
      );
    const [saved] = await batch(writes);
    return saved.changes ? status : "cancelled";
  }
}
