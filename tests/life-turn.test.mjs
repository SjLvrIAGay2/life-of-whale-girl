import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  choose,
  completion,
  lifeFixture,
  lighthouse,
  lin,
  other,
  seedMorning,
  time,
} from "./life-fixture.mjs";

async function pair(f, ...peers) {
  for (const peer of peers)
    await f.sql.prepare("INSERT INTO channel_state VALUES(?,'paired')").run("friend/" + peer);
}
async function bodyPressure(f, pressure) {
  const state = await f.state();
  state.body = { at: Date.now(), pressure };
  await f.sql.prepare("UPDATE resident SET state=?").run(JSON.stringify(state));
}
async function sleepMemory(f) {
  while (await f.api.recycleSleep(Date.now(), 2)) {}
}
const choiceFromLogs = async (f) =>
  (await f
    .log())
    .filter((r) => r.kind === "turn")
    .map((r) => r.name);

test("跨午夜和重新开库保持一次清醒；指定好友才提前打断，同时到达只做一次决定", async (t) => {
  const f = await lifeFixture(t, "23:57:00");
  await pair(f, lin, other);
  f.actions.push(
    choose("rest", { minutes: 10, interruptPeer: lin }),
    choose("inbox"),
    choose("open_letter", { id: "A" }),
  );
  const id = (await f.step()).session;
  await f.restart();
  const start = time("23:57:00");
  f.set(start + 3 * 60000);
  await f.receive("B", "明天打球。", other, "小余");
  await f.step();
  assert.equal(f.calls.length, 1);
  f.set(start + 5 * 60000);
  await Promise.all([f.receive("A", "五分钟到！"), f.receive("A", "五分钟到！")]);
  await Promise.all([f.step(), f.step(), f.step()]);
  assert.equal(f.calls.length, 2);
  assert.equal((await f.state()).life.id, id);
  assert.match(JSON.stringify(f.calls[1].messages), /实际经过 5 分 0 秒/);
  assert.doesNotMatch(JSON.stringify(f.calls[1].messages), /明天打球|五分钟到/);
  assert.equal((await f.one("SELECT count(*) AS n FROM messages WHERE side='in'")).n, 2);
  assert.equal((await f.one("SELECT handled_at FROM messages WHERE id='qq:A'")).handled_at, null);
  await f.step(start + 5 * 60000 + 1000);
  assert.equal((await f.one("SELECT handled_at FROM messages WHERE id='qq:A'")).handled_at, Date.now());
  assert.equal((await f.rows("SELECT id FROM life_sessions")).length, 1);
});

test("同一通知可以暂缓；失败的入睡继续原对话，休息中睡着只交接一次，获准的来信能叫醒", async (t) => {
  const f = await lifeFixture(t);
  await pair(f, lin, other);
  await bodyPressure(f, 0.2);
  f.actions.push(
    choose("try_sleep", { wakePeer: lin }),
    choose("bookmarks"),
    choose("open_letter", { id: "Q" }),
    choose("try_sleep", { wakePeer: lin }),
    choose("rest", { minutes: 10 }),
  );
  const id = (await f.step()).session;
  f.set("06:42:00");
  await f.receive("Q", "车到了。");
  await f.step();
  await f.step("06:43:00");
  assert.equal(f.calls.length, 2);
  assert.equal((await f.state()).life.id, id);
  assert.match(JSON.stringify(f.calls[1].messages), /翻了个身，还是醒着/);
  assert.equal((await f.one("SELECT handled_at FROM messages WHERE id='qq:Q'")).handled_at, null);
  await f.step("06:43:01");
  await bodyPressure(f, 1.35);
  await f.step("06:44:00");
  await f.step("06:47:00");
  assert.equal((await f.state()).mode, "asleep");
  f.set("06:48:00");
  await f.receive("O", "普通来信", other, "小余");
  await f.step();
  assert.equal(f.calls.length, 4);
  f.set("06:49:00");
  await f.receive("W", "起床啦");
  await f.step();
  assert.equal(f.calls.length, 5);
  assert.match(JSON.stringify(f.calls.at(-1).messages), /约好叫醒/);
  const next = (await f.state()).life.id;
  assert.notEqual(next, id);
  assert.equal((await f.step("06:53:00")).status, "asleep");
  await f.step();
  await f.restart();
  await f.step();
  assert.deepEqual(
    (await f.rows("SELECT reason FROM life_sessions ORDER BY opened")).map((r) => r.reason),
    ["sleep", "dozed"],
  );
  await f.api.query("DELETE FROM life_context_frames");
  const pieces=[];
  for(const session of [id,next]) pieces.push(...(await f.api.replaySnapshot(session,null)).parts);
  assert.deepEqual(pieces.filter(p=>p.kind==="request").map(p=>p.payload.body),f.calls);
  assert.deepEqual(pieces.filter(p=>p.kind==="response").map(p=>p.payload),f.responses.map(r=>JSON.parse(r)));
  assert.equal(f.calls.length, 5);
});

