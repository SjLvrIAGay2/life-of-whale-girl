import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { numbers } from "../config/numbers.ts";

test("缺字幕后重开同一分 P 或等待一段时间可以续读，已读完的进度仍然有效", async t => {
  // Run the production progress queries against SQLite, using the same row format as D1.
  const { outputFiles } = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL("../lib/", import.meta.url)),
      contents: 'export { personalReading, resumeRead } from "./reading-progress.ts"; export { db } from "../db/connection";',
    },
    platform: "node", format: "esm", bundle: true, write: false,
    plugins: [{
      name: "test-database",
      setup(builder) {
        builder.onResolve({ filter: /^\.\.\/db\/connection$/ }, () => ({ path: "db", namespace: "test" }));
        builder.onLoad({ filter: /^db$/, namespace: "test" }, () => ({ contents: `
          import { DatabaseSync } from "node:sqlite";
          export const db = new DatabaseSync(":memory:");
          export const all = (sql, ...args) => db.prepare(sql).all(...args);
        ` }));
      },
    }],
  });
  const { db, personalReading, resumeRead } = await import(
    "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
  t.after(() => db.close());
  db.exec("CREATE TABLE activities(made INTEGER, detail TEXT)");
  const target = { source: "bili", id: "BV1aE4M6jEtx", page: 1 };
  const now = Date.now();
  function record(action, status, { made = now, page = 1, ...progress } = {}) {
    const detail = {
      kind: "reading", source: target.source, action, status, page, offset: 0, items: [],
      level: action === "subtitles" && status === "ok" ? "subtitles" : "metadata", ...progress,
    };
    db.prepare("INSERT INTO activities VALUES(?, ?)").run(made, JSON.stringify({ readingTarget: target.id, detail }));
  }
  async function offered() {
    const [material] = await personalReading(target);
    return material.paths.find(path => path.action === "subtitles");
  }
  record("subtitles", "no_subtitles", { made: now - numbers.defaults.subtitleRecheckMs - 1 });
  assert.equal((await offered()).offset, 0);
  record("subtitles", "ok", { nextOffset: 20, atEnd: false });
  record("subtitles", "no_subtitles", { offset: 20 });
  assert.equal(await offered(), undefined);
  assert.equal((await resumeRead({ ...target, action: "subtitles" })).offset, 20);
  record("open", "ok", { page: 2 });
  assert.equal(await offered(), undefined);
  record("open", "ok", { made: now - 1000 });
  assert.equal(await offered(), undefined);
  record("open", "ok");
  assert.equal((await offered()).offset, 20);
  record("subtitles", "ok", { offset: 20, nextOffset: 30, atEnd: true });
  assert.equal(await offered(), undefined);
});
