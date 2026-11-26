import { verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { numbers } from "../config/numbers.ts";
import { publicOverrides } from "../config/registry.ts";
import { firstState } from "../content/initial.ts";
import { defaultSite } from "../content/site.ts";

export const pictureId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function openPublicMirror(storage, reply) {
  mkdirSync(storage, { recursive: true, mode: 0o700 });
  const snapshot = join(storage, "home.json"),
    staging=join(storage,"archive-in-progress.json"),
    heartbeat=join(storage,"last-sync.json"),
    images = join(storage, "drawings");
  mkdirSync(images, { recursive: true, mode: 0o700 });

  let cached;
  const listeners=new Set();
  const revisionEvent=revision=>"data: "+revision+"\n\n";
  function getHome(){
    if(!cached) {
      if (!existsSync(snapshot)) {
        const { name, mode, activity, room } = firstState(0);
        return { name, mode, activity, room, revision: 0, site: defaultSite, activities: [], posts: [], art: [] };
      }
      cached=JSON.parse(readFileSync(snapshot,"utf8"));
      cached.config=publicOverrides(cached.config);
      if(existsSync(heartbeat)) {
        const beat=JSON.parse(readFileSync(heartbeat,"utf8"));
        if(beat.revision===cached.revision && beat.time>Number(cached.syncedAt??0)) cached.syncedAt=beat.time;
      }
    }
    return cached;
  }

  function subscribe(res) {
    const revision=getHome().revision;
    res.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-store","X-Accel-Buffering":"no"});
    res.write(revisionEvent(revision));
    listeners.add(res);
    const heartbeat=setInterval(()=>res.write(": heartbeat\n\n"),30000);
    res.on("close",()=>{clearInterval(heartbeat);listeners.delete(res);});
  }

  function savePicture(drawing) {
    if (!pictureId.test(drawing?.id)) return false;
    let file, data;
    if (typeof drawing.png === "string") {
      data = Buffer.from(drawing.png, "base64");
      if (data.toString("hex", 0, 8) !== "89504e470d0a1a0a") return false;
      file = join(images, drawing.id + ".png");
    } else {
      data = drawing.svg;
      if (typeof data !== "string" || !data.startsWith("<svg")) return false;
      file = join(images, drawing.id + ".svg");
    }
    writeFileSync(file + ".tmp", data, { mode: 0o600 });
    renameSync(file + ".tmp", file);
    return true;
  }

  async function receive(req, res, mirrorPublic) {
    if (!mirrorPublic) return reply(res, 403, "text/plain", "Forbidden");
    const ts = req.headers["x-whale-timestamp"] ?? "",
      sig = req.headers["x-whale-signature"] ?? "";
    if (
      !/^\d{13}$/.test(ts) ||
      Math.abs(Date.now() - Number(ts)) > numbers.defaults.mirrorClockSkewMs ||
      !/^([a-f\d]{2}){64}$/i.test(sig)
    )
      return reply(res, 403, "text/plain", "Forbidden");
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > numbers.defaults.mirrorMaxBytes)
        return reply(res, 413, "text/plain", "Too large");
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks);
    if (
      !verify(
        null,
        Buffer.concat([Buffer.from(ts + "\n"), raw]),
        mirrorPublic,
        Buffer.from(sig, "hex"),
      )
    )
      return reply(res, 403, "text/plain", "Forbidden");
    const data = JSON.parse(raw);
    if(data.heartbeat) {
      const old=existsSync(snapshot)?getHome():null;
      if(!old || data.heartbeat.revision!==old.revision || ["posts","art","history","activities"].some(k=>old.cursors?.[k]!==data.heartbeat.cursors?.[k]))
        return reply(res,200,"application/json",'{"reset":true}');
      old.syncedAt=Math.max(old.syncedAt??0,Number(ts));
      writeFileSync(heartbeat+".tmp",JSON.stringify({revision:old.revision,time:old.syncedAt}),{mode:0o600});renameSync(heartbeat+".tmp",heartbeat);
      return reply(res,200,"application/json",'{"ok":true}');
    }
    if (data.drawing) {
      if (!savePicture(data.drawing))
        return reply(res, 400, "text/plain", "Invalid drawing");
      return reply(res, 200, "application/json", '{"ok":true}');
    }
    if (
      !data.home?.name ||
      !Number.isSafeInteger(data.home.revision) || data.home.revision < 0 ||
      !Array.isArray(data.home.room) ||
      !Array.isArray(data.home.posts) ||
      !Array.isArray(data.home.art) ||
      !data.home.art.every((a) => pictureId.test(a.id))
    )
      return reply(res, 400, "text/plain", "Invalid");
    if (existsSync(snapshot) && data.home.revision < getHome().revision)
      return reply(res, 409, "text/plain", "Older public revision");
    if(data.transfer && !/^[a-f0-9]{32}$/.test(data.transfer)) return reply(res,400,"text/plain","Invalid transfer");
    const staged=data.transfer && existsSync(staging)?JSON.parse(readFileSync(staging,"utf8")):null;
    if(data.base) {
      const old=staged && staged.transfer===data.transfer?staged.home:existsSync(snapshot)?getHome():null;
      if(!old || old.revision!==data.base.revision || ["posts","art","history","activities"].some(k=>old.cursors?.[k]!==data.base.cursors?.[k]))
        return reply(res,200,"application/json",'{"reset":true}');
      for(const [field,key] of [["posts","day"],["art","id"],["history","id"],["activityArchive","id"]]) {
        const rows=new Map((old[field]??[]).map(x=>[x[key],x]));
        for(const x of data.home[field]??[]) rows.set(x[key],x);
        data.home[field]=[...rows.values()];
      }
    }
    if(data.home.activityArchive) {
      const rows=new Map(data.home.activityArchive.map(a=>[a.id,a]));
      for(const a of data.home.activities??[]) rows.set(a.id,a);
      data.home.activityArchive=[...rows.values()].sort((a,b)=>b.made-a.made);
    }
    data.home.posts.sort((a,b)=>b.day.localeCompare(a.day));
    data.home.art.sort((a,b)=>b.made-a.made || b.id.localeCompare(a.id));
    data.home.config=publicOverrides(data.home.config);
    data.home.syncedAt=Number(ts);
    for (const picture of data.drawings ?? []) {
      if (
        !data.home.art.some((a) => a.id === picture.id) ||
        !savePicture(picture)
      )
        return reply(res, 400, "text/plain", "Invalid");
    }
    const missing = data.home.art.map((a) => a.id).filter(
      (id) => !existsSync(join(images, id + ".png")) && !existsSync(join(images, id + ".svg")),
    );
    if (missing.length)
      return reply(res, 200, "application/json", JSON.stringify({ missing }));
    if(data.transfer && data.more) {
      writeFileSync(staging+".tmp",JSON.stringify({transfer:data.transfer,home:data.home}),{mode:0o600});
      renameSync(staging+".tmp",staging);
      return reply(res,200,"application/json",'{"ok":true,"staged":true}');
    }
    writeFileSync(snapshot + ".tmp", JSON.stringify(data.home), {
      mode: 0o600,
    });
    renameSync(snapshot + ".tmp", snapshot);
    rmSync(staging,{force:true});
    cached=data.home;
    for(const viewer of listeners) viewer.write(revisionEvent(cached.revision));
    return reply(res, 200, "application/json", '{"ok":true}');
  }

  return { getHome, subscribe, receive, images };
}