test("睡中画稿按原任务完成，到书桌才首次看见；登记已发生的事件立即返回", async (t) => {
  const f = await lifeFixture(t);
  f.actions.push(
    choose("draw", { idea: "画一盆蓝花" }),
    choose("set_alarm", { time: "06:48" }),
    choose("try_sleep"),
    choose("look", { place: "desk" }),
  );
  await f.step();
  const { id: job, work, idea } = await f.one("SELECT id,work,idea FROM art_jobs");
  await f.step("06:40:01");
  await f.step("06:40:02");
  await f.step("06:43:02");
  f.set("06:44:00");
  await f.restart();
  let paints = 0;
  f.api.env.WHALE_OPENAI_API_KEY = "fixture";
  f.api.env.WHALE_IMAGE_TRANSPORT = {
    fetch: async () => {
      paints++;
      return Response.json({ data: [{ b64_json: lighthouse.toString("base64") }] });
    },
  };
  await Promise.all([f.api.processPainting(), f.api.processPainting()]);
  assert.equal(paints, 1);
  assert.equal(f.reviews.length, 1);
  assert.equal(f.calls.length, 3);
  assert.equal((await f.state()).mode, "asleep");
  const art = await f.one("SELECT art,state FROM art_jobs WHERE id=?", job);
  assert.equal(art.state, "done");
  assert.ok(art.art);
  assert.equal((await f.one("SELECT noticed FROM life_events WHERE ref=?", job)).noticed, null);
  assert.equal(await f.api.processPainting(), "idle");
  assert.equal(f.posts.length, 0);
  await f.step("06:48:00");
  const opening = JSON.stringify(f.calls[3].messages);
  assert.ok(!opening.includes(work) && !opening.includes(idea), "醒来时自动提到了之前画过的作品");
  assert.doesNotMatch(opening, /画稿任务 .* 已完成/);
  f.actions.push(choose("wait", { event: "drawing", ref: job }), choose("check_receipt", { id: job }));
  await f.step("06:48:01");
  assert.match(JSON.stringify(f.calls[4].messages), /在 06:44 已完成/);
  const event = await f.one("SELECT at,noticed FROM life_events WHERE ref=?", job);
  assert.deepEqual([event.at, event.noticed], [time("06:44:00"), time("06:48:01")]);
  assert.equal((await f.state()).nextAt, Date.now());
  await f.step();
  assert.match((await f.log()).at(-1).text, new RegExp(art.art));
});

test("跨两次睡醒只提醒主动留下的约定，旧存档里的手稿仍可主动查回", async (t) => {
  const f = await lifeFixture(t);
  const title = "渡船时刻手记";
  const promise = "问问小林周日坐哪班车";
  f.actions.push(choose("edit_work", { op: "start", title, draft: "末班船在七点离港。" }));
  await f.step();
  const work = (await f.one("SELECT id FROM works WHERE title=?", title)).id;
  f.actions.push(
    choose("edit_work", { op: "shelve", id: work }),
    choose("remember_promise", { text: promise, when: "下次醒来" }),
  );
  await f.step("06:40:01");
  await f.step("06:40:02");

  for (const afterWake of ["look", "works"]) {
    await bodyPressure(f, 1.35);
    f.actions.push(choose("try_sleep"), choose(afterWake));
    const settling = await f.step((await f.state()).nextAt);
    assert.equal((await f.step(settling.next)).status, "asleep");
    if (afterWake === "works") {
      await f.sql.prepare("UPDATE resident SET state=jsonb_set(state,'{focusWork}',to_jsonb(?::text))").run(work);
      await f.restart();
    }
    await f.step((await f.state()).wakeAt);
    const opening = JSON.stringify(f.calls.at(-1).messages);
    assert.ok(!opening.includes(work) && !opening.includes(title), "未主动查看的作品进入了醒来提示");
    assert.ok(opening.includes(promise));
  }
  const result = (await f.log()).at(-1);
  assert.equal(result.name, "works");
  assert.ok(result.text.includes(work) && result.text.includes(title));
  assert.equal((await f.one("SELECT state FROM works WHERE id=?", work)).state, "shelved");
});

