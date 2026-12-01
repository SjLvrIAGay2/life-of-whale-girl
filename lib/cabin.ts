import type { Statement } from "../db/connection";
import { cabinErrors } from "../config/texts/errors.ts";
import { createHash } from "node:crypto";
import { one, stmt } from "../db/connection";
import type { State } from "../content/initial";
import type { Outcome } from "./action-result";
import { data, definition, properties, checkDimensions, type Item } from "./cabin-model";
import { describeBehavior, runBehavior, type ObjectHost } from "./cabin-behavior";
import { Cabin, loadCabin, syncFurniture } from "./cabin-store";
import { actionProblem } from "./diagnostics";
import { operations, type Command, labels } from "./cabin-commands";
import { manual, catalogPage, inspect } from "./cabin-catalog";
import { editObjectAction } from "./cabin-action-versions";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, canonical(v)]),
    );
  return value;
}
async function apply(
  cabin: Cabin,
  cmd: Command,
  host: ObjectHost,
  now: number,
  scope: Item["visibility"],
  writes: Statement[],
): Promise<unknown> {
  if (cmd.op === "help") return manual(cmd);
  if (cmd.op === "catalog") return catalogPage(cabin, cmd);
  if (cmd.op === "type" || cmd.op === "define" || cmd.op === "defaults") {
    const current = cabin.types.get(cmd.type);
    if (cmd.op === "type") {
      if (!current) throw Error("找不到类型 " + cmd.type);
      return { type: cmd.type, definition: current };
    }
    if (cmd.op === "define" && current) throw Error("类型编号已被使用 " + cmd.type);
    if (cmd.op === "defaults" && !current) throw Error("找不到类型 " + cmd.type);
    const parsed = cmd.op === "define" ? cmd.definition : definition.parse({ ...current, ...cmd.patch });
    checkDimensions(parsed, parsed.regions);
    // Check the complete contents graph and the actual fit before publishing this default.
    const trial = new Cabin(new Map(), new Map(cabin.types).set(cmd.type, parsed));
    trial.spawn(cmd.type);
    writes.push(
      stmt(
        "INSERT INTO cabin_types VALUES(?,?) ON CONFLICT(id) DO UPDATE SET definition=excluded.definition",
        cmd.type,
        JSON.stringify(parsed),
      ),
    );
    return { type: cmd.type, name: parsed.name };
  }
  if (cmd.op === "create") {
    if (cmd.type === "cabin") throw Error(cabinErrors.duplicateOrigin);
    if (cmd.to) cabin.owned(cmd.to.parent);
    const item = cabin.spawn(cmd.type, cmd.to, undefined, scope);
    return {
      id: item.id,
      type: item.type,
      at: item.at,
      contents: cabin.children(item.id).map((i) => ({ id: i.id, type: i.type })),
    };
  }
  if (cmd.op === "consume") {
    const parent = cabin.owned(cmd.parent);
    cabin.accessible(parent);
    cabin.openRegion(parent, cmd.region);
    const items = cabin
      .children(parent.id, cmd.region)
      .filter((i) => i.type === cmd.type && i.props.consumable && cabin.usable(i));
    if (items.length < cmd.count) throw Error("可食用的同类物品只有 " + items.length + " 件");
    const taken = items.slice(0, cmd.count);
    for (const i of taken) cabin.remove(i);
    return { consumed: taken.map((i) => i.id), remaining: items.length - taken.length };
  }
  const item = cabin.owned(cmd.id);
  cabin.accessible(item);
  switch (cmd.op) {
    case "inspect": {
      if (cmd.action) {
        const behavior = item.actions[cmd.action];
        if (!behavior) throw Error(item.props.name + " 没有动作 " + cmd.action);
        return { id: item.id, action: cmd.action, behavior, ...describeBehavior(behavior) };
      }
      return inspect(cabin, item);
    }
    case "move":
    case "find": {
      cabin.owned(cmd.to.parent);
      const from = item.at;
      const at = cabin.place(item, cmd.to, cmd.op === "find");
      if (cmd.op === "move") cabin.touch(item);
      return { id: item.id, at, from };
    }
    case "update":
      if (cmd.props) item.props = properties.parse({ ...item.props, ...cmd.props });
      if (cmd.state) item.state = data.parse({ ...item.state, ...cmd.state });
      if (cmd.regions) item.regions = cmd.regions;
      if (cmd.refs) {
        for (const id of cmd.refs) cabin.owned(id);
        item.refs = cmd.refs;
      }
      if (cmd.visibility) item.visibility = cmd.visibility;
      cabin.validateEdit(item);
      cabin.touch(item);
      return inspect(cabin, item);
    case "stow":
      cabin.stow(item);
      return { id: item.id, at: null, contents: "所有部件和内容共同收起" };
    case "remove":
      cabin.remove(item);
      return { removed: item.id };
    case "call": {
      const behavior = item.actions[cmd.action];
      if (!behavior) throw Error(item.props.name + " 没有动作 " + cmd.action);
      if (item.props.installMB && !item.at) throw Error(cabinErrors.notInstalled);
      const exposed =
        "capability" in behavior &&
        behavior.capability === "game" &&
        cabin.publicItems().some((i) => i.id === item.id);
      const result = await runBehavior(
        item,
        behavior,
        cmd.args,
        host,
        false,
        exposed ? item.visibility : "hidden",
      );
      cabin.touch(item);
      return { id: item.id, action: cmd.action, version: item.versions[cmd.action] ?? "initial", result };
    }
    case "preview":
    case "activate":
    case "rollback":
      return editObjectAction(cabin, item, cmd, host, now, writes);
  }
}

