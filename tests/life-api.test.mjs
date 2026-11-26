import assert from "node:assert/strict";
import test from "node:test";
import { residentFixture } from "./resident-fixture.mjs";

async function lifeAPI(t) {
  const { GET, POST, env, sqlite } = await residentFixture(t, 'export { GET, POST } from "./app/api/v1/life/[operation]/route";');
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
  return { sqlite, call };
}

test("管理和桥接入口先按操作校验来源、凭据，再读请求体，保留各自的错误响应", async t => {
  const { call, sqlite } = await lifeAPI(t);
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
  const room = JSON.parse(sqlite.prepare("SELECT state FROM resident").get().state).room;
  assert.deepEqual(await name(" 测试之家 "), [200, { ok: true, room, name: "测试之家" }]);
  assert.equal(sqlite.prepare("SELECT lease FROM resident").get().lease, null);
});

test("公开画廊和活动详情过滤私有记录，工作室草稿仅在预览和发布后可见", async t => {
  const { call, sqlite } = await lifeAPI(t);
  const draw = sqlite.prepare("INSERT INTO drawings(id,made,scope,title,svg) VALUES(?,1,?,?,'')");
  draw.run("yes", "public", "公开画稿");
  draw.run("no", "self", "私有画稿");
  sqlite.exec(`INSERT INTO activities VALUES('private-act',1,2,'hidden','{"detail":{"kind":"room","description":"私有活动"}}')`);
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
