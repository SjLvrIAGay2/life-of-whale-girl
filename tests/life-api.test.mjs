import assert from "node:assert/strict";
import test from "node:test";
import { residentFixture } from "./resident-fixture.mjs";

async function lifeAPI(t) {
  const { GET, POST, env, sql, prepareWorkEdit, workEvidenceChoices } = await residentFixture(t, `
    export { GET, POST } from "./app/api/v1/life/[operation]/route";
    export { prepareWorkEdit, workEvidenceChoices } from "./lib/works";
  `);
  env.WHALE_EDITOR_TOKEN = "test-owner";
  delete env.WHALE_QQBOT_APPSECRET;
  delete env.WHALE_CLOCK_KEY;
  async function call(method, operation, options = {}) {
    const { query = "", owner, headers, body } = options;
    const req = new Request("https://house.test/api/v1/life/" + operation + query, {
      method, headers: { ...(owner && { authorization: "Bearer test-owner" }), ...headers }, body,
    });
    const res = await (method === "GET" ? GET : POST)(req, { params: Promise.resolve({ operation }) });
    return [res.status, await res.json()];
  }
  return { sql, call, prepareWorkEdit, workEvidenceChoices };
}

test("绘画进展只接受这件作品的画稿，公开历史排除旧存档中误记的起床事件", async t => {
  const { sql, call, prepareWorkEdit, workEvidenceChoices } = await lifeAPI(t);
  await sql.exec(`
    INSERT INTO works VALUES ('canvas','public','窗边','drawing','active',1,1,''),
      ('other','public','台灯','drawing','active',1,1,'');
    INSERT INTO drawings(id,made,scope,title,svg) VALUES
      ('own-art',1,'public','窗边初稿','<svg/>'),('other-art',1,'public','台灯初稿','<svg/>');
    INSERT INTO memories(id,made,scope,kind,body,source,evidence,category) VALUES
      ('woke',1,'public','event','起床了。','','[]','get_up'),
      ('own-proof',1,'public','drawing','窗边初稿','/picture/own-art','[]',NULL),
      ('other-proof',1,'public','drawing','台灯初稿','/picture/other-art','[]',NULL);
    INSERT INTO work_steps(id,work,made,body,evidence,art,level) VALUES
      ('wake-step','canvas',2,'起床了。','woke',NULL,'get_up'),
      ('own-step','canvas',1,'初稿','own-proof','own-art','drawing'),
      ('ref-step','canvas',2,'选作参考',NULL,'other-art','reference'),
      ('other-step','other',1,'初稿','other-proof','other-art','drawing');
    INSERT INTO daily_posts VALUES('2026-11-24','whale',2,'醒了','["woke"]','[]'),
      ('2026-11-25','whale',3,'画好了','["own-proof"]','[]');
  `);
  for (const action of ["advance", "finish"]) {
    const options = await workEvidenceChoices("canvas", action);
    assert.deepEqual(options.evidence.map(e => e.evidenceId), ["own-proof"]);
    for (const evidence of ["woke", "other-proof"]) {
      const result = await prepareWorkEdit("public", { action, id: "canvas", evidence }, 3);
      assert.equal(result.status, "skipped");
      assert.equal(result.field, "work.evidence");
      assert.equal(result.writes.length, 0);
    }
    const valid = await prepareWorkEdit("public", { action, id: "canvas", evidence: "own-proof" }, 3);
    assert.equal(valid.status, "done");
  }
  const [status, history] = await call("GET", "work-history", { query: "?id=canvas" });
  assert.equal(status, 200);
  assert.deepEqual(history.steps.map(step => step.id), ["ref-step", "own-step"]);
  const [, process] = await call("GET", "work-history", { query: "?art=own-art" });
  assert.deepEqual(process.days, ["2026-11-25"]);
  const [, otherProcess] = await call("GET", "work-history", { query: "?art=other-art" });
  assert.equal(otherProcess.id, "other");
  const [, journal] = await call("GET", "home", { query: "?archive=journal&series=canvas" });
  assert.deepEqual(journal.posts.map(p => p.day), ["2026-11-25"]);
  assert.equal((await sql.prepare("SELECT body FROM memories WHERE id='woke'").get()).body, "起床了。");
});

test("管理和桥接入口先按操作校验来源、凭据，再读请求体，保留各自的错误响应", async t => {
  const { call, sql } = await lifeAPI(t);
  const badOrigin = { headers: { origin: "https://other.test" }, body: "?" };
  assert.deepEqual(await call("GET", "studio"), [401, { error: "需要站主凭据" }]);
  assert.deepEqual(await call("GET", "admin"), [401, { error: "入口不可用" }]);
  assert.deepEqual(await call("POST", "qq", badOrigin), [503, { message: "QQ 尚未配置" }]);
  assert.deepEqual(await call("POST", "absent", badOrigin), [403, { error: "来源不匹配" }]);
  assert.deepEqual(await call("POST", "absent", { body: "?" }), [404, { error: "入口不可用" }]);
  assert.deepEqual(await call("POST", "qq-bridge", { body: "?" }), [401, { error: "需要桥接凭据" }]);
  assert.deepEqual(await call("POST", "clock", { body: "?" }), [401, { error: "需要调度凭据" }]);
  assert.deepEqual(await call("POST", "name", { body: "?" }), [401, { error: "需要站主凭据" }]);
  const name = body => call("POST", "name", { owner: true, body: JSON.stringify({ name: body }) });
  assert.deepEqual(await name(" "), [400, { error: "站名须在四十字以内" }]);
  const room = JSON.parse((await sql.prepare("SELECT state FROM resident").get()).state).room;
  assert.deepEqual(await name(" 测试之家 "), [200, { ok: true, room, name: "测试之家" }]);
  assert.equal((await sql.prepare("SELECT lease FROM resident").get()).lease, null);
});

test("公开画廊和活动详情过滤私有记录，工作室草稿仅在预览和发布后可见", async t => {
  const { call, sql } = await lifeAPI(t);
  const draw = sql.prepare("INSERT INTO drawings(id,made,scope,title,svg) VALUES(?,1,?,?,'')");
  await draw.run("yes", "public", "公开画稿");
  await draw.run("no", "self", "私有画稿");
  await sql.exec(`INSERT INTO activities VALUES('private-act',1,2,'hidden','{"detail":{"kind":"room","description":"私有活动"}}')`);
  assert.deepEqual(await call("GET", "activity", { query: "?id=private-act" }), [404, { error: "没有这次公开活动" }]);
  assert.deepEqual(await call("GET", "work-history", { query: "?private&art=no" }), [404, { error: "入口不可用" }]);
  const [status, home] = await call("GET", "home", { query: "?archive=gallery" });
  assert.equal(status, 200);
  assert.deepEqual(home.art, [{ id: "yes", title: "公开画稿", made: 1 }]);
  assert.doesNotMatch(JSON.stringify(home), /私有画稿|私有活动/);
  const edit = command => call("POST", "studio", { owner: true, body: JSON.stringify(command) });
  assert.equal((await edit({ op: "page", page: "draft-test", title: "测试草稿" }))[0], 200);
  assert.doesNotMatch(JSON.stringify((await call("GET", "home"))[1].site), /测试草稿/);
  const [previewStatus, preview] = await edit({ op: "preview" });
  assert.equal(previewStatus, 200);
  assert.deepEqual(preview.site, preview.home.site);
  assert.equal(preview.site.pages.at(-1).title, "测试草稿");
  assert.deepEqual((await edit({ op: "publish" }))[1].parent, "initial");
  assert.equal((await call("GET", "home"))[1].site.pages.at(-1).title, "测试草稿");
});
