import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

test("公开镜像校验签名，分批同步完成才切换页面和通知订阅者", { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "whale-public-"));
  const keys = generateKeyPairSync("ed25519");
  const keyFile = join(dir, "test.pub");
  const bundle = join(dir, "web.mjs");
  const config = { PORT: "0", WHALE_PUBLIC_STATE: join(dir, "public"), WHALE_MIRROR_PUBLIC: keyFile };
  const before = Object.fromEntries(Object.keys(config).map(k => [k, process.env[k]]));
  const listen = Server.prototype.listen;
  let server, stream;
  t.after(async () => {
    await stream?.cancel();
    if (server) {
      server.closeAllConnections();
      await new Promise(done => server.close(done));
    }
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(keyFile, keys.publicKey.export({ type: "spki", format: "pem" }));
  await build({ entryPoints: ["runtime/web.mjs"], outfile: bundle, platform: "node", format: "esm", bundle: true });
  Object.assign(process.env, config);
  t.mock.method(Server.prototype, "listen", function (...args) {
    server = this;
    return listen.apply(this, args);
  });
  await import(pathToFileURL(bundle).href);
  if (!server.listening) await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const home = async () => (await fetch(origin + "/api/v1/life/home")).json();
  async function send(data, { time = Date.now(), valid = true } = {}) {
    const body = JSON.stringify(data);
    const signature = sign(null, Buffer.from(time + "\n" + body), keys.privateKey).toString("hex");
    const response = await fetch(origin + "/internal/mirror", {
      method: "POST", body, headers: { "x-whale-timestamp": String(time), "x-whale-signature": valid ? signature : "00".repeat(64) },
    });
    return [response.status, await response.text()];
  }

  stream = (await fetch(origin + "/api/v1/life/revisions")).body.getReader();
  const nextEvent = async () => new TextDecoder().decode((await stream.read()).value);
  assert.equal(await nextEvent(), "data: 0\n\n");
  const transfer = "a".repeat(32), epoch = "scope";
  const cursors = { activities: 0, history: 0, art: 0, posts: 1 };
  const page = { name: "新小屋", room: [], posts: [{ day: "2025-06-10", body: "第一篇" }], art: [], revision: 7, cursors };
  const first = { home: page, base: null, transfer, more: true };
  assert.deepEqual(await send(first, { valid: false }), [403, "Forbidden"]);
  assert.deepEqual(await send(first), [200, '{"ok":true,"staged":true}']);
  assert.equal((await home()).revision, 0);

  const id = "00000000-0000-4000-8000-000000000001";
  const base = { revision: 7, cursors, epoch };
  const final = { home: { ...page, art: [{ id, made: 20, title: "公开画稿" }],
    posts: [{ day: "2025-06-12", body: "第二篇" }], cursors: { ...cursors, posts: 2, art: 1 } }, base, transfer, more: false };
  assert.deepEqual(await send(final), [200, JSON.stringify({ missing: [id] })]);
  assert.equal((await home()).revision, 0);
  assert.deepEqual(await send({ drawing: { id, svg: "<svg></svg>" } }), [200, '{"ok":true}']);
  assert.deepEqual(await send(final), [200, '{"ok":true}']);
  assert.equal(await nextEvent(), "data: 7\n\n");
  const live = await home();
  assert.deepEqual(live.posts.map(p => p.day), ["2025-06-12", "2025-06-10"]);
  assert.equal((await fetch(origin + "/picture/" + id)).status, 200);
  assert.deepEqual(await send({ heartbeat: base }), [200, '{"reset":true}']);
  const time = Date.now() + 500;
  assert.deepEqual(await send({ heartbeat: { ...base, cursors: final.home.cursors } }, { time }), [200, '{"ok":true}']);
  assert.equal((await home()).syncedAt, time);
});