test("重复交替查询会挂起；心跳零调用，新的可感知事件解除挂起", async (t) => {
  const f = await lifeFixture(t);
  await pair(f, lin);
  f.actions.push(
    choose("bookmarks"),
    choose("works"),
    choose("bookmarks"),
    choose("works"),
    choose("open_letter", { id: "new" }),
  );
  for (let i = 0; i < 4; i++) await f.step(time("06:40:00") + i * 1000);
  assert.equal((await f.state()).life.pause.kind, "idle");
  await f.step("06:43:00");
  await f.restart();
  await f.step();
  assert.equal(f.calls.length, 4);
  await f.receive("new", "来听音乐吗？");
  await f.step();
  assert.equal(f.calls.length, 5);
  assert.match((await f.log()).at(-1).text, /来听音乐/);
});

test("续读漏填编号后下一秒可以查书签并从原处继续", async (t) => {
  const f = await lifeFixture(t);
  await seedMorning(f);
  f.actions.push(choose("read_next"), choose("bookmarks"), choose("read_next", { id: "B7" }));
  const first = await f.step();
  assert.equal(first.next, time("06:40:01"));
  assert.equal((await f.log()).at(-1).status, "failed");
  await f.step(first.next);
  assert.match(f.calls[1].messages.findLast((m) => m.role === "tool").content, /id.*bookmarks/);
  assert.match((await f.log()).at(-1).text, /B7/);
  await f.step("06:40:02");
  assert.equal((await f.state()).life.pause.part, 13);
  assert.equal((await f.one("SELECT position FROM life_bookmarks WHERE id='B7'")).position, 12);
});

test("文字无法推进画作，按原作品编号续画会沿用上一稿并写回同一件作品", async (t) => {
  const f = await lifeFixture(t);
  await f.sql.exec("INSERT INTO works VALUES('canvas','public','窗边','drawing','done',1,1,'')");
  await f.sql.prepare("INSERT INTO drawings(id,made,scope,title,svg,png) VALUES('first',1,'public','第一稿','',?)").run(lighthouse);
  await f.sql.exec("INSERT INTO work_steps(id,work,made,body,art,level) VALUES('first-step','canvas',1,'第一稿','first','drawing')");
  await f.sql.prepare("INSERT INTO drawings(id,made,scope,title,svg,png) VALUES('reference',2,'public','窗边参考','',?)").run(lighthouse);
  await f.sql.exec("INSERT INTO work_steps(id,work,made,body,art,level) VALUES('ref-step','canvas',2,'窗边参考','reference','reference')");
  f.actions.push(choose("focus", { audience: "public" }),
    choose("edit_work", { op: "advance", id: "canvas", draft: "起床了。" }),
    choose("draw", { work: "canvas", idea: "给窗边的杯子补上暖光" }));
  await f.step();
  await f.step("06:40:01");
  assert.match((await f.log()).at(-1).text, /续画.*draw.*canvas/);
  assert.equal((await f.one("SELECT count(*) AS n FROM work_steps")).n, 2);
  await f.step("06:40:02");
  const job = await f.one("SELECT id,work FROM art_jobs");
  assert.equal(job.work, "canvas");
  assert.equal((await f.one("SELECT value FROM channel_state WHERE id=?", "art-base/" + job.id)).value, "first");
  f.api.env.WHALE_OPENAI_API_KEY = "fixture";
  f.api.env.WHALE_IMAGE_TRANSPORT = {
    fetch: async () => Response.json({ data: [{ b64_json: lighthouse.toString("base64") }] }),
  };
  assert.equal(await f.api.processPainting(), "done");
  const [{ id, steps }] = (await f.api.publicHome()).objects.works;
  assert.equal(id, "canvas");
  assert.deepEqual(steps.map(s => s.art), [(await f.one("SELECT art FROM art_jobs")).art, "reference", "first"]);
  assert.equal((await f.one("SELECT count(*) AS n FROM works")).n, 1);
});

