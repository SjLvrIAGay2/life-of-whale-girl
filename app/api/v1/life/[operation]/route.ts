import { apiErrors } from "../../../../../config/texts/errors.ts";
import { numbers } from "../../../../../config/numbers";
import { publicHome, publicPage } from "../../../../../lib/public-page";
import { historyBefore, historyPage, historyPageSize } from "../../../../../content/archive";
import { transaction } from "../../../../../db/connection";
import { houseSnapshot } from "../../../../../db/resident";
import { artProcess, workHistory } from "../../../../../lib/works";
import { qqEvent } from "../../../../../lib/qq/webhook";
import { json, limited, operator, safeOrigin } from "../../../../../lib/security";
import { publicActivity } from "../../../../../lib/activities";
import { editSite } from "../../../../../lib/studio";
import { studioCatalog } from "../../../../../lib/studio/catalog";
import { ZodError } from "zod";
import { adminSnapshot, serviceStatus } from "../admin";
import { qqBridge } from "../qq-bridge";
import { clockRequest } from "../clock";
import { operatorRequest } from "../operator";

export const dynamic = "force-dynamic";
type Ctx = { params: Promise<{ operation: string }> };
function cleanError(ex: unknown) {
  if(ex instanceof ZodError) {const issue=ex.issues[0];return "请检查 "+(issue.path.join(".")||"根节点")+"，"+issue.message.slice(0,180);}
  const text = ex instanceof Error ? ex.message : "请求失败";
  return /^[\u3400-\u9fff\s，。A-Za-z0-9()（），:：._-]{1,90}$/.test(text)
    ? text
    : "操作没有完成";
}
export async function GET(req: Request, c: Ctx) {
  const { operation: op } = await c.params;
  if (op === "home") return json(await publicPage(new URL(req.url).searchParams));
  if(op==="activity") {
    const item=await houseSnapshot(({ state }) => publicActivity(state,new URL(req.url).searchParams.get("id")??""));
    return json(item??{error:apiErrors.missingActivity},item?200:404);
  }
  if(op==="studio") {
    if(!operator(req)) return json({error:apiErrors.ownerCredentials},401);
    return transaction(async () => {
      const { result } = await editSite({ op: "inspect" },Date.now(),publicHome);
      const draft = result as { site: import("../../../../../content/site").Site };
      return json({ catalog: await studioCatalog(draft.site), ...draft });
    }, true);
  }
  if(op==="work-history") {
    const u=new URL(req.url), scope="public";
    if(u.searchParams.has("private")) return json({error:apiErrors.unavailable},404);
    if(u.searchParams.has("art")) return json(await transaction(() => artProcess(scope,u.searchParams.get("art")!),true));
    const steps=await workHistory(scope,u.searchParams.get("id")??"",historyBefore(u.searchParams),historyPageSize+1);
    return json(historyPage(steps));
  }
  if (op === "admin" && operator(req)) {
    if (new URL(req.url).searchParams.get("view") === "status") return json(await serviceStatus());
    return adminSnapshot();
  }
  return json({ error: apiErrors.unavailable }, op === "admin" ? 401 : 404);
}
export async function POST(req: Request, c: Ctx) {
  const { operation: op } = await c.params;
  try {
    if (op === "qq") return await qqEvent(req);
    if (!safeOrigin(req)) return json({ error: apiErrors.origin }, 403);
    if (op === "qq-bridge") return await qqBridge(req);
    if (op === "clock") return await clockRequest(req);
    return await operatorRequest(op, req);
  } catch (ex) {
    return json({ error: cleanError(ex) }, op === "clock" ? 503 : 400);
  } finally {
    // The scheduler and early rejections may return without reading a POST body.
    // Drain small bodies so the next request can reuse the Worker connection.
    if (req.body && !req.bodyUsed && !req.body.locked)
      await limited(req.body, numbers.defaults.requestMaxBytes).catch(() => {});
  }
}
