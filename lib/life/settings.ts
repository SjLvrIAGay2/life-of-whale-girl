import { formatText } from "../../config/options";
import { lifeErrors } from "../../config/texts/errors.ts";
import { texts } from "../../config/texts";
import { initialSelf } from "../../content/initial";
import { all, one } from "../../db/connection";
import { currentSetting, saveVersion, type Setting } from "../../db/settings";
import { actionProblem } from "../diagnostics";
import { recipe, testRecipe, toolName } from "../toolbox";
import type { Outcome } from "../action-result";
import { clip, privateScope, type Turn, remember } from "./turn";
import type { Action } from "./action-schema";

export async function versions() {
  return all<Setting>(
    "SELECT v.* FROM agent_versions v WHERE v.rowid=(SELECT n.rowid FROM agent_versions n WHERE n.name=v.name ORDER BY made DESC,rowid DESC LIMIT 1) AND v.name NOT LIKE 'cabin/%' AND v.name NOT LIKE 'config/%' AND v.value<>'' ORDER BY name LIMIT 90",
  );
}

export const persona = (defs: Setting[]) =>
  defs.find((v) => v.name === "persona")?.value || initialSelf;
export function storedRecipe(value: string) {
  try {
    const saved = recipe.safeParse(JSON.parse(value));
    return saved.success ? { definition: saved.data } : { problem: "用 revise 修改工具。" + actionProblem(saved.error) };
  } catch { return { problem: "用 revise 重新填写这个工具的 description 和 steps。" }; }
}

export async function reviseSetting(t: Turn, a: Action, copy: typeof texts.defaults): Promise<Outcome> {
  const name = a.name || "";
  let value = "";
  if (
    ["persona", "style", "routine", "writing", "reflection"].includes(name)
  )
    value = clip(a.value, 1600);
  else if (name.startsWith("skill-")) {
    toolName.parse(name);
    value = clip(a.value, 2000);
  } else if (name.startsWith("tool-")) {
    toolName.parse(name);
    await testRecipe(a.value);
    value = JSON.stringify(recipe.parse(a.value));
  }
  if (!value) throw Error(lifeErrors.restrictedSetting);
  const old = await currentSetting(name);
  t.writes.push(saveVersion(name, value, old?.id ?? null, t.now));
  remember(t, privateScope, "skill", formatText(copy.settingUpdated, {name}));
  return {status:"done",summary:formatText(copy.settingUpdated, {name})};
}

export async function restoreSetting(t: Turn, a: Action, copy: typeof texts.defaults): Promise<Outcome> {
  if (a.name?.startsWith("config/") || a.name?.startsWith("cabin/")) throw Error(lifeErrors.useConfigRollback);
  const current = await currentSetting(a.name || "");
  if (!current || (!current.parent && !current.value)) throw Error(lifeErrors.initialVersion);
  if(!current.parent) {
    t.writes.push(saveVersion(current.name,"",null,t.now));
    return {status:"done",summary:formatText(copy.initialSetting, {name:current.name})};
  }
  const parent = await one<Setting>(
    "SELECT * FROM agent_versions WHERE id=? AND name=?",
    current.parent,
    current.name,
  );
  if (!parent) throw Error(lifeErrors.versionMissing);
  t.writes.push(
    saveVersion(current.name, parent.value, parent.parent, t.now),
  );
  return {status:"done",summary:formatText(copy.settingRestored, {name:current.name}),ref:parent.id};
}
