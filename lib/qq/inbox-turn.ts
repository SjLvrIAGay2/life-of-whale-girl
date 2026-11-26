import { one } from "../../db/connection";
import { nextInbox } from "../conversation";
import { tick } from "../life/tick";
import { processPainting } from "../life/painting-queue";
import { deliverQQ } from "./delivery";

export async function replyToQQ(peer: string) {
  const state=await one<{mode:string}>("SELECT json_extract(state,'$.mode') AS mode FROM resident WHERE id='whale'");
  const pending=await nextInbox(peer,state?.mode==="asleep");
  if(!pending) return;
  await new Promise(resolve => setTimeout(resolve, Math.max(0,pending.due-Date.now())+5));
  await tick("inbox", peer);
  await deliverQQ();
  await processPainting();
  await deliverQQ();
}
