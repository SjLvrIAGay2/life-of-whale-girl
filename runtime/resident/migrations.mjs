import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import pg from "pg";
import { all, one, query, transaction } from "../../db/connection";
import { house, tickLock, unlock, commit } from "../../db/resident";
import { migrateCabinData } from "../../lib/cabin-migration";
import { upgradeExperience } from "../../lib/experience-migration";

export async function checkStore(expectedId) {
  const {initialized}=await one("SELECT to_regclass('whale_store') IS NOT NULL AS initialized");
  const store=initialized && await one("SELECT id::text,position FROM whale_store");
  if(!store || (expectedId && expectedId!==store.id)) throw Error("主库身份与配置不符，请确认连接串和 WHALE_STORE_ID");
  return store;
}

// A session lock is separate from the short action lease and from the write transaction.
// In particular, a second process must never recover a delivery that is still in flight.
export async function acquireResident(url,onLost) {
  const client=new pg.Client({connectionString:url,application_name:"whale-owner",connectionTimeoutMillis:5000,keepAlive:true});
  let owned=false;
  const lost=error=>{
    if(!owned) return;
    owned=false;
    onLost(error??Error("主库连接已断开"));
  };
  client.on("error",lost);
  client.on("end",lost);
  try {
    await client.connect();
    const {rows:[{locked}]}=await client.query("SELECT pg_try_advisory_lock(74680103) AS locked");
    if(!locked) throw Error("此存档已有常驻端或维护任务在运行");
    owned=true;
    return async()=>{owned=false;await client.end();};
  } catch(error) {
    await client.end().catch(()=>{});
    throw error;
  }
}

const sha256=sql=>createHash("sha256").update(sql).digest("hex");
export async function migrateSchema(directory,expectedId) {
  const files = (await readdir(directory)).filter(f => /^\d{4}_.*\.sql$/.test(f)).sort();
  if (!files.length) throw Error("缺少 PostgreSQL 迁移");
  await transaction(async () => {
    await query("SELECT pg_advisory_xact_lock(74680101)");
    if(expectedId) await checkStore(expectedId);
    const host = await one("SELECT pg_is_in_recovery() AS standby, current_setting('server_version_num')::int / 10000 AS major");
    if (host.standby || host.major !== 16) throw Error("常驻端需要 PostgreSQL 16 主库");
    await query("CREATE TABLE IF NOT EXISTS whale_migrations (name text PRIMARY KEY, digest text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
    const applied = await all("SELECT name,digest FROM whale_migrations ORDER BY name");
    if (applied.some((row,i) => row.name !== files[i])) throw Error("数据库迁移历史与此版本不符");
    for (const [i,file] of files.entries()) {
      const sql = (await readFile(new URL(file,directory), "utf8")).replaceAll("\r\n","\n");
      const digest = sha256(sql);
      if (applied[i]) {
        // Previous Windows builds recorded the digest of the CRLF checkout.
        if (applied[i].digest !== digest && applied[i].digest !== sha256(sql.replaceAll("\n","\r\n")))
          throw Error("已应用迁移校验失败 " + file);
      } else {
        await query(sql);
        await query("INSERT INTO whale_migrations(name,digest) VALUES(?,?)",[file,digest]);
      }
    }
    await migrateCabinData();
    const ext = await one("SELECT extversion FROM pg_extension WHERE extname='vector'");
    if (ext?.extversion !== "0.6.0") throw Error("需要 pgvector 0.6.0");
  });
}

export async function migrateResidentState() {
  if (await one("SELECT 1 FROM resident WHERE id='whale' AND (state->>'experienceVersion') IS DISTINCT FROM '1'")) {
    const lock=await tickLock(Date.now());
    if (!lock) throw Error("常驻端仍在处理动作，稍后重试迁移");
    try {
      const {state}=await house();
      if (state.experienceVersion!==1) {
        const repairs=await upgradeExperience(state);
        await commit(lock,state,repairs);
      }
    } finally { await unlock(lock); }
  }
  await migrateCabinData();
}
