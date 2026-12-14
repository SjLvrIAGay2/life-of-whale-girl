import { routes } from "../config/routes.ts";
import { numbers } from "../config/numbers.ts";
import { links } from "../config/links.ts";
import { texts } from "../config/texts.ts";
import { activityById } from "../content/activity.ts";
import { pageExists, pageLocation } from "../content/archive.ts";
import { createServer, request as proxyRequest } from "node:http";
import { pipeline } from "node:stream";
import { readFileSync, createReadStream, statSync } from "node:fs";
import { join, extname, dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { archiveHistory, archivePage, publicSummary, rss } from "./public-archive.mjs";
import { openPublicMirror, pictureId, picturePath } from "./public-mirror.mjs";
import { siteOrigin as normalizeOrigin } from "./origin.mjs";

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
    const info = statSync(f);
    if (!info.isFile()) return false;
    res.writeHead(200, {
      "Content-Type": type,
      "Content-Length": info.size,
      "Cache-Control": "no-cache",
      "X-Content-Type-Options": "nosniff",
      ...(type === "image/svg+xml"
        ? { "Content-Security-Policy": "default-src 'none'; sandbox" }
        : {}),
    });
    if (res.req.method === "HEAD") res.end();
    else pipeline(createReadStream(f),res,()=>{});
    return true;
  } catch {
    return false;
  }
}
const publicPort = Number(process.env.PORT || numbers.defaults.publicPort);
const siteOrigin = normalizeOrigin(process.env.WHALE_ORIGIN || `http://${links.defaults.loopback}:${publicPort}`);
const mirrorPublic = process.env.WHALE_MIRROR_PUBLIC ? readFileSync(process.env.WHALE_MIRROR_PUBLIC) : null;
const forwardPort = Number(process.env.WHALE_FORWARD_PORT || (mirrorPublic ? numbers.defaults.relayPort : 0));
if (!Number.isInteger(forwardPort) || forwardPort<0 || forwardPort>65535) throw Error("WHALE_FORWARD_PORT 端口无效");
createServer(async (req, res) => {
  try {
    const u = new URL(req.url, siteOrigin);
    const read = req.method === "GET" || req.method === "HEAD";
    if (read && u.pathname === routes.revisions) return subscribe(res,u.searchParams.get("since"));
    if (u.pathname === routes.mirror && req.method === "POST") return await receive(req, res, mirrorPublic);
    if (u.pathname === routes.homeData && read)
      return reply(
        res,
        200,
        "application/json; charset=utf-8",
        JSON.stringify(publicSummary(archivePage(getHome(),u.searchParams))),
      );
    if(u.pathname===routes.feed && read) return reply(res,200,"application/rss+xml; charset=utf-8",rss(getHome(),siteOrigin));
    if(u.pathname===routes.workHistory && read && !u.searchParams.has("private")) {
      return reply(res, 200, "application/json; charset=utf-8", JSON.stringify(archiveHistory(getHome(), u.searchParams)));
    }
    if (u.pathname.startsWith(routes.picture) && read) {
      const id = u.pathname.slice(routes.picture.length);
      if (
        pictureId.test(id) &&
        getHome().art.some((a) => a.id === id) &&
        (streamFile(res, picturePath(images, id, "png"), "image/png") ||
          streamFile(res, picturePath(images, id, "svg"), "image/svg+xml"))
      )
        return;
      return reply(res,404,"text/plain; charset=utf-8","找不到这幅画");
    }
    if(u.pathname===routes.activityData && read) {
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
          port: forwardPort,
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
          pipeline(r,res,()=>{});
        },
      );
      request.on("timeout", () => request.destroy());
      request.on("error", () => {
        if (res.destroyed) return;
        if (res.headersSent) res.destroy();
        else
          reply(
            res,
            503,
            "application/json",
            JSON.stringify({ error: "常驻端暂时离线，请稍后再试。" }),
          );
      });
      req.on("error",()=>request.destroy());
      res.on("close",()=>{if(!res.writableFinished) request.destroy();});
      req.pipe(request);
      return;
    }
    if(u.pathname.startsWith("/api/")) return reply(res,404,"application/json",'{"error":"入口不可用"}');
    if(!read) return reply(res,405,"text/plain","Method not allowed");
    const location=pageLocation(u.pathname), slug=location.page;
    if((!extname(u.pathname) || slug==="activity") && !["internal","picture"].includes(slug)) {
      const h=getHome();
      if(!pageExists(location,h))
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
  } catch (error) {
    if (error instanceof URIError && !res.headersSent)
      return reply(res,400,"text/plain; charset=utf-8","页面地址格式有误");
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
