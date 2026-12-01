import { sqlite } from "../bindings.mjs";
import { inventory } from "../recovery.mjs";
import { readFileSync } from "node:fs";
import { house, tickLock, unlock, commit } from "../../db/resident";
import { initializeCabin } from "../../lib/cabin-store";
import { upgradeExperience } from "../../lib/experience-migration";

export function migrateSchema(entryURL) {
  const exists = sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='resident'",
    )
    .get();
  const upgrading=!sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name='activities'").get();
  const beforeMigration=upgrading?inventory(sqlite):null;
  if (!exists) {
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      for (const s of ["0000_medical_liz_osborn", "0001_whale_home"])
        sqlite.exec(
          readFileSync(
            new URL("./drizzle/" + s + ".sql", entryURL),
            "utf8",
          ),
        );
      sqlite.exec("COMMIT");
    } catch (e) {
      sqlite.exec("ROLLBACK");
      throw e;
    }
  }
  const drawingColumns = sqlite.prepare("PRAGMA table_info(drawings)").all();
  if (!drawingColumns.some((column) => column.name === "png"))
    sqlite.exec(
      readFileSync(new URL("./drizzle/0002_drawing_png.sql", entryURL), "utf8"),
    );
  if (!sqlite.prepare("PRAGMA table_info(messages)").all().some((column) => column.name === "voice"))
    sqlite.exec(readFileSync(new URL("./drizzle/0003_message_voice.sql", entryURL), "utf8"));
  if (!sqlite.prepare("PRAGMA table_info(messages)").all().some((column) => column.name === "handled_at")) {
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      sqlite.exec(readFileSync(new URL("./drizzle/0004_social_chat.sql", entryURL), "utf8"));
      sqlite.exec("COMMIT");
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  }
  if (!sqlite.prepare("PRAGMA table_info(messages)").all().some(column=>column.name==="reviewed")) {
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      sqlite.exec(readFileSync(new URL("./drizzle/0005_grounded_memory.sql",entryURL),"utf8"));
      sqlite.exec("COMMIT");
    } catch(error) { sqlite.exec("ROLLBACK"); throw error; }
  }
  if (!sqlite.prepare("PRAGMA table_info(messages)").all().some(column => column.name === "image_count")) {
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      sqlite.exec(readFileSync(new URL("./drizzle/0006_chat_context.sql", entryURL), "utf8"));
      sqlite.exec("COMMIT");
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  }
  if (!sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_rules'").get()) {
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      sqlite.exec(readFileSync(new URL("./drizzle/0007_companion.sql", entryURL), "utf8"));
      sqlite.exec("COMMIT");
    } catch (error) { sqlite.exec("ROLLBACK"); throw error; }
  }
  if(!sqlite.prepare("PRAGMA table_info(art_jobs)").all().some(col=>col.name==="promise_id"))
    sqlite.exec(readFileSync(new URL("./drizzle/0008_drawing_commitment.sql",entryURL),"utf8"));
  if(!sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name='activities'").get()) {
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      sqlite.exec(readFileSync(new URL("./drizzle/0009_resident_life.sql",entryURL),"utf8"));
      sqlite.exec("COMMIT");
    } catch(error) {sqlite.exec("ROLLBACK");throw error;}
  }
  if(upgrading && !process.argv.includes("--import")) sqlite.prepare("INSERT OR REPLACE INTO channel_state VALUES('health/migration',?)").run(
    JSON.stringify({time:Date.now(),status:"ok",before:beforeMigration,after:inventory(sqlite)}));
  if (!sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='sync_plan_promise'").get()) {
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      sqlite.exec(readFileSync(new URL("./drizzle/0010_reading_and_plans.sql",entryURL),"utf8"));
      sqlite.exec("COMMIT");
    } catch(error) { sqlite.exec("ROLLBACK"); throw error; }
  }
  if (!sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name='cabin_items'").get()) {
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      sqlite.exec(readFileSync(new URL("./drizzle/0011_cabin_objects.sql",entryURL),"utf8"));
      sqlite.exec("COMMIT");
    } catch(error) {sqlite.exec("ROLLBACK");throw error;}
  }
  if (!sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name='life_sessions'").get()) {
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      sqlite.exec(readFileSync(new URL("./drizzle/0012_react_life.sql",entryURL),"utf8"));
      sqlite.exec("COMMIT");
    } catch(error) {sqlite.exec("ROLLBACK");throw error;}
  }
  return beforeMigration;
}

export async function migrateCabin() {
  if(!sqlite.prepare("SELECT 1 FROM resident WHERE id='whale' AND json_extract(state,'$.cabinVersion') IS NOT 1").get()) return;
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
  if (sqlite.prepare("SELECT 1 FROM resident WHERE id='whale' AND json_extract(state,'$.experienceVersion') IS NOT 1").get()) {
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
