import assert from "node:assert/strict";
import test from "node:test";
import { readMedia } from "../lib/media.ts";

test("小黑盒按清理后的正文字数续读，只向本站发送账号 cookie", async () => {
  const calls = [];
  const request = async (input, init) => {
    const url = new URL(input);
    calls.push([url.host, url.pathname, url.searchParams.get("link_id"), init.headers.Cookie]);
    return Response.json({ status: "ok", result: {
      link: { title: "<b>标题</b>", text: JSON.stringify([{ text: "第一段" }, { text: "第二段" }]) },
    } });
  };
  const query = { source: "heybox", action: "open", id: "abc", offset: 4 };
  const result = await readMedia(query, { request, heyCookie: "hey-test", biliCookie: "bili-test" });
  assert.deepEqual(calls, [["api.xiaoheihe.cn", "/bbs/app/link/tree", "abc", "hey-test"]]);
  assert.deepEqual(result, {
    level: "article", status: "ok", items: [{
      id: "abc", title: "标题", body: "第二段", url: "https://api.xiaoheihe.cn/v3/bbs/app/api/web/share?link_id=abc",
    }], nextOffset: 7, atEnd: true,
  });
});

test("B 站历史列表保留分 P 播放进度，没有账号或缺少游标时不发请求", async () => {
  const query = { source: "bili", action: "history" };
  const calls = [];
  const request = async (input, init) => {
    calls.push([new URL(input).pathname, init.headers.Cookie]);
    return Response.json({ code: 0, data: { list: [{ history: { bvid: "BV1aE4M6jEtx", page: 2, part: "下集" },
      title: "片名", progress: 12, duration: 60, view_at: 100 }] } });
  };
  assert.equal((await readMedia(query, { request })).status, "needs_login");
  const net = { request, biliCookie: "account" };
  assert.equal((await readMedia({ ...query, page: 2 }, net)).status, "history_cursor_required");
  const result = await readMedia(query, net);
  assert.deepEqual(calls, [["/x/web-interface/history/cursor", "account"]]);
  assert.deepEqual(result.items, [{ id: "BV1aE4M6jEtx", title: "片名", body: "",
    url: "https://www.bilibili.com/video/BV1aE4M6jEtx?p=2",
    playback: { page: 2, part: "下集", viewedAt: 100, seconds: 12, duration: 60 },
  }]);
});
