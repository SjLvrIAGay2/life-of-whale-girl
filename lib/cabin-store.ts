import { roomCapacity } from "../config/furniture.ts";
import { cabinStoreErrors } from "../config/texts/errors.ts";
import { all, stmt } from "../db/connection";

import { furniture, type ObjectKind, type RoomItem, type State } from "../content/initial";
import { builtins, instantiate, type Definition, type Destination, type Item } from "./cabin-model";
import { Space } from "./cabin-space";
import { playGame, type Game } from "./games";

export type CabinRow = {
  version: number;
  id: string;
  type: string;
  body: string;
  source: string | null;
  source_id: string | null;
  scope: string | null;
  title: string | null;
};

// Keep the domain records authoritative. Object extensions and placement survive edits to their sources.
const linkedRows = `SELECT i.*,coalesce(w.title,d.title) AS title,CASE i.source
  WHEN 'work' THEN CASE WHEN w.state<>'hidden' THEN w.scope END
  WHEN 'picture' THEN d.scope
  WHEN 'game' THEN CASE WHEN g.id IS NULL THEN NULL WHEN (i.body::jsonb#>>'{createdGame}')::boolean::int=1 THEN 'public' WHEN ?='detail' AND EXISTS
    (SELECT 1 FROM activities a WHERE a.visibility='detail' AND (a.detail::jsonb#>>'{detail,save}')=g.id)
    THEN 'public' ELSE 'self' END END AS scope
  FROM cabin_items i LEFT JOIN works w ON i.source='work' AND i.source_id=w.id
  LEFT JOIN visible_drawings d ON i.source='picture' AND i.source_id=d.id
  LEFT JOIN play_saves g ON i.source='game' AND i.source_id=g.id ORDER BY i.ordinal,i.id COLLATE "C"`;

