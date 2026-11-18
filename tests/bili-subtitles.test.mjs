import assert from "node:assert/strict";
import test from "node:test";
import { numbers } from "../config/numbers.ts";
import { readMedia } from "../lib/media.ts";

const bvid = "BV1aE4M6jEtx";
const query = { source: "bili", action: "subtitles", id: bvid };
const track = (lan, path) => ({ lan, subtitle_url: "//aisubtitle.hdslb.com/" + path });
const cue = (from, content) => ({ from, to: Number(from) + 1, content });

function bilibili(player, file) {
  const calls = [];
  const request = async (input, init) => {
    const url = new URL(input);
    const cookie = new Headers(init.headers).get("cookie");
    calls.push({ path: url.pathname, cid: url.searchParams.get("cid"), cookie });
    const ok = data => Response.json({ code: 0, data });
    switch (url.pathname) {
      case "/x/web-interface/nav":
        return ok({ wbi_img: { img_url: "https://i.hdslb.com/" + "a".repeat(32) + ".png", sub_url: "https://i.hdslb.com/" + "b".repeat(32) + ".png" } });
      case "/pgc/view/web/season":
        return ok({ episodes: [{ id: 123, bvid, cid: 303 }] });
      case "/x/web-interface/wbi/view":
        return ok({ bvid: url.searchParams.get("bvid"), aid: 1, cid: 101, pages: [{ cid: 101 }, { cid: 202 }], title: "测试视频" });
      case "/x/player/v2":
        return ok(player(url.searchParams.get("cid"), cookie));
      default:
        assert.equal(url.hostname, "aisubtitle.hdslb.com");
        assert.equal(cookie, null);
        return file(url.pathname);
    }
  };
  return { calls, request };
}

test("空列表可重新查询，读到正文后续读和回看均只访问内存", async () => {
  let available = false;
  const { request, calls } = bilibili(
    () => ({ subtitle: { subtitles: available ? [track("en", "en"), track("ai-zh", "zh")] : [] } }),
    () => Response.json({ body: [cue(0, "甲"), cue("2.5", "乙"), cue(4, "丙")] }),
  );
  const net = { request, overrides: { "numbers.subtitleLines": 1 } };
  assert.equal((await readMedia(query, net)).status, "no_subtitles");
  available = true;
  const [first, second] = await Promise.all([readMedia(query, net), readMedia({ ...query, offset: 1 }, net)]);
  assert.equal(first.items[0].body, "0s 甲");
  assert.equal(first.nextOffset, 1);
  assert.equal(first.atEnd, false);
  assert.equal(second.items[0].body, "2s 乙");
  assert.equal(calls.filter(c => c.path === "/x/player/v2").length, 2);
  assert.equal(calls.filter(c => c.path === "/zh").length, 1);
  const fetched = calls.length;
  available = false;
  const rest = await readMedia({ ...query, offset: first.nextOffset }, { request });
  assert.equal(rest.items[0].body, "2s 乙\n4s 丙");
  assert.equal(rest.atEnd, true);
  assert.equal((await readMedia({ ...query, offset: rest.nextOffset }, net)).status, "end_of_subtitles");
  assert.equal((await readMedia(query, net)).items[0].body, first.items[0].body);
  assert.equal(calls.length, fetched);
});

test("分 P、番剧分集和账号各自读取对应的字幕", async () => {
  const { request, calls } = bilibili(
    (cid, cookie) => cookie
      ? { subtitle: { subtitles: [track("zh-CN", cid)] } }
      : { need_login_subtitle: true, subtitle: { subtitles: [{ lan: "zh", subtitle_url: "" }] } },
    path => Response.json({ body: [cue(0, path)] }),
  );
  const net = { request, biliCookie: "test-session" };
  assert.equal((await readMedia(query, net)).items[0].body, "0s /101");
  assert.equal((await readMedia({ ...query, page: 2 }, net)).items[0].body, "0s /202");
  assert.equal((await readMedia({ ...query, id: "ep123" }, net)).items[0].body, "0s /303");
  assert.equal((await readMedia(query, { request })).status, "needs_login");
  assert.deepEqual(calls.filter(c => c.path === "/x/player/v2").map(c => c.cid), ["101", "202", "303", "101"]);
  assert.equal((await readMedia({ ...query, page: 3 }, net)).status, "part_not_found");
});

