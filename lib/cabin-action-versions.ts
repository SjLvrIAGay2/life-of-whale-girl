import type { Statement } from "../db/connection";
import { cabinErrors } from "../config/texts/errors.ts";
import { one, stmt } from "../db/connection";
import { saveVersion, type Setting } from "../db/settings";
import type { Behavior, Item } from "./cabin-model";
import { runBehavior, type ObjectHost } from "./cabin-behavior";
import { Cabin } from "./cabin-store";
import type { Command } from "./cabin-commands";
import { visibleState } from "./cabin-catalog";

type Draft = { item: string; action: string; base: string | null; behavior: string; args: string };
const versionName = (item: Item, action: string) => "cabin/" + encodeURIComponent(item.id) + "/" + action;

export async function editObjectAction(
  cabin: Cabin, item: Item, cmd: Extract<Command, { op: "preview" | "activate" | "rollback" }>,
  host: ObjectHost, now: number, writes: Statement[],
) {
  switch (cmd.op) {
    case "preview": {
      const sample = structuredClone(item);
      const result = await runBehavior(sample, cmd.behavior, cmd.args, host, true);
      const id = crypto.randomUUID();
      writes.push(
        stmt(
          "INSERT INTO cabin_previews VALUES(?,?,?,?,?,?)",
          id,
          item.id,
          cmd.action,
          item.versions[cmd.action] ?? null,
          JSON.stringify(cmd.behavior),
          JSON.stringify(cmd.args ?? {}),
        ),
      );
      return {
        preview: id,
        next: { action: "object", object: { op: "activate", id: item.id, action: cmd.action, preview: id } },
        result, state: visibleState(sample),
      };
    }
    case "activate": {
      const draft = await one<Draft>("SELECT * FROM cabin_previews WHERE id=?", cmd.preview);
      if (!draft || draft.item !== item.id || draft.action !== cmd.action)
        throw Error(cabinErrors.missingPreview);
      if ((item.versions[cmd.action] ?? null) !== draft.base) throw Error(cabinErrors.stalePreview);
      const behavior: Behavior = JSON.parse(draft.behavior);
      const args = JSON.parse(draft.args);
      await runBehavior(structuredClone(item), behavior, args, host, true);
      const id = crypto.randomUUID(),
        before = item.actions[cmd.action] ?? null;
      writes.push(
        saveVersion(versionName(item, cmd.action), JSON.stringify({ behavior, before }), draft.base, now, id),
        stmt("DELETE FROM cabin_previews WHERE id=?", cmd.preview),
      );
      item.actions[cmd.action] = behavior;
      item.versions[cmd.action] = id;
      cabin.touch(item);
      return {
        id: item.id, action: cmd.action, version: id,
        next: { action: "object", object: { op: "call", id: item.id, action: cmd.action, args } },
      };
    }
    case "rollback": {
      const v = await one<Setting>(
        "SELECT * FROM agent_versions WHERE id=? AND name=?",
        item.versions[cmd.action] ?? "",
        versionName(item, cmd.action),
      );
      if (!v) throw Error(cabinErrors.initialVersion);
      const before = JSON.parse(v.value).before as Behavior | null;
      if (before) item.actions[cmd.action] = before;
      else delete item.actions[cmd.action];
      if (v.parent) item.versions[cmd.action] = v.parent;
      else delete item.versions[cmd.action];
      cabin.touch(item);
      return { id: item.id, action: cmd.action, version: v.parent, available: !!before };
    }
  }
}
