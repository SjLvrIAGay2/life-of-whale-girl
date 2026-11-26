import { apiErrors } from "../../../../config/texts/errors.ts";
import { publicHome } from "../../../../lib/public-page";
import { house, commit, tickLock, unlock } from "../../../../db/resident";
import { json } from "../../../../lib/security";
import { editSite } from "../../../../lib/studio";

export async function studioRequest(b: { op?: unknown }) {
  const now=Date.now(),lock=await tickLock(now);
  if(!lock) return json({error:apiErrors.savingLocal},409);
  try {
    const {state}=await house();
    const {writes,result}=await editSite(b,now,publicHome);
    if(writes.length) await commit(lock,state,writes);
    if(b.op==="preview") return json({...result as object,home:await publicHome((result as {site:import("../../../../content/site").Site}).site)});
    return json(result);
  } finally {await unlock(lock);}
}
