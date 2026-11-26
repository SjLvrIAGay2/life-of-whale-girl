import { sqlite } from "../bindings.mjs";
import { inventory } from "../recovery.mjs";
import { legacyReading } from "../../lib/activities";
import { migrateCabin } from "./migrations.mjs";

function migrateActivities() {
  for(const row of sqlite.prepare("SELECT m.id,m.made,m.body,m.source,m.category,m.details FROM memories m WHERE m.scope='public' AND m.kind='observation' AND m.hidden=0 AND NOT EXISTS(SELECT 1 FROM activities a WHERE a.id=m.id)").iterate()) {
    const detail=legacyReading(row);
    if(detail) sqlite.prepare("INSERT INTO activities VALUES(?,?,?,'detail',?)").run(row.id,row.made,row.made,JSON.stringify({detail}));
  }
}

export async function importSave(beforeMigration) {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const tables = JSON.parse(Buffer.concat(chunks));
  if (sqlite.prepare("SELECT 1 FROM resident LIMIT 1").get())
    throw Error("Import requires an empty resident database");
  sqlite.exec("BEGIN IMMEDIATE");
  try {
    for (const t of [
      "resident",
      "memories",
      "messages",
      "deliveries",
      "daily_posts",
      "drawings",
      "agent_versions",
      "channel_state",
      "memory_rules", "chat_images", "works", "work_steps", "art_jobs", "reply_turns", "model_usage", "memory_vectors","activities","play_saves","site_editions",
      "cabin_types","cabin_items","cabin_requests","cabin_previews",
    ]) {
      const fields = sqlite
        .prepare("PRAGMA table_info(" + t + ")")
        .all()
        .map((x) => x.name);
      const save = sqlite.prepare(
        (t==="cabin_items"?"INSERT OR REPLACE INTO ":"INSERT INTO ") +
          t +
          "(" +
          fields.join(",") +
          ") VALUES(" +
          fields.map(() => "?").join(",") +
          ")",
      );
      for (const row of tables[t] ?? []) {
        if (
          t === "channel_state" &&
          !/^(studio\/|qq-config$|friend\/|owner-peer$|mcp\/|proposal\/|chat-contact\/|chat-quiet\/|contact-prefs\/|qq-promises\/|occasion-receipt\/|episode-receipt\/|followup-receipt\/|standalone-art\/|art-plan\/|promise-check\/)/.test(row.id)
        )
          continue;
        if (t === "resident") {
          row.lease = null;
          row.lease_until = 0;
        }
        if (t === "drawings" && Array.isArray(row.png))
          row.png = Buffer.from(row.png);
        if (t === "messages") { row.voice ??= 0; row.seq ??= 1; row.reviewed ??= 0; row.image_count ??= 0; row.withheld ??= 0; row.withdrawn ??= 0; }
        if (t === "memories") row.hidden ??= 0;
        if (t === "chat_images" && Array.isArray(row.bytes)) row.bytes = Buffer.from(row.bytes);
        if (t === "memory_vectors" && Array.isArray(row.vector)) row.vector = Buffer.from(row.vector);
        if (t === "deliveries") row.next_try ??= 0;
        save.run(...fields.map((k) => row[k] ?? null));
      }
    }
    sqlite.exec("UPDATE messages SET handled_at=made WHERE side='in' AND handled_at IS NULL AND (EXISTS(SELECT 1 FROM memories WHERE id='chat-in-'||messages.id) OR EXISTS(SELECT 1 FROM messages r WHERE r.reply_to=messages.id))");
    migrateActivities();
    const imported=inventory(sqlite);
    const objectTables=["cabin_types","cabin_items","cabin_requests","cabin_previews"].filter(k=>Array.isArray(tables[k]));
    for(const key of ["messages","memories","drawings","works","work_steps","chat_images","memory_rules","art_jobs",...objectTables]) {
      if(imported[key] !== (tables[key]?.length??0)) throw Error("迁移后数量不匹配 "+key);
    }
    sqlite.prepare("INSERT OR REPLACE INTO channel_state VALUES('health/migration',?)").run(JSON.stringify({
      time:Date.now(),status:"ok",before:beforeMigration??{},after:imported,sourceRows:{
        messages:tables.messages?.length??0,drawings:tables.drawings?.length??0,works:tables.works?.length??0}}));
    sqlite.exec("COMMIT");
    console.log(
      "Migrated resident, messages, drawings, credentials and paired friends.",
    );
  } catch (e) {
    sqlite.exec("ROLLBACK");
    throw e;
  }
  await migrateCabin();
}