test("只有完整且通过校验的工具可以改变世界；模型传输失败后从原会话重试", async (t) => {
  const f = await lifeFixture(t);
  f.actions.push(
    () =>
      Response.json({
        choices: [
          {
            finish_reason: "length",
            message: {
              tool_calls: [
                { type: "function", function: { name: "set_alarm", arguments: '{"time":"08:30"}' } },
              ],
            },
          },
        ],
      }),
    choose("set_alarm", { time: "25:12" }),
    choose("try_sleep", { wakePeer: "unpaired" }),
    choose("rest", { minutes: 1 }),
  );
  await assert.rejects(() => f.step(), /完整的工具调用/);
  const id = (await f.state()).life.id;
  assert.equal((await f.log()).filter((r) => r.kind === "turn").length, 0);
  await f.step("06:40:10");
  assert.equal(f.calls.length, 1);
  await f.step("06:40:30");
  await f.step("06:40:31");
  await f.step("06:40:32");
  assert.equal((await f.state()).life.id, id);
  assert.equal((await f.state()).alarms, undefined);
  assert.equal((await f.log()).filter((l) => l.text.includes("工具未执行")).length, 2);
  assert.equal((await f.one("SELECT lease FROM resident")).lease, null);
});

test("同一清醒期给另一位好友写信及为小屋写动态时，模型只收到该受众的证据", async (t) => {
  const f = await lifeFixture(t);
  await seedMorning(f);
  await f.receive("private", "灯塔背面写着我的私密暗号");
  await f.receive("other", "想聊聊棋局", other, "小余");
  f.actions.push(
    choose("open_letter", { id: "private" }),
    choose("works"),
    choose("focus", { audience: "self" }),
    choose("open_letter", { id: "other" }),
    choose("chat_history"),
    choose("send_qq", { text: "给你", art: "A4", replyTo: "other" }),
    choose("send_qq", { text: "一起下棋吧。", replyTo: "other" }),
    choose("focus", { audience: "public" }),
    choose("game", { game: "gomoku", op: "start" }),
    choose("look"),
  );
  for (let i = 0; i < 10; i++) await f.step(time("06:40:00") + i * 1000);
  await f.clock.deliverInBackground();
  assert.ok(JSON.stringify(f.calls[2].messages).includes("蓝色灯塔"));
  for (const i of [4, 5, 6, 7, 8, 9])
    assert.doesNotMatch(JSON.stringify(f.calls[i]), /私密暗号|蓝色灯塔|小林|qq-lin001/);
  assert.match(JSON.stringify(f.calls[5].messages), /想聊聊棋局/);
  assert.match((await f.log()).find((l) => l.name === "send_qq").text, /不在可分享范围/);
  assert.deepEqual(
    f.posts.map((p) => [p.path.split("/").at(-2), p.body.content]),
    [["yu0002", "一起下棋吧。"]],
  );
  assert.equal(f.uploads.length, 0);
  const activity = (await f.one("SELECT id FROM activities WHERE visibility='detail'")).id;
  const source = (await f.log()).at(-1).text;
  assert.ok(source.includes(activity));
  f.actions.push(choose("post", { text: "今天摆开了五子棋。", source: activity }));
  await f.step(time("06:40:10"));
  const home = await f.api.publicHome();
  assert.equal(home.posts[0].body, "今天摆开了五子棋。");
  assert.doesNotMatch(JSON.stringify(home), /私密暗号|蓝色灯塔|小林|小余|想聊聊棋局|qq-lin001/);
  assert.equal((await f.rows("SELECT id FROM life_sessions")).length, 1);
});

