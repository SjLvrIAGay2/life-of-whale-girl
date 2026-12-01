import assert from "node:assert/strict";
import test from "node:test";
import {
  choose,
  completion,
  firstLetter,
  secondLetter,
  lifeFixture,
  seedMorning,
  lighthouse,
  lin,
  time,
} from "./life-fixture.mjs";

for (const overwork of [false, true])
  test(
    overwork
      ? "清晨第六轮图片入列即过劳入睡，睡后原投递仍到达"
      : "常驻端完整走完清晨十一轮，核对图片、段尾和闹钟",
    async (t) => {
      const f = await lifeFixture(t);
      await seedMorning(f);
      const received = Promise.withResolvers(),
        ack = Promise.withResolvers();
      f.qq.send = () => {
        received.resolve();
        return ack.promise;
      };
      const attach = choose("send_qq", {
        text: "昨晚那张，给你。",
        art: "A4",
        replyTo: "M21",
        fulfills: "last-night",
      });
      f.actions.push(
        choose("bookmarks"),
        choose("read_next", { id: "B7" }),
        choose("open_letter", { id: "M21" }),
        choose("recall", { cue: "昨晚 灯塔 蓝色 早上" }),
        choose("works"),
        (body) => {
          if (overwork) {
            // Choose the real budget between this input and the next (one tool pair larger).
            f.api.env.WHALE_CONTEXT_WINDOW = String(f.api.estimateInput(body) + 1024 + 2048 + 230);
          }
          return completion(attach);
        },
      );
      const first = await f.step();
      const session = first.session;
      assert.ok(session);
      assert.match(JSON.stringify(f.calls[0].messages), /自然醒来/);
      await f.step("06:40:01");
      f.set("06:42:00");
      await f.receive("M21", firstLetter);
      assert.equal((await f.step()).status, "paused");
      assert.equal(f.calls.length, 2);
      await f.step("06:43:01");
      assert.match(JSON.stringify(f.calls[2].messages), /第 13 段/);
      assert.match(JSON.stringify(f.calls[2].messages), /小林.*06:42.*M21/);
      assert.doesNotMatch(JSON.stringify(f.calls[2]), /昨晚说的那张图现在方便/);
      await f.step("06:43:02");
      assert.ok(JSON.stringify(f.calls[3].messages).includes(firstLetter));
      await f.step("06:43:03");
      assert.match(JSON.stringify(f.calls[4].messages), /last-night-qq/);
      const boundary = await f.step("06:44:00");
      assert.match(JSON.stringify(f.calls[5].messages), /A4.*蓝色灯塔/);
      assert.equal((await f.one("SELECT art FROM messages WHERE id='R8'")).art, "A4");
      assert.equal(boundary.status, overwork ? "asleep" : "acted");
      await received.promise;
      assert.equal((await f.one("SELECT state FROM deliveries WHERE id='R8'")).state, "sending");
      if (!overwork) {
        f.actions.push(
          choose("read_next", { id: "B7" }),
          choose("rest", { minutes: 10 }),
          choose("open_letter", { id: "M22" }),
          choose("set_alarm", { time: "08:30" }),
          choose("try_sleep"),
        );
        await f.step("06:44:01");
        assert.match(JSON.stringify(f.calls[6].messages), /R8 已入列，送达待确认/);
        assert.doesNotMatch(JSON.stringify(f.calls[6].messages), /平台已确认送达/);
      }
      f.set("06:45:00");
      ack.resolve(Response.json({ id: "qq-receipt-for-R8" }));
      await f.clock.deliverInBackground();
      assert.equal((await f.one("SELECT at FROM life_events WHERE id='delivery/R8/sent'")).at, time("06:45:00"));
      assert.deepEqual(
        f.posts.map((x) => [x.path.split("/").slice(-2), x.body.media, x.body.msg_id]),
        [[["lin001", "messages"], { file_info: "upload-1" }, "M21"]],
      );
      assert.deepEqual(
        f.uploads.map((x) => Buffer.from(x.body.file_data, "base64")),
        [lighthouse],
      );
      if (!overwork) {
        await f.step("06:49:01");
        assert.match(JSON.stringify(f.calls[7].messages), /R8 在 06:45 QQ 平台已确认送达/);
        assert.match(JSON.stringify(f.calls[7].messages), /第 14 段/);
      }
      const silentCount = f.calls.length;
      await f.restart();
      f.set("06:54:00");
      await f.receive("M22", secondLetter);
      await Promise.all([f.step(), f.step()]);
      await f.step("06:58:59");
      assert.equal(f.calls.length, silentCount);
      assert.equal((await f.one("SELECT noticed FROM life_events WHERE ref='qq:M22'")).noticed, null);
      if (!overwork) {
        assert.equal((await f.state()).life.id, session);
        await f.step("06:59:01");
        assert.match(JSON.stringify(f.calls[8].messages), /实际经过 10 分 0 秒/);
        assert.doesNotMatch(JSON.stringify(f.calls[8].messages), /收到啦/);
        await f.step("06:59:02");
        assert.ok(JSON.stringify(f.calls[9].messages).includes(secondLetter));
        await f.step("07:00:00");
        assert.equal((await f.state()).mode, "awake");
        await f.step("07:03:00");
        assert.deepEqual(
          (await f
            .rows("SELECT ref,at,noticed FROM life_events WHERE kind='mail' ORDER BY at"))
            .map((e) => [e.ref, e.at, e.noticed]),
          [
            ["qq:M21", time("06:42:00"), time("06:43:01")],
            ["qq:M22", time("06:54:00"), time("06:59:01")],
          ],
        );
      }
      const asleep = await f.state(),
        archived = await f.one("SELECT * FROM life_sessions"),
        handoff = JSON.parse(archived.handoff);
      assert.equal(asleep.mode, "asleep");
      assert.equal(asleep.life, undefined);
      assert.equal(f.calls.length, overwork ? 6 : 11);
      await f.api.query("DELETE FROM life_context_frames WHERE session_id=?",[session]);
      const sealed=await f.api.replaySnapshot(session,null);
      assert.equal(sealed.snapshot.coverage,"complete");
      assert.deepEqual(sealed.parts.filter(p=>p.kind==="request").map(p=>p.payload.body),f.calls);
      assert.deepEqual(sealed.parts.filter(p=>p.kind==="response").map(p=>p.payload),f.responses.map(r=>JSON.parse(r)));
      assert.deepEqual(sealed.parts.filter(p=>p.kind==="response").map(p=>p.payload.choices[0].message.tool_calls[0].function.name),
        sealed.parts.filter(p=>p.kind==="log" && p.payload.kind==="turn").map(p=>p.payload.data.name));
      assert.deepEqual(sealed.parts.at(-1).payload,handoff);
      assert.equal(archived.reason, overwork ? "overwork" : "sleep");
      assert.equal(archived.ended, time(overwork ? "06:44:00" : "07:03:00"));
      assert.equal(
        handoff.promises.some((p) => p.id === "last-night"),
        overwork,
      );
      assert.equal((await f.one("SELECT resolved FROM memories WHERE id='last-night'")).resolved, 1);
      assert.equal(handoff.last.action, overwork ? "send_qq" : "try_sleep");
      assert.equal(handoff.bookmarks[0].position, overwork ? 13 : 14);
      assert.equal((await f.one("SELECT position FROM life_bookmarks WHERE id='B7'")).position, overwork ? 13 : 14);
      assert.deepEqual(asleep.alarms ?? {}, overwork ? {} : { alarm: time("08:30:00") });
      if (overwork) {
        assert.equal(handoff.outbox[0].id, "R8");
        assert.equal((await f.one("SELECT noticed FROM life_events WHERE ref='R8'")).noticed, null);
      }
      assert.equal((await f.log()).filter((l) => l.kind === "end").length, 1);
      assert.equal((await f.rows("SELECT * FROM life_sessions")).length, 1);
      await f.api.recycleSleep(Date.now(), 4);
      await f.restart();
      while (await f.api.recycleSleep(Date.now(), 3)) {}
      await f.step();
      assert.equal(f.calls.length, silentCount + (overwork ? 0 : 3));
      const memories = await f.rows("SELECT * FROM memories WHERE (details::jsonb#>>'{session}')=?", session);
      assert.ok(memories.some((m) => m.scope === "chat:" + lin && m.body.includes(firstLetter)));
      assert.equal(
        memories.some((m) => m.source === "delivery/R8/sent"),
        !overwork,
      );
      assert.equal(
        memories.some((m) => m.body.includes(secondLetter)),
        !overwork,
      );
      assert.ok(
        memories.every((m) => JSON.parse(m.evidence).some((k) => k.startsWith("life/" + session + "/"))),
      );
      assert.equal(new Set(memories.map((m) => m.source + "|" + m.body)).size, memories.length);
      const home = await f.api.publicHome();
      assert.equal(home.mode, "asleep");
      assert.equal(home.activities.filter((a) => a.kind === "reading").length, 1);
      assert.doesNotMatch(JSON.stringify(home), /小林|M21|M22|R8|A4|蓝色灯塔|收到啦|昨晚说的/);
      const pic = await f.api.picture(new Request("https://house.test/picture/A4"), {
        params: Promise.resolve({ id: "A4" }),
      });
      assert.equal(pic.status, 404);
      assert.doesNotMatch(JSON.stringify(f.calls), /另一位好友的私密原话/);
      const wake = overwork ? asleep.wakeAt : time("08:30:00");
      f.actions.push(choose("check_receipt", { id: "R8" }));
      await f.step(wake);
      assert.notEqual((await f.state()).life.id, session);
      assert.equal((await f.rows("SELECT * FROM life_sessions")).length, 2);
      assert.match((await f.log()).at(-1).text, /R8 QQ 平台已确认送达/);
      assert.match(JSON.stringify(f.calls.at(-1).messages), /记得回来查剪辑的原因/);
      assert.doesNotMatch(JSON.stringify(f.calls.at(-1).messages), /昨晚说的那张图现在方便|收到啦，我上车了/);
      f.actions.push(choose("bookmarks"), choose("focus", { audience: lin }), choose("works"));
      await f.step(wake + 1000);
      assert.ok(
        (await f
          .log())
          .at(-1)
          .text.includes("第 " + (overwork ? 13 : 14) + " 段末"),
      );
      await f.step(wake + 2000);
      await f.step(wake + 3000);
      assert.match((await f.log()).at(-1).text, /A4《蓝色灯塔》/);
      assert.doesNotMatch((await f.log()).at(-1).text, /A5/);
      assert.equal(f.posts.length, 1);
    },
  );
