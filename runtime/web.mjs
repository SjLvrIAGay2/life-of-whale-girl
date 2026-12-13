import { routes } from "../config/routes.ts";
import { numbers } from "../config/numbers.ts";
import { links } from "../config/links.ts";
import { texts } from "../config/texts.ts";
import { activityById } from "../content/activity.ts";
import { createServer, request as proxyRequest } from "node:http";
import { readFileSync, createReadStream, statSync } from "node:fs";
import { join, extname, dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { archivePage,publicSummary,rss } from "./public-archive.mjs";
import { openPublicMirror, pictureId } from "./public-mirror.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "static");
const { getHome, subscribe, receive, images } = openPublicMirror(process.env.WHALE_PUBLIC_STATE, reply);
const escape = (s) =>
  String(s).replace(
    /[<>&"]/g,
    (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;" })[c],
  );
const ct = {
  ".js": "text/javascript",
  ".css": "text/css",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
};
function reply(res, status, type, data) {
  res.writeHead(status, {
    "Content-Type": type,
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(data);
}
function assetUrl(name) {
  const stamp = statSync(join(root, name), { bigint: true }).mtimeNs.toString(36);
  return "/" + name + "?v=" + stamp;
}
function streamFile(res, f, type) {
  try {
    if (!statSync(f).isFile()) return false;
    res.writeHead(200, {
      "Content-Type": type,
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      ...(type === "image/svg+xml"
        ? { "Content-Security-Policy": "default-src 'none'; sandbox" }
        : {}),
    });
    createReadStream(f).pipe(res);
    return true;
  } catch {
    return false;
  }
}
const publicPort = Number(process.env.PORT || numbers.defaults.publicPort);
const siteOrigin = process.env.WHALE_ORIGIN || `http://${links.defaults.loopback}:${publicPort}`;
const mirrorPublic = process.env.WHALE_MIRROR_PUBLIC ? readFileSync(process.env.WHALE_MIRROR_PUBLIC) : null;
const forwardPort = process.env.WHALE_FORWARD_PORT || (mirrorPublic ? String(numbers.defaults.relayPort) : "");
createServer(async (req, res) => {
  try {
    const u = new URL(req.url, siteOrigin);
    if (req.method === "GET" && u.pathname === routes.revisions) return subscribe(res);
    if (u.pathname === routes.mirror && req.method === "POST") return await receive(req, res, mirrorPublic);
    if (u.pathname === routes.homeData && req.method === "GET")
      return reply(
        res,
        200,
        "application/json; charset=utf-8",
        JSON.stringify(publicSummary(archivePage(getHome(),u.searchParams))),
      );
    if(u.pathname===routes.feed && req.method==="GET") return reply(res,200,"application/rss+xml; charset=utf-8",rss(getHome(),siteOrigin));
    if(u.pathname===routes.workHistory && req.method==="GET" && !u.searchParams.has("private")) {
      const id=u.searchParams.get("id"),before=Number(u.searchParams.get("before"))||Number.MAX_SAFE_INTEGER,h=getHome();
      if(u.searchParams.has("art")) {
        const art=u.searchParams.get("art");
        const work=h.art.some(a=>a.id===art) && h.series?.find(w=>h.history?.some(s=>s.work===w.id && s.art===art));
        if(!work) return reply(res,200,"application/json","null");
        const steps=h.history.filter(s=>s.work===work.id).sort((a,b)=>b.position-a.position);
        const refs=new Set(steps.map(s=>s.evidence).filter(Boolean));
        const days=h.posts.filter(p=>(p.evidence??[]).some(e=>refs.has(e))).slice(0,8).map(p=>p.day);
        return reply(res,200,"application/json",JSON.stringify({...work,steps:steps.slice(0,32),days}));
      }
      const steps=h.series?.some(w=>w.id===id)?(h.history??[]).filter(s=>s.work===id && s.position<before).sort((a,b)=>b.position-a.position).slice(0,33):[];
      return reply(res,200,"application/json",JSON.stringify({steps:steps.slice(0,32),more:steps.length>32}));
    }
    if (u.pathname.startsWith(routes.picture) && req.method === "GET") {
      const id = u.pathname.slice(9);
      if (
        pictureId.test(id) &&
        getHome().art.some((a) => a.id === id) &&
        (streamFile(res, join(images, id + ".png"), "image/png") ||
          streamFile(res, join(images, id + ".svg"), "image/svg+xml"))
      )
        return;
    }
    if(u.pathname===routes.activityData && req.method==="GET") {
      const item=activityById(getHome().activityArchive??getHome().activities??[],u.searchParams.get("id")??"");
      return reply(res,item?200:404,"application/json; charset=utf-8",JSON.stringify(item??{error:"没有这次公开活动"}));
    }
    if (
      /^\/api\/v1\/life\/(admin|health|qq-config|qq-pair|mcp|setting|room|name|recall|media|studio)$/.test(u.pathname)
    ) {
      if (!forwardPort) return reply(res, 503, "application/json; charset=utf-8", JSON.stringify({ error: "常驻端尚未连接。" }));
      const headers = {};
      for (const k of [
        "authorization",
        "content-type",
        "origin",
        "accept",
      ])
        if (req.headers[k]) headers[k] = req.headers[k];
      const request = proxyRequest(
        {
          hostname: links.defaults.loopback,
          port: Number(forwardPort),
          path: u.pathname + u.search,
          method: req.method,
          headers,
          timeout: 110000,
        },
        (r) => {
          const h = {};
          for (const k of [
            "content-type",
            "cache-control",
            "content-security-policy",
            "x-content-type-options",
          ])
            if (r.headers[k]) h[k] = r.headers[k];
          res.writeHead(r.statusCode, h);
          r.pipe(res);
        },
      );
      request.on("timeout", () => request.destroy());
      request.on("error", () => {
        if (!res.headersSent)
          reply(
            res,
            503,
            "application/json",
            JSON.stringify({ error: "常驻端暂时离线，请稍后再试。" }),
          );
      });
      req.pipe(request);
      return;
    }
    if(u.pathname.startsWith("/api/")) return reply(res,404,"application/json",'{"error":"入口不可用"}');
    if(req.method!=="GET" && req.method!=="HEAD") return reply(res,405,"text/plain","Method not allowed");
    const parts=u.pathname.split("/").filter(Boolean), slug=parts[0]??"home";
    if(!extname(u.pathname) && !["internal","picture"].includes(slug)) {
      const h=getHome(), pages=h.site?.pages??[{slug:"home"},{slug:"days"},{slug:"journal"},{slug:"gallery"}];
      const page=pages.find(p=>p.slug===slug);
      const entry=parts.length===2 && ((slug==="activity" && activityById(h.activityArchive??h.activities??[],parts[1])) ||
        (slug==="journal" && h.posts.some(p=>p.day===parts[1])));
      if(!(entry || (parts.length<=1 && (page || ["manage","preview"].includes(slug)) && u.pathname!=="/home")))
        return reply(res,404,"text/plain; charset=utf-8","找不到这个页面");
      return reply(
        res,
        200,
        "text/html; charset=utf-8",
        '<!doctype html><html lang="zh-CN" data-host="mac"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="description" content="' + escape(texts.read(h.config).siteDescription) + '"><title>' +
          escape(h.name) +
          '</title><link rel="alternate" type="application/rss+xml" href="' + escape(links.read(h.config).feed) + '"><link rel="icon" href="' + escape(links.read(h.config).favicon) + '"><link rel="stylesheet" href="' + assetUrl("site.css") + '"></head><body><div id="root"></div><script type="module" src="' + assetUrl("site.js") + '"></script></body></html>',
      );
    }
    const file = resolve(root, "." + decodeURIComponent(u.pathname)),
      type = ct[extname(file)];
    if (file.startsWith(root + sep) && type && streamFile(res, file, type))
      return;
    reply(res, 404, "text/plain; charset=utf-8", "找不到这个页面");
  } catch {
    if (!res.headersSent)
      reply(
        res,
        503,
        "application/json",
        JSON.stringify({ error: "小站暂时无法读取数据" }),
      );
    else res.end();
  }
}).listen(publicPort, links.defaults.loopback);