test("动态漏填或错填来源后能选到公开编号，同日重试保留原文，上海次日可以再发", async (t) => {
  const f = await lifeFixture(t, "23:59:50");
  const add = f.sql.prepare("INSERT INTO activities VALUES(?,?,?,?,?)");
  const activity = (description) => JSON.stringify({ detail: { kind: "room", description } });
  await add.run("public-room", Date.now(), Date.now(), "detail", activity("给书桌添了台灯"));
  await add.run("private-room", Date.now(), Date.now(), "hidden", activity("私下的摆设"));
  const text = "书桌的灯亮了。";
  f.actions.push(choose("focus", { audience: "public" }), choose("post", { text }),
    choose("post", { text, source: "private-room" }), choose("look"),
    choose("post", { text, source: "public-room" }), choose("post", { text: "另一段文字", source: "public-room" }));
  const start = time("23:59:50");
  for (let i = 0; i < 4; i++) await f.step(start + i * 1000);
  assert.equal((await f.one("SELECT count(*) AS n FROM daily_posts")).n, 0);
  const turns = (await f.log()).filter((row) => row.kind === "turn");
  assert.match(turns[0].text, /给书桌添了台灯.*public-room/);
  assert.doesNotMatch(turns[0].text, /私下的摆设|private-room/);
  for (const rejection of turns.slice(1, 3)) assert.match(rejection.text, /look/);
  assert.match(turns.at(-1).text, /给书桌添了台灯.*public-room/);
  assert.doesNotMatch(turns.at(-1).text, /私下的摆设|private-room/);
  await f.step(start + 4000);
  await f.restart();
  await f.step(start + 5000);
  const post = await f.one("SELECT day,body,made,evidence,sources FROM daily_posts");
  assert.equal(post.day, "2026-11-27");
  assert.equal(post.body, text);
  assert.equal(post.made, start + 4000);
  assert.deepEqual(JSON.parse(post.evidence), ["public-room"]);
  assert.deepEqual((await f.api.publicHome()).posts[0].sources, [{ name: "给书桌添了台灯", url: "/activity/public-room" }]);
  assert.match((await f.log()).at(-1).text, /已经发布/);
  f.actions.push(choose("post", { text: "新一天也开了灯。", source: "public-room" }));
  await f.step(start + 10000);
  assert.deepEqual((await f.rows("SELECT day FROM daily_posts ORDER BY day")).map((r) => r.day), ["2026-11-27", "2026-11-28"]);
});

test("模糊回执重启不重发，经认证的迟到确认按原编号结算并去重", async (t) => {
  const f = await lifeFixture(t);
  await seedMorning(f);
  await f.receive("ask", "可以看图吗");
  f.actions.push(
    choose("open_letter", { id: "ask" }),
    choose("send_qq", { text: "这张。", art: "A4", replyTo: "ask" }),
    choose("check_receipt", { id: "R8" }),
  );
  f.qq.send = () => Response.json({});
  await f.step();
  await f.step("06:40:01");
  await f.clock.deliverInBackground();
  assert.equal((await f.one("SELECT state FROM deliveries")).state, "unknown");
  await f.restart();
  await f.step("06:42:00");
  assert.match((await f.log()).at(-1).text, /R8 平台结果待核实/);
  assert.equal(f.posts.length, 1);
  const key = "receipt-fixture-key";
  await f.sql
    .prepare("INSERT INTO channel_state VALUES('bridge-key',?)")
    .run(createHash("sha256").update(key).digest("hex"));
  const ack = (peer, platformId) =>
    f.api.qqBridge(
      new Request("https://house.test/api/v1/life/qq-bridge", {
        method: "POST",
        headers: { "x-whale-bridge": key },
        body: JSON.stringify({ action: "delivery-receipt", id: "R8", peer, platformId }),
      }),
    );
  assert.equal((await ack(other, "receipt")).status, 409);
  assert.equal((await ack(lin, "platform-8")).status, 200);
  assert.equal((await ack(lin, "platform-8")).status, 200);
  assert.equal((await ack(lin, "different")).status, 409);
  assert.deepEqual(
    (await f.rows("SELECT state,attempt FROM deliveries")).map((r) => [r.state, r.attempt]),
    [["sent", 1]],
  );
  assert.equal((await f.one("SELECT qq_index FROM messages WHERE id='R8'")).qq_index, "platform-8");
  assert.equal((await f.one("SELECT count(*) AS n FROM life_events WHERE ref='R8' AND detail='sent'")).n, 1);
  await f.restart();
  await f.clock.deliverInBackground();
  assert.equal(f.posts.length, 1);
  assert.equal(f.uploads.length, 1);
});

