import { readFile, readdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { all, one, query, transaction } from "../../db/connection";
import { house, tickLock, unlock, commit } from "../../db/resident";
import { initializeCabin } from "../../lib/cabin-store";
import { upgradeExperience } from "../../lib/experience-migration";

export async function migrateSchema(directory) {
  const files = (await readdir(directory)).filter(f => /^\d{4}_.*\.sql$/.test(f)).sort();
  if (!files.length) throw Error("缺少 PostgreSQL 迁移");
  await transaction(async () => {
    await query("SELECT pg_advisory_xact_lock(74680101)");
    const host = await one("SELECT pg_is_in_recovery() AS standby, current_setting('server_version_num')::int / 10000 AS major");
    if (host.standby || host.major !== 16) throw Error("常驻端需要 PostgreSQL 16 主库");
    await query("CREATE TABLE IF NOT EXISTS whale_migrations (name text PRIMARY KEY, digest text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())");
    const applied = await all("SELECT name,digest FROM whale_migrations ORDER BY name");
    if (applied.some((row,i) => row.name !== files[i])) throw Error("数据库迁移历史与此版本不符");
    for (const [i,file] of files.entries()) {
      const sql = await readFile(new URL(file,directory), "utf8");
      const digest = createHash("sha256").update(sql).digest("hex");
      if (applied[i]) {
        if (applied[i].digest !== digest) throw Error("已应用迁移校验失败 " + file);
      } else {
        await query(sql);
        await query("INSERT INTO whale_migrations(name,digest) VALUES(?,?)",[file,digest]);
      }
    }
    const ext = await one("SELECT extversion FROM pg_extension WHERE extname='vector'");
    if (ext?.extversion !== "0.6.0") throw Error("需要 pgvector 0.6.0");
  });
}

export async function migrateCabin() {
  if(!await one("SELECT 1 FROM resident WHERE id='whale' AND (state->>'cabinVersion') IS DISTINCT FROM '1'")) return;
  const token=await tickLock(Date.now());
  if(!token) {
    if(process.argv.includes("--migrate-only")) throw Error("常驻端仍在处理动作，稍后重试迁移");
    return;
  }
  try {
    const {state}=await house();
    if(state.cabinVersion!==1) await commit(token,state,await initializeCabin(state));
  } finally {await unlock(token);}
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
  await migrateCabin();
}
