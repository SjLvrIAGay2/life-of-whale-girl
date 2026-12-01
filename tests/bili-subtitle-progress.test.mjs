import assert from "node:assert/strict";
import test from "node:test";
import { residentFixture } from "./resident-fixture.mjs";
import { numbers } from "../config/numbers.ts";

test("缺字幕后重开同一分 P 或等待一段时间可以续读，已读完的进度仍然有效", async t => {
  const { sql, personalReading, resumeRead } = await residentFixture(t,
    'export { personalReading, resumeRead } from "./lib/reading-progress";');
  const target = { source: "bili", id: "BV1aE4M6jEtx", page: 1 };
  const now = Date.now();
  async function record(action, status, { made = now, page = 1, ...progress } = {}) {
    const detail = {
      kind: "reading", source: target.source, action, status, page, offset: 0, items: [],
      level: action === "subtitles" && status === "ok" ? "subtitles" : "metadata", ...progress,
    };
    await sql.prepare("INSERT INTO activities(id,made,until,visibility,detail) VALUES(?,?,0,'detail',?)").run(crypto.randomUUID(),made, JSON.stringify({ readingTarget: target.id, detail }));
  }
  async function offered() {
    const [material] = await personalReading(target);
    return material.paths.find(path => path.action === "subtitles");
  }
  await record("subtitles", "no_subtitles", { made: now - numbers.defaults.subtitleRecheckMs - 1 });
  assert.equal((await offered()).offset, 0);
  await record("subtitles", "ok", { nextOffset: 20, atEnd: false });
  await record("subtitles", "no_subtitles", { offset: 20 });
  assert.equal(await offered(), undefined);
  assert.equal((await resumeRead({ ...target, action: "subtitles" })).offset, 20);
  await record("open", "ok", { page: 2 });
  assert.equal(await offered(), undefined);
  await record("open", "ok", { made: now - 1000 });
  assert.equal(await offered(), undefined);
  await record("open", "ok");
  assert.equal((await offered()).offset, 20);
  await record("subtitles", "ok", { offset: 20, nextOffset: 30, atEnd: true });
  assert.equal(await offered(), undefined);
});