// The caller holds the resident lease. Mutations, host writes, receipt and public revision
// enter the same fenced PostgreSQL transaction. A failed attempt discards its in-memory working copy.
export async function cabinAction(
  state: State,
  raw: unknown,
  host: ObjectHost,
  now: number,
  scope: Item["visibility"],
) {
  const cmd = operations.parse(raw),
    writes: Statement[] = [];
  const id = "requestId" in cmd ? cmd.requestId : null;
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(canonical(cmd)))
    .digest("hex");
  if (id) {
    const old = await one<{ fingerprint: string; outcome: string }>(
      "SELECT * FROM cabin_requests WHERE id=?",
      id,
    );
    if (old) {
      if (old.fingerprint !== fingerprint) throw Error(cabinErrors.reusedRequest);
      return { outcome: JSON.parse(old.outcome) as Outcome, writes };
    }
  }
  const cabin = await loadCabin(state);
  let outcome: Outcome;
  try {
    const result = await apply(cabin, cmd, host, now, scope, writes);
    let summary = labels[cmd.op] + "。";
    if (cmd.op === "consume")
      summary =
        "吃掉 " +
        cmd.count +
        " 件" +
        cabin.types.get(cmd.type)!.name +
        "，该区域还剩 " +
        (result as { remaining: number }).remaining +
        " 件。";
    if (cmd.op === "move" || cmd.op === "find") {
      const parent = cabin.get(cmd.to.parent),
        at = (result as { at: Item["at"] }).at!;
      const region = parent.regions[at.region];
      summary =
        cabin.get(cmd.id).props.name +
        (cmd.op === "move" ? "已放到" : "可以放到") +
        parent.props.name +
        "的" +
        region.label +
        (region.relation === "installed" ? "" : " (" + at.x + ", " + at.y + ") cm") +
        "。";
    }
    outcome = { status: "done", summary, result };
    if (id) {
      writes.push(...cabin.writes(now));
      syncFurniture(state, cabin);
    }
  } catch (e) {
    writes.length = 0;
    const error = actionProblem(e);
    outcome = { status: "failed", summary: error, result: { error } };
  }
  if (id)
    writes.push(stmt("INSERT INTO cabin_requests VALUES(?,?,?)", id, fingerprint, JSON.stringify(outcome)));
  return { outcome, writes };
}

export type { Command, Input } from "./cabin-commands";
export { cabinContext } from "./cabin-catalog";
