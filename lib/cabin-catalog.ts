import cabinGuide from "../config/tool-guides/cabin.md?raw";
import { guides } from "../config/tool-guides/objects";
import { z } from "zod";
import type { State } from "../content/initial";
import { capabilities, volume, type Item } from "./cabin-model";
import { describeBehavior } from "./cabin-behavior";
import { Cabin, loadCabin } from "./cabin-store";
import { catalog, type Command, commands } from "./cabin-commands";

export function manual(cmd: Extract<Command, { op: "help" }>, cabin: Cabin) {
  const objectId = (type: string) => {
    const old = cabin.items.get(cabin.resolve(type));
    return old?.type === type
      ? old.id
      : ([...cabin.items.values()].find((i) => i.type === type && cabin.usable(i))?.id ?? type + "-编号");
  };
  const example = (value: unknown) =>
    JSON.parse(
      JSON.stringify(value, (key, v) =>
        (key === "id" || key === "parent") && typeof v === "string" && cabin.types.has(v) ? objectId(v) : v,
      ),
    );
  const usage = cabinGuide
    .trim()
    .replace(/("(?:id|parent)"\s*:\s*")([a-z-]+)(")/g, (_, a, id, b) => a + objectId(id) + b)
    .replace(/`(sill|desk|website)`/g, (_, id) => "`" + objectId(id) + "`");
  if (cmd.capability) return describeBehavior({ capability: cmd.capability });
  if (!cmd.command) return { usage, commands, capabilities, example: example(guides.create.example) };
  const command = commands.find((op) => op === cmd.command);
  if (!command) throw Error("找不到操作 " + cmd.command + "。可选 " + commands.join("、"));
  return { ...guides[command], example: example(guides[command].example) };
}

export function catalogPage(cabin: Cabin, cmd: z.infer<typeof catalog>) {
  const matches = (value: string) => value.toLowerCase().includes(cmd.query.toLowerCase());
  const matchesQuery = [...cabin.items.values()].filter(
    (i) =>
      cabin.usable(i) &&
      cabin.reachable(i) &&
      (!cmd.type || i.type === cmd.type) &&
      (!cmd.parent || i.at?.parent === cmd.parent) &&
      (matches(i.id) || matches(i.props.name) || matches(i.type)),
  );
  const placed: Item[] = [],
    stored: Item[] = [];
  for (const i of matchesQuery) (cabin.path(i).at(-1)?.id === cabin.rootId ? placed : stored).push(i);
  const items = [...placed, ...stored];
  const types = [...cabin.types].filter(
    ([id, d]) => (!cmd.type || id === cmd.type) && (matches(id) || matches(d.name)),
  );
  const end = cmd.offset + 24;
  return {
    types: types.slice(cmd.offset, end).map(([type, d]) => ({ type, name: d.name })),
    items: items
      .slice(cmd.offset, end)
      .map((i) => ({ id: i.id, type: i.type, name: i.props.name, at: i.at })),
    total: items.length,
    nextOffset: Math.max(types.length, items.length) > end ? end : undefined,
  };
}
export function visibleState(item: Item) {
  const record = item.state.legacy;
  if (!item.importedFurniture && item.type === "keepsake" && record && typeof record === "object" && !Array.isArray(record) &&
      record.id === item.id && typeof record.kind === "string" && typeof record.x === "number" && typeof record.y === "number") {
    const { legacy: _, ...state } = item.state;
    return state;
  }
  return item.state;
}
export function inspect(cabin: Cabin, item: Item) {
  const children = cabin.children(item.id).filter((i) => cabin.usable(i));
  const regions = Object.values(item.regions);
  return {
    id: item.id,
    type: item.type,
    props: item.props,
    volumeCm3: volume(item.props),
    canContain: regions.some((r) => r.relation === "inside"),
    canSupport: regions.some((r) => r.relation === "on"),
    canHang: regions.some((r) => r.relation === "hang"),
    totalMassG: cabin.mass(item),
    state: visibleState(item),
    at: item.at,
    refs: item.refs.filter((id) => cabin.usable(cabin.get(id))),
    path: cabin.path(item).map((i) => i.id),
    visibility: item.visibility,
    regions: item.regions,
    counts: Object.fromEntries(
      Object.keys(item.regions).flatMap((k) => {
        const r = item.regions[k];
        return "gate" in r && r.gate && item.state[r.gate] !== true
          ? []
          : [[k, children.filter((i) => i.at!.region === k).length]];
      }),
    ),
    actions: Object.fromEntries(
      Object.entries(item.actions).map(([k, b]) => [
        k,
        describeBehavior(b),
      ]),
    ),
  };
}

export async function cabinContext(state: State) {
  const cabin = await loadCabin(state);
  const listing = catalogPage(cabin, catalog.parse({ op: "catalog" }));
  return {
    latest: state.lastAction?.action === "object" ? state.lastResult : undefined,
    types: listing.types,
    items: listing.items.map(({ id, type, name, at }) => {
      const item = cabin.get(id);
      return { id, type, name, at: at && { parent: at.parent, region: at.region },
        regions: Object.keys(item.regions), actions: Object.keys(item.actions) };
    }),
    total: listing.total,
  };
}
