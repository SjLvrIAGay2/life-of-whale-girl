import { formatText } from "../../config/options";
import { lifeErrors } from "../../config/texts/errors.ts";
import { texts } from "../../config/texts";
import { stmt } from "../../db/connection";
import type { Setting } from "../../db/settings";
import { runRecipe, toolName } from "../toolbox";
import type { Outcome } from "../action-result";
import { readingOutcome, sourceNames } from "../../content/activity";
import { clip, privateScope, type Turn, remember } from "./turn";
import type { Action } from "./action-schema";
import { storedRecipe } from "./settings";
import { queuePainting } from "./painting-queue";
import { perceive } from "./reading";

export async function useRecipe(t: Turn, a: Action, defs: Setting[], scope: string, ink: string, copy: typeof texts.defaults): Promise<Outcome> {
  const tool = defs.find(
    (x) => x.name === a.name && x.name.startsWith("tool-"),
  );
  if (!tool) throw Error(lifeErrors.toolMissing);
  const { definition, problem } = storedRecipe(tool.value);
  if (!definition) throw Error(problem);
  if (a.describe) {
    return {status:"done",summary:formatText(copy.toolExplained, {name:tool.name}),result:definition};
  }
  const result = await runRecipe(definition, a.idea ?? "", {
    read: async (source,query)=>{
      const observation=await perceive(t,{source,action:query?"search":"browse",query});
      if(observation.status!=="ok" || !observation.items.length) throw Error("在"+sourceNames[source]+readingOutcome({
        source,action:query?"search":"browse",level:observation.level,status:observation.status==="ok"?"no_results":observation.status,
      })+"。");
      return observation.items.map(x=>x.title);
    },
    draw: async idea=>"已加入绘图队列 "+(await queuePainting(t,scope,idea,ink,a.reference)).id,
  });
  remember(t, privateScope, "tool", result.join("\n").slice(0, 750));
  return {status:"done",summary:formatText(copy.usedRecipe, {name:tool.name}),result:result.join("\n").slice(0,750)};
}

export function requestRemoteTool(t: Turn, a: Action, copy: typeof texts.defaults): Outcome {
  const value = a.value as {
    url?: unknown;
    name?: unknown;
    purpose?: unknown;
  } | null;
  if (
    !value ||
    !clip(value.name) ||
    !clip(value.purpose) ||
    !/^https:\/\//.test(clip(value.url))
  )
    throw Error(lifeErrors.incompleteRequest);
  const alias = toolName.parse(a.name);
  t.writes.push(
    stmt(
      "INSERT OR REPLACE INTO channel_state VALUES(?,?)",
      "proposal/" + alias,
      JSON.stringify({
        alias,
        name: clip(value.name, 100),
        purpose: clip(value.purpose, 180),
        url: clip(value.url, 350),
      }),
    ),
  );
  remember(t, privateScope, "skill", "想请站主接入 " + alias + "。");
  return {status:"queued",summary:formatText(copy.toolRequested, {name:alias})};
}

export async function useRemoteTool(t: Turn, a: Action, copy: typeof texts.defaults): Promise<Outcome> {
  const { callInstalled, describeInstalled } = await import("../remote-tools");
  if(a.describe) {
    return {status:"done",summary:copy.toolParameters,result:await describeInstalled(a.name??"")};
  }
  const result = await callInstalled(a.name ?? "", a.value);
  remember(t, privateScope, "tool", clip(result, 850));
  return {status:"done",summary:formatText(copy.remoteCalled, {name:a.name ?? ""}),result:clip(result,850)};
}
