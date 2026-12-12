import { roomCapacity } from "../../config/furniture.ts";
import { furniture, type ObjectKind, type State } from "../../content/initial";
import type { Item, Destination } from "../cabin-model";
import type { Cabin } from "../cabin-store";

export type Point = { x: number; y: number };
type Rect = Point & { w: number; d: number; id: string };
const distance = (a: Point, b: Point) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2;
const same = (a: Point, b: Point) => a.x === b.x && a.y === b.y;
const within = (p: Point, r: Rect) => p.x > r.x && p.y > r.y && p.x < r.x + r.w && p.y < r.y + r.d;
// Intersect the open interior. Walking along a furniture edge is allowed.
function crosses(a: Point, b: Point, r: Rect) {
  let lo = 0,
    hi = 1;
  for (const [p, q, min, max] of [
    [a.x, b.x, r.x, r.x + r.w],
    [a.y, b.y, r.y, r.y + r.d],
  ]) {
    if (p === q) {
      if (p <= min || p >= max) return false;
    } else {
      const t = (min - p) / (q - p),
        u = (max - p) / (q - p);
      lo = Math.max(lo, Math.min(t, u));
      hi = Math.min(hi, Math.max(t, u));
    }
  }
  return lo < hi;
}
export function worldPoint(cabin: Cabin, item: Item, x: number, y: number): Point {
  for (const member of cabin.path(item)) {
    if (!member.at) break;
    const [w, d] = member.props.size;
    switch (member.at.rotation) {
      case 90:
        [x, y] = [d - y, x];
        break;
      case 180:
        [x, y] = [w - x, d - y];
        break;
      case 270:
        [x, y] = [y, w - x];
        break;
    }
    x += member.at.x;
    y += member.at.y;
    const parent = cabin.get(member.at.parent),
      region = parent.regions[member.at.region];
    if (region?.relation === "hang") {
      const along = x,
        [width, depth] = parent.props.size;
      switch (region.wallEdge) {
        case "north":
          y = 0;
          break;
        case "south":
          y = depth;
          break;
        case "west":
          x = 0;
          y = along;
          break;
        case "east":
          x = width;
          y = along;
          break;
        default:
          return { x: NaN, y: NaN };
      }
    }
  }
  return { x, y };
}
const center = (c: Cabin, i: Item) => worldPoint(c, i, i.props.size[0] / 2, i.props.size[1] / 2);
export const hasCapability = (i: Item, cap: string) =>
  Object.values(i.actions).some((b) => "capability" in b && b.capability === cap);
export const appKind = (i: Item) =>
  Object.values(i.actions).flatMap((b) =>
    "capability" in b && ["bili", "heybox", "qq", "website", "browser"].includes(b.capability)
      ? [b.capability]
      : [],
  )[0];

