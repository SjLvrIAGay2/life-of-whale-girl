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
import { house } from "../db/resident";
import { processPainting } from "../lib/life/painting-queue";
import { recoverQQDeliveries } from "../lib/qq/delivery";
import { recycleSleep } from "../lib/life/sleep-archive";
import { indexMemories } from "../lib/semantic-memory";
import { runQQ } from "./resident/qq-socket.mjs";
import { migrateSchema, migrateCabin, migrateResidentState } from "./resident/migrations.mjs";
import { awakeReport } from "./resident/awake-report.mjs";
import { exportSave,importSave } from "./resident/import-save.mjs";
import { healthRecord, reportFailure } from "./resident/health.mjs";
import { createMirror } from "./resident/mirror.mjs";
import { createResidentClock } from "./resident/clock.mjs";
import { handleGateway } from "./resident/qq-gateway.mjs";
import { createResidentServer } from "./resident/http.mjs";

await migrateSchema(new URL("./drizzle/",import.meta.url));
const store=await one("SELECT id::text,position FROM whale_store");
if(env.WHALE_STORE_ID && env.WHALE_STORE_ID!==store.id) throw Error("主库身份与配置不符");
const saveBackup=residentBackups(env.WHALE_DATABASE_URL);
const [command,arg,...extras]=process.argv.slice(2);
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
    console.log(JSON.stringify(result));
  } finally {await closeDatabase();}
  process.exit(0);
}
await saveBackup.verify();
await house();
await migrateCabin();
const site = env.WHALE_ORIGIN;
if (new URL(site).protocol !== "https:")
  throw Error("A HTTPS origin is required");
const mirrorPrivate = readFileSync(env.WHALE_MIRROR_PRIVATE);


async function backupResident(force=false) {
  try {const saved=await saveBackup(force); if(saved) await healthRecord("backup",{status:"ok",position:saved.position,time:saved.time}); return saved;}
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
  await reviewSleeping();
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
