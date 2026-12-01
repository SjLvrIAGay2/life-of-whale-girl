import { createHash } from "node:crypto";

export const saveTables = [
  "resident","channel_state","agent_versions","life_sessions","life_serial","messages","deliveries","chat_images",
  "daily_posts","drawings","works","work_steps","art_jobs","play_saves","activities","site_editions",
  "cabin_types","cabin_items","cabin_requests","cabin_previews","life_bookmarks","life_passages","life_events","life_log",
  "reply_turns","model_usage","memory_rules","memories","memory_vectors",
];
export function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value==="object")
    return Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])]));
  return value;
}
export const digest = bytes => createHash("sha256").update(bytes).digest("hex");
export const checksum = value => digest(JSON.stringify(canonical(value)));
export function rowKey(table,r) {
  if (table==="life_passages") return JSON.stringify([r.book,r.part]);
  return String(r.id ?? r.day ?? r.seq ?? r.prefix);
}
export function packageSave(tables) {
  const manifest={},media={};
  for (const table of saveTables) {
    const rows=tables[table];
    if (!Array.isArray(rows)) throw Error("数据包缺少表 "+table);
    rows.sort((a,b)=>rowKey(table,a)<rowKey(table,b)?-1:rowKey(table,a)>rowKey(table,b)?1:0);
    const ids=new Set(),audiences={};
    for (const row of rows) {
      const key=rowKey(table,row);
      if (key==="undefined" || ids.has(key)) throw Error("重复或无效业务编号 "+table);
      ids.add(key);
      if (row.scope) audiences[row.scope]=(audiences[row.scope]??0)+1;
      const k={drawings:"png",chat_images:"bytes",memory_vectors:"vector"}[table];
      if (k && row[k]!=null) {
        const hex=row[k];
        if (typeof hex!=="string" || !/^(?:[a-f0-9]{2})*$/i.test(hex)) throw Error("导出媒体编码无效");
        const bytes=Buffer.from(hex,"hex"),hash=digest(bytes);
        media[hash]=bytes.toString("base64"); row[k]={media:hash};
      }
    }
    manifest[table]={count:rows.length,sha256:checksum(rows),audiences};
  }
  const boundary={revision:tables.resident[0]?.revision??0,lastLog:tables.life_log.reduce((v,r)=>Math.max(v,r.seq),0),
    deliveries:tables.deliveries.filter(r=>["sending","unknown","preparing","retry"].includes(r.state)).map(r=>r.id)};
  return {format:1,boundary,manifest,tables,media,checksum:checksum({format:1,boundary,manifest})};
}
export function verifySave(save) {
  if (save?.format!==1 || !save.media || save.checksum!==checksum({format:1,boundary:save.boundary,manifest:save.manifest}))
    throw Error("逻辑数据包格式或清单校验失败");
  for (const name of saveTables) {
    const rows=save.tables?.[name],entry=save.manifest[name];
    if (!Array.isArray(rows) || rows.length!==entry?.count || checksum(rows)!==entry.sha256) throw Error("分表校验失败 "+name);
    const k={drawings:"png",chat_images:"bytes",memory_vectors:"vector"}[name];
    if (k) for (const row of rows) if(row[k]!=null && !Object.hasOwn(save.media,row[k].media)) throw Error("缺少媒体 "+name);
  }
  for(const [hash,base64] of Object.entries(save.media))
    if (digest(Buffer.from(base64,"base64"))!==hash) throw Error("媒体字节校验失败");
}
