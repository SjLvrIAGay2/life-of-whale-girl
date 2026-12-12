import { roomCapacity } from "../../config/furniture.ts";
import { env } from "cloudflare:workers";
import { numbers } from "../../config/numbers";
import { dayOf, furniture, type ObjectKind } from "../../content/initial";
import { all, one } from "../../db/connection";
import type { Item, Destination } from "../cabin-model";
import { activityPage } from "../activities";
import { legalMoves, type Game } from "../games";
import { Physical, appKind, hasCapability } from "./physical";
import { areas, bodyActions, entries, type EntryName } from "./mounted-tools";
import { pageVersion, stack, type Page } from "./app-pages";
import { available, type ToolName } from "./react-tools";
import { canSee, peerOf, type Acting, type Candidate, type LogRow, type Note } from "./awake";
import { combineRefs, type SourceRefs } from "./context";
import { pendingPromises } from "./memory-recall";
import { mediaOptions } from "./media-tools";
import { siteOptions } from "./site-tools";
import {
  definitions,
  navigationOption,
  opaque,
  type Add,
  type Args,
  type Mount,
  type Option,
  type Picks,
} from "./tool-options";

export function visibleCandidates(rows: LogRow[], events: { scope: string; note: Note }[], scope: string) {
  const candidates = new Map<string, Candidate>();
  function accept(note: Note, resultScope: string) {
    if (!canSee(scope, resultScope) && !(scope === "self" && note.atHome)) return;
    const hinted: Candidate[] = note.hintTarget
      ? [{ kind: "memory", id: note.hintTarget, label: "刚想起的记忆", refs: note.refs }]
      : [];
    for (const c of [...(note.candidates ?? []), ...hinted]) {
      const key = [c.kind, c.id, c.page ?? 0].join("/");
      candidates.delete(key);
      candidates.set(key, { ...c, refs: c.refs ?? note.refs });
    }
  }
  for (const row of rows) {
    const data = JSON.parse(row.data);
    accept(data, data.resultScope ?? row.scope);
  }
  for (const e of events) accept(e.note, e.scope);
  return [...candidates.values()].reverse();
}
export const oldName: Partial<Record<EntryName, ToolName>> = {
  wait_for_event: "wait",
  rest_for_event: "rest",
  message_friend: "send_qq",
  reply_to_letter: "send_qq",
  check_delivery: "check_receipt",
  check_art_job: "check_receipt",
  note_personal_promise: "remember_promise",
  record_chat_promise: "remember_promise",
  start_writing: "edit_work",
  continue_writing: "edit_work",
  finish_writing: "edit_work",
  shelve_work: "edit_work",
  resume_work: "edit_work",
  start_drawing: "draw",
  continue_drawing: "draw",
  start_game: "game",
  look_game: "game",
  play_gomoku: "game",
  move_sokoban: "game",
  pause_game: "game",
  resume_game: "game",
  add_furniture: "arrange",
  move_furniture: "arrange",
  stow_furniture: "arrange",
  bili_browse_feed: "find_reading",
  bili_search_videos: "find_reading",
  heybox_browse_feed: "find_reading",
  heybox_search_feed: "find_reading",
  bili_list_bookmarks: "bookmarks",
  heybox_list_bookmarks: "bookmarks",
  bili_save_subtitles: "save_reading",
  heybox_save_article: "save_reading",
  bili_read_subtitles: "read_next",
  heybox_read_article: "read_next",
};
export const operations: Partial<Record<EntryName, string>> = {
  start_writing: "start",
  continue_writing: "advance",
  finish_writing: "finish",
  shelve_work: "shelve",
  resume_work: "resume",
  start_game: "start",
  look_game: "look",
  play_gomoku: "move",
  move_sokoban: "move",
  pause_game: "pause",
  resume_game: "resume",
  add_furniture: "add",
  move_furniture: "move",
  stow_furniture: "remove",
};
function legacyOption(o: Option): Option[] {
  const name = oldName[o.entry] ?? o.entry;
  let model = name as string,
    fixed = { ...o.fixed };
  if (
    (name === "read_next" && !o.data.book) ||
    (o.entry === "look" && (o.fixed.area === "site" || o.data.editor === true))
  )
    return [];
  if ((bodyActions as readonly string[]).includes(name)) {
    model = "look";
    fixed.bodyAction = name;
  } else if (o.entry === "bili_open_video" || o.entry === "heybox_open_post") {
    model = "save_reading";
    fixed.source = o.entry === "bili_open_video" ? "bili" : "heybox";
    fixed.material = fixed.source === "bili" ? "subtitles" : "open";
  } else if (name === "find_reading" || name === "save_reading") {
    fixed.source = o.entry.startsWith("bili_") ? "bili" : "heybox";
    if (name === "save_reading") fixed.material = fixed.source === "bili" ? "subtitles" : "open";
  } else if (name === "game" || name === "edit_work") {
    fixed.op = operations[o.entry];
    if (name === "game" && o.data.game) fixed.game = o.data.game;
  } else if (name === "arrange") {
    if (fixed.region && fixed.region !== "floor") return [];
    fixed.operation = operations[o.entry];
    delete fixed.parent;
    delete fixed.region;
  } else if (name.startsWith("site_") || name.startsWith("bili_") || name.startsWith("heybox_")) return [];
  return [
    {
      ...o,
      free: name === "arrange" ? o.free.filter((k) => k !== "rotation") : o.free,
      model,
      modelFixed: fixed,
    },
  ];
}
function roomOptions(t: Acting, p: Physical, add: Add) {
  const cabin = p.cabin,
    life = t.life;
  const held = p.held,
    things = [...cabin.items.values()];
  const visible = things.filter((i) => p.visible(i)),
    pocket = cabin.children(p.inventory.id, "pocket").filter((item) => p.allowed(item));
  const storage = p.storedHere && life.area === "furniture" && /^storage(?:-\d+)?$/.test(life.section ?? "");
  const stored = storage
    ? things.filter(
        (i) => !i.at && !cabin.fixed(i) && !i.props.installMB && p.allowed(i) && (i.art || i.props.handheld),
      )
    : [];
  const objects = storage
    ? stored
    : [...new Set([...visible, ...pocket, ...(held && p.allowed(held) ? [held] : [])])];
  const selected = objects.find((i) => i.id === life.target);
  const scene = cabin.scene(),
    storedFits = (item: Item) =>
      scene.length + [...cabin.items.values()].filter((i) => i.art && cabin.path(i).includes(item)).length <= roomCapacity;
  const page = Number(life.section?.match(/^(?:items|storage)-(\d+)$/)?.[1] ?? 1);
  const prefix = storage ? "storage-" : "items-";
  const shown = objects.slice((page - 1) * 12, page * 12);
  if (selected && !shown.includes(selected)) shown.unshift(selected);
  if (page > 1) add("look", { area: "furniture", section: prefix + (page - 1) }, [], "上一页物件");
  if (objects.length > page * 12)
    add("look", { area: "furniture", section: prefix + (page + 1) }, [], "下一页物件");
  add("look", {}, [], "原地观察");
  for (const area of areas)
    add(
      "look",
      { area },
      [],
      "查看" +
        {
          reading: "阅读设备",
          bili: "B 站",
          heybox: "小黑盒",
          site: "本站编辑台",
          studio: "书桌",
          memory: "记忆与约定",
          phone: "手机",
          computer: "电脑",
          time: "作息",
          games: "游戏",
          furniture: "家具",
          sharing: "公开日常",
        }[area],
    );
  if (p.unseat()) {
    add(
      "look",
      { place: "room" },
      ["x", "y"],
      "走到空地，x 0–" + p.w + "、y 0–" + p.d + " 厘米",
      {},
      p.stamp(),
    );
    if (t.state.storagePoint && Number.isFinite(p.pathLength(t.state.storagePoint)))
      add("look", { place: "storage" }, [], "走到收纳处", {}, p.stamp());
    if (t.state.position?.supportId)
      add("stand_up", {}, [], "起身", {}, p.stamp(cabin.get(t.state.position.supportId)));
  }
  if (p.storedHere) add("look", { area: "furniture", section: "storage" }, [], "查看收纳处的顶层物件");
  for (const item of shown) {
    const target = item.id,
      label =
        item.props.name +
        "（" +
        target +
        "）" +
        (item.at ? " · " + item.at.parent + "/" + item.at.region : " · 收纳处");
    const stamp = p.stamp(item);
    add("look", { target }, [], label, {}, stamp);
    const reachable = p.touch(item),
      dest = p.approach(item);
    if (dest && p.unseat()) {
      const move = (place: string, description: string, point = dest) =>
        add(
          "look",
          { place, target },
          [],
          description + label,
          { dest: point },
          stamp,
          {},
          visible.filter((i) => i.type === item.type).length === 1 && place !== "near" ? ["target"] : [],
        );
      move("near", "走近");
      if (item.type === "desk" || item.type === "computer") move(item.type, "走到操作侧 ");
      if (item.type === "bed" && !cabin.children(item.id, "top").length) {
        const point = p.boarding(item);
        if (point) move("bed", "躺到", point);
      }
    }
    if (!held && item.props.handheld && (pocket.includes(item) || reachable || stored.includes(item)))
      add("pick_up", { target }, [], "拿起 " + label, {}, stamp);
    if (
      reachable &&
      item.regions.seat &&
      t.state.position?.posture === "standing" &&
      !cabin.children(target, "seat").length &&
      p.boarding(item)
    )
      add("sit_on", { target }, [], "坐在 " + label, {}, stamp);
    if (reachable)
      for (const [region, r] of Object.entries(item.regions)) {
        if (!("gate" in r) || !r.gate) continue;
        const cap = item.state[r.gate] === true ? "close" : "open";
        if (hasCapability(item, cap))
          add(
            cap === "open" ? "open_container" : "close_container",
            { target, region },
            [],
            label + " " + r.label,
            { gate: r.gate },
            stamp,
            {},
            ["region"],
          );
      }
    if (reachable && item.type === "alarm")
      add(
        "set_alarm",
        { target },
        ["time"],
        label,
        {},
        stamp,
        {},
        p.near("alarm").length === 1 ? ["target"] : [],
      );
    if (
      t.life.scope === "public" &&
      item.art &&
      (reachable || stored.includes(item)) &&
      (!t.state.position?.supportId || !cabin.path(cabin.get(t.state.position.supportId)).includes(item))
    ) {
      if (!stored.includes(item) || storedFits(item))
        add(
          "move_furniture",
          { id: target, parent: p.root.id, region: "floor" },
          ["x", "y", "rotation"],
          "在地面摆放 " + label,
          {},
          stamp,
          {},
          ["parent", "region"],
        );
      if (item.type === "computer" && (!stored.includes(item) || storedFits(item)))
        for (const desk of p.near("desk"))
          add(
            "move_furniture",
            { id: target, parent: desk.id, region: "top" },
            ["x", "y", "rotation"],
            "将电脑摆在 " + desk.id,
            {},
            p.stamp(item, desk),
          );
      if (reachable) add("stow_furniture", { id: target }, [], "收起 " + label, {}, stamp);
    }
  }
  if (held && p.allowed(held)) {
    const places: Destination[] = [{ parent: p.inventory.id, region: "pocket" }];
    for (const i of visible)
      for (const [region, r] of Object.entries(i.regions))
        if (["on", "inside"].includes(r.relation) && (!("gate" in r) || !r.gate || i.state[r.gate] === true))
          places.push({ parent: i.id, region });
    places.push({ parent: p.root.id, region: "floor", x: Math.round(p.foot.x), y: Math.round(p.foot.y) });
    for (const d of places) {
      const parent = cabin.get(d.parent);
      const at = p.drop(held, d);
      if (!at && parent !== p.root && parent !== p.inventory && p.unseat()) {
        const dest = p.approach(parent, (point) => !!p.drop(held, d, point));
        if (dest)
          add(
            "look",
            { place: "near", target: parent.id, forAction: "put_down", region: d.region },
            [],
            "走到能放进" + parent.props.name + "的" + parent.regions[d.region].label + "的一侧",
            { dest },
            p.stamp(held, parent),
          );
      }
      if (at)
        add(
          "put_down",
          { target: held.id, to: parent.id + "/" + d.region },
          [],
          "把 " + held.id + " 放到 " + parent.props.name + "的" + parent.regions[d.region].label,
          { at },
          p.stamp(held, parent),
          {},
          ["target"],
        );
    }
  }
  if (t.life.scope === "public" && life.area === "furniture" && scene.length < roomCapacity)
    for (const [kind, f] of Object.entries(furniture)) {
      const at = p.newFurnitureSpot(kind as ObjectKind);
      if (at)
        add(
          "add_furniture",
          { kind, parent: p.root.id, region: "floor" },
          ["x", "y", "rotation"],
          "添置" + f.name,
          { at },
          p.stamp(),
          {},
          ["parent", "region"],
        );
    }
}
function sceneMenu(
  options: Option[],
  t: Acting,
  legacy: boolean,
  area: string | undefined,
  selected: Item | undefined,
  qq: boolean,
  page: Page,
) {
  const eligible = legacy ? options.flatMap(legacyOption) : options;
  const required = new Set([
    "look",
    "focus",
    "wait",
    "rest",
    "try_sleep",
    "pick_up",
    "put_down",
    "stand_up",
    "sit_on",
    "open_letter",
    "reply_to_letter",
    "site_back",
    "bili_back",
    "heybox_back",
  ]);
  const related = (name: EntryName) => {
    if (name === "site_publish" || name === "site_rollback") return 100;
    if (name === "site_set_block_layout" || name === "site_inspect_draft" || name === "site_preview")
      return 88;
    if (
      (name === "site_set_theme" && page.kind === "theme") ||
      (name === "site_list_sources" && page.kind === "components") ||
      (name === "site_add_block" && page.kind === "sources")
    )
      return 96;
    if (name.startsWith("site_") || name.startsWith("bili_") || name.startsWith("heybox_")) return 80;
    if (
      qq &&
      [
        "inbox",
        "contacts",
        "chat_history",
        "message_friend",
        "check_delivery",
        "record_chat_promise",
      ].includes(name)
    )
      return 79;
    if (
      (area === "studio" || (selected && selected.type === "desk")) &&
      /writing|drawing|shelve_work|resume_work|works/.test(name)
    )
      return 74;
    if ((area === "furniture" || selected) && /furniture|container/.test(name)) return 85;
    if (area === "games" && /game|sokoban|gomoku/.test(name)) return 85;
    if (
      (area === "memory" && /memory|promise|recall/.test(name)) ||
      (area === "sharing" && ["share", "post"].includes(name))
    )
      return 85;
    if (area === "time" && /alarm|for_event/.test(name)) return 85;
    if (["check_art_job", "check_delivery"].includes(name)) return 70;
    return 0;
  };
  const names = [...new Set(eligible.map((o) => o.entry))]
    .filter((name) => !required.has(name))
    .sort((a, b) => related(b) - related(a));
  const size = 5,
    pages = Math.max(1, Math.ceil(names.length / size));
  const current = Math.max(1, Math.min(t.life.toolPage ?? 1, pages));
  const active = new Set(names.slice((current - 1) * size, current * size));
  const mounted = eligible.filter((o) => required.has(o.entry) || active.has(o.entry));
  for (const n of [current - 1, current + 1])
    if (n > 0 && n <= pages) {
      const fixed = { section: "actions-" + n };
      mounted.push({
        entry: "look",
        fixed,
        free: [],
        label:
          (n > current ? "下一页" : "上一页") +
          "现场动作 · " +
          names
            .slice((n - 1) * size, n * size)
            .map((name) => entries[name].description)
            .join(" "),
        data: { toolPage: n },
        stamp: "",
        refs: {},
      });
    }
  const groups = new Map<EntryName, Option[]>();
  for (const o of mounted) {
    if (!o.entry.startsWith("site_") && o.entry !== "play_gomoku") continue;
    const group = groups.get(o.entry) ?? [];
    group.push(o);
    groups.set(o.entry, group);
  }
  const omitted = new Set<Option>();
  for (const [entry, group] of groups) {
    const pageSize = 12,
      total = Math.ceil(group.length / pageSize);
    if (total < 2) continue;
    const offset = t.life.optionPage?.entry === entry ? Math.min(t.life.optionPage.page, total) : 1;
    group.forEach((o, i) => {
      if (i < (offset - 1) * pageSize || i >= offset * pageSize) omitted.add(o);
    });
    for (const n of [offset - 1, offset + 1])
      if (n >= 1 && n <= total)
        mounted.push({
          entry: "look",
          fixed: { section: "choices-" + entry + "-" + n },
          free: [],
          label: entry + " 的第 " + n + " / " + total + " 页选项",
          data: { optionEntry: entry, optionPage: n },
          stamp: "",
          refs: {},
        });
  }
  const unique = [
    ...new Map(
      mounted
        .filter((o) => !omitted.has(o))
        .map((o) => [JSON.stringify([o.model ?? o.entry, o.modelFixed ?? o.fixed, o.free]), o]),
    ).values(),
  ];
  return legacy ? unique : unique.map(navigationOption);
}

