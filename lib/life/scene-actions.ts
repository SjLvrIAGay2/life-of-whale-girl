import { furniture, type ObjectKind } from "../../content/initial";
import { setAlarm } from "../sleep";
import { record } from "../activities";
import { syncFurniture } from "../cabin-store";
import type { Item, Destination } from "../cabin-model";
import { publicHome } from "../public-page";
import { sharedLink } from "../media/shared-link";
import { mediaAction } from "./media-tools";
import { siteAction } from "./site-tools";
import { pageVersion, openScreen, setScreen, showPage, stack, type Page } from "./app-pages";
import { oldName, operations } from "./scene-tools";
import { appKind, Physical } from "./physical";
import { act, checkReceipt } from "./life-actions";
import type { Acting, Choice, Receipt } from "./awake";
import type { Option } from "./tool-options";
import { bodyActions } from "./mounted-tools";

function inspect(item: Item) {
  return (
    item.props.name +
    "（" +
    item.id +
    "）" +
    (item.at ? "，位于 " + item.at.parent + "/" + item.at.region : "，在收纳处") +
    "。"
  );
}
function navigate(t: Acting, p: Physical, o: Option, a: Record<string, any>): Receipt | Promise<Receipt> {
  const life = t.life,
    cabin = p.cabin;
  if (o.data.optionEntry) {
    life.optionPage = { entry: String(o.data.optionEntry), page: Number(o.data.optionPage) };
    return { text: "已翻到该动作的第 " + life.optionPage.page + " 页选项。", query: true };
  }
  if (o.data.toolPage) {
    life.toolPage = Number(o.data.toolPage);
    return { text: "已翻到第 " + life.toolPage + " 页现场动作。", query: true };
  }
  if (a.place) {
    const dest =
      a.place === "storage"
        ? t.state.storagePoint
        : a.place === "room"
          ? { x: a.x, y: a.y }
          : (o.data.dest as { x: number; y: number });
    if (!dest || !Number.isFinite(dest.x) || !Number.isFinite(dest.y)) throw Error("请选择可到达的厘米坐标");
    p.move(dest, a.place === "bed" ? cabin.get(a.target) : undefined);
    life.target = a.target;
    if (a.target && ["phone", "computer"].includes(cabin.get(a.target).type))
      (t.state.deviceLocations ??= {})[a.target] = { x: dest.x, y: dest.y };
    if (a.place === "storage") {
      life.area = "furniture";
      life.section = "storage";
    }
    return {
      text: "已到达 (" + dest.x + "," + dest.y + ")，" + (t.state.inBed ? "躺在床上。" : "站在地面。"),
    };
  }
  if (a.link) {
    const device = life.device!,
      app = t.state.deviceScreens![device].app,
      page = stack(t.state, device, app).at(-1)!;
    showPage(t.state, device, app, { ...page, selected: String(o.data.key) }, "replace");
    return { text: "已选中原信里的分享链接。", query: true };
  }
  if (a.device) {
    const d = cabin.get(a.device),
      app = a.app ? cabin.get(a.app) : undefined;
    const previous = app && stack(t.state, d.id, app.id).at(-1)!;
    openScreen(t.state, d, app, app ? undefined : p.apps(d));
    if (app && a.section)
      showPage(t.state, d.id, app.id, {
        ...(["theme", "versions"].includes(a.section) ? previous : {}),
        kind: a.section,
      });
    life.area = app ? (appKind(app) === "website" ? "site" : appKind(app)) : d.type;
    life.section = a.section;
    if (app && appKind(app) === "browser")
      return publicHome().then((home) => ({
        text:
          home.name +
          " · " +
          home.activity +
          "\n" +
          home.posts
            .slice(0, 4)
            .map((p) => p.body)
            .join("\n"),
        query: true,
      }));
    return {
      text: app
        ? "已打开 " +
          app.props.name +
          "（" +
          app.id +
          "），" +
          (a.section ?? previous?.title ?? previous?.kind ?? "首页") +
          "。"
        : "已打开 " +
          d.id +
          " 主屏。" +
          p
            .apps(d)
            .map((i) => i.props.name + "（" + i.id + "）")
            .join("、"),
    };
  }
  if (a.area) {
    life.area = a.area;
    life.section = a.section;
    delete life.target;
    const d = p.devices().find((d) => d.id === life.device);
    const shortcuts = d && t.state.deviceScreens?.[d.id]?.shortcuts?.[t.life.scope];
    const apps =
      d && shortcuts
        ? p
            .apps(d)
            .filter(
              (i) => shortcuts.includes(i.id) && appKind(i) === (a.area === "site" ? "website" : a.area),
            )
        : [];
    if (d && apps.length === 1) openScreen(t.state, d, apps[0]);
    if (a.area === "phone" || a.area === "computer") {
      const memory = Object.entries(t.state.deviceLocations ?? {}).filter(
        ([id]) => cabin.items.get(id)?.type === a.area && !p.visible(cabin.get(id)) && p.held?.id !== id,
      );
      if (memory.length)
        return {
          text: memory
            .map(
              ([id, point]) =>
                id + " 上次见于 (" + point.x + "," + point.y + ") 厘米，可以走到该地面位置查看。",
            )
            .join("\n"),
          query: true,
        };
    }
    return {
      text: "查看 " + a.area + (a.section ? " / " + a.section : "") + "。根据眼前的物件选择下一步。",
      query: true,
    };
  }
  if (a.target) {
    const item = cabin.get(a.target);
    life.target = item.id;
    if (item.type === "phone" || item.type === "computer") {
      const dest = p.approach(item);
      if (dest) (t.state.deviceLocations ??= {})[item.id] = dest;
    }
    return { text: inspect(item), query: true };
  }
  return {
    text:
      "你在 (" +
      p.foot.x +
      "," +
      p.foot.y +
      ")，" +
      (p.held ? "拿着" + p.held.props.name : "手中空着") +
      "。",
    query: true,
  };
}
function physicalAction(t: Acting, p: Physical, o: Option, a: Record<string, any>): Receipt {
  const c = p.cabin,
    item = a.target ? c.get(a.target) : undefined;
  switch (o.entry) {
    case "stand_up": {
      const pos = p.unseat();
      if (!pos) throw Error("没有可以起身的落脚点");
      p.move(pos);
      return { text: "已起身。" };
    }
    case "sit_on": {
      const dest = p.boarding(item!);
      if (!dest) throw Error("座位不可达");
      p.move(dest, item, "seated");
      return { text: "已坐在 " + item!.id + "。" };
    }
    case "pick_up":
      c.place(item!, { parent: p.inventory.id, region: "hand" });
      break;
    case "put_down": {
      c.place(item!, o.data.at as Destination);
      if (item!.type === "phone") (t.state.deviceLocations ??= {})[item!.id] = { x: p.foot.x, y: p.foot.y };
      if (t.life.device === item!.id) delete t.life.device;
      if (item!.props.handheld) setScreen(t.state, item!.id, "locked");
      break;
    }
    case "open_container":
    case "close_container":
      item!.state[String(o.data.gate)] = o.entry === "open_container";
      break;
  }
  c.touch(item!);
  syncFurniture(t.state, c);
  t.writes.push(...c.writes(t.now));
  let text = inspect(item!);
  if (o.entry === "open_container")
    text +=
      "已打开。" +
      c
        .children(item!.id, a.region)
        .filter((i) => p.visible(i))
        .map(inspect)
        .join("");
  if (o.entry === "close_container") text += "已关闭。";
  return { text };
}
function layoutAction(t: Acting, p: Physical, o: Option, a: Record<string, any>): Receipt {
  const cabin = p.cabin,
    before = cabin.scene().length;
  const item = o.entry === "add_furniture" ? cabin.spawn(a.kind) : cabin.get(a.id);
  const place: Destination = {
    parent: a.parent ?? p.root.id,
    region: a.region ?? "floor",
    x: a.x,
    y: a.y,
    rotation: a.rotation,
  };
  if (o.model === "arrange" && (a.x !== undefined || a.y !== undefined)) {
    const old = t.state.room.find((i) => i.id === item.id),
      defaults = furniture[item.type as ObjectKind];
    const x = a.x ?? old?.x ?? defaults.x,
      y = a.y ?? old?.y ?? defaults.y,
      [w, d] = item.props.size;
    if (x < 4 || x > 96 || y < 35 || y > 99) throw Error("旧摆放坐标超出百分比范围");
    place.x = Math.max(0, Math.min(p.w - w, Math.round(x * 10 - w / 2)));
    place.y = Math.max(0, Math.min(p.d - d, Math.round(y * 10 - d / 2)));
  }
  if (o.entry === "stow_furniture") cabin.stow(item);
  else {
    if (o.model !== "arrange" && (a.x === undefined) !== (a.y === undefined))
      throw Error("请同时填写 x 和 y");
    if (o.entry === "add_furniture" && place.x === undefined) {
      const preview = o.data.at as Destination;
      place.x = preview.x;
      place.y = preview.y;
      place.rotation ??= preview.rotation;
    }
    if (o.entry === "move_furniture" && !p.canCarry(item, place)) throw Error("家具无法沿通道搬到目标位置");
    cabin.place(item, place);
    cabin.touch(item);
    const after = new Physical(cabin, t.state);
    if (!after.free(t.state.storagePoint!)) throw Error("落点占用了收纳处的站立空间");
    if (cabin.scene().length > 18 && cabin.scene().length > before) throw Error("房内最多摆放 18 件家具");
    if (!after.free(p.foot)) throw Error("目标落点会挡住当前站位");
    if (o.entry === "move_furniture") {
      const dest = after.approach(item);
      if (!dest) throw Error("无可通行的搬运路线");
      after.move(dest);
    }
  }
  syncFurniture(t.state, cabin);
  p.project();
  t.writes.push(...cabin.writes(t.now));
  record(t, { kind: "room", description: "调整了" + item.props.name + "。" });
  return {
    text: inspect(item) + (item.at ? "落点 (" + item.at.x + "," + item.at.y + ") cm。" : ""),
    ref: item.id,
    memory: { kind: "event" },
  };
}
export async function runScene(t: Acting, p: Physical, o: Option, parsed: Record<string, unknown>) {
  const d = o.data as Record<string, any>,
    a: Record<string, any> = { ...parsed },
    name = o.entry;
  // Replace only parameters bound to a server-side object. Navigation keeps its public instance IDs.
  for (const k of Object.keys(a))
    if (Object.hasOwn(d, k) && typeof d[k] === "string" && k !== "device" && k !== "app") a[k] = d[k];
  if (!o.data.optionEntry) {
    delete t.life.optionPage;
    if (!o.data.toolPage) delete t.life.toolPage;
  }
  let business: Choice = { name: oldName[name] ?? name, args: { ...a } };
  let result: Receipt;
  if (name === "look") result = await navigate(t, p, o, a);
  else if ((bodyActions as readonly string[]).includes(name)) result = physicalAction(t, p, o, a);
  else if (name.startsWith("site_")) result = await siteAction(t, o, a, d.device, d.app);
  else if (name.startsWith("bili_") || name.startsWith("heybox_")) {
    const site = name.startsWith("bili_") ? "bili" : "heybox";
    if (o.model === "save_reading" && (name === "bili_open_video" || name === "heybox_open_post")) {
      const detail = await mediaAction(t, o, a, d.device, d.app, site);
      result =
        detail.ref &&
        t.state.deviceScreens?.[d.device]?.app === d.app &&
        stack(t.state, d.device, d.app).at(-1)?.id === detail.ref
          ? await mediaAction(
              t,
              { ...o, entry: site === "bili" ? "bili_save_subtitles" : "heybox_save_article" },
              a,
              d.device,
              d.app,
              site,
            )
          : detail;
      business = {
        name: "save_reading",
        args: { source: site, id: d.id, material: site === "bili" ? "subtitles" : "open" },
      };
    } else {
      const original = stack(t.state, d.device, d.app).at(-1);
      result = await mediaAction(t, o, a, d.device, d.app, site);
      if (business.name === "find_reading")
        business.args = { source: site, query: a.query, page: a.page ?? 1 };
      if (business.name === "save_reading")
        business.args = {
          source: site,
          id: d.id ?? original?.id,
          material: site === "bili" ? "subtitles" : "open",
          question: a.question,
        };
      if (business.name === "read_next") business.args = { id: d.book ?? result.ref, after: a.after };
    }
    if (t.life.pause?.kind === "reading")
      t.life.pause.screen = {
        device: d.device,
        app: d.app,
        scope: t.life.scope,
        stamp:
          p.stamp(p.cabin.get(d.device), p.cabin.get(d.app)) +
          String(t.state.deviceScreens?.[d.device]?.version),
        page: pageVersion(stack(t.state, d.device, d.app).at(-1)),
      };
  } else if (name === "set_alarm") {
    result = {
      text: setAlarm(t.state, { op: "set", id: a.target, time: a.time }, t.now),
      candidates: [{ kind: "alarm", id: a.target, label: "刚设置的闹钟" }],
      memory: { kind: "event" },
    };
  } else if (business.name === "arrange") {
    result = layoutAction(t, p, o, a);
    business.args = { operation: operations[name], ...a };
  } else {
    if (name === "rest" || name === "rest_for_event" || name === "try_sleep") p.bed();
    if (business.name === "rest" || business.name === "wait") {
      if (
        (a.minutes !== undefined && a.until !== undefined) ||
        (!a.event && a.minutes === undefined && a.until === undefined)
      )
        throw Error("请选择时长或结束时刻之一");
    }
    if (business.name === "edit_work") business.args.op = operations[name];
    if (business.name === "game") business.args = { ...a, op: operations[name], game: d.game ?? a.game };
    if (business.name === "send_qq") business.args.text ??= "";
    result =
      name === "check_art_job" || name === "check_delivery"
        ? await checkReceipt(t, a.id, name === "check_art_job" ? "drawing" : "delivery")
        : await act(t, business);
    if (d.alarmDue && t.life.pause) t.life.pause.alarmDue = d.alarmDue;
    if (name === "open_letter") {
      openScreen(t.state, p.cabin.get(d.device), p.cabin.get(d.app));
      const excerpt = result.perceivedText ?? "";
      const links = (excerpt.match(/https:\/\/[^\s<>「」“”，。！？]+/g) ?? []).flatMap(
        (s) => sharedLink(s) ?? [],
      );
      const old = stack(t.state, d.device, d.app).at(-1);
      const page: Page = {
        kind: "letter",
        id: "qq:" + String(result.ref),
        page: a.page ?? 1,
        title: result.candidates?.find((c) => c.kind === "letter")?.label,
        nextPage: result.candidates?.find((c) => c.kind === "letterPage")?.page,
        links,
        refs: result.refs,
      };
      showPage(t.state, d.device, d.app, page, old?.id === page.id ? "replace" : "push");
      t.life.area = "phone";
    }
    if (name === "focus") {
      delete t.life.target;
      delete t.life.section;
      delete t.life.area;
      const dev = p.devices().find((i) => i.id === t.life.device);
      if (
        dev &&
        !new Physical(p.cabin, t.state).apps(dev).some((i) => i.id === t.state.deviceScreens?.[dev.id]?.app)
      )
        openScreen(t.state, dev);
    }
  }
  return { business, result };
}
