import assert from "node:assert/strict";
import test from "node:test";
import { residentFixture } from "./resident-fixture.mjs";

test("QQ 配对只排一份回信，投递取得确认后才保留发件记忆", async t => {
  const { env, sql, issuePair, acceptQQ, deliverQQ, configureQQ, qqToken } = await residentFixture(t,
    'export { issuePair, acceptQQ, deliverQQ, configureQQ, qqToken } from "./lib/qq";');
  env.WHALE_SELF_HOSTED = "1";
  env.WHALE_EDITOR_TOKEN = "test-owner";
  await configureQQ("12345", "test-credential-a");
  const code = await issuePair();
  const event = { op: 0, t: "C2C_MESSAGE_CREATE", d: { author: { user_openid: "friend1" }, id: "msg1", content: "配对 " + code } };
  await acceptQQ(event);
  await acceptQQ(event);
  assert.equal((await sql.prepare("SELECT count(*) AS n FROM messages").get()).n, 2);
  assert.equal((await sql.prepare("SELECT count(*) AS n FROM memories").get()).n, 0);

  const tokens = [], sent = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.appId) {
      tokens.push(body.clientSecret);
      return Response.json({ access_token: "test-token-" + tokens.length, expires_in: 600 });
    }
    sent.push({ url: String(url), token: init.headers.Authorization, body });
    return Response.json({ id: "receipt" });
  });
  await deliverQQ();
  await deliverQQ();
  assert.equal(sent.length, 1);
  assert.match(sent[0].url, /friend1\/messages$/);
  assert.equal(sent[0].token, "QQBot test-token-1");
  assert.equal(sent[0].body.msg_id, "msg1");
  assert.equal((await sql.prepare("SELECT state FROM deliveries").get()).state, "sent");
  assert.equal((await sql.prepare("SELECT qq_index FROM messages WHERE side='out'").get()).qq_index, "receipt");
  assert.equal((await sql.prepare("SELECT scope FROM memories WHERE kind='conversation'").get()).scope, "chat:qq-friend1");
  assert.equal(await qqToken(), "test-token-1");
  await configureQQ("12345", "test-credential-b");
  assert.equal(await qqToken(), "test-token-2");
  assert.deepEqual(tokens, ["test-credential-a", "test-credential-b"]);
});
