import assert from "node:assert/strict";
import test from "node:test";
import { residentFixture } from "./resident-fixture.mjs";

test("小屋重复的创建命令复用同一收据，冲突请求不能再次写入", async t => {
  const { env, sqlite, house, cabinAction } = await residentFixture(t,
    'export { house } from "./db"; export { cabinAction } from "./lib/cabin";');
  const { state } = await house(1000);
  const command = { op: "create", type: "box", requestId: "same-box" };
  const run = raw => cabinAction(state, raw, {}, 1000, "detail");
  const first = await run(command);
  assert.equal(first.outcome.status, "done");
  assert.equal(first.outcome.summary, "生成了物品。");
  await env.DB.batch(first.writes);
  const again = await run({ requestId: "same-box", type: "box", op: "create" });
  assert.deepEqual(again, { outcome: first.outcome, writes: [] });
  await assert.rejects(run({ ...command, type: "desk" }), /requestId 已用于另一项请求/);
  const { id } = first.outcome.result;
  const { outcome, writes } = await run({ op: "inspect", id });
  assert.equal(outcome.result.type, "box");
  assert.equal(writes.length, 0);
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM cabin_requests").get().n, 1);
});
