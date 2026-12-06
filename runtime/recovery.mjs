import pg from "pg";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { all, one, query, transaction } from "../db/connection";
import { checksum } from "./save-package.mjs";

const exec=promisify(execFile);
export const backupDirectory=()=>process.env.WHALE_BACKUP_DIR || ".whale/recovery";
const identifier=s=>'"'+s.replaceAll('"','""')+'"';
async function pgTool(command,args,url) {
  const target=new URL(url);
  const environment={...process.env,PGDATABASE:decodeURIComponent(target.pathname.slice(1)), PGHOST:target.hostname, PGPORT:target.port || "5432",
    PGUSER:decodeURIComponent(target.username),PGPASSWORD:decodeURIComponent(target.password)};
  if (target.searchParams.has("sslmode")) environment.PGSSLMODE=target.searchParams.get("sslmode");
  // libpq reads connection settings from the environment so credentials stay out of command arguments.
  try { await exec(command,args,{env:environment,maxBuffer:1024*1024}); }
  catch(error) { throw Error(command+" 执行失败 ("+(error.code??"unknown")+")"); }
}
async function store() {
  return one("SELECT id::text,position FROM whale_store");
}
export async function changesSince(from) {
  if (!Number.isSafeInteger(from) || from<0) throw Error("无效的恢复游标");
  return transaction(async()=>{
    await query("SET LOCAL TIME ZONE 'UTC'");
    const {id,position}=await store();
    if(from>position) throw Error("恢复游标超出主库");
    const changes=await all("SELECT DISTINCT ON (relation,key) relation,key,position FROM whale_changes WHERE position>? ORDER BY relation,key,position DESC",from);
    const rows=[];
    for(const ch of changes) {
      const key=JSON.parse(ch.key), names=Object.keys(key);
      const result=await one('SELECT to_jsonb(r) AS data FROM '+identifier(ch.relation)+' r WHERE '+
        names.map(k=>identifier(k)+"=?").join(" AND "),...Object.values(key));
      rows.push({table:ch.relation,key,data:result?JSON.parse(result.data):null});
    }
    const journal=await all("SELECT position,relation,key::text FROM whale_changes WHERE position>? ORDER BY position",from);
    if(journal.length!==position-from) throw Error("业务变更记录有缺口");
    const body={format:1,store:id,from,to:position,rows,journal};
    return {...body,sha256:checksum(body)};
  },true);
}
async function restoreChecks(client) {
  const {rows:[{n}]}=await client.query(`SELECT
    (SELECT count(*) FROM life_context_snapshot_parts WHERE checksum<>block_digest(kind,scope,at,turn_no,attempt_no,payload,refs))+
    (SELECT count(*) FROM life_context_snapshots s WHERE s.checksum<>snapshot_digest(s.session_id) OR s.part_count<>
      (SELECT count(*) FROM life_context_snapshot_parts p WHERE p.session_id=s.session_id))+
    (SELECT count(*) FROM life_sessions l WHERE ended IS NOT NULL AND NOT EXISTS(SELECT 1 FROM life_context_snapshots s WHERE s.session_id=l.id)) AS n`);
  if(Number(n)) throw Error("恢复后清醒快照校验失败");
}
export async function applyChanges(client,delta) {
  const {sha256,...body}=delta;
  if (body.format!==1 || checksum(body)!==sha256) throw Error("业务变更包校验失败");
  await client.query("BEGIN");
  try {
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    const {rows:[s]}=await client.query("SELECT id::text,position FROM whale_store FOR UPDATE");
    if (body.store!==s.id || Number(s.position)!==body.from) throw Error("主库身份或恢复边界不符");
    // The isolated recovery role restores the committed images, including all derived rows.
    // Foreign keys are checked explicitly after the complete delta has been installed.
    await client.query("SET LOCAL session_replication_role=replica");
    const {rows:tables}=await client.query("SELECT DISTINCT event_object_table AS name FROM information_schema.triggers WHERE trigger_name='journal_business_change'");
    const allowed=new Set(tables.map(t=>t.name));
    for(const {table,key,data} of body.rows) {
      if (!allowed.has(table)) throw Error("未知业务表");
      const t=identifier(table),keys=Object.keys(key);
      await client.query('DELETE FROM '+t+' WHERE '+keys.map((k,i)=>identifier(k)+'=$'+(i+1)).join(' AND '),Object.values(key));
      if(data) {
        const restored=await client.query('INSERT INTO '+t+' SELECT * FROM jsonb_populate_record(NULL::'+t+',$1::jsonb) RETURNING to_jsonb('+t+') AS image',[JSON.stringify(data)]);
        if(checksum(restored.rows[0].image)!==checksum(data)) throw Error("恢复后的业务字段与变更包不符 "+table);
      }
    }
    if(body.journal.length!==body.to-body.from) throw Error("业务变更范围缺失");
    for(const [i,event] of body.journal.entries()) {
      if(event.position!==body.from+i+1 || !allowed.has(event.relation)) throw Error("业务序号不连续");
      await client.query("INSERT INTO whale_changes(position,relation,key) VALUES($1,$2,$3)",[event.position,event.relation,event.key]);
    }
    await client.query("UPDATE whale_store SET position=$1",[body.to]);
    const seqs=(await client.query("SELECT table_name,column_name FROM information_schema.columns WHERE table_schema=current_schema() AND column_default LIKE 'nextval(%'")).rows;
    for(const {table_name,column_name} of seqs)
      await client.query('SELECT setval(pg_get_serial_sequence($1,$2),coalesce(max('+identifier(column_name)+'),1),count(*)>0) FROM '+identifier(table_name),[table_name,column_name]);
    const fks=(await client.query(`SELECT c.conrelid::regclass::text AS child,c.confrelid::regclass::text AS parent,
      array_agg(a.attname ORDER BY k.i)::text[] AS cols,array_agg(b.attname ORDER BY k.i)::text[] AS refs
      FROM pg_constraint c CROSS JOIN LATERAL generate_subscripts(c.conkey,1) k(i)
      JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=c.conkey[k.i]
      JOIN pg_attribute b ON b.attrelid=c.confrelid AND b.attnum=c.confkey[k.i] WHERE c.contype='f'
      AND c.connamespace=current_schema()::regnamespace GROUP BY c.oid`)).rows;
    for(const fk of fks) {
      const missing=await client.query('SELECT 1 FROM '+fk.child+' c WHERE '+fk.cols.map(k=>'c.'+identifier(k)+' IS NOT NULL').join(' AND ')+
        ' AND NOT EXISTS(SELECT 1 FROM '+fk.parent+' p WHERE '+fk.cols.map((k,i)=>'c.'+identifier(k)+'=p.'+identifier(fk.refs[i])).join(' AND ')+') LIMIT 1');
      if(missing.rowCount) throw Error("恢复后外键不完整 "+fk.child);
    }
    await restoreChecks(client);
    await client.query("COMMIT");
  } catch(error) {await client.query("ROLLBACK");throw error;}
}
export function residentBackups(url,directory=backupDirectory()) {
  let pending, last;
  async function saveChanges() {
    const delta=await changesSince(last.position);
    const path=join(directory,`changes-${delta.store}-${delta.from}-${delta.to}.json`);
    const tmp=path+"."+randomUUID()+".tmp";
    try {
      await writeFile(tmp,JSON.stringify(delta),{mode:0o600});
      await rename(tmp,path);
    } finally {await rm(tmp,{force:true});}
    last={...last,position:delta.to};
  }
  async function verify() {
    await mkdir(directory,{recursive:true,mode:0o700});
    const current=await store();
    const dumps=[], deltas=[];
    for (const name of await readdir(directory)) {
      const base=/^resident-([a-f0-9-]+)-(\d+)\.dump$/.exec(name);
      const delta=/^changes-([a-f0-9-]+)-(\d+)-(\d+)\.json$/.exec(name);
      if (!base && !delta) continue;
      if ((base??delta)[1]!==current.id) throw Error("备份目录与主库身份不符");
      if (base) dumps.push({name,position:Number(base[2])});
      else deltas.push({from:Number(delta[2]),to:Number(delta[3])});
    }
    const base=dumps.sort((a,b)=>b.position-a.position)[0];
    if (!base && deltas.length) throw Error("备份目录缺少基础备份");
    if (!base) return;
    let position=base.position;
    for (const delta of deltas.sort((a,b)=>a.from-b.from)) {
      if (delta.to<=position) continue;
      if (delta.from!==position) throw Error("备份目录的业务变更记录有缺口");
      position=delta.to;
    }
    if (position>current.position) throw Error("主库落后于独立恢复记录，请先恢复到业务序号 "+position);
    const path=join(directory,base.name);
    last={id:current.id,path,basePosition:base.position,position,time:(await stat(path)).mtimeMs};
  }
  async function snapshot(force) {
    if (!last) await verify();
    const {position}=await store();
    if(last && !force && Date.now()-last.time<15*60000) {
      if(last.position<position) await saveChanges();
      return last;
    }
    const result=await transaction(async()=>{

      const {id,position}=await store();
      // Bridge adjacent dumps at exactly the exported MVCC boundary, including concurrent commits.
      if(last && last.position<position) await saveChanges();
      const {snapshot}=await one("SELECT pg_export_snapshot() AS snapshot");
      const path=join(directory,`resident-${id}-${position}.dump`), tmp=path+"."+randomUUID()+".tmp";
      try {
        await pgTool("pg_dump",["-Fc","--no-owner","--snapshot="+snapshot,"-f",tmp],url);
        await pgTool("pg_restore",["--list",tmp],url);
        await rename(tmp,path);
      } finally {await rm(tmp,{force:true});}
      return {path,id,position,basePosition:position,time:Date.now()};
    },true);
    last=result;
    const backups=(await readdir(directory)).map(name=>({name,match:name.match(/^resident-([a-f0-9-]+)-(\d+)\.dump$/)}))
      .filter(x=>x.match?.[1]===last.id).sort((a,b)=>Number(b.match[2])-Number(a.match[2]));
    for(const expired of backups.slice(32)) await rm(join(directory,expired.name));
    if(backups.length>=32) for(const name of await readdir(directory)) {
      const match=name.match(/^changes-([a-f0-9-]+)-\d+-(\d+)\.json$/);
      if(match?.[1]===last.id && Number(match[2])<=Number(backups[31].match[2])) await rm(join(directory,name));
    }
    return result;
  }
  const save=async (force=false)=>{
    if(force && pending) await pending;
    return pending??=snapshot(force).finally(()=>{pending=undefined;});
  };
  return Object.assign(save,{verify});
}

export async function restoreDrill(path,url,delta) {
  const name="whale_restore_"+randomUUID().replaceAll("-","");
  const admin=new pg.Client(url);
  await admin.connect();
  try {
    await admin.query("CREATE DATABASE "+name+" TEMPLATE template0");
    const scratch=new URL(url);scratch.pathname="/"+name;
    try {
      await pgTool("pg_restore",["--single-transaction","--exit-on-error","--no-owner","--no-privileges","-d",name,path],scratch.href);
      const client=new pg.Client(scratch.href);
      await client.connect();
      try {
        for (const batch of Array.isArray(delta)?delta:delta?[delta]:[]) await applyChanges(client,batch);
        await restoreChecks(client);
        const {rows:[state]}=await client.query("SELECT id::text,position FROM whale_store");
        return {status:"ok",store:state.id,position:Number(state.position),time:Date.now()};
      } finally { await client.end(); }
    } finally {await admin.query("DROP DATABASE "+name+" WITH (FORCE)");}
  } finally {await admin.end();}
}
