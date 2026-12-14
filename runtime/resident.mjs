import { numbers } from "../config/numbers.ts";
import { links } from "../config/links.ts";
import { env } from "./bindings.mjs";
import { residentBackups, restoreDrill, changesSince, applyChanges } from "./recovery.mjs";
import { failureReason } from "../lib/diagnostics";
import pg from "pg";
import { readFile } from "node:fs/promises";
import { closeDatabase, one } from "../db/connection";
import { replaySnapshot } from "../lib/life/context";
import { reviewSleeping } from "../lib/life/associations";
import { readFileSync } from "node:fs";
import { once } from "node:events";
import { house } from "../db/resident";
import { processPainting } from "../lib/life/painting-queue";
import { recoverQQDeliveries } from "../lib/qq/delivery";
import { recycleSleep } from "../lib/life/sleep-archive";
import { indexMemories } from "../lib/semantic-memory";
import { runQQ } from "./resident/qq-socket.mjs";
import { acquireResident, checkStore, migrateSchema, migrateResidentState } from "./resident/migrations.mjs";
import { siteOrigin } from "./origin.mjs";
import { awakeReport } from "./resident/awake-report.mjs";
import { exportSave,importSave } from "./resident/import-save.mjs";
import { healthRecord, reportFailure } from "./resident/health.mjs";
import { createMirror } from "./resident/mirror.mjs";
import { createResidentClock } from "./resident/clock.mjs";
import { handleGateway } from "./resident/qq-gateway.mjs";
import { createResidentServer } from "./resident/http.mjs";

const [command,arg,...extras]=process.argv.slice(2);
if(!env.WHALE_DATABASE_URL) throw Error("缺少 WHALE_DATABASE_URL");
const site = !command && siteOrigin(env.WHALE_ORIGIN,true);
const mirrorPrivate = !command && readFileSync(env.WHALE_MIRROR_PRIVATE);
const saveBackup=residentBackups(env.WHALE_DATABASE_URL);
const migrates=!command || ["--migrate-only","--import"].includes(command);
const release=migrates || command==="--apply-changes"
  ? await acquireResident(env.WHALE_DATABASE_URL,error=>{
    reportFailure("store_connection",error);
    process.exit(1);
  }) : undefined;
// Check independent recovery records before any migration can advance a rolled-back store.
if(migrates) {
  if(!command || env.WHALE_BACKUP_DIR) {
    if(env.WHALE_STORE_ID) await checkStore(env.WHALE_STORE_ID);
    await saveBackup.verify();
  }
  await migrateSchema(new URL("./drizzle/",import.meta.url),env.WHALE_STORE_ID);
} else await checkStore(env.WHALE_STORE_ID);
if(command) {
  try {
    let result;
    if(command==="--migrate-only") {
      await migrateResidentState();
      result=await one("SELECT id::text AS store,position FROM whale_store");
    }
    else if(command==="--import") {
      const chunks=[];
      if(!arg) for await(const chunk of process.stdin) chunks.push(chunk);
      result=await importSave(JSON.parse(arg?await readFile(arg,"utf8"):Buffer.concat(chunks).toString("utf8")));
      await migrateResidentState();
    } else if(command==="--export") result=await exportSave();
    else if(command==="--awake-report") result=await awakeReport(arg,...extras.map(Number));
    else if(command==="--backup") result=await saveBackup(true);
    else if(command==="--changes-since") result=await changesSince(Number(arg));
    else if(command==="--restore-drill") {
      const deltas=await Promise.all(extras.map(async path=>JSON.parse(await readFile(path,"utf8"))));
      result=await restoreDrill(arg,env.WHALE_DATABASE_URL,deltas);
    }
    else if(command==="--apply-changes") {
      const client=new pg.Client(env.WHALE_DATABASE_URL);await client.connect();
      try {await applyChanges(client,JSON.parse(await readFile(arg,"utf8")));result={restored:true};}finally{await client.end();}
    } else if(command==="--replay") result=await replaySnapshot(arg,extras[0]??null);
    else throw Error("未知常驻端命令");
    // A slow pipe may still be draining a multi-megabyte save when the DB closes.
    await new Promise((resolve,reject)=>{
      process.stdout.write(JSON.stringify(result)+"\n",error=>error?reject(error):resolve());
    });
  } finally {await closeDatabase();await release?.();}
  process.exit(0);
}
await house();
await migrateResidentState();

async function backupResident(force=false) {
  try {const saved=await saveBackup(force); if(saved) await healthRecord("backup",{status:"ok",position:saved.position,time:saved.savedAt}); return saved;}
  catch(error){await healthRecord("backup",{status:"error",detail:failureReason(error)});throw error;}
}

let closed = false;
const isClosed = () => closed;
const mirror = createMirror(site, mirrorPrivate, isClosed);
const { after, deliverInBackground, drain } = createResidentClock({ mirror, backupResident, isClosed });
const qqController = new AbortController();
const server = createResidentServer({ site, mirror, backupResident, after });
await recoverQQDeliveries();
await backupResident();
server.listen(Number(env.WHALE_AGENT_PORT || numbers.defaults.residentPort), links.defaults.loopback);
await once(server,"listening");
void mirror();
const gateway=runQQ(payload => handleGateway(payload, after), qqController.signal)
  .catch(error=>reportFailure("qq_gateway",error));
async function memoryPass() {
  await recycleSleep();
  await reviewSleeping();
  await indexMemories();
}
let indexing;
function scheduleMemory() {
  if(closed || indexing) return;
  indexing=memoryPass().catch(error=>reportFailure("memory_index",error)).finally(()=>{indexing=undefined;});
}
const indexTimer=setInterval(scheduleMemory,15000);
let artPump;
const artTimer=setInterval(()=>{
  if(closed || artPump) return;
  artPump=processPainting().then(state=>{
    if(["done","failed","cancelled"].includes(state)) {deliverInBackground();void mirror();after(1500);}
  }).catch(error=>reportFailure("art_queue",error)).finally(()=>{artPump=undefined;});
},2500);
scheduleMemory();
after(2000);
const mirrorTimer = setInterval(() => {
  void mirror();
  void backupResident().catch((error) => { reportFailure("backup", error); });
}, 60000);
async function shutdown() {
  if(closed) return;
  closed=true;
  clearInterval(mirrorTimer);
  clearInterval(indexTimer);
  clearInterval(artTimer);
  const deadline=setTimeout(()=>{
    reportFailure("shutdown",Error("常驻端关闭超时"));
    process.exit(1);
  },90000);
  qqController.abort();
  try {
    await Promise.all([new Promise(resolve=>server.close(resolve)),gateway,drain(),indexing,artPump,mirror.drain()]);
    await backupResident(true);
    await closeDatabase();
    await release();
    clearTimeout(deadline);
    process.exit(0);
  } catch(error) {
    reportFailure("shutdown",error);
    process.exit(1);
  }
}
for (const e of ["SIGTERM","SIGINT"]) process.on(e,shutdown);
