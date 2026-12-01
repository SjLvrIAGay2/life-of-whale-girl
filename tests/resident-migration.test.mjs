import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { firstState } from "../content/initial.ts";
import { bundleResident } from "./resident-fixture.mjs";

async function residentCli(t) {
  const dir = await mkdtemp(join(tmpdir(), "whale-migrate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bundle = await bundleResident(dir, { entryPoints: ["runtime/resident.mjs"] });
  await cp("drizzle", join(dir, "drizzle"), { recursive: true });
  await mkdir(join(dir, "data"));
  const file = join(dir, "data", "old.sqlite");
  function run(mode, input) {
    const env = { ...process.env, WHALE_DB: file, WHALE_ORIGIN: "", WHALE_MIRROR_PRIVATE: "" };
    delete env.WHALE_SELF_HOSTED;
    return spawnSync(process.execPath, [bundle, mode], {
      env,
      input, encoding: "utf8", timeout: 30000,
    });
  }
  return { file, run };
}

test("常驻端在加载镜像密钥前升级旧 SQLite，再次迁移不重复写入", async t => {
  const { file, run } = await residentCli(t);
  const old = new DatabaseSync(file);
  const state = firstState(100);
  delete state.experienceVersion;
  state.name = "旧站名";
  try {
    for (const name of ["0000_medical_liz_osborn", "0001_whale_home"])
      old.exec(await readFile("drizzle/" + name + ".sql", "utf8"));
    old.prepare("INSERT INTO resident(id,state,revision) VALUES('whale',?,9)").run(JSON.stringify(state));
    old.exec("INSERT INTO messages(id,peer,made,side,body) VALUES('letter','web-original',15,'in','旧消息')");
    old.exec("INSERT INTO messages(id,peer,made,side,body,reply_to) VALUES('reply','web-original',16,'out','旧回复','letter')");
    const observation = old.prepare("INSERT INTO memories(id,made,scope,kind,body,source,evidence) VALUES(?,10,?,'observation',?,'https://bilibili.com','[]')");
    for (const scope of ["public", "self"])
      observation.run(scope, scope, "bili / subtitles · BV1aE4M6jEtx\n字幕标题\n原文");
  } finally { old.close(); }
  for (let pass = 0; pass < 2; pass++) {
    const migrationRun = run("--migrate-only");
    assert.equal(migrationRun.status, 0, migrationRun.stderr);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const row = db.prepare("SELECT state,revision,lease FROM resident").get();
      const saved = JSON.parse(row.state);
      assert.equal(saved.name, state.name);
      assert.equal(saved.experienceVersion, 1);
      assert.equal(saved.cabinVersion, 1);
      assert.equal(row.revision, 11);
      assert.equal(row.lease, null);
      assert.equal(db.prepare("SELECT handled_at FROM messages WHERE id='letter'").get().handled_at, 15);
      assert.deepEqual(db.prepare("SELECT id FROM activities").all().map(r => r.id), ["public"]);
      assert.equal(db.prepare("SELECT count(*) AS n FROM cabin_items WHERE id='cabin'").get().n, 1);
      const migration = JSON.parse(db.prepare("SELECT value FROM channel_state WHERE id='health/migration'").get().value);
      assert.equal(migration.before.messages, 2);
      assert.equal(migration.after.activities, 1);
    } finally { db.close(); }
  }
});

test("常驻端导入旧存档时复原会话、清理旧租约并过滤临时凭据", async t => {
  const { file, run } = await residentCli(t);
  const state = firstState(100);
  delete state.cabinVersion;
  const save = JSON.stringify({
    resident: [{ id: "whale", state: JSON.stringify(state), revision: 9, lease: "old-lock",
      lease_until: 9999999999999, budget_day: "", calls: 2 }],
    messages: [
      { id: "in", peer: "web-old", side: "in", made: 15, body: "旧来信" },
      { id: "out", peer: "web-old", side: "out", made: 16, body: "旧回信", reply_to: "in" },
    ],
    channel_state: [{ id: "friend/qq-a", value: "web-old" }, { id: "sync-key", value: "temporary" }],
    memories: [{ id: "personal", made: 10, scope: "self", kind: "event", body: "私有记忆",
      source: "", resolved: 0, evidence: "[]" }],
  });
  const imported = run("--import", save);
  assert.equal(imported.status, 0, imported.stderr);
  const duplicate = run("--import", save);
  assert.notEqual(duplicate.status, 0);
  assert.match(duplicate.stderr, /Import requires an empty resident database/);
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare("SELECT state,revision,calls,lease,lease_until FROM resident").get();
    assert.equal(JSON.parse(row.state).cabinVersion, 1);
    assert.deepEqual([row.revision, row.calls, row.lease, row.lease_until], [10, 2, null, 0]);
    assert.equal(db.prepare("SELECT value FROM channel_state WHERE id='friend/qq-a'").get().value, "web-old");
    assert.equal(db.prepare("SELECT 1 FROM channel_state WHERE id='sync-key'").get(), undefined);
    const letter = db.prepare("SELECT handled_at,seq,voice,reviewed,withheld,withdrawn FROM messages WHERE id='in'").get();
    assert.deepEqual({ ...letter }, { handled_at: 15, seq: 1, voice: 0, reviewed: 0, withheld: 0, withdrawn: 0 });
    assert.equal(db.prepare("SELECT hidden FROM memories WHERE scope='self' AND id='personal'").get().hidden, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM activities").get().n, 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM messages").get().n, 2);
  } finally { db.close(); }
});