export class Cabin extends Space {
  private changed = new Set<string>();
  private removed = new Set<string>();
  private allocated: [string, string][] = [];
  readonly filled: [string, number, string][] = [];
  private newGames = new Map<string, Game>();
  constructor(
    items: Map<string, Item>,
    readonly types: Map<string, Definition>,
    readonly names = new Map<string, string | null>(),
    private counts = new Map<string, bigint>(),
    readonly roles: Record<string, string> = {},
    readonly versions = new Map<string, number>(),
    readonly supportId?: string,
  ) {
    super(items);
  }
  placementTrial() {
    return new Cabin(
      structuredClone(this.items),
      this.types,
      new Map(this.names),
      new Map(this.counts),
      this.roles,
      this.versions,
      this.supportId,
    );
  }
  override get rootId() {
    return this.roles.root ?? super.rootId;
  }
  resolve(id: string) {
    return this.names.get(id) ?? id;
  }
  private allocate(type: string) {
    let n = this.counts.get(type) ?? BigInt(0);
    let id: string;
    do {
      id = type + "-" + ++n;
    } while (this.names.has(id) || this.items.has(id));
    this.names.set(id, id);
    this.counts.set(type, n);
    this.allocated.push([type, id]);
    return id;
  }
  touch(item: Item) {
    this.changed.add(item.id);
  }
  usable(item: Item) {
    return this.path(item).every((i) => !i.source || ["self", "public"].includes(i.source.scope));
  }
  owned(id: string) {
    const item = this.get(id);
    if (!this.usable(item)) throw Error(cabinStoreErrors.outOfScope);
    return item;
  }
  add(id: string, type: string, def = this.types.get(type)) {
    if (!def) throw Error("目录中没有类型 " + type);
    if (this.items.has(id)) throw Error("对象编号已经存在 " + id);
    const item = instantiate(id, type, def);
    this.items.set(id, item);
    this.touch(item);
    return item;
  }
  spawn(type: string, at?: Destination, id?: string, visibility: Item["visibility"] = "detail") {
    const item = this.makeItem(type, id ?? this.allocate(type), visibility, [], { count: 0 });
    if (at) this.place(item, at);
    return item;
  }
  private makeItem(
    type: string,
    id: string,
    visibility: Item["visibility"],
    ancestors: string[],
    budget: { count: number },
  ): Item {
    if (ancestors.includes(type)) throw Error("预装内容循环引用了类型 " + type);
    if (++budget.count > 512) throw Error(cabinStoreErrors.spawnLimit);
    const def = this.types.get(type);
    if (!def) throw Error("目录中没有类型 " + type);
    const game = Object.values(def.actions).find((b) => "capability" in b && b.capability === "game");
    const item = this.add(id, type, def);
    if (game && "capability" in game) {
      const save = crypto.randomUUID();
      this.newGames.set(save, playGame(undefined, { op: "start", game: game.game ?? "gomoku" }));
      item.source = { kind: "game", id: save, scope: "public" };
      item.createdGame = true;
    }
    item.visibility = visibility;
    if (Object.hasOwn(furniture, type))
      item.art = { kind: type as ObjectKind, dx: item.props.size[0] / 20, dy: item.props.size[1] / 20 };
    this.fill(item, def.contents, [...ancestors, type], budget);
    return item;
  }
  fill(item: Item, contents: Definition["contents"], ancestors = [item.type], budget = { count: 1 }) {
    if (!contents.length) return;
    // Assemble the declared contents before closing the newly made container.
    const initialState = item.state;
    item.state = { ...initialState };
    for (const r of Object.values(item.regions)) if ("gate" in r && r.gate) item.state[r.gate] = true;
    let index = 0;
    for (const recipe of contents)
      for (let i = 0; i < recipe.count; i++) {
        const child = this.makeItem(
          recipe.type,
          this.allocate(recipe.type),
          item.visibility,
          ancestors,
          budget,
        );
        this.filled.push([item.id, index++, child.id]);
        this.place(child, { parent: item.id, region: recipe.region });
      }
    item.state = initialState;
    this.touch(item);
  }
  private protectSupport(item: Item) {
    const support = this.supportId && this.items.get(this.supportId);
    if (support && this.path(support).includes(item)) throw Error("先离开正承托身体的家具");
  }
  override place(item: Item, dest: Destination, searchOnly = false) {
    this.protectSupport(item);
    if (dest.parent === this.supportId && ["seat", "top"].includes(dest.region))
      throw Error("该位置正承托身体");
    return super.place(item, dest, searchOnly);
  }
  remove(item: Item) {
    this.protectSupport(item);
    if (this.fixed(item)) throw Error(cabinStoreErrors.fixedOrigin);
    if (item.source) throw Error(cabinStoreErrors.keepHistory);
    if (this.children(item.id).length) throw Error(cabinStoreErrors.containerNotEmpty);
    if ([...this.items.values()].some((i) => i.refs.includes(item.id)))
      throw Error(cabinStoreErrors.referenced);
    this.relocate(item, null);
    this.items.delete(item.id);
    this.changed.delete(item.id);
    this.removed.add(item.id);
  }
  stow(item: Item) {
    this.protectSupport(item);
    if (this.fixed(item)) throw Error(cabinStoreErrors.fixedOrigin);
    this.accessible(item);
    this.relocate(item, null);
    this.touch(item);
  }
  writes(now = Date.now()) {
    const games = [...this.newGames].map(([id, game]) =>
      stmt(
        "INSERT INTO play_saves(id,kind,updated,position) VALUES(?,?,?,?)",
        id,
        game.kind,
        now,
        JSON.stringify(game),
      ),
    );
    const writes = this.allocated.map(([type, id]) => stmt("SELECT cabin_allocate(?,?)", type, id));
    writes.push(...[...this.removed].map((id) => stmt("DELETE FROM cabin_items WHERE id=?", id)));
    for (const id of this.changed) {
      const { source, ...item } = this.get(id);
      if (source?.title === item.props.name)
        item.props = { ...item.props, name: this.types.get(item.type)!.name };
      writes.push(
        stmt(
          "INSERT INTO cabin_items(id,type,body,source,source_id) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,type=excluded.type",
          id,
          item.type,
          JSON.stringify(item),
          source?.kind ?? null,
          source?.id ?? null,
        ),
      );
    }
    writes.push(
      ...this.filled.map(([parent, slot, child]) =>
        stmt("INSERT INTO cabin_slots VALUES(?,?,?) ON CONFLICT DO NOTHING", parent, slot, child),
      ),
    );
    return [...writes, ...games];
  }
  addFurniture(entry: RoomItem, existingId?: string) {
    const known = Object.hasOwn(furniture, entry.kind);
    const item = this.spawn(known ? entry.kind : "keepsake", undefined, existingId);
    if (!known) {
      const legacy = entry as RoomItem & { name?: string };
      item.props.name = legacy.name || entry.kind || entry.id;
      item.importedFurniture = { ...entry };
    }
    const desk =
      entry.kind === "computer" &&
      [...this.items.values()].find(
        (i) => i.art?.kind === "desk" && i.at && Math.abs(this.worldXY(i)[0] / 10 + i.art.dx - entry.x) < 12,
      );
    const [w, d] = item.props.size;
    const where = desk
      ? { parent: desk.id, region: "top" }
      : {
          parent: this.rootId!,
          region: "floor",
          x: Math.max(0, Math.min(1000 - w, Math.round(entry.x * 10 - w / 2))),
          y: Math.max(0, Math.min(1000 - d, Math.round(entry.y * 10 - d / 2))),
        };
    try {
      this.place(item, where);
    } catch {
      this.place(item, { parent: this.rootId!, region: "floor" });
    }
    const [x, y] = this.worldXY(item);
    if (known) item.art = { kind: entry.kind, dx: entry.x - x / 10, dy: entry.y - y / 10 };
    return item;
  }
}

