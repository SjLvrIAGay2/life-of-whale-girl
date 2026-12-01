import { numbers } from "../config/numbers.ts";
import { links } from "../config/links.ts";
import { env, sqlite } from "./bindings.mjs";
import { residentBackups } from "./recovery.mjs";
import { failureReason } from "../lib/diagnostics";
import { readFileSync } from "node:fs";
import { house } from "../db/resident";
import { processPainting } from "../lib/life/painting-queue";
import { recoverQQDeliveries } from "../lib/qq/delivery";
import { recycleSleep } from "../lib/life/sleep-archive";
import { indexMemories } from "../lib/semantic-memory";
import { runQQ } from "./resident/qq-socket.mjs";
import { migrateSchema, migrateCabin, migrateResidentState } from "./resident/migrations.mjs";
import { importSave } from "./resident/import-save.mjs";
import { healthRecord, reportFailure } from "./resident/health.mjs";
import { createMirror } from "./resident/mirror.mjs";
import { createResidentClock } from "./resident/clock.mjs";
import { handleGateway } from "./resident/qq-gateway.mjs";
import { createResidentServer } from "./resident/http.mjs";

const beforeMigration = migrateSchema(import.meta.url);
if (process.argv.includes("--migrate-only")) {
  await migrateResidentState();
  sqlite.close();
  process.exit(0);
}
if (process.argv.includes("--import")) {
  await importSave(beforeMigration);
  sqlite.close();
  process.exit(0);
}
await house();
await migrateCabin();
const site = env.WHALE_ORIGIN;
if (new URL(site).protocol !== "https:")
  throw Error("A HTTPS origin is required");
const mirrorPrivate = readFileSync(env.WHALE_MIRROR_PRIVATE);
const saveBackup = residentBackups(sqlite, env.WHALE_DB);

async function backupResident(force=false) {
  try {const saved=await saveBackup(force); if(saved) await healthRecord("backup",{status:"ok",...saved});}
  catch(error){await healthRecord("backup",{status:"error",detail:failureReason(error)});throw error;}
}

let closed = false;
const isClosed = () => closed;
const mirror = createMirror(site, mirrorPrivate, isClosed);
const { after, deliverInBackground, cancelTimer } = createResidentClock({ mirror, backupResident, isClosed });
const qqController = new AbortController();
const server = createResidentServer({ site, mirror, backupResident, after });
server.listen(Number(env.WHALE_AGENT_PORT || numbers.defaults.residentPort), links.defaults.loopback);
await house();
await recoverQQDeliveries();
await backupResident();
void mirror();
void runQQ(payload => handleGateway(payload, after), qqController.signal).catch(() => {});
async function memoryPass() {
  await recycleSleep();
  await indexMemories();
}
const indexTimer=setInterval(()=>void memoryPass().catch(error=>reportFailure("memory_index",error)),15000);
let artPump;
const artTimer=setInterval(()=>{
  if(artPump) return;
  artPump=processPainting().then(state=>{
    if(state==="done" || state==="failed") {deliverInBackground();void mirror();after(1500);}
  }).catch(error=>reportFailure("art_queue",error)).finally(()=>{artPump=undefined;});
},2500);
void memoryPass().catch(error=>reportFailure("memory_index",error));
after(2000);
const mirrorTimer = setInterval(() => {
  void mirror();
  void backupResident().catch((error) => { reportFailure("backup", error); });
}, 60000);
for (const e of ["SIGTERM", "SIGINT"])
  process.on(e, () => {
    closed = true;
    cancelTimer();
    clearInterval(mirrorTimer);
    clearInterval(indexTimer);
    clearInterval(artTimer);
    qqController.abort();
    server.close();
    setTimeout(async () => {
      try { await backupResident(); } catch (error) { reportFailure("shutdown_backup", error); }
      process.exit(0);
    }, 700);
  });