function nextNavigation(options: Option[], area: string | undefined, p: Physical, scope: string) {
  if (!area) return;
  const find = (test: (o: Option) => boolean) => options.find(test);
  const byName = (name: EntryName) => find(o => o.entry === name);
  const go = (place: string) => find(o => o.entry === "look" && o.fixed.place === place);
  const open = (kind: string) => find(o => o.entry === "look" && typeof o.fixed.device === "string" && !o.fixed.app && o.fixed.area === kind);
  switch (area) {
    case "site": return scope !== "self" ? find(o => o.entry === "focus" && o.fixed.audience === "self") : byName("site_inspect_draft") ?? find(o => o.entry === "look" && o.data.editor === true)
      ?? open("computer") ?? go("computer");
    case "studio": return byName("works") ?? go("desk");
    case "memory": return byName("promises") ?? byName("recall");
    case "bili": case "heybox": case "reading": {
      const matches = (app: unknown) => {
        if (typeof app !== "string") return false;
        const kind = appKind(p.cabin.get(app));
        return area === "reading" ? kind === "bili" || kind === "heybox" : kind === area;
      };
      return find(o => (o.entry === "bili_list_bookmarks" || o.entry === "heybox_list_bookmarks") && matches(o.data.app))
        ?? find(o => o.entry === "look" && o.fixed.section === "bookmarks" && matches(o.fixed.app))
        ?? find(o => o.entry === "look" && !o.fixed.section && matches(o.fixed.app))
        ?? open("phone") ?? open("computer")
        ?? find(o => o.entry === "pick_up" && typeof o.fixed.target === "string" && p.cabin.get(o.fixed.target).type === "phone")
        ?? go("computer");
    }
  }
}

