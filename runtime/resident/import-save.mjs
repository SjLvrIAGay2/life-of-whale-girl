import { all, one, query, transaction } from "../../db/connection";
import { migrateCabinData } from "../../lib/cabin-migration";
import { packageSave,saveTablesV2,checksum, digest, rowKey, saveTables, verifySave } from "../save-package.mjs";
import { vectorLiteral } from "../../lib/semantic-memory";
import embedding from "../../config/operator/embedding.json" with {type:"json"};

// Rebuild historical frames only from the surviving log. Unattributed historical text shares a
// scope guard so a later withdrawal can redact it even after temporary frames have been removed.
async function historicalContext() {
  await query(`INSERT INTO sources(id,scope,status)
    SELECT DISTINCT 'historical:'||canonical_scope(scope),canonical_scope(scope),'active' FROM (
      SELECT coalesce(data->>'resultScope',scope) scope FROM life_log UNION SELECT scope FROM memories
      UNION SELECT 'chat:'||peer FROM messages) views ON CONFLICT DO NOTHING`);
  await query(`UPDATE sources h SET status='withheld',version=version+1 WHERE h.id LIKE 'historical:%' AND
    (EXISTS(SELECT 1 FROM memory_rules r WHERE canonical_scope(r.scope)=h.scope AND r.mode IN ('wrong','avoid','withdrawn'))
    OR EXISTS(SELECT 1 FROM messages m WHERE (withdrawn=1 OR withheld=1) AND canonical_scope('chat:'||m.peer)=h.scope))`);
  const sessions=await all("SELECT * FROM life_sessions ORDER BY opened");
  for(const s of sessions) {
    const rows=await all("SELECT * FROM life_log WHERE session=? ORDER BY seq",s.id);
    for(const row of rows) {
      let d=JSON.parse(row.data);
      const scope=d.resultScope??row.scope;
      const guard=await one("SELECT * FROM sources WHERE id='historical:'||canonical_scope(?)",scope);
      const source=await one("SELECT * FROM sources WHERE id=resolve_source(?,?)",d.memory?.source??"",scope);
      const revoked=guard.status!=="active" || (source && source.status!=="active");
      const refs=revoked?{}:{[guard.id]:guard.version,...(source?{[source.id]:source.version}:{})};
      if (!revoked && source && (d.name==="open_letter" || (row.kind==="sense" && source.id.startsWith("event:") && !source.id.startsWith("event:mail/"))))
        d={...d,perception:true,perceivedText:d.perceivedText??d.text};
      d=revoked?{text:"〔历史来源已撤回或更正〕",redacted:true,...(row.kind==="turn"?{name:d.name,args:{},call:d.call,resultScope:scope}:{})}:{...d,refs};
      await query("UPDATE life_log SET data=? WHERE seq=?",[JSON.stringify(d),row.seq]);
      const {frame_no}=await one(`INSERT INTO life_context_frames(session_id,kind,scope,at,turn_no,attempt_no,payload,refs)
        VALUES(?,'log',?,?,0,0,?::jsonb,?::jsonb) RETURNING frame_no`,s.id,scope,row.at,
        JSON.stringify({seq:row.seq,kind:row.kind,scope:row.scope,data:d}),JSON.stringify(refs));
      await query("INSERT INTO life_context_sources SELECT ?,?::bigint,key,value::integer FROM jsonb_each_text(?::jsonb)",[s.id,frame_no,JSON.stringify(refs)]);
      if (revoked) await query("UPDATE sources SET status='withheld',version=version+1 WHERE id=?",["log:life/"+s.id+"/"+row.seq]);
    }
    if (s.handoff!=null) {
      const guards=await all("SELECT id,version,status FROM sources WHERE id LIKE 'historical:%'");
      const withdrawn=guards.some(g=>g.status!=="active");
      const refs=JSON.stringify(withdrawn?{}:Object.fromEntries(guards.map(g=>[g.id,g.version])));
      const payload=withdrawn?JSON.stringify({redacted:true,text:"〔历史来源已撤回或更正〕"}):s.handoff;
      if (withdrawn) await query("UPDATE life_sessions SET handoff=? WHERE id=?",[payload,s.id]);
      const {frame_no}=await one(`INSERT INTO life_context_frames(session_id,kind,scope,at,turn_no,attempt_no,payload,refs)
        VALUES(?,'handoff','internal',?,0,0,?::jsonb,?::jsonb) RETURNING frame_no`,s.id,s.ended??s.opened,payload,refs);
      await query("INSERT INTO life_context_sources SELECT ?,?::bigint,key,value::integer FROM jsonb_each_text(?::jsonb)",[s.id,frame_no,refs]);
    }
    await query("UPDATE life_sessions SET coverage=? WHERE id=?",["历史材料不全，原模型请求与响应缺失，旧日志截止序号 "+(rows.at(-1)?.seq??0),s.id]);
    if (s.ended!=null) await query("SELECT seal_context(?)",[s.id]);
  }
}

