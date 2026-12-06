import type { Statement } from "../db/connection";
import { cabinErrors } from "../config/texts/errors.ts";
import { createHash } from "node:crypto";
import { all, one, stmt } from "../db/connection";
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
  if (cmd.op === "help") return manual(cmd,cabin);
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
    if (cmd.type === "cabin" || cmd.type==="inventory") throw Error(cabinErrors.duplicateOrigin);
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
  const original = operations.parse(raw),
    writes: Statement[] = [];
  const id = "requestId" in original ? original.requestId : null;
  const old =
    id &&
    (await one<{ fingerprint: string; fingerprint_version: number; outcome: string }>(
      "SELECT * FROM cabin_requests WHERE id=?",
      id,
    ));
  const cabin = await loadCabin(state);
  const cmd = structuredClone(original);
  if ("id" in cmd) cmd.id = cabin.resolve(cmd.id);
  if ("parent" in cmd && cmd.parent) cmd.parent = cabin.resolve(cmd.parent);
  if ("to" in cmd && cmd.to) cmd.to.parent = cabin.resolve(cmd.to.parent);
  if (cmd.op === "update" && cmd.refs) cmd.refs = cmd.refs.map((id) => cabin.resolve(id));
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(canonical(old && old.fingerprint_version === 1 ? original : cmd)))
    .digest("hex");
  if (old) {
    if (old.fingerprint !== fingerprint) throw Error(cabinErrors.reusedRequest);
    if ("id" in cmd && cabin.items.has(cmd.id)) cabin.owned(cmd.id);
    if ("to" in cmd && cmd.to) cabin.owned(cmd.to.parent);
    const outcome: Outcome = JSON.parse(old.outcome);
    if (outcome.result && typeof outcome.result === "object") {
      const result = outcome.result as Record<string, any>;
      const erased =
        old.fingerprint_version === 1
          ? new Set(
              (
                await all<{ id: string }>(`
        SELECT outcome#>>'{result,removed}' AS id FROM cabin_requests WHERE fingerprint_version=1 AND outcome#>>'{result,removed}' IS NOT NULL
        UNION SELECT jsonb_array_elements_text(outcome#>'{result,consumed}') FROM cabin_requests WHERE fingerprint_version=1
        AND jsonb_typeof(outcome#>'{result,consumed}')='array'`)
              ).map((r) => r.id),
            )
          : new Set<string>();
      const ref = (id: string) => {
        const current = cabin.resolve(id);
        if (cabin.items.has(current)) {
          cabin.owned(current);
          if (erased.has(id)) return null;
        }
        return current;
      };
      const ids = [
        result.id,
        result.removed,
        result.from?.parent,
        result.at?.parent,
        ...(result.consumed ?? []),
        ...(result.refs ?? []),
        ...(result.path ?? []),
        ...(result.contents ?? []).map((i: Item) => i.id),
        result.next?.object?.id,
      ];
      if (ids.some((id) => typeof id === "string" && ref(id) === null)) {
        return {
          outcome: {
            ...outcome,
            summary: "这条旧回执涉及曾复用的物件编号，只可按当时的记录回看。",
            result: { historicalOnly: true, record: result },
          },
          writes,
        };
      }
      for (const field of ["id", "removed"])
        if (typeof result[field] === "string") result[field] = ref(result[field]);
      for (const field of ["from", "at"])
        if (result[field]?.parent) result[field].parent = ref(result[field].parent);
      for (const field of ["refs", "path", "consumed"])
        if (Array.isArray(result[field])) result[field] = result[field].map(ref);
      if (Array.isArray(result.contents))
        for (const child of result.contents) if (typeof child.id === "string") child.id = ref(child.id);
      if (result.next?.object?.id) result.next.object.id = ref(result.next.object.id);
    }
    return { outcome, writes };
  }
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
    writes.push(
      stmt(
        "INSERT INTO cabin_requests(id,fingerprint,outcome,fingerprint_version) VALUES(?,?,?,2)",
        id,
        fingerprint,
        JSON.stringify(outcome),
      ),
    );
  return { outcome, writes };
}

export type { Command, Input } from "./cabin-commands";
export { cabinContext } from "./cabin-catalog";