for (const excess of [0, 1])
  test("实际输入" + (excess ? "超过" : "恰好达到") + "红线时零调用，短睡由原闹钟叫醒", async (t) => {
    const f = await lifeFixture(t);
    await bodyPressure(f, 1.35);
    f.actions.push(choose("set_alarm", { time: "06:43" }));
    const session = (await f.step()).session,
      at = time("06:41:00");
    const rows = await f.rows("SELECT * FROM life_log WHERE session=? ORDER BY seq", session);
    const persona = (await f.one("SELECT persona FROM life_sessions WHERE id=?", session)).persona;
    f.api.env.WHALE_CONTEXT_WINDOW = "4000"; // Measure the complete high-pressure input, including the symptom itself.
    const projected = f.api.prepareRequest(await f.state(), persona, rows, [], at);
    f.api.env.WHALE_CONTEXT_WINDOW = String(1024 + 2048 + projected.input - excess);
    await f.step(at);
    assert.equal(f.calls.length, 1);
    const handoff = JSON.parse((await f.one("SELECT handoff FROM life_sessions")).handoff);
    assert.deepEqual(handoff.budget, { input: projected.input, budget: projected.input - excess });
    assert.equal(handoff.last.action, "set_alarm");
    await sleepMemory(f);
    await f.step("06:42:00");
    assert.equal((await f.state()).mode, "asleep");
    delete f.api.env.WHALE_CONTEXT_WINDOW;
    f.actions.push(choose("works"));
    await f.step("06:43:00");
    assert.notEqual((await f.state()).life.id, session);
    assert.match(JSON.stringify(f.calls.at(-1).messages), /闹钟响起/);
    assert.match(JSON.stringify(f.calls.at(-1).messages), /眼皮很沉/);
  });

test("75% 与 90% 的两侧按活动秒数累计困意，真实主模型增调四次不会将十秒变成五十秒", async (t) => {
  const f = await lifeFixture(t);
  const at = time("06:40:00"),
    diffs = [];
  for (const ratio of [0.74999, 0.75, 0.89999, 0.9]) {
    const state = await f.state();
    state.body = { at, pressure: 0.7 };
    state.life = { ratio };
    f.api.accrue(state, at + 10000);
    diffs.push(state.body.pressure - 0.7);
  }
  assert.ok(Math.abs(diffs[1] - 2 * diffs[0]) < 1e-12);
  assert.equal(diffs[1], diffs[2]);
  assert.ok(Math.abs(diffs[3] - 3 * diffs[0]) < 1e-12);
  f.api.env.WHALE_FATIGUE_SOFT = ".001";
  f.api.env.WHALE_FATIGUE_HIGH = ".002";
  f.actions.push(...Array.from({ length: 7 }, () => choose("set_alarm", { time: "08:30" })));
  await f.step(at);
  const initial = (await f.state()).body.pressure;
  await f.step(at + 10000);
  const oneCall = (await f.state()).body.pressure;
  for (const seconds of [12, 14, 16, 18, 20]) await f.step(at + seconds * 1000);
  const fiveCalls = (await f.state()).body.pressure;
  assert.ok(Math.abs(oneCall - initial - (fiveCalls - oneCall)) < 1e-12);
  assert.match(JSON.stringify(f.calls[0].messages), /有点读不进去了/);
  assert.equal((await f.one("SELECT count(*) AS n FROM model_usage WHERE task='awake_react'")).n, 7);
});