export async function importSave(save) {
  verifySave(save);
  return transaction(async()=>{
    await query("SELECT pg_advisory_xact_lock(74680101)");
    if (await one("SELECT 1 FROM save_imports WHERE digest=?",save.checksum)) return {alreadyImported:true,boundary:save.boundary};
    await query("SET LOCAL whale.importing='on'");
    if (save.format===2) return importCurrent(save);
    // Only a fresh store can accept a handoff. Replaying an older package must never undo a withdrawal.
    const meta=await all("SELECT table_name,column_name,udt_name,column_default FROM information_schema.columns WHERE table_schema=current_schema()");
    for (const table of saveTables.filter(t=>t!=="memory_vectors"))
      if (await one('SELECT 1 FROM "'+table+'" LIMIT 1')) throw Error("导入需要空的目标库");
    const evidence=[];
    for (const table of saveTables.filter(t=>t!=="memory_vectors")) {
      const columns=meta.filter(c=>c.table_name===table);
      for (const original of save.tables[table]) {
        const row={...original};
        if (table==="resident") { row.lease=null;row.lease_until=0; }
        if (table==="life_sessions") row.coverage="历史材料不全";
        if (table==="memories") { evidence.push({id:row.id,source:row.source,evidence:row.evidence});row.source="";row.evidence="[]"; }
        for(const key of Object.keys(row)) {
          const col=columns.find(c=>c.column_name===key);
          if(!col) throw Error("未知导入字段 "+table+"."+key);
          if(col.udt_name==="bytea" && row[key]!=null) row[key]=Buffer.from(save.media[row[key].media],"base64");
          if(col.udt_name==="jsonb" && row[key]!=null && typeof row[key]!=="string") row[key]=JSON.stringify(row[key]);
        }
        const keys=Object.keys(row);
        const saved=await one('INSERT INTO "'+table+'"('+keys.map(k=>'"'+k+'"').join(",")+") VALUES("+keys.map(()=>"?").join(",")+") RETURNING *",...keys.map(k=>row[k]));
        for(const k of keys) {
          const isJson=columns.find(c=>c.column_name===k)?.udt_name==="jsonb" && row[k]!=null;
          const same=Buffer.isBuffer(row[k])?row[k].equals(saved[k]):
            isJson?checksum(JSON.parse(row[k]))===checksum(JSON.parse(saved[k])):String(saved[k])===String(row[k]);
          if(!same) throw Error("存档字段回读不符 "+table+"/"+rowKey(table,row)+"."+k);
        }
      }
      for(const c of columns.filter(c=>c.column_default?.startsWith("nextval("))) {
        const key='"'+c.column_name+'"';
        await query('SELECT setval(pg_get_serial_sequence(?,?),coalesce(max('+key+'),1),count(*)>0) FROM "'+table+'"',[table,c.column_name]);
      }
      if ((await one('SELECT count(*) n FROM "'+table+'"')).n!==save.manifest[table].count) throw Error("导入数量不符 "+table);
    }
    await query(`UPDATE messages m SET platform_at=to_timestamp(e.detail::double precision/1000)
      FROM life_events e WHERE e.kind='mail' AND e.ref=m.id AND e.detail ~ '^[0-9]{10,15}$'`);
    for(const item of evidence) await query(`UPDATE memories m SET source=?,evidence=?::jsonb,
      occurred_at=coalesce((SELECT coalesce(platform_at,to_timestamp(made/1000.0)) FROM messages WHERE id=?),m.occurred_at),
      observed_at=coalesce((SELECT to_timestamp(handled_at/1000.0) FROM messages WHERE id=?),m.observed_at),
      time_basis=coalesce((SELECT CASE WHEN platform_at IS NOT NULL THEN 'platform' WHEN side='in' THEN 'received' ELSE 'action' END FROM messages WHERE id=?),'record')
      WHERE m.id=?`,[item.source,item.evidence,item.source,item.source,item.source,item.id]);
    await query(`INSERT INTO import_review(memory_id,reason) SELECT id,'私有来源待核实' FROM memories m
      WHERE scope LIKE 'chat:%' AND (NOT EXISTS(SELECT 1 FROM memory_sources s WHERE s.memory_id=m.id)
        OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(m.evidence) e WHERE resolve_source(e.value,m.scope) IS NULL))`);
    await query("UPDATE memories SET hidden=1 WHERE id IN (SELECT memory_id FROM import_review)");
    await historicalContext();
    await migrateCabinData();
    let vectors=0;
    for(const old of save.tables.memory_vectors) {
      const m=await one("SELECT id,body,content_version FROM available_memories WHERE id=?",old.id);
      if(!m || old.model!==embedding.model || !old.body_digest || old.body_digest!==digest(m.body)) continue;
      const bytes=Buffer.from(save.media[old.vector.media],"base64");
      if(bytes.length!==512*4) continue;
      const v=Float32Array.from({length:512},(_,i)=>bytes.readFloatLE(i*4));
      if(!v.every(Number.isFinite) || !v.some(x=>x!==0)) continue;
      await query("INSERT INTO memory_embeddings VALUES(?,?,?::vector,?,?)",[m.id,old.model,vectorLiteral(v),old.body_digest,m.content_version]);vectors++;
    }
    await query("INSERT INTO save_imports(digest,boundary,manifest) VALUES(?,?,?)",[save.checksum,JSON.stringify(save.boundary),JSON.stringify(save.manifest)]);
    return {boundary:save.boundary,vectorsImported:vectors,vectorsToRebuild:save.tables.memory_vectors.length-vectors};
  });
}

