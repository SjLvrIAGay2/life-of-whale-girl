import assert from "node:assert/strict";
import test from "node:test";
import { residentFixture } from "./resident-fixture.mjs";

test("行动中途失败只提交行动前的写入和失败收据，并释放租约", async t => {
  const { env, sqlite, tick, house } = await residentFixture(t, `
    export { tick } from "./lib/life";
    export { house } from "./db";
  `);
  const now = Date.UTC(2025, 5, 12, 12);
  t.mock.timers.enable({ apis: ["Date"], now });
  env.WHALE_DEEPSEEK_API_KEY = "test";
  const state = (await house(now)).state;
  // Before room validation, the action gets out of bed and appends an event to both buffers.
  state.inBed = true;
  state.bedVisibility = "summary";
  state.cabinVersion = 1;
  sqlite.prepare("UPDATE resident SET state=?").run(JSON.stringify(state));
  const choices = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (new URL(url).pathname.endsWith("/chat/completions")) {
      const { messages } = JSON.parse(init.body);
      choices.push(JSON.parse(messages.at(-1).content));
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        action: "room", move: { operation: "move", id: "unknown", x: 80, y: 70 },
      }) } }] });
    }
    return new Response(null, { status: 503 }); // Empty discovery desk.
  });

  const outcome = await tick("clock", undefined, now);
  assert.equal(choices.length, 1);
  assert.deepEqual(choices[0].today.map(row => row.id), ["move-in"]);
  assert.deepEqual(outcome, { status: "ok", next: now + 15 * 60000, activity: state.activity });
  const after = (await house(now)).state;
  assert.equal(after.inBed, true);
  assert.equal(after.bedVisibility, "summary");
  assert.equal(after.quickSteps, state.quickSteps);
  assert.deepEqual(after.room, state.room);
  assert.deepEqual(after.journalHabit, state.journalHabit);
  assert.deepEqual(after.lastAction, { action: "room", made: now, status: "failed",
    summary: "这次动作未完成。屋里找不到这个物件，请选小屋里现有的编号" });
  assert.equal(after.lastActionScope, "self");
  const memories = sqlite.prepare("SELECT id,scope,kind,body FROM memories ORDER BY rowid").all();
  assert.deepEqual(memories.map(row => [row.scope, row.kind]), [["public", "event"], ["self", "access"]]);
  assert.equal(memories[0].id, "move-in");
  assert.match(memories[1].body, /^动作 room 未完成/);
  assert.equal(sqlite.prepare("SELECT count(*) AS n FROM activities").get().n, 0);
  assert.deepEqual(JSON.parse(sqlite.prepare("SELECT value FROM channel_state WHERE id='activity-input/last-action'").get().value), { at: now, previous: null });
  const decision = sqlite.prepare("SELECT value FROM channel_state WHERE id LIKE 'activity-decision/%'").get();
  assert.deepEqual(JSON.parse(decision.value).outcome, after.lastAction);
  assert.equal(sqlite.prepare("SELECT lease FROM resident").get().lease, null);
});

test("旧配对好友的来信、检索和画稿都留在同一私有会话，绘图失败按原时间重试", async t => {
  const { env, sqlite, tick, house, processPainting } = await residentFixture(t, `
    export { tick, processPainting } from "./lib/life";
    export { house } from "./db";
  `);
  const now = Date.UTC(2025, 5, 12, 12);
  t.mock.timers.enable({ apis: ["Date"], now });
  await house(now - 600000);
  env.WHALE_DEEPSEEK_API_KEY = "test";
  delete env.WHALE_OPENAI_API_KEY;
  sqlite.exec("INSERT INTO channel_state VALUES('friend/qq-a','web-old')");
  sqlite.prepare("INSERT INTO messages(id,peer,made,side,body) VALUES('letter','qq-a',?,'in','想看晚风的画。')").run(now - 180000);
  const add = sqlite.prepare("INSERT INTO memories(id,made,scope,kind,body,source,evidence) VALUES(?,?,?,'event',?,'','[]')");
  add.run("friend-art", now - 360000, "chat:web-old", "画过晚风");
  add.run("other-art", now - 360000, "chat:qq-other", "晚风里另一个好友的秘密");
  let prompt;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.match(String(url), /chat\/completions$/);
    prompt = JSON.parse(init.body).messages;
    return Response.json({ choices: [{ message: { content: JSON.stringify({
      decision: "send", messages: ["我来画。"], draw: "晚风",
    }) } }] });
  });

  const reply = await tick("inbox", "qq-a", now);
  assert.equal(reply.status, "queued");
  assert.match(JSON.stringify(prompt), /friend-art/);
  assert.doesNotMatch(JSON.stringify(prompt), /另一个好友的秘密/);
  assert.equal(sqlite.prepare("SELECT handled_at FROM messages WHERE id='letter'").get().handled_at, now);
  const message = sqlite.prepare("SELECT peer,body,reply_to FROM messages WHERE id=?").get(reply.id);
  assert.deepEqual({ ...message }, { peer: "qq-a", body: "我来画。", reply_to: "letter" });
  const job = () => sqlite.prepare("SELECT scope,origin,state,due,attempts,lease FROM art_jobs").get();
  assert.deepEqual({ ...job() }, { scope: "chat:web-old", origin: "letter", state: "pending", due: now, attempts: 0, lease: null });
  const processing = processPainting(now);
  assert.equal(processPainting(now), processing);
  assert.equal(await processing, "pending");
  assert.equal(job().attempts, 1);
  assert.equal(job().due, now + 60000);
  assert.equal(job().lease, null);
  assert.equal(await processPainting(now + 1), "idle");
});