test("长来信逐页取用，大额累计账单与单次窗口预算分别核算", async (t) => {
  const f = await lifeFixture(t);
  await pair(f, lin);
  const content = "甲".repeat(720) + "乙".repeat(720) + "结尾";
  await f.receive("long", content);
  f.actions.push(
    choose("open_letter", { id: "long" }),
    choose("open_letter", { id: "long", page: 2 }),
    choose("open_letter", { id: "long", page: 3 }),
    choose("wait", { minutes: 5 }),
  );
  for (let i = 0; i < 4; i++) await f.step(time("06:40:00") + i * 1000);
  assert.doesNotMatch(JSON.stringify(f.calls[0]), /甲甲/);
  assert.doesNotMatch(JSON.stringify(f.calls[1]), /乙乙|结尾/);
  assert.doesNotMatch(JSON.stringify(f.calls[2]), /结尾/);
  assert.match(JSON.stringify(f.calls[3]), /结尾/);
  assert.ok(f.api.estimateInput(f.calls[3]) > f.api.estimateInput(f.calls[1]));
  assert.equal((await f.state()).mode, "awake");
  assert.ok(f.api.estimateInput(f.calls.at(-1)) < 131072);
  assert.equal((await f.one("SELECT sum(input) AS total FROM model_usage WHERE task='awake_react'")).total, 4000000);
});

test("常驻计时器与 QQ 网关和后台回执相连，等待原投递的会话在确认到来时才继续", async (t) => {
  const f = await lifeFixture(t);
  await seedMorning(f);
  let alarm;
  const timers = {
    setTimeout(fn, ms) {
      return (alarm = { at: Date.now() + ms, fn });
    },
    clearTimeout(ticket) {
      if (alarm === ticket) alarm = undefined;
    },
  };
  const clock = f.api.createResidentClock({
    mirror: async () => {},
    backupResident: async () => {},
    isClosed: () => false,
    timers,
  });
  async function fire() {
    assert.ok(alarm);
    const ticket = alarm;
    alarm = undefined;
    f.set(ticket.at);
    await ticket.fn();
  }
  const started = Promise.withResolvers(),
    receipt = Promise.withResolvers();
  f.qq.send = () => {
    started.resolve();
    return receipt.promise;
  };
  f.actions.push(
    choose("open_letter", { id: "clock" }),
    choose("send_qq", { replyTo: "clock", art: "A4", text: "给你。" }),
    choose("wait", { event: "delivery", ref: "R8" }),
    choose("rest", { minutes: 10 }),
  );
  await f.receive("clock", "现在方便吗", lin, "小林", clock.after);
  await fire();
  await fire();
  await started.promise;
  await fire();
  assert.equal(f.calls.length, 3);
  assert.equal((await f.state()).life.pause.target.ref, "R8");
  assert.ok(alarm.at > time("06:45:00"));
  f.set("06:45:00");
  receipt.resolve(Response.json({ id: "confirmed-8" }));
  await clock.deliverInBackground();
  assert.ok(alarm.at < time("06:45:01"));
  await fire();
  assert.match(JSON.stringify(f.calls[3].messages), /R8 在 06:45 QQ 平台已确认送达/);
  assert.equal((await f.state()).life.pause.kind, "rest");
  clock.cancelTimer();
});

test("从书桌实际来源翻标题、遇到不可用后重取正文，长文逐段计时存书签", async (t) => {
  const f = await lifeFixture(t);
  const first = "甲".repeat(720),
    second = "乙".repeat(720),
    tail = "尾声";
  let unavailable = true;
  f.media.read = (url) => {
    if (new URL(url).pathname.endsWith("/feeds"))
      return Response.json({
        status: "ok",
        result: {
          links: [
            {
              share_url: "https://example.test/view?link_id=abc",
              title: "剪辑访谈",
              description: "摘要不等于正文",
            },
          ],
        },
      });
    if (unavailable) return new Response(null, { status: 503 });
    return Response.json({
      status: "ok",
      result: { link: { title: "剪辑访谈", text: JSON.stringify([{ text: first + second + tail }]) } },
    });
  };
  const save = choose("save_reading", {
    id: "abc",
    material: "open",
    source: "heybox",
    question: "怎么剪的？",
  });
  f.actions.push(choose("find_reading", { source: "heybox" }), save,
    choose("save_reading", { id: "abc", source: "heybox" }));
  await f.step();
  await f.step("06:40:01");
  assert.match(JSON.stringify(f.calls[1].messages), /看到的标题/);
  assert.doesNotMatch(JSON.stringify(f.calls[1].messages), /摘要不等于正文|甲甲/);
  assert.equal((await f.one("SELECT count(*) AS n FROM life_bookmarks")).n, 0);
  unavailable = false;
  await f.step("06:40:02");
  assert.match(JSON.stringify(f.calls[2].messages), /不可用/);
  const book = await f.one("SELECT id FROM life_bookmarks");
  f.actions.push(
    choose("read_next", { id: book.id, after: "到段尾看看手机" }),
    choose("read_next", { id: book.id }),
    choose("bookmarks"),
  );
  await f.step("06:40:03");
  const firstEnd = (await f.state()).nextAt;
  const reading = JSON.parse((await f.one("SELECT detail FROM activities WHERE (detail::jsonb#>>'{readingTarget}')=?", book.id)).detail);
  assert.equal(reading.detail.source, "heybox");
  await f.step(firstEnd - 1);
  assert.equal(f.calls.length, 4);
  await f.restart();
  await f.step(firstEnd);
  assert.match(JSON.stringify(f.calls[4].messages), /到段尾看看手机/);
  assert.ok(JSON.stringify(f.calls[4].messages).includes(first));
  assert.doesNotMatch(JSON.stringify(f.calls[4].messages), /乙乙|尾声/);
  await f.step((await f.state()).nextAt);
  assert.equal((await f.one("SELECT position FROM life_bookmarks")).position, 2);
  assert.match(JSON.stringify(f.calls[5].messages), /乙乙/);
  assert.doesNotMatch(JSON.stringify(f.calls[5].messages), /尾声/);
});

