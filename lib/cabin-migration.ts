import { roomCapacity } from "../config/furniture.ts";
import { createHash } from "node:crypto";
import { all, batch, one, query, transaction } from "../db/connection";
import { furniture, type ObjectKind, type RoomItem, type State } from "../content/initial";
import { loadCabin, syncFurniture } from "./cabin-store";
import { key, type Definition, type Item } from "./cabin-model";
import { playGame } from "./games";
import { sharedLink } from "./media/shared-link";
import { initializePosition } from "./life/physical";

const hashedChild = (parent: string, slot: number) =>
  "item-" +
  createHash("sha256")
    .update(JSON.stringify([parent, slot]))
    .digest("hex")
    .slice(0, 32);
const canonical = (type: string, id: string) =>
  id.startsWith(type + "-") && /^[1-9][0-9]*$/.test(id.slice(type.length + 1));

export async function migrateCabinData() {
  return transaction(async () => {
    const resident = await one<{ state: string }>("SELECT state FROM resident WHERE id='whale' FOR UPDATE");
    if (!resident) return;
    const state: State = JSON.parse(resident.state);
    if (state.cabinIdVersion === 2) return;
    const cabin = await loadCabin({ ...state, position: undefined });
    const rows = await all<{ id: string; type: string; body: string }>(
      'SELECT id,type,body FROM cabin_items ORDER BY ordinal,id COLLATE "C"',
    );
    const existing = new Set(rows.map((r) => r.id));
    const occupied = new Set<string>([...existing, ...cabin.names.keys()]);
    const deleted = new Set<string>();
    for (const row of await all<{ outcome: string }>("SELECT outcome FROM cabin_requests")) {
      const r = JSON.parse(row.outcome).result;
      for (const id of [r?.removed, ...(Array.isArray(r?.consumed) ? r.consumed : [])]) {
        if (typeof id === "string") {
          occupied.add(id);
          deleted.add(id);
        }
      }
    }
    const slots: { parent: string; slot: number; type: string; child: string | null }[] = [];
    const games: { id: string; kind: "gomoku" | "sokoban" }[] = [];
    const expanded = new Set<string>();
    function expand(item: Item, recipe: Definition["contents"], pending: boolean, ancestors: string[] = []) {
      if (expanded.has(item.id)) return;
      if (ancestors.includes(item.type) || ancestors.length > 32) throw Error("预装配方循环 " + item.id);
      expanded.add(item.id);
      const original = { ...item.state };
      for (const r of Object.values(item.regions)) if ("gate" in r && r.gate) item.state[r.gate] = true;
      let slot = 0;
      for (const row of recipe)
        for (let i = 0; i < row.count; i++) {
          const raw = hashedChild(item.id, slot),
            def = cabin.types.get(row.type)!;
          const game = Object.values(def.actions).find((b) => "capability" in b && b.capability === "game");
          const old = game ? "game/" + raw : raw;
          occupied.add(old);
          let child = cabin.items.get(old);
          if (!child && pending && !deleted.has(old)) {
            child = cabin.add(old, row.type);
            if (game && "capability" in game) {
              child.source = { kind: "game", id: raw, scope: "public" };
              child.createdGame = true;
              games.push({ id: raw, kind: game.game ?? "gomoku" });
            }
            cabin.place(child, { parent: item.id, region: row.region });
            expand(child, oldRecipe(row.type), true, [...ancestors, item.type]);
          }
          slots.push({ parent: item.id, slot: slot++, type: row.type, child: child?.id ?? null });
        }
      item.state = original;
    }
    function oldRecipe(type: string) {
      const recipe = cabin.types.get(type)!.contents;
      return type === "phone" ? recipe.filter((r) => r.type !== "qq") : recipe;
    }
    let root = [...cabin.items.values()].find((i) => i.type === "cabin");
    if (!root) {
      root = cabin.add("cabin", "cabin");
      const sill = cabin.add("sill", "sill");
      cabin.place(sill, { parent: root.id, region: "floor", x: 370, y: 280 });
      if (state.sleepVersion !== 1 && !state.room.some((i) => i.kind === "alarm") && state.room.length < roomCapacity)
        state.room.push({ id: "alarm", kind: "alarm", x: furniture.alarm.x, y: furniture.alarm.y });
      for (const entry of [
        ...state.room.filter((i) => i.kind !== "computer"),
        ...state.room.filter((i) => i.kind === "computer"),
      ]) {
        if (cabin.items.has(entry.id)) continue;
        const known = Object.hasOwn(furniture, entry.kind);
        const item = cabin.add(entry.id, known ? entry.kind : "keepsake");
        if (!known) {
          item.importedFurniture = { ...entry };
          item.props.name = (entry as RoomItem & { name?: string }).name ?? entry.kind;
        }
        const [w, d] = item.props.size;
        const desk =
          entry.kind === "computer" &&
          [...cabin.items.values()].find(
            (i) =>
              i.type === "desk" &&
              i.at &&
              Math.abs(cabin.worldXY(i)[0] / 10 + (i.art?.dx ?? 0) - entry.x) < 12,
          );
        try {
          cabin.place(
            item,
            desk
              ? { parent: desk.id, region: "top" }
              : {
                  parent: root.id,
                  region: "floor",
                  x: Math.round(Math.max(0, Math.min(1000 - w, entry.x * 10 - w / 2))),
                  y: Math.round(Math.max(0, Math.min(1000 - d, entry.y * 10 - d / 2))),
                },
          );
        } catch {
          cabin.place(item, { parent: root.id, region: "floor" });
        }
        const [x, y] = cabin.worldXY(item);
        if (known) item.art = { kind: entry.kind as ObjectKind, dx: entry.x - x / 10, dy: entry.y - y / 10 };
      }
      const computer = [...cabin.items.values()].find((i) => i.type === "computer");
      if (computer && !cabin.items.has("website"))
        cabin.place(cabin.add("website", "website"), { parent: computer.id, region: "apps" });
    }
    for (const row of rows) {
      const saved = JSON.parse(row.body);
      expand(cabin.get(row.id), saved.initial?.contents ?? oldRecipe(row.type), !saved.props);
    }
    for (const item of [...cabin.items.values()])
      if (!existing.has(item.id)) expand(item, oldRecipe(item.type), true);

    // A format-1 package can contain domain rows from before physical source projection.
    // Match by business identity first, including custom game-capable objects.
    const projectedSources = new Set(
      [...cabin.items.values()]
        .filter((i) => i.source)
        .map((i) => JSON.stringify([i.source!.kind, i.source!.id])),
    );
    const sources = await all<{ kind: "work" | "picture" | "game"; id: string; type: string }>(`
      SELECT kind,id,type FROM (
        SELECT 'work' AS kind,id,'work' AS type,ordinal FROM works
        UNION ALL SELECT 'picture',id,'picture',ordinal FROM drawings
        UNION ALL SELECT 'game',id,CASE WHEN kind='gomoku' THEN 'board' ELSE 'puzzle' END,ordinal FROM play_saves
      ) s ORDER BY kind COLLATE "C",ordinal,id COLLATE "C"`);
    for (const source of sources) {
      if (projectedSources.has(JSON.stringify([source.kind, source.id]))) continue;
      const old = source.kind + "/" + source.id;
      if (cabin.items.has(old) || deleted.has(old)) throw Error("业务实物旧编号冲突 " + old);
      const item = cabin.add(old, source.type);
      item.source = { kind: source.kind, id: source.id, scope: "self" };
      expand(item, oldRecipe(item.type), true);
    }
    const mapping = new Map<string, string>();
    for (const id of [...occupied, ...cabin.items.keys()]) {
      const dash = id.lastIndexOf("-"),
        type = id.slice(0, dash);
      await query("INSERT INTO cabin_names VALUES(?,NULL) ON CONFLICT DO NOTHING", [id]);
      if (dash > 0 && key.safeParse(type).success && canonical(type, id))
        await query(
          "INSERT INTO cabin_counters VALUES(?,?::numeric) ON CONFLICT(type) DO UPDATE SET value=greatest(cabin_counters.value,excluded.value)",
          [type, id.slice(dash + 1)],
        );
    }
    const rank = new Map(slots.flatMap((s) => (s.child ? [[s.child, s] as const] : [])));
    const pending = [...cabin.items.values()]
      .filter((i) => !existing.has(i.id) && rank.has(i.id))
      .sort((a, b) => {
        const l = rank.get(a.id)!,
          r = rank.get(b.id)!;
        return Buffer.from(l.parent).compare(Buffer.from(r.parent)) || l.slot - r.slot;
      });
    const ordered = [...cabin.items.values()]
      .filter((i) => existing.has(i.id) || !rank.has(i.id))
      .concat(pending);
    for (const item of ordered) {
      key.parse(item.type);
      const id = canonical(item.type, item.id)
        ? item.id
        : (await one<{ id: string }>("SELECT cabin_allocate(?) AS id", item.type))!.id;
      const previous = cabin.names.get(item.id);
      if (previous && previous !== id) throw Error("物件别名冲突 " + item.id + " / " + previous + " / " + id);
      mapping.set(item.id, id);
      await query("UPDATE cabin_names SET target=? WHERE id=?", [id, item.id]);
    }
    const resolve = (id: string) => mapping.get(id) ?? cabin.names.get(id) ?? id;
    for (const [old, item] of cabin.items) {
      const { source, ...body } = structuredClone(item);
      body.id = resolve(old);
      if (body.at) body.at.parent = resolve(body.at.parent);
      body.refs = body.refs.map(resolve);
      if (body.importedFurniture) body.importedFurniture.id = body.id;
      const legacy = body.state.legacy;
      if (
        item.type === "keepsake" &&
        legacy &&
        typeof legacy === "object" &&
        !Array.isArray(legacy) &&
        legacy.id === old &&
        typeof legacy.kind === "string" &&
        typeof legacy.x === "number" &&
        typeof legacy.y === "number"
      )
        legacy.id = body.id;
      if (item.type === "phone") body.props.handheld = true;
      if (existing.has(old)) {
        // Separate delete/insert images also preserve the old key in the recovery journal.
        if (body.id !== old)
          await query(
            `WITH removed AS (DELETE FROM cabin_items WHERE id=? RETURNING *)
          INSERT INTO cabin_items(id,type,body,source,source_id,ordinal,version)
          SELECT ?,type,?::jsonb,source,source_id,ordinal,version FROM removed`,
            [old, body.id, JSON.stringify(body)],
          );
        else await query("UPDATE cabin_items SET body=? WHERE id=?", [JSON.stringify(body), old]);
      } else
        await query("INSERT INTO cabin_items(id,type,body,source,source_id) VALUES(?,?,?,?,?)", [
          body.id,
          item.type,
          JSON.stringify(body),
          source?.kind ?? null,
          source?.id ?? null,
        ]);
    }
    for (const g of games)
      await query("INSERT INTO play_saves(id,kind,updated,position) VALUES(?,?,0,?) ON CONFLICT DO NOTHING", [
        g.id,
        g.kind,
        JSON.stringify(playGame(undefined, { op: "start", game: g.kind })),
      ]);
    for (const s of slots)
      await query("INSERT INTO cabin_slots VALUES(?,?,?) ON CONFLICT DO NOTHING", [
        resolve(s.parent),
        s.slot,
        s.child && resolve(s.child),
      ]);
    for (const old of deleted)
      if (existing.has(old)) {
        // These preview records predate generation tracking. A reused spelling cannot activate an old preview.
        await query("UPDATE cabin_previews SET item=? WHERE item=?", ["retired:" + old, old]);
      }
    await query(
      "UPDATE cabin_previews p SET item=n.target FROM cabin_names n WHERE n.id=p.item AND n.target IS NOT NULL",
    );
    for (const v of await all<{ id: string; name: string }>(
      "SELECT id,name FROM agent_versions WHERE name LIKE 'cabin/%/%'",
    )) {
      const [, segment, action] = v.name.split("/");
      const id = resolve(decodeURIComponent(segment));
      await query("UPDATE agent_versions SET name=? WHERE id=?", [
        "cabin/" + encodeURIComponent(id) + "/" + action,
        v.id,
      ]);
    }
    if (state.alarms)
      state.alarms = Object.fromEntries(Object.entries(state.alarms).map(([id, at]) => [resolve(id), at]));
    if (state.lastBell) state.lastBell.id = resolve(state.lastBell.id);
    if (state.position?.supportId) state.position.supportId = resolve(state.position.supportId);
    const target = state.life?.pause?.target;
    if (target?.kind === "alarm") target.ref = resolve(target.ref);
    // Preserve the event ID and its evidence. Active references use the canonical clock.
    await query(
      "UPDATE life_events e SET ref=n.target FROM cabin_names n WHERE e.kind='alarm' AND n.id=e.ref AND n.target IS NOT NULL",
    );
    await query(
      "UPDATE cabin_roles r SET item=n.target FROM cabin_names n WHERE n.id=r.item AND n.target IS NOT NULL AND n.target<>r.item",
    );
    const current = await loadCabin(state);
    const bind = async (role: string, item: Item) => {
      await query("INSERT INTO cabin_roles VALUES(?,?) ON CONFLICT(role) DO UPDATE SET item=excluded.item", [
        role,
        item.id,
      ]);
      current.roles[role] = item.id;
    };
    await bind("root", current.get(resolve(root.id)));
    const inventory = current.roles.inventory
      ? current.get(current.roles.inventory)
      : current.spawn("inventory");
    await bind("inventory", inventory);
    const phones = [...current.items.values()].filter((i) => i.type === "phone" && current.usable(i));
    const phone = current.roles.phone
      ? current.get(current.roles.phone)
      : phones.length === 1
        ? phones[0]
        : current.spawn("phone", { parent: inventory.id, region: "pocket" });
    await bind("phone", phone);
    const computer = [...current.items.values()]
      .filter((i) => i.type === "computer")
      .sort(
        (a, b) =>
          Number(current.children(b.id, "apps").some((i) => i.type === "website")) -
          Number(current.children(a.id, "apps").some((i) => i.type === "website")),
      )[0];
    async function install(host: Item, type: string, firstSlot: number) {
      // An old paid slot still belongs to its original recipe after a move or uninstall.
      if (slots.some((slot) => resolve(slot.parent) === host.id && slot.type === type)) return;
      const installed = current.children(host.id, "apps").find((i) => i.type === type);
      const paid = await all<{ slot: number; child: string | null }>(
        "SELECT slot,child FROM cabin_slots WHERE parent=? ORDER BY slot",
        host.id,
      );
      if (installed && paid.some((slot) => slot.child === installed.id)) return;
      const appended = current.filled.filter(([parent]) => parent === host.id);
      if (installed && appended.some(([, , child]) => child === installed.id)) return;
      const slot = Math.max(firstSlot, ...paid.map((s) => s.slot + 1), ...appended.map(([, n]) => n + 1));
      const app = installed ?? current.spawn(type, { parent: host.id, region: "apps" });
      await query("INSERT INTO cabin_slots VALUES(?,?,?)", [host.id, slot, app.id]);
    }
    await install(phone, "qq", 3);
    if (computer) {
      await bind("computer", computer);
      await install(computer, "bili", 1);
      await install(computer, "heybox", 2);
    }
    await batch(current.writes());
    for (const item of current.items.values()) {
      current.path(item);
      if (item.at && !current.get(item.at.parent).regions[item.at.region])
        throw Error("无效的父区域 " + item.id);
      if (
        item.props.installMB &&
        item.at &&
        current.get(item.at.parent).regions[item.at.region].relation !== "installed"
      )
        throw Error("无效的软件宿主 " + item.id);
    }
    await query(`UPDATE life_events SET device=?,installation=? WHERE kind='mail' AND device IS NULL`, [
      phone.id,
      current.children(phone.id, "apps").find((i) => i.type === "qq")?.id ?? null,
    ]);
    for (const book of await all<{ id: string; source: string; level: string; continuation: string | null }>(
      "SELECT id,source,level,continuation FROM life_bookmarks WHERE site IS NULL",
    )) {
      const link = sharedLink(book.source),
        next = book.continuation && JSON.parse(book.continuation);
      const sites = new Set(
        [
          link?.source,
          next?.source,
          ({ article: "heybox", subtitles: "bili" } as Record<string, string>)[book.level],
        ].filter(Boolean),
      );
      if (sites.size === 1)
        await query("UPDATE life_bookmarks SET site=?,material_id=?,video_part=? WHERE id=?", [
          [...sites][0],
          link?.id ?? next?.id ?? null,
          next?.page ?? link?.page ?? 1,
          book.id,
        ]);
    }
    initializePosition(current, state);
    syncFurniture(state, current);
    state.cabinIdVersion = 2;
    await query("UPDATE resident SET state=?,revision=revision+1 WHERE id='whale'", [JSON.stringify(state)]);
  });
}