// PostgreSQL packages carry committed projections, evidence versions and sealed frames verbatim.
export function exportSave() {
  return transaction(async () => {
    await query("SET LOCAL TIME ZONE 'UTC'");
    const tables = {};
    for (const table of saveTablesV2) {
      const rows = await all('SELECT to_jsonb(r) AS data FROM "' + table + '" r');
      tables[table] = rows.map(({ data }) => {
        const row = JSON.parse(data);
        for (const k of ["png", "bytes"])
          if (typeof row[k] === "string" && row[k].startsWith("\\x")) row[k] = row[k].slice(2);
        return row;
      });
      if (table === "cabin_counters")
        tables[table] = await all("SELECT type,value::text AS value FROM cabin_counters");
    }
    return packageSave(tables, 2);
  }, true);
}
async function importCurrent(save) {
  await query("SET LOCAL TIME ZONE 'UTC'");
  for (const table of saveTablesV2)
    if (await one('SELECT 1 FROM "' + table + '" LIMIT 1')) throw Error("导入需要空的目标库");
  // Keep foreign keys and the recovery journal enabled. Derived rows are supplied by the package.
  const triggers = await all(
    `SELECT c.relname AS tab,t.tgname AS name FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
    WHERE c.relnamespace=current_schema()::regnamespace AND NOT t.tgisinternal AND t.tgenabled='O'
      AND c.relname=ANY(?::text[]) AND t.tgname NOT IN ('lock_business_write','journal_business_change')`,
    saveTablesV2,
  );
  const toggle = async (action) => {
    for (const { tab, name } of triggers)
      await query('ALTER TABLE "' + tab + '" ' + action + ' TRIGGER "' + name + '"');
  };
  await toggle("DISABLE");
  for (const table of saveTablesV2)
    for (const src of save.tables[table]) {
      const row = { ...src };
      if (table === "resident") {
        row.lease = null;
        row.lease_until = 0;
      }
      for (const k of ["png", "bytes"])
        if (row[k]?.media) row[k] = "\\x" + Buffer.from(save.media[row[k].media], "base64").toString("hex");
      const inserted = await one(
        'INSERT INTO "' +
          table +
          '" SELECT * FROM jsonb_populate_record(NULL::"' +
          table +
          '",?::jsonb) RETURNING to_jsonb("' +
          table +
          '") AS data',
        JSON.stringify(row),
      );
      const restored = JSON.parse(inserted.data);
      if (table === "cabin_counters")
        restored.value = (
          await one("SELECT value::text AS value FROM cabin_counters WHERE type=?", row.type)
        ).value;
      if (checksum(restored) !== checksum(row))
        throw Error("存档字段回读不符 " + table + "/" + rowKey(table, row));
    }
  await toggle("ENABLE");
  const seqs = await all(
    "SELECT table_name,column_name FROM information_schema.columns WHERE table_schema=current_schema() AND column_default LIKE 'nextval(%'",
  );
  for (const { table_name: t, column_name: c } of seqs)
    await query(
      'SELECT setval(pg_get_serial_sequence(?,?),coalesce(max("' + c + '"),1),count(*)>0) FROM "' + t + '"',
      [t, c],
    );
  await migrateCabinData();
  await query(`INSERT INTO cabin_counters(type,value)
    SELECT m[1],max(m[2]::numeric) FROM cabin_names CROSS JOIN LATERAL regexp_match(id,'^([a-z][a-z0-9_-]{0,47})-([1-9][0-9]*)$') m
    WHERE m[1] IS NOT NULL GROUP BY m[1] ON CONFLICT(type) DO UPDATE SET value=greatest(cabin_counters.value,excluded.value)`);
  const conflict=await one(`SELECT i.id FROM cabin_items i LEFT JOIN cabin_names n ON n.id=i.id WHERE
      n.target IS DISTINCT FROM i.id OR left(i.id,length(i.type)+1)<>i.type||'-' OR substring(i.id FROM length(i.type)+2)!~'^[1-9][0-9]*$'
    UNION ALL SELECT n.id FROM cabin_names n LEFT JOIN cabin_names t ON n.target=t.id WHERE n.target IS NOT NULL AND t.target IS DISTINCT FROM n.target
    UNION ALL SELECT r.item FROM cabin_roles r LEFT JOIN cabin_items i ON i.id=r.item WHERE i.id IS NULL LIMIT 1`);
  if(conflict) throw Error("存档物件编号或别名冲突 "+conflict.id);
  if(await one(`SELECT 1 FROM life_context_snapshots h WHERE h.checksum<>snapshot_digest(h.session_id)
    OR h.part_count<>(SELECT count(*) FROM life_context_snapshot_parts p WHERE p.session_id=h.session_id)
    UNION ALL SELECT 1 FROM life_context_snapshot_parts WHERE checksum<>block_digest(kind,scope,at,turn_no,attempt_no,payload,refs) LIMIT 1`))
    throw Error("封存帧校验失败");
  await query("INSERT INTO save_imports(digest,boundary,manifest) VALUES(?,?,?)", [
    save.checksum,
    JSON.stringify(save.boundary),
    JSON.stringify(save.manifest),
  ]);
  return { boundary: save.boundary };
}