test("续读暂时断线保留位置，来源确认末尾后再次翻页直接返回", async (t) => {
  const f = await lifeFixture(t);
  const continuation = JSON.stringify({ source: "heybox", action: "open", id: "abc", offset: 200 });
  await f.sql.prepare("INSERT INTO life_bookmarks VALUES('B1','self','短文','https://www.xiaoheihe.cn/link/abc','',1,?,'article')").run(continuation);
  let requests = 0;
  f.media.read = () => {
    requests++;
    return requests === 1 ? new Response(null, { status: 503 }) :
      Response.json({ status: "ok", result: { link: { title: "短文", text: "缩短的正文" } } });
  };
  f.actions.push(...Array.from({ length: 3 }, () => choose("read_next", { id: "B1" })));
  await f.step();
  assert.equal((await f.log()).at(-1).status, "failed");
  assert.equal((await f.one("SELECT continuation FROM life_bookmarks")).continuation, continuation);
  await f.step("06:40:01");
  assert.match((await f.log()).at(-1).text, /已读到末尾/);
  assert.equal((await f.one("SELECT continuation FROM life_bookmarks")).continuation, null);
  await f.restart();
  await f.step("06:40:02");
  assert.equal(requests, 2);
  assert.equal((await f.one("SELECT position FROM life_bookmarks")).position, 1);
  assert.equal((await f.one("SELECT count(*) AS n FROM activities")).n, 0);
});

test("断电留下的附件准备可续跑，已开始消息 POST 的编号只核对回执", async (t) => {
  const f = await lifeFixture(t);
  await seedMorning(f);
  await f.receive("persist", "那两张准备好了么？");
  const insert = f.sql.prepare(
    "INSERT INTO messages(id,peer,made,side,body,art,reply_to,seq,batch_id) VALUES(?,?,?,'out',?,'A4','qq:persist',?,?)",
  );
  insert.run("R1", lin, Date.now(), "第一张", 1, "batch1");
  insert.run("R2", lin, Date.now(), "第二张", 2, "batch2");
  await f.sql.exec(
    "INSERT INTO deliveries(id,state,attempt,token) VALUES('R1','sending',1,'dead-a'),('R2','preparing',1,'dead-b')",
  );
  await f.restart();
  assert.equal((await f.one("SELECT state FROM deliveries WHERE id='R1'")).state, "unknown");
  await Promise.all([f.clock.deliverInBackground(), f.clock.deliverInBackground()]);
  await f.restart();
  await f.clock.deliverInBackground();
  assert.deepEqual(
    f.posts.map((p) => [p.body.content, p.body.msg_seq]),
    [["第二张", 2]],
  );
  assert.deepEqual(
    f.uploads.map((p) => Buffer.from(p.body.file_data, "base64")),
    [lighthouse],
  );
  assert.equal((await f.one("SELECT state FROM deliveries WHERE id='R2'")).state, "sent");
  assert.equal(f.calls.length, 0);
});
