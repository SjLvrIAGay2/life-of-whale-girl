import { apiErrors } from "../../../../config/texts/errors.ts";
import { links } from "../../../../config/links.ts";
import { healthCheck } from "../../../../config/prompts/tasks";
import { env } from "cloudflare:workers";
import { stmt } from "../../../../db/connection";
import { synthesize } from "../../../../lib/speech";
import { qqToken } from "../../../../lib/qq/credentials";
import { json } from "../../../../lib/security";
import { think } from "../../../../lib/model";
import { failureReason } from "../../../../lib/diagnostics";

export async function healthProbe(probe: string) {
  if(!["model","voice","qq","embedding"].includes(probe)) return json({error:apiErrors.hostOnly},400);
  const began=Date.now();
  let status="ok",detail:string|undefined;
  try {
    if (probe === "model") {
      const reply = await think(healthCheck,
        { ok: true }, began, "activity", undefined, "health");
      if (reply?.ok !== true) throw Error(apiErrors.invalidModel);
    }
    if(probe==="voice") await synthesize("连通性检查。");
    if(probe==="qq") {
      const token=await qqToken(),r=await fetch(links.defaults.qqGateway,{headers:{Authorization:"QQBot "+token},signal:AbortSignal.timeout(9000)});
      if(!r.ok || !String((await r.json<{url:string}>()).url).startsWith("wss://")) throw Error(apiErrors.gateway);
    }
    if(probe==="embedding") {
      const vector=await env.WHALE_MEMORY_EMBED?.encode(["本地语义连通性检查"],true);
      if(!vector?.[0]?.length) throw Error(apiErrors.encoderOffline);
    }
  }catch(e){status="error";detail=failureReason(e);}
  const result={time:began,status,detail,elapsed:Date.now()-began};
  await stmt("INSERT INTO channel_state VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value","health/"+probe,JSON.stringify(result)).run();
  return json(result);
}
