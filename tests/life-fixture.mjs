import assert from "node:assert/strict";
import { residentFixture } from "./resident-fixture.mjs";

export const time = (hhmm) => Date.parse("2026-11-27T" + hhmm + "+08:00");
export const lin = "qq-lin001",
  other = "qq-yu0002";
export const lighthouse = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAwAAAAQCAIAAACtAwlQAAAAYklEQVR4nGO4+vo/QcSAVVTNpZWAIqAKCMKpCK4CWR0Wk0TsSn7ergOSOE0CyiEjnCZ5zbwLQfgcTlgRXAWyOuxugjgcp5sIm4SmAq4OuyKgRSiK5LMXE0ToiiBGElCEFQEAqomUM6SQQw8AAAAASUVORK5CYII=",
  "base64",
);
export const firstLetter = "我六点五十就出门了，昨晚说的那张图现在方便发我吗？";
export const secondLetter = "收到啦，我上车了！回头聊。";
export const choose = (name, args = {}) => ({ name, args });
export function completion(action) {
  return Response.json({
    choices: [
      {
        finish_reason: "tool_calls",
        message: {
          role: "assistant",
          tool_calls: [
            {
              type: "function",
              id: "provider-call",
              function: { name: action.name, arguments: JSON.stringify(action.args) },
            },
          ],
        },
      },
    ],
    usage: { prompt_tokens: 1000000, completion_tokens: 23 },
  });
}
export async function lifeFixture(t, start = "06:40:00") {
  let api = await residentFixture(
    t,
    `
    export { createResidentClock } from "./runtime/resident/clock.mjs";
    export { handleGateway } from "./runtime/resident/qq-gateway.mjs";
    export { reviewSleeping } from "./lib/life/associations";
    export { withdrawMessage } from "./lib/memory-control";
    export { replaySnapshot } from "./lib/life/context";
    export { recycleSleep } from "./lib/life/sleep-archive";
    export { processPainting } from "./lib/life/painting-queue";
    export { qqBridge } from "./app/api/v1/life/qq-bridge";
    export { recoverQQDeliveries } from "./lib/qq/delivery";
    export { publicHome } from "./lib/public-page";
    export { GET as picture } from "./app/picture/[id]/route";
    export { house } from "./db/resident";
    export { estimateInput, prepareRequest } from "./lib/life/react-model";
    export { accrue } from "./lib/life/awake";
  `,
  );
  t.mock.timers.enable({ apis: ["Date"], now: time(start) });
  const calls = [], responses=[],
    actions = [],
    uploads = [],
    posts = [],
    reviews = [];
  const reviewer = {};
  const qq = {},
    media = {};
  let clock;
  function connect() {
    Object.assign(api.env, {
      WHALE_DEEPSEEK_API_KEY: "fake",
      WHALE_QQBOT_APPID: "12345",
      WHALE_QQBOT_APPSECRET: "fixture",
      WHALE_MEMORY_EMBED: undefined,
    });
    clock = api.createResidentClock({
      mirror: async () => {},
      backupResident: async () => {},
      isClosed: () => true,
    });
  }
  connect();
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const path = new URL(url).pathname;
    if (!init?.body && media.read) return media.read(url);
    const body = JSON.parse(init.body);
    if (path.endsWith("/chat/completions") && !body.tools) {
      reviews.push(body);
      if (reviewer.transport) return reviewer.transport(url,init);
      if (reviewer.reply) return Response.json({choices:[{message:{content:JSON.stringify(await reviewer.reply(body))}}]});
      return Response.json({ choices: [{ message: { content: JSON.stringify({ title: "窗边的蓝花" }) } }] });
    }
    if (path.endsWith("/chat/completions")) {
      calls.push(body);
      assert.ok(actions.length, "unexpected model call " + calls.length);
      const action = actions.shift();
      const response=typeof action==="function"?await action(body):completion(action);
      responses.push(await response.clone().text());
      return response;
    }
    if (body.appId) return Response.json({ access_token: "qq-fixture", expires_in: 7200 });
    if (path.endsWith("/files")) {
      uploads.push({ path, body });
      return Response.json({ file_info: "upload-" + uploads.length });
    }
    if (path.endsWith("/messages")) {
      posts.push({ path, body, at: Date.now() });
      return qq.send ? qq.send() : Response.json({ id: "platform-" + posts.length });
    }
    throw Error("Unexpected fetch " + path);
  });
  function set(stamp) {
    t.mock.timers.setTime(typeof stamp === "number" ? stamp : time(stamp));
  }
  return {
    get api() {
      return api;
    },
    get sql() {
      return api.sql;
    },
    get clock() {
      return clock;
    },
    calls,
    responses,
    actions,
    uploads,
    posts,
    reviews,
    reviewer,
    qq,
    media,
    set,
    step: async (stamp) => {
      if (stamp !== undefined) set(stamp);
      return clock.step();
    },
    async restart() {
      await clock.deliverInBackground();
      api = await api.reopen();
      connect();
      await api.recoverQQDeliveries();
    },
    async receive(id, body, peer = lin, username = "小林", notify = clock.after) {
      let signals = 0;
      await api.handleGateway(
        {
          action: "event",
          event: {
            op: 0,
            t: "C2C_MESSAGE_CREATE",
            d: {
              author: { user_openid: peer.slice(3), username },
              id,
              content: body,
            },
          },
        },
        (delay) => {
          signals++;
          notify(delay);
        },
      );
      assert.equal(signals, 1);
    },
    state: async () => (await api.house()).state,
    one: (sql,...args) => api.one(sql,...args).then(row => row ?? undefined),
    rows: (sql,...args) => api.all(sql,...args),
    log: async () => (await api.all("SELECT * FROM life_log ORDER BY seq")).map(r => ({...r,...JSON.parse(r.data)})),
  };
}