export class Physical {
  readonly root: Item;
  readonly inventory: Item;
  readonly obstacles: Rect[];
  readonly obstructions: Rect[];
  readonly w: number;
  readonly d: number;
  private routes?: Map<number, number>;
  private columns: number;
  constructor(
    readonly cabin: Cabin,
    readonly state: State,
    readonly scope = state.life?.scope ?? "self",
  ) {
    this.root = cabin.get(cabin.roles.root);
    this.inventory = cabin.get(cabin.roles.inventory);
    [this.w, this.d] = this.root.props.size;
    this.columns = Math.floor(this.w / 10) + 1;
    this.obstacles = cabin.children(this.root.id, "floor").map((i) => {
      const [w, d] = i.props.size,
        at = i.at!,
        rotated = at.rotation % 180 !== 0;
      return { x: at.x, y: at.y, w: rotated ? d : w, d: rotated ? w : d, id: i.id };
    });
    this.obstructions = [...cabin.items.values()]
      .filter(
        (i) =>
          this.visible(i) &&
          i.at &&
          !["part", "inside"].includes(cabin.get(i.at.parent).regions[i.at.region].relation),
      )
      .flatMap((i) => {
        const [w, d] = i.props.size,
          first = worldPoint(cabin, i, 0, 0),
          last = worldPoint(cabin, i, w, d);
        if (!Number.isFinite(first.x) || !Number.isFinite(first.y)) return [];
        return [
          {
            id: i.id,
            x: Math.min(first.x, last.x),
            y: Math.min(first.y, last.y),
            w: Math.abs(last.x - first.x),
            d: Math.abs(last.y - first.y),
          },
        ];
      });
  }
  get foot(): Point {
    return this.state.position!;
  }
  get origin(): Point {
    const id = this.state.position?.supportId;
    if (!id) return this.foot;
    const i = this.cabin.get(id),
      r = i.regions[this.state.position?.posture === "lying" ? "top" : "seat"];
    if (r && "size" in r) return worldPoint(this.cabin, i, r.size[0] / 2, r.size[1] / 2);
    return center(this.cabin, i);
  }
  get held() {
    return this.cabin.children(this.inventory.id, "hand")[0];
  }
  get storedHere() {
    return (
      !!this.state.storagePoint &&
      same(this.foot, this.state.storagePoint) &&
      this.state.position?.posture === "standing"
    );
  }
  allowed(i: Item) {
    return this.cabin
      .path(i)
      .every((x) => !x.source || x.source.scope === "public" || x.source.scope === this.scope);
  }
  visible(i: Item) {
    return (
      !i.props.installMB &&
      i !== this.root &&
      this.allowed(i) &&
      this.cabin.path(i).at(-1) === this.root &&
      this.cabin.reachable(i)
    );
  }
  devices() {
    return [...this.cabin.items.values()].filter((i) =>
      i.type === "phone" ? i === this.held : i.type === "computer" && this.touch(i),
    );
  }
  apps(device: Item) {
    return this.cabin
      .children(device.id, "apps")
      .filter(
        (i) =>
          i.props.installMB &&
          this.allowed(i) &&
          (appKind(i) !== "website" || (device.type === "computer" && this.scope === "self")) &&
          (appKind(i) !== "qq" || device === this.held),
      );
  }
  stamp(...items: (Item | undefined)[]) {
    const body = this.state.position;
    return JSON.stringify([
      body && [body.x, body.y, body.posture, body.supportId],
      ...items.flatMap((i) =>
        i ? this.cabin.path(i).map((p) => [p.id, this.cabin.versions.get(p.id), p.at]) : [],
      ),
    ]);
  }
  free(p: Point) {
    return (
      p.x >= 0 && p.y >= 0 && p.x <= this.w && p.y <= this.d && !this.obstacles.some((r) => within(p, r))
    );
  }
  private clear(a: Point, b: Point, except?: Set<string>) {
    return !(except ? this.obstructions : this.obstacles).some((r) => !except?.has(r.id) && crosses(a, b, r));
  }
  private contacts(i: Item, origin: Point): Point[] {
    const [w, d] = i.props.size;
    if (
      !["desk", "drawer", "computer", "chair", "bed"].includes(i.type) &&
      !hasCapability(i, "open") &&
      !i.regions.seat
    )
      return [center(this.cabin, i)];
    const a = worldPoint(this.cabin, i, 0, d),
      b = worldPoint(this.cabin, i, w, d);
    const dx = b.x - a.x,
      dy = b.y - a.y;
    if (dx * (origin.y - a.y) - dy * (origin.x - a.x) < 0) return [];
    const t = Math.min(1, Math.max(0, ((origin.x - a.x) * dx + (origin.y - a.y) * dy) / (dx * dx + dy * dy)));
    const points = [{ x: a.x + t * dx, y: a.y + t * dy }, a, b];
    // The closest unobstructed part of an edge can begin behind the corner of another object.
    for (const r of this.obstructions)
      for (const x of [r.x, r.x + r.w])
        for (const y of [r.y, r.y + r.d]) {
          const vx = x - origin.x,
            vy = y - origin.y,
            denom = vx * dy - vy * dx;
          if (!denom) continue;
          const edge = ((a.x - origin.x) * vy - (a.y - origin.y) * vx) / denom;
          if (edge > 0 && edge < 1) points.push({ x: a.x + edge * dx, y: a.y + edge * dy });
        }
    return points;
  }
  touch(i: Item, origin = this.origin, contact?: Point) {
    if (!this.visible(i)) return false;
    const excepts = new Set(this.cabin.path(i).map((i) => i.id));
    if (this.state.position?.supportId) excepts.add(this.state.position.supportId);
    return (contact ? [contact] : this.contacts(i, origin)).some(
      (p) => distance(origin, p) <= 3600 && this.clear(origin, p, excepts),
    );
  }
  private corners(p: Point) {
    const x = Math.floor(p.x / 10) * 10,
      y = Math.floor(p.y / 10) * 10;
    return [
      { x, y },
      { x: x + 10, y },
      { x, y: y + 10 },
      { x: x + 10, y: y + 10 },
    ].filter((n) => this.free(n) && this.clear(p, n));
  }
  private index(p: Point) {
    return (p.y / 10) * this.columns + p.x / 10;
  }
  private grid() {
    if (this.routes) return this.routes;
    const routes = new Map<number, number>();
    // Each corner's initial diagonal has a different cost. BFS has uniform cost after that.
    for (const corner of this.corners(this.foot)) {
      const queue = [corner],
        visited = new Set([this.index(corner)]);
      const costs = [Math.sqrt(distance(corner, this.foot))];
      for (let n = 0; n < queue.length; n++) {
        const p = queue[n],
          id = this.index(p),
          cost = costs[n];
        if ((routes.get(id) ?? Infinity) <= cost) continue;
        routes.set(id, cost);
        for (const [dx, dy] of [
          [-10, 0],
          [0, -10],
          [0, 10],
          [10, 0],
        ]) {
          const q = { x: p.x + dx, y: p.y + dy },
            key = this.index(q);
          if (visited.has(key) || !this.free(q) || !this.clear(p, q)) continue;
          visited.add(key);
          queue.push(q);
          costs.push(cost + 10);
        }
      }
    }
    return (this.routes = routes);
  }
  pathLength(p: Point) {
    if (!this.free(p)) return Infinity;
    if (same(this.foot, p)) return 0;
    return Math.min(
      ...this.corners(p).map((c) => (this.grid().get(this.index(c)) ?? Infinity) + Math.sqrt(distance(c, p))),
    );
  }
  approach(i: Item, suitable?: (at: Point) => boolean): Point | undefined {
    if (!this.visible(i)) return;
    if (this.touch(i, this.foot) && this.free(this.foot) && (!suitable || suitable(this.foot)))
      return { x: this.foot.x, y: this.foot.y };
    const [w, d] = i.props.size,
      corner = worldPoint(this.cabin, i, 0, 0),
      opposite = worldPoint(this.cabin, i, w, d);
    const x = Math.min(corner.x, opposite.x),
      y = Math.min(corner.y, opposite.y),
      size = Math.max(w, d);
    let best: Point | undefined,
      length = Infinity;
    for (let px = Math.max(0, Math.ceil((x - 60) / 10) * 10); px <= Math.min(this.w, x + size + 60); px += 10)
      for (
        let py = Math.max(0, Math.ceil((y - 60) / 10) * 10);
        py <= Math.min(this.d, y + size + 60);
        py += 10
      ) {
        const p = { x: px, y: py };
        if (!this.free(p) || !this.touch(i, p) || (suitable && !suitable(p))) continue;
        const len = this.grid().get(this.index(p)) ?? Infinity;
        if (len < length) {
          best = p;
          length = len;
        }
      }
    return best;
  }
  unseat() {
    const supported = this.state.position?.supportId;
    if (!supported) return this.free(this.foot) ? this.foot : undefined;
    const i = this.cabin.items.get(supported);
    if (!i) return;
    return this.free(this.foot) && this.touch(i, this.foot) ? this.foot : this.approach(i);
  }
  move(dest: Point, support?: Item, posture: "lying" | "seated" = "lying") {
    if (!this.unseat() || !Number.isFinite(this.pathLength(dest))) throw Error("通往目标的地面被挡住了");
    if (
      support &&
      (!this.touch(support, dest) ||
        this.cabin.children(support.id, posture === "lying" ? "top" : "seat").length)
    )
      throw Error("承托位置已被占用");
    this.state.position = {
      x: dest.x,
      y: dest.y,
      posture: support ? posture : "standing",
      ...(support ? { supportId: support.id } : {}),
    };
    this.routes = undefined;
    this.project();
  }
  project() {
    const pos = this.state.position!,
      support = pos.supportId && this.cabin.items.get(pos.supportId);
    this.state.inBed = !!(
      support &&
      pos.posture === "lying" &&
      support.type === "bed" &&
      this.visible(support)
    );
    this.state.place = this.state.inBed
      ? "bed"
      : this.near("desk").length
        ? "desk"
        : this.near("bed").length
          ? "bed"
          : "room";
    const life = this.state.life;
    if (life?.device && !this.devices().some((i) => i.id === life.device)) delete life.device;
  }
  near(type: string) {
    return [...this.cabin.items.values()].filter((i) => i.type === type && this.touch(i));
  }
  bed() {
    if (this.state.inBed) return;
    const beds = [...this.cabin.items.values()]
      .filter((i) => i.type === "bed" && this.visible(i) && !this.cabin.children(i.id, "top").length)
      .map((i) => ({ i, p: this.boarding(i) }))
      .filter((e) => e.p)
      .sort((a, b) => this.pathLength(a.p!) - this.pathLength(b.p!));
    if (beds[0]) this.move(beds[0].p!, beds[0].i);
  }
  previewDrop(i: Item, parent: Item, region: string, dest: Destination, origin = this.origin) {
    if (parent.id === this.state.position?.supportId && ["seat", "top"].includes(region)) return;
    const at = this.cabin.place(i, dest, true);
    if (parent === this.inventory) return at;
    const [w, d] = i.props.size,
      turn = at.rotation % 180 !== 0;
    const point = worldPoint(this.cabin, parent, at.x + (turn ? d : w) / 2, at.y + (turn ? w : d) / 2);
    const except = new Set(this.cabin.path(parent).map((x) => x.id));
    if (this.state.position?.supportId) except.add(this.state.position.supportId);
    if (distance(point, origin) <= 3600 && this.clear(origin, point, except)) return at;
  }
  drop(i: Item, d: Destination, origin = this.origin) {
    const parent = this.cabin.get(d.parent);
    const region = parent.regions[d.region];
    if (!region || region.relation === "installed") return;
    const trial = (dest: Destination) => {
      try {
        return this.previewDrop(i, parent, d.region, dest, origin);
      } catch {
        return undefined;
      }
    };
    if (parent === this.inventory || d.x !== undefined) return trial(d);
    // Project the hand into the receiving surface's local plane; constrain the same point
    // for placement, range and occlusion. Include corners of the currently occupied rectangles.
    const z = worldPoint(this.cabin, parent, 0, 0),
      ex = worldPoint(this.cabin, parent, 1, 0),
      ey = worldPoint(this.cabin, parent, 0, 1);
    const dx = origin.x - z.x,
      dy = origin.y - z.y;
    const ox = dx * (ex.x - z.x) + dy * (ex.y - z.y),
      oy = dx * (ey.x - z.x) + dy * (ey.y - z.y);
    for (const rotation of i.props.rotations) {
      const [w, h] = rotation % 180 === 0 ? i.props.size : [i.props.size[1], i.props.size[0]];
      const xs = [0, Math.floor(region.size[0] - w), Math.round(ox - w / 2)],
        ys = [0, Math.floor(region.size[1] - h), Math.round(oy - h / 2)];
      for (const sibling of this.cabin.children(parent.id, d.region)) {
        const at = sibling.at!,
          [sw, sh] = sibling.props.size;
        xs.push(Math.floor(at.x - w), Math.ceil(at.x + (at.rotation % 180 ? sh : sw)));
        ys.push(Math.floor(at.y - h), Math.ceil(at.y + (at.rotation % 180 ? sw : sh)));
      }
      const spots = [...new Set(xs)]
        .flatMap((x) => [...new Set(ys)].map((y) => ({ x, y })))
        .sort(
          (a, b) =>
            distance(a, { x: ox - w / 2, y: oy - h / 2 }) - distance(b, { x: ox - w / 2, y: oy - h / 2 }),
        );
      for (const spot of spots) {
        const at = trial({ ...d, ...spot, rotation });
        if (at) return at;
      }
    }
  }
  boarding(item: Item) {
    if (!this.visible(item)) return;
    const [w, d] = item.props.size;
    const points = Array.from({ length: Math.ceil(w) + 1 }, (_, i) =>
      worldPoint(this.cabin, item, Math.min(i, w), d),
    );
    return points
      .filter((q) => this.free(q))
      .map((q) => ({ q, len: this.pathLength(q) }))
      .filter((x) => Number.isFinite(x.len))
      .sort((a, b) => a.len - b.len || a.q.x - b.q.x || a.q.y - b.q.y)[0]?.q;
  }
  newFurnitureSpot(kind: ObjectKind): Destination | undefined {
    const trial = this.cabin.placementTrial();
    try {
      const item = trial.spawn(kind),
        base = { parent: this.root.id, region: "floor" };
      const count = [...trial.items.values()].filter((i) => i.art && trial.path(i).includes(item)).length;
      if (trial.scene().length + count > roomCapacity) return;
      const reserved = [this.foot, this.state.storagePoint!],
        f = furniture[kind];
      const [w, d] = item.props.size;
      const xs = new Set([
        Math.round(Math.max(0, Math.min(this.w - w, f.x * 10 - w / 2))),
        0,
        ...this.obstacles.map((r) => r.x + r.w),
        ...reserved.map((p) => p.x),
      ]);
      const ys = new Set([
        Math.round(Math.max(0, Math.min(this.d - d, f.y * 10 - d / 2))),
        0,
        ...this.obstacles.map((r) => r.y + r.d),
        ...reserved.map((p) => p.y),
      ]);
      for (const x of xs)
        for (const y of ys) {
          try {
            const at = trial.place(item, { ...base, x, y }, true);
            const turn = at.rotation % 180 !== 0,
              rect = { x, y, w: turn ? d : w, d: turn ? w : d, id: item.id };
            if (reserved.every((p) => !within(p, rect))) return at;
          } catch {
            /* Another corner may have the required area. */
          }
        }
    } catch {
      /* No instance of this recipe fits the room. */
    }
  }
  canCarry(item: Item, dest: Destination) {
    const at = this.cabin.place(item, dest, true),
      parent = this.cabin.get(at.parent);
    const rot = at.rotation % 180 !== 0,
      [w, d] = item.props.size;
    const width = rot ? d : w,
      depth = rot ? w : d;
    const start = item.at
      ? { x: this.cabin.worldXY(item)[0], y: this.cabin.worldXY(item)[1] }
      : this.state.storagePoint!;
    const goal = worldPoint(this.cabin, parent, at.x, at.y);
    const ignored = new Set([...this.cabin.path(item), ...this.cabin.path(parent)].map((i) => i.id));
    const blocked = this.obstacles
      .filter((r) => !ignored.has(r.id))
      .map((r) => ({ ...r, x: r.x - width, y: r.y - depth, w: r.w + width, d: r.d + depth }));
    const free = (q: Point) =>
      q.x >= 0 &&
      q.y >= 0 &&
      q.x + width <= this.w &&
      q.y + depth <= this.d &&
      !blocked.some((r) => within(q, r));
    const clear = (a: Point, b: Point) => !blocked.some((r) => crosses(a, b, r));
    if (!free(goal) || !free(start)) return false;
    const corners = (p: Point) => {
      const x = Math.floor(p.x / 10) * 10,
        y = Math.floor(p.y / 10) * 10;
      return [
        { x, y },
        { x: x + 10, y },
        { x, y: y + 10 },
        { x: x + 10, y: y + 10 },
      ].filter((q) => free(q) && clear(p, q));
    };
    const ends = new Set(corners(goal).map((q) => this.index(q))),
      queue = corners(start);
    const seen = new Set(queue.map((q) => this.index(q)));
    for (let n = 0; n < queue.length; n++) {
      const q = queue[n];
      if (ends.has(this.index(q))) return true;
      for (const [dx, dy] of [
        [10, 0],
        [-10, 0],
        [0, 10],
        [0, -10],
      ]) {
        const next = { x: q.x + dx, y: q.y + dy },
          key = this.index(next);
        if (!seen.has(key) && free(next) && clear(q, next)) {
          seen.add(key);
          queue.push(next);
        }
      }
    }
    return false;
  }
  storagePoint() {
    const points: Point[] = [];
    for (let x = 0; x <= this.w; x += 10)
      for (let y = 0; y <= this.d; y += 10) if (this.free({ x, y })) points.push({ x, y });
    const nearest = points.sort(
      (a, b) => distance(a, { x: 0, y: 0 }) - distance(b, { x: 0, y: 0 }) || a.x - b.x || a.y - b.y,
    )[0];
    if (!nearest) throw Error("小屋没有可站立的地面");
    return nearest;
  }
}

export function initializePosition(cabin: Cabin, state: State) {
  const p = new Physical(cabin, state);
  state.storagePoint ??= p.storagePoint();
  const old = state.position;
  const support = old?.supportId && cabin.items.get(old.supportId);
  const invalid =
    old &&
    (!p.free(old) ||
      (old.posture !== "standing" &&
        (!support ||
          !p.visible(support) ||
          !support.regions[old.posture === "lying" ? "top" : "seat"] ||
          !p.touch(support, old))));
  if (invalid) {
    const point = p.free(old) ? old : p.storagePoint();
    state.position = { x: point.x, y: point.y, posture: "standing" };
  } else if (!old) {
    const lying = state.inBed ?? state.place !== "desk";
    state.position = { ...state.storagePoint, posture: "standing" };
    const type = state.place === "desk" ? "desk" : "bed";
    const item = [...cabin.items.values()].find((i) => i.type === type && p.visible(i));
    const dest = item && (lying ? p.boarding(item) : p.approach(item));
    if (dest) p.move(dest, lying && !cabin.children(item!.id, "top").length ? item : undefined);
  }
  p.project();
}