test("空文件可重读，旧书签按原文件的句子位置续读", async () => {
  let body = [];
  const { request } = bilibili(() => ({ subtitle: { subtitles: [track("zh", "zh")] } }),
    () => Response.json({ body }));
  const net = { request, overrides: { "numbers.subtitleChars": 160 } };
  assert.equal((await readMedia(query, net)).status, "no_subtitles");
  body = [cue(0, "甲".repeat(100)), cue(1, ""), cue(2, "乙".repeat(100)), cue(3, "丙")];
  const first = await readMedia(query, net);
  assert.equal(first.nextOffset, 2);
  const rest = await readMedia({ ...query, offset: first.nextOffset }, net);
  assert.equal(rest.items[0].body, "2s " + "乙".repeat(100) + "\n3s 丙");
  assert.equal(rest.nextOffset, 4);
  assert.equal(rest.atEnd, true);
});

test("短链接的续读进度使用解析出的 BV 号和分 P", async () => {
  const source = bilibili(cid => ({ subtitle: { subtitles: [track("zh", cid)] } }),
    () => Response.json({ body: [cue(0, "上"), cue(1, "下")] }));
  const net = {
    overrides: { "numbers.subtitleLines": 1 },
    request: (input, init) => new URL(input).hostname === "b23.tv"
      ? Response.redirect("https://www.bilibili.com/video/" + bvid + "?p=2", 302)
      : source.request(input, init),
  };
  const first = await readMedia({ ...query, id: "https://b23.tv/share" }, net);
  assert.deepEqual(first.resolved, { id: bvid, page: 2 });
  const requests = source.calls.length;
  const second = await readMedia({ ...query, ...first.resolved, offset: first.nextOffset }, net);
  assert.equal(second.items[0].body, "1s 下");
  assert.equal(source.calls.length, requests);
});

test("一个轨道不可用时继续尝试其它轨道，限流后停止", async () => {
  const tracks = [
    track("en", "english"), { lan: "zh", subtitle_url: "https://example.org/untrusted" },
    track("zh-Hans", "empty"), track("ai-zh", "broken"),
  ];
  let limited = true;
  const { request, calls } = bilibili(
    () => ({ subtitle: { subtitles: tracks } }),
    path => {
      if (path === "/empty") return Response.json({ body: [] });
      if (path === "/broken") return limited ? new Response(null, { status: 429 }) : Response.json({ other: [] });
      return Response.json({ body: [cue(1, "Hello")] });
    },
  );
  assert.equal((await readMedia(query, { request })).status, "rate_limited");
  assert.equal(calls.some(c => c.path === "/english" || c.path === "/untrusted"), false);
  limited = false;
  assert.equal((await readMedia(query, { request })).items[0].body, "1s Hello");
  assert.deepEqual(calls.filter(c => ["/empty", "/broken", "/english"].includes(c.path)).map(c => c.path),
    ["/empty", "/broken", "/empty", "/broken", "/english"]);
});

test("过期的字幕会在下次打开时重新加载", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let caption = "第一版";
  const { request } = bilibili(() => ({ subtitle: { subtitles: [track("zh", "sub")] } }),
    () => Response.json({ body: [cue(0, caption)] }));
  assert.equal((await readMedia(query, { request })).items[0].body, "0s 第一版");
  caption = "第二版";
  t.mock.timers.tick(numbers.defaults.subtitleCacheMs + 1);
  assert.equal((await readMedia(query, { request })).items[0].body, "0s 第二版");
});
