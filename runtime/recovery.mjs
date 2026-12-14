import pg from "pg";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { devNull } from "node:os";
import { randomUUID } from "node:crypto";
import { all, one, query, transaction, lockedSnapshot } from "../db/connection";
import { canonical, checksum } from "./save-package.mjs";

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
const keyId=key=>JSON.stringify(canonical(key));
function changedKeys({from,to,journal}) {
  if(!Number.isSafeInteger(from) || from<0 || !Number.isSafeInteger(to) ||
    !Array.isArray(journal) || journal.length!==to-from) throw Error("业务变更记录有缺口");
  const tables=new Map();
  for(const [i,event] of journal.entries()) {
    if(event.position!==from+i+1 || typeof event.relation!=="string") throw Error("业务序号不连续");
    const key=typeof event.key==="string"?JSON.parse(event.key):event.key;
    if(!key || typeof key!=="object" || Array.isArray(key) || !Object.keys(key).length) throw Error("业务主键缺失");
    if(!tables.has(event.relation)) tables.set(event.relation,new Map());
    tables.get(event.relation).set(keyId(key),key);
  }
  return tables;
}
function validateChanges(delta) {
  const {sha256,...body}=delta;
  if(body.format!==1 || !Array.isArray(body.rows) || checksum(body)!==sha256) throw Error("业务变更包校验失败");
  const keys=changedKeys(body);
  for(const {table,key,data} of body.rows) {
    if(!keys.get(table)?.delete(keyId(key))) throw Error("业务变更与日志不符");
    if(data!==null && Object.entries(key).some(([k,v])=>data?.[k]!==v)) throw Error("业务主键与记录不符");
  }
  if([...keys.values()].some(set=>set.size)) throw Error("业务变更缺少记录");
  return body;
}
function suffixAfter(body,from) {
  // Older exporters could overlap a concurrent manual dump. A key last changed
  // before the new boundary is already present in the dump and must be omitted.
  const journal=body.journal.slice(from-body.from);
  const keys=changedKeys({from,to:body.to,journal});
  const rows=body.rows.filter(({table,key})=>keys.get(table)?.has(keyId(key)));
  const suffix={...body,from,journal,rows};
  return {...suffix,sha256:checksum(suffix)};
}
// The cabin counter is arbitrary precision. Older packages used JSON numbers.
const image=(table,alias,asText=true)=>table==="cabin_counters" && asText
  ? `to_jsonb(${alias}) || jsonb_build_object('value',${alias}.value::text)`
  : `to_jsonb(${alias})`;