export function rowItem(r: CabinRow, types: Map<string,Definition>): Item {
  const saved = JSON.parse(r.body);
  const initial = saved.initial ?? types.get(r.type);
  const item: Item = saved.props ? saved : instantiate(r.id,r.type,initial);
  if (r.source) {
    item.source = { kind:r.source as NonNullable<Item["source"]>["kind"], id:r.source_id!, scope:r.scope ?? "inaccessible", title:r.title ?? undefined };
    if (r.title && item.props.name === types.get(r.type)?.name) item.props.name = r.title;
  }
  return item;
}

export async function loadCabin(state: State) {
  const [rows, definitions, names, counters, roles] = await Promise.all([
    all<CabinRow>(linkedRows,state.sharing ?? "detail"),
    all<{id:string;definition:string}>("SELECT * FROM cabin_types"),
    all<{id:string;target:string|null}>("SELECT * FROM cabin_names"),
    all<{type:string;n:string}>("SELECT type,value::text n FROM cabin_counters"),
    all<{role:string;item:string}>("SELECT * FROM cabin_roles"),
  ]);
  const types = new Map(Object.entries(builtins));
  for (const row of definitions) types.set(row.id,JSON.parse(row.definition));
  return new Cabin(new Map(rows.map(r=>[r.id,rowItem(r,types)])),types,
    new Map(names.map(r=>[r.id,r.target])),new Map(counters.map(r=>[r.type,BigInt(r.n)])),
    Object.fromEntries(roles.map(r=>[r.role,r.item])),new Map(rows.map(r=>[r.id,r.version])),state.position?.supportId);
}

export type LegacyMove = {
  operation: "add" | "move" | "remove";
  kind?: ObjectKind;
  id?: string;
  x?: number;
  y?: number;
};
export async function arrangeFurniture(state: State, move: LegacyMove) {
  const cabin = await loadCabin(state);
  const kind = move.kind;
  const scene = cabin.scene();
  let item: Item;
  if (move.operation === "add") {
    if (!kind) throw Error(cabinStoreErrors.furnitureKind);
    if (scene.length >= roomCapacity) throw Error(cabinStoreErrors.roomFull);

    item = cabin.addFurniture({
      id: "",
      kind,
      x: clampX(kind, move.x ?? furniture[kind].x),
      y: move.y ?? furniture[kind].y,
    });
  } else {
    const entry =
      move.id !== undefined
        ? scene.find((i) => i.id === cabin.resolve(move.id!) && (!kind || i.kind === kind))
        : (scene.find((i) => i.id === kind) ?? scene.find((i) => i.kind === kind));
    if (!entry) throw Error(cabinStoreErrors.missingFurniture);
    item = cabin.get(entry.id);
    cabin.accessible(item);
    if (move.operation === "remove") cabin.stow(item);
    else {
      const x = move.x === undefined ? entry.x : clampX(entry.kind, move.x),
        y = move.y ?? entry.y;
      const [w, d] = item.props.size;
      const desk =
        entry.kind === "computer" &&
        scene.find((o) => o.kind === "desk" && Math.abs(o.x - x) < 12 && Math.abs(o.y - y) < 30);
      if (desk) cabin.place(item, { parent: desk.id, region: "top" });
      else
        cabin.place(item, {
          parent: cabin.rootId!,
          region: "floor",
          x: Math.max(0, Math.min(1000 - w, Math.round(x * 10 - w / 2))),
          y: Math.max(0, Math.min(1000 - d, Math.round(y * 10 - d / 2))),
        });
      const [wx, wy] = cabin.worldXY(item);
      item.art = { kind: entry.kind, dx: x - wx / 10, dy: y - wy / 10 };
    }
    cabin.touch(item);
  }
  syncFurniture(state, cabin);
  return {
    summary: { add: "添置了", remove: "收起了", move: "移动了" }[move.operation] + item.props.name,
    writes: cabin.writes(),
  };
}
function clampX(kind: ObjectKind, x: number) {
  const half = furniture[kind].width / 2;
  return Math.max(half, Math.min(100 - half, x));
}
export function syncFurniture(state: State, cabin: Cabin) {
  state.room = cabin.scene();
  state.cabinVersion = 1;
  if (state.alarms)
    for (const id of Object.keys(state.alarms))
      if (!state.room.some((o) => o.id === id && o.kind === "alarm")) delete state.alarms[id];
}

// Source triggers create the root immediately. Expand a custom source type's recipe on its
// creating connection, before commit, so a subsequent scene lookup stays read-only.
export async function expandLinkedContents() {
  const rows=await all<{id:string;body:string}>("SELECT id,body FROM cabin_items WHERE jsonb_array_length(coalesce(body#>'{initial,contents}','[]'))>0 AND NOT jsonb_exists(body,'props') ORDER BY ordinal");
  if(!rows.length)return;
  const cabin=await loadCabin({sharing:"detail"} as State);
  for(const row of rows)cabin.fill(cabin.get(row.id),JSON.parse(row.body).initial.contents);
  for(const write of cabin.writes())await write.run();
}
