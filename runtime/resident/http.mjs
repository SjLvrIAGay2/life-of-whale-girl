import { routes } from "../../config/routes.ts";
import { env } from "../bindings.mjs";
import { restoreDrill } from "../recovery.mjs";
import { createServer } from "node:http";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { GET, POST } from "../../app/api/v1/life/[operation]/route";
import { GET as picture } from "../../app/picture/[id]/route";
import { one } from "../../db/connection";
import { safeOrigin, same } from "../../lib/security";
import { healthRecord } from "./health.mjs";

export function createResidentServer({ site, mirror, backupResident, after }) {
  async function serve(req) {
    const u = new URL(req.url),
      op = u.pathname.split("/").at(-1);
    if (!safeOrigin(req))
      return Response.json({ error: "来源不匹配" }, { status: 403 });
    const editor =
      env.WHALE_EDITOR_TOKEN &&
      same(
        req.headers.get("authorization") ?? "",
        "Bearer " + env.WHALE_EDITOR_TOKEN,
      );
    if(op==="health" && req.method==="POST" && editor) {
      const {probe}=await req.clone().json();
      if(probe==="restore") {
        await backupResident(true);
        const dir=join(dirname(dirname(env.WHALE_DB)),"recovery");
        const name=readdirSync(dir).filter(x=>/^resident-auto-.*-r\d+\.sqlite$/.test(x)).sort().at(-1);
        if(!name) return Response.json({error:"尚无可演练的备份"},{status:409});
        const result=restoreDrill(join(dir,name));await healthRecord("restore",result);return Response.json(result);
      }
      if(probe==="mirror") {await mirror(true);return Response.json({result:JSON.parse((await one("SELECT value FROM channel_state WHERE id='health/mirror'")).value)});}
    }
    let response;
    if (u.pathname.startsWith(routes.picture))
      response = await picture(req, { params: Promise.resolve({ id: op }) });
    else if (
      u.pathname === routes.life + op && [
        "admin",
        "clock","qq","qq-bridge","bridge-key","clock-key","studio","home","activity","work-history",
        "health",
        "qq-config",
        "qq-pair",
        "mcp",
        "setting",
        "room",
        "name",
        "recall",
        "media",
      ].includes(op)
    )
      response = await (req.method === "GET" ? GET : POST)(req, {
        params: Promise.resolve({ operation: op }),
      });
    else return Response.json({ error: "未知入口" }, { status: 404 });
    if (req.method === "POST" && response.ok) {
      void mirror();
      if (["qq","qq-bridge","clock","setting", "name", "room"].includes(op)) after(0);
    }
    return response;
  }
  return createServer(async (r, s) => {
    try {
      if (!["GET", "POST"].includes(r.method)) {
        s.writeHead(405);
        s.end();
        return;
      }
      const chunks = [];
      let n = 0;
      const limit = 90000;
      for await (const x of r) {
        n += x.length;
        if (n > limit) {
          s.writeHead(413);
          s.end();
          return;
        }
        chunks.push(x);
      }
      const headers = new Headers();
      for (const k of [
        "authorization",
        "x-whale-clock",
        "x-whale-bridge","x-signature-timestamp","x-signature-ed25519",
        "origin",
        "accept",
        "content-type",
      ])
        if (typeof r.headers[k] === "string") headers.set(k, r.headers[k]);
      const req = new Request(new URL(r.url, site), {
        method: r.method,
        headers,
        ...(n ? { body: Buffer.concat(chunks) } : {}),
      });
      const response = await serve(req);
      s.writeHead(response.status, {
        ...Object.fromEntries(response.headers),
        "Cache-Control": "private, no-store",
      });
      s.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      s.writeHead(503, { "Content-Type": "application/json" });
      s.end(JSON.stringify({ error: "我的小屋暂时忙，请稍后再试。" }));
    }
  });
}