export async function changesSince(from) {
  if (!Number.isSafeInteger(from) || from<0) throw Error("无效的恢复游标");
  return transaction(async()=>{
    await query("SET LOCAL TIME ZONE 'UTC'");
    const {id,position}=await store();
    if(from>position) throw Error("恢复游标超出主库");
    const journal=await all("SELECT position,relation,key::text FROM whale_changes WHERE position>? ORDER BY position",from);
    const rows=[];
    for(const [table,keys] of changedKeys({from,to:position,journal})) {
      const t=identifier(table), names=Object.keys(keys.values().next().value).map(identifier);
      const result=await all(`SELECT k.key::text, ${image(table,"r")} AS data
        FROM jsonb_array_elements(?::jsonb) k(key)
        CROSS JOIN LATERAL jsonb_populate_record(NULL::${t},k.key) i
        LEFT JOIN ${t} r ON ${names.map(n=>"r."+n+"=i."+n).join(" AND ")}
        ORDER BY k.key`,JSON.stringify([...keys.values()]));
      for(const row of result) rows.push({table,key:JSON.parse(row.key),data:JSON.parse(row.data)});
    }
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
  const body=validateChanges(delta);
  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock(74680102)");
    await client.query("SET LOCAL TIME ZONE 'UTC'");
    const {rows:[s]}=await client.query("SELECT id::text,position FROM whale_store FOR UPDATE");
    if (body.store!==s.id || Number(s.position)!==body.from) throw Error("主库身份或恢复边界不符");
    // The isolated recovery role restores the committed images, including all derived rows.
    // Foreign keys are checked explicitly after the complete delta has been installed.
    await client.query("SET LOCAL session_replication_role=replica");
    const {rows:tables}=await client.query(`SELECT c.relname AS name,array_agg(a.attname)::text[] AS keys
      FROM pg_class c JOIN pg_trigger t ON t.tgrelid=c.oid JOIN pg_index i ON i.indrelid=c.oid
      JOIN pg_attribute a ON a.attrelid=c.oid AND a.attnum=ANY(i.indkey)
      WHERE c.relnamespace=current_schema()::regnamespace AND t.tgname='journal_business_change'
        AND i.indisprimary GROUP BY c.oid`);
    const allowed=new Map(tables.map(t=>[t.name,t.keys]));
    // These are final images. Release every old unique slot before installing any replacements.
    for(const {table,key} of body.rows) {
      const keys=allowed.get(table);
      if(!keys || keys.length!==Object.keys(key).length || keys.some(k=>!Object.hasOwn(key,k))) throw Error("未知业务表或主键不符");
      await client.query('DELETE FROM '+identifier(table)+' WHERE '+keys.map((k,i)=>identifier(k)+'=$'+(i+1)).join(' AND '),keys.map(k=>key[k]));
    }
    for(const {table,data} of body.rows) {
      if(data===null) continue;
      const t=identifier(table);
      const restored=await client.query(`INSERT INTO ${t} SELECT * FROM jsonb_populate_record(NULL::${t},$1::jsonb)
        RETURNING ${image(table,t,typeof data.value==="string")} AS image`,[JSON.stringify(data)]);
      if(checksum(restored.rows[0].image)!==checksum(data)) throw Error("恢复后的业务字段与变更包不符 "+table);
    }
    for(const event of body.journal) {
      await client.query("INSERT INTO whale_changes(position,relation,key) VALUES($1,$2,$3)",[event.position,event.relation,event.key]);
    }
    await client.query("UPDATE whale_store SET position=$1",[body.to]);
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
    // setval is not rolled back. Validate first and never reuse already issued numbers.
    const seqs=(await client.query("SELECT table_name,column_name FROM information_schema.columns WHERE table_schema=current_schema() AND column_default LIKE 'nextval(%'")).rows;
    for(const {table_name,column_name} of seqs)
      await client.query(`SELECT setval(seq,high) FROM (SELECT pg_get_serial_sequence($1,$2)::regclass seq,
        max(${identifier(column_name)}) high FROM ${identifier(table_name)}) s
        WHERE high>coalesce(pg_sequence_last_value(seq),0)`,[table_name,column_name]);
    await client.query("COMMIT");
  } catch(error) {await client.query("ROLLBACK");throw error;}
}
export function residentBackups(url,directory=backupDirectory()) {
  let pending, last;
  async function writeChanges(delta) {
    const path=join(directory,`changes-${delta.store}-${delta.from}-${delta.to}.json`);
    const tmp=path+"."+randomUUID()+".tmp";
    try {
      await writeFile(tmp,JSON.stringify(delta),{mode:0o600});
      await rename(tmp,path);
    } finally {await rm(tmp,{force:true});}
  }
  async function saveChanges() {
    const delta=await changesSince(last.position);
    await writeChanges(delta);
    last={...last,position:delta.to,savedAt:Date.now()};
  }
  async function inspect(current,full) {
    await mkdir(directory,{recursive:true,mode:0o700});
    const dumps=[], deltas=[];
    for (const name of await readdir(directory)) {
      const base=/^resident-([a-f0-9-]+)-(\d+)\.dump$/.exec(name);
      const delta=/^changes-([a-f0-9-]+)-(\d+)-(\d+)\.json$/.exec(name);
      if (!base && !delta) continue;
      if (!current || (base??delta)[1]!==current.id) throw Error("备份目录与主库身份不符");
      if (base) dumps.push({name,position:Number(base[2])});
      else deltas.push({name,from:Number(delta[2]),to:Number(delta[3])});
    }
    const base=dumps.sort((a,b)=>b.position-a.position)[0];
    if (!base && deltas.length) throw Error("备份目录缺少基础备份");
    if (!base) {last=undefined;return;}
    if(!Number.isSafeInteger(base.position)) throw Error("备份序号无效");
    const path=join(directory,base.name);
    let position=base.position;
    const chain=[];
    const exact=new Map(deltas.map(delta=>[delta.from+"-"+delta.to,delta]));
    for (const delta of deltas.sort((a,b)=>a.from-b.from || b.to-a.to)) {
      if(!Number.isSafeInteger(delta.to) || delta.to<=delta.from) throw Error("变更包序号无效");
      if (delta.to<=position) continue;
      if (delta.from>position) throw Error("备份目录的业务变更记录有缺口");
      chain.push({start:position,delta:exact.get(position+"-"+delta.to)??delta});
      position=delta.to;
    }
    if (position>current.position) throw Error("主库落后于独立恢复记录，请先恢复到业务序号 "+position);
    if (!full && last?.path===path && last.position===position) return;
    // Decode all data blocks without executing the generated SQL on any server.
    await pgTool("pg_restore",["--file",devNull,path],url);
    const time=(await stat(path)).mtimeMs;
    let savedAt=time;
    const repairs=[];
    for(const {start,delta} of chain) {
      const file=join(directory,delta.name);
      const body=validateChanges(JSON.parse(await readFile(file,"utf8")));
      if(body.store!==current.id || body.from!==delta.from || body.to!==delta.to) throw Error("变更包身份或序号与文件名不符");
      if(start!==delta.from) repairs.push(suffixAfter(body,start));
      savedAt=(await stat(file)).mtimeMs;
    }
    // Leave original files intact. Only create missing suffixes after validating the entire chain.
    for(const suffix of repairs) await writeChanges(suffix);
    last={id:current.id,path,basePosition:base.position,position,time,savedAt};
  }
  async function snapshot(force) {
    const current=await store();
    await inspect(current,false);
    const {id,position}=current;
    // Every delta, including the bridge to a new dump, ends at this MVCC boundary.
    if(last && last.position<position) await saveChanges();
    if(last && !force && Date.now()-last.time<15*60000) {
      return last;
    }
    const {snapshot}=await one("SELECT pg_export_snapshot() AS snapshot");
    const path=join(directory,`resident-${id}-${position}.dump`), tmp=path+"."+randomUUID()+".tmp";
    try {
      await pgTool("pg_dump",["-Fc","--no-owner","--snapshot="+snapshot,"-f",tmp],url);
      await pgTool("pg_restore",["--list",tmp],url);
      await rename(tmp,path);
    } finally {await rm(tmp,{force:true});}
    const time=Date.now();
    last={path,id,position,basePosition:position,time,savedAt:time};
    const backups=(await readdir(directory)).map(name=>({name,match:name.match(/^resident-([a-f0-9-]+)-(\d+)\.dump$/)}))
      .filter(x=>x.match?.[1]===last.id).sort((a,b)=>Number(b.match[2])-Number(a.match[2]));
    for(const expired of backups.slice(32)) await rm(join(directory,expired.name));
    if(backups.length>=32) for(const name of await readdir(directory)) {
      const match=name.match(/^changes-([a-f0-9-]+)-\d+-(\d+)\.json$/);
      if(match?.[1]===last.id && Number(match[2])<=Number(backups[31].match[2])) await rm(join(directory,name));
    }
    return last;
  }
  const backupLock=74680104;
  const verify=()=>lockedSnapshot(backupLock,async()=>{
    // A fresh database may only be paired with a fresh recovery directory.
    const {initialized}=await one("SELECT to_regclass('whale_store') IS NOT NULL AS initialized");
    await inspect(initialized ? await store() : null,true);
  });
  const save=async (force=false)=>{
    if(force && pending) await pending;
    return pending??=lockedSnapshot(backupLock,()=>snapshot(force)).finally(()=>{pending=undefined;});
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