export async function seedMorning(f) {
  // The saved body has a natural wake due now. Previous-night artifacts are world facts,
  // not messages spliced into the new conversation.
  const state = await f.state(),
    sleep = time("06:34:00"),
    wake = time("06:40:00");
  Object.assign(state, {
    mode: "asleep",
    sleepAt: sleep,
    wakeAt: wake,
    nextAt: wake,
    inBed: true,
    body: { at: sleep, pressure: 0.78 },
    sleepSession: {
      started: sleep,
      deadline: wake,
      threshold: 0.265,
      recovery: 1,
      usualWakeHour: 7,
      naturalAt: wake,
      learn: false,
      visibility: "detail",
    },
  });
  await f.sql.prepare("UPDATE resident SET state=?").run(JSON.stringify(state));
  const sql = f.sql;
  await sql.exec("INSERT INTO life_serial VALUES('R',7)");
  for (const peer of [lin, other])
    await sql.prepare("INSERT INTO channel_state VALUES(?,'paired')").run("friend/" + peer);
  await sql
    .prepare(
      "INSERT INTO life_bookmarks VALUES('B7','public','导演访谈','https://www.bilibili.com/video/BV1aE4M6jEtx','他为什么换掉原来的结尾？',12,NULL,'subtitles')",
    )
    .run();
  const add = sql.prepare("INSERT INTO life_passages VALUES('B7',?,?,?)");
  await add.run(13, "导演提到，最后一幕在剪辑室改了。", 3 * 60000);
  await add.run(14, "他把最后一个镜头留给了窗边的孩子。", 5 * 60000);
  await sql
    .prepare("INSERT INTO drawings(id,made,scope,title,svg,png) VALUES('A4',?,?,'蓝色灯塔','',?)")
    .run(time("03:00:00"), "chat:" + lin, lighthouse);
  await sql
    .prepare("INSERT INTO drawings(id,made,scope,title,svg) VALUES('A5',?,?,'另一位好友的月亮','<svg/>')")
    .run(time("03:15:00"), "chat:" + other);
  const lastNight = time("00:00:00") - 3600000;
  await sql
    .prepare(
      "INSERT INTO messages(id,peer,made,side,body,handled_at) VALUES('last-night-qq',?,?,'in','灯塔这张要蓝色。',?)",
    )
    .run(lin, lastNight, lastNight);
  await sql
    .prepare(
      "INSERT INTO memories(id,made,scope,kind,body,source,evidence,quote) VALUES('next-reading',?,'self','promise','记得回来查剪辑的原因','B7','[\"B7\"]','下次醒来再看')",
    )
    .run(lastNight);
  await sql
    .prepare(
      `INSERT INTO memories(id,made,scope,kind,body,source,evidence,quote,due)
    VALUES('last-night',?,?,'promise','小林为这张图选了蓝色的灯塔，我答应早上给她。','last-night-qq','["last-night-qq"]','早上',?)`,
    )
    .run(lastNight, "chat:" + lin, time("06:40:00"));
  await sql
    .prepare(
      "INSERT INTO memories(id,made,scope,kind,body,source,evidence) VALUES('another',?,?,'event','另一位好友的私密原话','other-source','[]')",
    )
    .run(lastNight, "chat:" + other);
}