export async function mountScene(
  t: Acting,
  p: Physical,
  rows: LogRow[],
  events: { scope: string; note: Note }[],
  seed: string,
  compare = false,
): Promise<Mount> {
  const options: Option[] = [],
    life = t.life,
    scope = life.scope,
    area = life.area;
  const add: Add = (
    entry,
    fixed = {},
    free = [],
    label = entries[entry].description,
    data = {},
    stamp = "",
    refs = {},
    defaults = [],
  ) => {
    const op = oldName[entry] ?? entry;
    if (!available(op as ToolName, scope)) return;
    options.push({ entry, fixed, free, label, data, stamp, refs, defaults });
  };
  roomOptions(t, p, add);
  const candidates = visibleCandidates(rows, events, scope);
  const recentRows = rows
    .filter((row) => canSee(scope, JSON.parse(row.data).resultScope ?? row.scope))
    .slice(-2);
  const recent = visibleCandidates(recentRows, events, scope);
  const ids = [...new Set(candidates.flatMap((c) => Object.keys(c.refs ?? {})))];
  const versions = new Map(
    (ids.length
      ? await all<{ id: string; version: number }>(
          "SELECT id,version FROM sources WHERE status='active' AND id=ANY(?::text[])",
          ids,
        )
      : []
    ).map((s) => [s.id, s.version]),
  );
  const known = (kind: string) =>
    candidates
      .filter(
        (c) => c.kind === kind && Object.entries(c.refs ?? {}).every(([id, v]) => versions.get(id) === v),
      )
      .slice(0, 16);
  const devices = p.devices(),
    device = devices.find((i) => i.id === life.device);
  const localApps = device ? p.apps(device) : [];
  const app = device && localApps.find((i) => i.id === t.state.deviceScreens?.[device.id]?.app);
  const kind = app && appKind(app);
  const screenStamp = p.stamp(device, app) + String(device && t.state.deviceScreens?.[device.id]?.version);
  const hist = device && app ? stack(t.state, device.id, app.id) : [{ kind: "home" }];
  const page = hist.at(-1)!;
  const screen: Add = (entry, fixed, free, label, data = {}, stamp = "", refs = {}, defaults) =>
    add(
      entry,
      fixed,
      free,
      label,
      { device: device?.id, app: app?.id, ...data },
      screenStamp + pageVersion(page) + stamp,
      combineRefs([page.refs ?? {}, refs]),
      defaults,
    );
  for (const d of devices) {
    add("look", { area: d.type, device: d.id }, [], "打开" + d.props.name + "主屏", {}, p.stamp(d));
    if (d === device)
      for (const a of localApps.filter(
        (a) =>
          t.state.deviceScreens?.[d.id]?.app === "home" ||
          t.state.deviceScreens?.[d.id]?.shortcuts?.[scope]?.includes(a.id),
      )) {
        add(
          "look",
          { device: d.id, app: a.id },
          [],
          "打开 " + a.props.name,
          { editor: appKind(a) === "website" },
          p.stamp(d, a),
        );
      }
  }
  if (kind === "bili" || kind === "heybox") {
    screen("look", { device: device!.id, app: app!.id, section: "bookmarks" }, [], "打开本机书签页");
    if (kind === "bili" && scope === "self" && env.BILI_COOKIE)
      screen("look", { device: device!.id, app: app!.id, section: "account" }, [], "打开我的 B 站账号页");
    await mediaOptions(t, screen, kind, page, seed);
    if (hist.length > 1) screen(kind === "bili" ? "bili_back" : "heybox_back");
  }
  if (kind === "website") {
    await siteOptions(screen, page);
    if (page.base) {
      for (const section of ["theme", "versions"])
        screen(
          "look",
          { device: device!.id, app: app!.id, section },
          [],
          section === "theme" ? "编辑外观" : "查看版本",
        );
    }
    if (hist.length > 1) screen("site_back");
  }
  const peer = peerOf(scope),
    qq = kind === "qq" && device === p.held,
    held = p.held;
  if (qq) {
    if (scope === "self") screen("contacts", {}, ["page"]);
    if (scope !== "public") screen("inbox", {}, ["page"]);
    if (peer) screen("chat_history", {}, ["page"]);
  }
  const offeredPeers = scope === "self" ? known("peer") : peer ? [{ id: peer, label: "眼前的好友" }] : [];
  const paired = new Set(
    offeredPeers.length
      ? (
          await all<{ id: string }>(
            "SELECT substr(id,8) AS id FROM channel_state WHERE id=ANY(?::text[])",
            offeredPeers.map((c) => "friend/" + c.id),
          )
        ).map((r) => r.id)
      : [],
  );
  const peers = offeredPeers.filter((c) => paired.has(c.id));
  const pick = (kind: string, list: { id: string; label: string }[]) =>
    Object.fromEntries(list.map((c) => [opaque(seed, kind, c.id), c.id]));
  const peerIds = pick("peer", peers);
  const settings = numbers.read(t.state.config);
  const peerLabels = peers.map((c) => c.label + "=" + opaque(seed, "peer", c.id)).join("、");
  for (const audience of ["self", "public"]) add("focus", { audience });
  for (const c of peers)
    if (scope === "self")
      add("focus", { audience: opaque(seed, "peer", c.id) }, [], c.label, { audience: c.id });
  for (const entry of ["wait", "rest", "try_sleep"] as const) {
    const field = entry === "try_sleep" ? "wakePeer" : "interruptPeer",
      free = entry === "try_sleep" ? [] : ["minutes", "until"];
    if (peers.length) free.push(field);
    add(
      entry,
      {},
      free,
      (entry === "rest"
        ? t.state.inBed || [...p.cabin.items.values()].some((i) => i.type === "bed" && p.approach(i))
          ? "到床上休息"
          : "原地休息"
        : entries[entry].description) + (entry === "rest" ? " · 默认 " + settings.restMinutes + " 分钟" : "") + (peerLabels ? " · " + peerLabels : ""),
      { picks: peers.length ? { [field]: peerIds } : {} },
      entry === "wait" ? "" : p.stamp(),
    );
  }
  const optionsFrom = (
    entry: EntryName,
    field: string,
    c: Candidate,
    free: string[] = [],
    extra: Args = {},
    stamp = "",
    fixed: Args = {},
    defaults: string[] = [],
  ) => {
    add(
      entry,
      { [field]: opaque(seed, c.kind, c.id), ...fixed },
      free,
      c.label,
      { [field]: c.id, ...extra },
      stamp,
      c.refs,
      defaults,
    );
  };
  const remembered = known("promise");
  const active = new Map((remembered.length ? await all<{id:string;scope:string;due:number|null}>(
    `SELECT id,audience AS scope,CASE WHEN expires IS NULL OR expires>due THEN due END AS due FROM (${pendingPromises}) p WHERE id=ANY(?::text[])
     AND audience IN ('public',?) AND (expires IS NULL OR expires>?)`,
    remembered.map(c => c.id), scope, t.now,
  ) : []).map(row => [row.id,row]));
  const promises = remembered.filter(c => active.has(c.id));
  const personal = promises.filter(c => active.get(c.id)?.scope === scope);
  for (const c of [
    ...known("delivery"),
    ...known("drawing"),
    ...promises.filter(c => active.get(c.id)?.due != null),
    ...known("alarm"),
    ...peers.map((x) => ({ ...x, kind: "mail" })),
  ] as Candidate[]) {
    const due = c.kind === "alarm" ? t.state.alarms?.[c.id] : c.kind === "promise" ? active.get(c.id)?.due : undefined;
    if (c.kind === "alarm" && !due) continue;
    for (const entry of ["wait_for_event", "rest_for_event"] as const)
      optionsFrom(
        entry,
        "ref",
        c,
        ["minutes", "until", ...(peers.length ? ["interruptPeer"] : [])],
        { picks: peers.length ? { interruptPeer: peerIds } : {} },
        String(due ?? ""),
        { event: c.kind },
      );
  }
  const qqApps = held ? p.apps(held).filter((i) => appKind(i) === "qq") : [];
  const incoming = scope !== "public" && held && (!device || device === held) ? known("mail") : [];
  for (const c of incoming) {
    const installation = qq && app ? app : qqApps.find((i) => i.id === c.app && c.device === held?.id);
    if (
      !installation ||
      !(await one(
        "SELECT 1 FROM messages WHERE id=? AND handled_at IS NULL AND withdrawn=0 AND withheld=0",
        c.id,
      ))
    )
      continue;
    optionsFrom(
      "open_letter",
      "id",
      c,
      [],
      { device: held!.id, app: installation.id, event: c.event },
      p.stamp(held, installation),
    );
  }
  const artCandidates = known("art");
  const artIds = new Set(
    artCandidates.length
      ? (
          await all<{ id: string }>(
            "SELECT id FROM visible_drawings WHERE id=ANY(?::text[]) AND scope IN ('public',?)",
            artCandidates.map((c) => c.id),
            scope,
          )
        ).map((r) => r.id)
      : [],
  );
  const arts = artCandidates.filter((c) => artIds.has(c.id));
  if (qq && peer && paired.has(peer)) {
    const art = arts,
      promises = personal,
      picks: Picks = {};
    if (art.length) picks.art = pick("art", art);
    if (promises.length) picks.fulfills = pick("promise", promises);
    const label = [
      ...art.map((c) => c.label + "=" + opaque(seed, "art", c.id)),
      ...promises.map((c) => c.label + "=" + opaque(seed, "promise", c.id)),
    ].join("、");
    const free = ["text", ...Object.keys(picks)];
    screen("message_friend", {}, free, "给当前好友发消息 " + label, { picks });
    if (page.kind === "letter" && page.id) {
      const c =
        known("letter").find((c) => c.id === page.id) ??
        (page.title &&
        page.refs &&
        (await one(
          "SELECT 1 FROM messages WHERE id=? AND peer=? AND handled_at IS NOT NULL AND withdrawn=0 AND withheld=0",
          page.id,
          peer,
        ))
          ? { id: page.id, label: page.title, refs: page.refs }
          : undefined);
      if (c) {
        screen(
          "reply_to_letter",
          { replyTo: opaque(seed, "letter", c.id) },
          free,
          "回复 " + c.label + " " + label,
          { replyTo: c.id, picks },
          "",
          c.refs,
          ["replyTo"],
        );
        const destinations = (page.links ?? []).flatMap((link) =>
          localApps
            .filter((a) => appKind(a) === link.source)
            .map((a) => ({ link, a, key: JSON.stringify([a.id, link]) })),
        );
        for (const { link, a, key } of destinations) {
          if (new Set(destinations.map((d) => d.link.source)).size > 1) {
            screen(
              "look",
              { link: opaque(seed, "link", key) },
              [],
              "选择 " + link.source + " " + link.id,
              { key },
              "",
              c.refs,
            );
            if (page.selected !== key) continue;
          }
          screen(
            link.source === "bili" ? "bili_open_video" : "heybox_open_post",
            { id: opaque(seed, "link", key) },
            [],
            "打开分享 " + link.source + " " + link.id,
            { id: link.id, part: link.page ?? 1, app: a.id, fromQQ: true },
            p.stamp(a),
            c.refs,
            destinations.length === 1 ? ["id"] : [],
          );
        }
      }
    }
    for (const c of known("historyLetter").filter(c => c.page)) {
      if (page.kind === "letter" && page.id === c.id && (page.page === c.page || page.nextPage === c.page)) continue;
      optionsFrom("open_letter", "id", { ...c, label: "重读第 " + c.page + " 页 · " + c.label },
        [], { device: device!.id, app: app!.id }, screenStamp, { page: c.page });
    }
    if (page.kind === "letter" && page.id && page.nextPage)
      optionsFrom(
        "open_letter",
        "id",
        { kind: "letterPage", id: page.id, label: "来信下一页", refs: page.refs },
        [],
        { device: device!.id, app: app!.id },
        screenStamp,
        { page: page.nextPage },
      );
    for (const c of known("outgoing"))
      optionsFrom("record_chat_promise", "outgoing", c, ["text", "when", "due"], {}, screenStamp);
  }
  if (qq && scope !== "public")
    for (const c of known("delivery")) optionsFrom("check_delivery", "id", c, [], {}, screenStamp);
  if (
    area === "memory" ||
    page.kind === "letter" ||
    recent.some((c) => c.kind === "memory" || c.kind === "promise") ||
    recentRows.some((r) => canSee(scope, r.scope) && JSON.parse(r.data).memory?.kind === "observation")
  ) {
    add("recall", {}, ["cue", "page"]);
    add("promises", {}, ["page"]);
    if (scope === "self") add("note_personal_promise", {}, ["text", "when", "due"]);
    for (const c of [...known("memory"), ...promises])
      optionsFrom("read_memory", "id", c, [], {}, "", c.page ? { page: c.page } : {});
    for (const c of personal) optionsFrom("resolve_promise", "id", c);
  }
  if (p.near("desk").length) {
    const desk = p.near("desk")[0],
      stamp = p.stamp(desk),
      picks = arts.length ? { baseArt: pick("art", arts) } : {};
    const draw = ["idea", "style", ...(arts.length ? ["baseArt"] : [])],
      drawLabel = arts.map((c) => c.label + "=" + opaque(seed, "art", c.id)).join("、");
    add("works", {}, ["page"], "查看书桌上的作品", {}, stamp);
    if (area === "studio" || recent.some((c) => c.kind === "work") || life.target === desk.id) {
      add("start_writing", {}, ["title", "draft", "next"], "写新稿", {}, stamp);
      add("start_drawing", {}, draw, "画新作 " + drawLabel, { picks }, stamp);
      for (const c of known("work")) {
        const w = await one<{ kind: string; state: string; updated: number; pending: boolean }>(
          `SELECT w.*,EXISTS(SELECT 1 FROM art_jobs j WHERE j.work=w.id AND j.state IN ('pending','running')) pending
          FROM works w WHERE id=? AND scope=? AND state<>'hidden'`,
          c.id,
          scope,
        );
        if (!w) continue;
        const version = stamp + JSON.stringify(w);
        if (w.kind === "drawing" && !w.pending && ["active", "done"].includes(w.state))
          optionsFrom("continue_drawing", "work", c, draw, { picks }, version);
        if (w.state === "active") {
          if (w.kind === "writing") {
            optionsFrom("continue_writing", "id", c, ["draft", "next"], {}, version);
            optionsFrom("finish_writing", "id", c, ["draft"], {}, version);
          }
          optionsFrom("shelve_work", "id", c, ["next"], {}, version);
        } else optionsFrom("resume_work", "id", c, [], {}, version);
      }
    }
    for (const c of known("drawing")) optionsFrom("check_art_job", "id", c, [], {}, stamp);
  }
  if (scope === "public") {
    if (area === "games") {
      for (const game of ["gomoku", "sokoban"]) add("start_game", { game });
      for (const g of await all<{ id: string; position: string }>(
        "SELECT id,position FROM play_saves ORDER BY updated DESC,ordinal DESC LIMIT 20",
      )) {
        const item = [...p.cabin.items.values()].find(
          (i) => i.source?.kind === "game" && i.source.id === g.id,
        );
        if (item && (!p.allowed(item) || (item.at && !p.touch(item)) || (!item.at && item.createdGame)))
          continue;
        const pos: Game = JSON.parse(g.position),
          fixed = { id: g.id },
          data = { game: pos.kind },
          stamp = g.position + p.stamp(item);
        const label = pos.kind + " · " + g.id + " · " + pos.steps + " 步";
        add("look_game", fixed, [], label, data, stamp);
        if (!known("game").some((c) => c.id === g.id) || pos.result) continue;
        if (pos.paused) add("resume_game", fixed, [], label, data, stamp);
        else {
          add("pause_game", fixed, [], label, data, stamp);
          for (const move of legalMoves(pos))
            add(
              pos.kind === "gomoku" ? "play_gomoku" : "move_sokoban",
              { ...fixed, move },
              [],
              label,
              data,
              stamp,
            );
        }
      }
    }
    if (area === "sharing" || !area) {
      add("share", {}, ["visibility"]);
      if (!(await one("SELECT 1 FROM daily_posts WHERE day=?", dayOf(t.now))))
        for (const a of await activityPage(t.state, 0, 4))
          add("post", { source: a.id }, ["text"], a.label, {}, t.state.shareEpoch ?? "");
    }
  }
  const legacy = (life.policy ?? "legacy") === "legacy";
  const selected = life.target ? p.cabin.items.get(life.target) : undefined;
  const menu = (old: boolean) => sceneMenu(options, t, old, area, selected, !!qq, page);
  const unique = menu(legacy),
    tools = definitions(unique);
  const shadow = compare ? definitions(menu(!legacy)) : undefined;
  // Candidate labels stay in the source-fenced message, never in tool descriptions.
  const descriptions = unique.map((o) =>
    [o.model ?? o.entry, JSON.stringify(o.modelFixed ?? o.fixed), o.label].join(" "),
  );
  const lastTurn = recentRows.findLast(row => row.kind === "turn");
  const next = !legacy && lastTurn && JSON.parse(lastTurn.data).name === "look" && nextNavigation(unique, area, p, scope);
  const here = t.state.position!;
  return {
    options: unique,
    tools,
    shadow: shadow && {
      policy: legacy ? "scene" : "legacy",
      count: shadow.length,
      bytes: Buffer.byteLength(JSON.stringify(shadow), "utf8"),
    },
    refs: combineRefs(unique.map((o) => o.refs)),
    text:
      "落脚点 (" +
      here.x +
      "," +
      here.y +
      ") cm，" +
      here.posture +
      (here.supportId ? " · " + here.supportId : "") +
      "。手中 " +
      (held ? (p.allowed(held) ? held.id : "有一件物品") : "空") +
      "，前台 " +
      (app?.id ?? device?.id ?? "未开屏") +
      "。" + (next ? "\n此处可直接选择 " + (next.model ?? next.entry) + " " + JSON.stringify(next.modelFixed ?? next.fixed) + " " + next.label : "") +
      (unique.some(o => o.entry === "wait_for_event" || o.entry === "rest_for_event")
        ? "\n等待事件时，默认 " + settings.eventReviewMinutes + " 分钟后回看。" : "") +
      "\n现在可选\n" +
      descriptions.join("\n"),
  };
}
