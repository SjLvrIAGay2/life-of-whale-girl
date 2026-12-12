import { sitePageLimit } from "../../config/site.ts";
import { createHash } from "node:crypto";
import { blockCatalog, type Block } from "../../content/site";
import { draftSite, reference } from "../studio/editions";
import { editSite } from "../studio";
import { publicHome } from "../public-page";
import type { Acting, Receipt } from "./awake";
import { back, showPage, stack, type Page } from "./app-pages";
import type { Add, Option } from "./tool-options";

function flatten(blocks: Block[], parent?: string): { block: Block; parent?: string }[] {
  return blocks.flatMap((block) => [{ block, parent }, ...flatten(block.children ?? [], block.id)]);
}
function sourceTypes(type: string, source?: string) {
  if (type === "note") return ["art", "post"];
  if (type === "art" || source === "art") return ["art"];
  if (source === "posts") return ["post"];
  if (["game", "detail", "bookmarks"].includes(type) || source) return ["activity"];
  return [];
}
function places(blocks: Block[], exclude?: string, parent?: string): { parent?: string; before: string[] }[] {
  const available = blocks.filter((block) => block.id !== exclude);
  return [
    { parent, before: available.map((block) => block.id) },
    ...available.filter((b) => b.type === "section").flatMap((b) => places(b.children ?? [], exclude, b.id)),
  ];
}
export async function siteOptions(add: Add, p: Page) {
  const site = await draftSite(),
    base = createHash("sha256").update(JSON.stringify(site)).digest("hex");
  const live = (await reference("live"))?.value ?? "initial";
  const stamp = base + "/" + live;
  const offer: Add = (entry, fixed, free, label, data = {}) => {
    const before = Object.keys((data.picks as { before?: Record<string, string> } | undefined)?.before ?? {});
    add(
      entry,
      fixed,
      free,
      (label ?? "") + (before.length ? " · 可插在 " + before.join("、") + " 之前" : ""),
      { ...data, base, live },
      stamp,
    );
  };
  offer("site_inspect_draft", {}, [], "查看草稿和版本");
  if (!p.base || p.base !== base || p.live !== live) return;
  for (const page of site.pages) offer("site_inspect_draft", { page: page.slug }, [], page.title);
  if (p.kind === "preview") {
    offer("site_publish", {}, [], "发布这次预览");
    return;
  }
  if (p.kind === "versions") {
    for (const e of p.entries ?? [])
      if (e.id !== live) offer("site_rollback", { version: e.id }, [], "恢复 " + e.label);
    return;
  }
  if (p.kind === "theme") {
    offer("site_set_theme", {}, ["mode", "primary", "paper"], "调整本站外观");
    return;
  }
  offer("site_preview", {}, [], "预览手机和桌面布局");
  offer("site_set_navigation", {}, ["nav"], "可排列的页面 " + site.pages.map((p) => p.slug).join("、"));
  if (site.pages.length < sitePageLimit) offer("site_add_page", {}, ["page", "title"], "新增页面");
  const page = site.pages.find((page) => page.slug === p.id);
  if (!page) return;
  offer("site_rename_page", { page: page.slug }, ["title"], "改标题 " + page.title);
  if (page.slug !== "home") offer("site_remove_page", { page: page.slug }, [], "移除 " + page.title);
  offer("site_list_components", {}, [], "查看可用组件");
  const blocks = flatten(page.blocks);
  if (p.kind === "components" || p.kind === "sources") {
    for (const type of [...Object.keys(blockCatalog), ...Object.keys(site.components)]) {
      const types = sourceTypes(type, site.components[type]?.source);
      if (types.length) offer("site_list_sources", { type }, ["date"], "查找 " + type + " 可用的素材");
      // Placement coordinates inside a page are checked against the inspected tree as a tuple.
      const bindings = [undefined, ...(p.kind === "sources" && p.selected === type ? (p.entries ?? []) : [])];
      for (const { parent, before } of places(page.blocks))
        for (const binding of bindings) {
          offer(
            "site_add_block",
            {
              page: page.slug,
              type,
              ...(parent ? { parent } : {}),
              ...(binding ? { bind: binding.id } : {}),
            },
            ["title", "text", ...(before.length ? ["before"] : [])],
            "添加 " + type + " 到 " + (parent ?? page.slug) + (binding ? " · " + binding.label : ""),
            { picks: { before: Object.fromEntries(before.map((id) => [id, id])) } },
          );
        }
    }
    return;
  }
  for (const { block, parent } of blocks.filter((x) => !p.selected || p.selected === x.block.id)) {
    const fixed = { page: page.slug, id: block.id },
      label = [page.title, parent, block.title ?? block.id].filter(Boolean).join(" / ");
    offer("site_set_block_layout", fixed, ["device", "span", "order"], label);
    offer("site_remove_block", fixed, [], label);
    for (const to of site.pages)
      for (const { parent, before } of places(to.blocks, to.slug === page.slug ? block.id : undefined)) {
        offer(
          "site_move_block",
          { ...fixed, to: to.slug, ...(parent ? { parent } : {}) },
          before.length ? ["before"] : [],
          label + " → " + to.title + " / " + (parent ?? "顶层"),
          { picks: { before: Object.fromEntries(before.map((id) => [id, id])) } },
        );
      }
  }
}
export async function siteAction(
  t: Acting,
  o: Option,
  a: Record<string, any>,
  device: string,
  app: string,
): Promise<Receipt> {
  const p = stack(t.state, device, app).at(-1)!;
  if (o.entry === "site_back")
    return { text: "回到 " + (back(t.state, device, app).id ?? "编辑台上一页") + "。" };
  const { base, live } = o.data;
  const command: Record<string, any> = { base, live };
  let next: Page = { kind: "draft", id: p.id };
  const site = await draftSite();
  switch (o.entry) {
    case "site_inspect_draft":
      Object.assign(command, { op: "inspect", page: a.page });
      next.id = a.page;
      break;
    case "site_list_components":
      command.op = "catalog";
      next.kind = "components";
      break;
    case "site_list_sources":
      Object.assign(command, { op: "sources", date: a.date });
      next.kind = "sources";
      next.selected = a.type;
      break;
    case "site_add_block": {
      const block = {
        id: "block-" + crypto.randomUUID(),
        type: a.type,
        title: a.title,
        text: a.text,
        bind: a.bind,
      };
      Object.assign(command, { op: "place", page: a.page, parent: a.parent, before: a.before, block });
      next.selected = block.id;
      break;
    }
    case "site_move_block":
      Object.assign(command, {
        op: "move",
        id: a.id,
        from: a.page,
        page: a.to,
        parent: a.parent,
        before: a.before,
      });
      next.id = a.to;
      next.selected = a.id;
      break;
    case "site_set_block_layout": {
      if (a.span === undefined && a.order === undefined) throw Error("请选择列宽或显示顺序");
      Object.assign(command, {
        op: "layout",
        page: a.page,
        id: a.id,
        [a.device]: { span: a.span, order: a.order },
      });
      next.selected = a.id;
      break;
    }
    case "site_remove_block":
      Object.assign(command, { op: "remove", id: a.id, page: a.page });
      break;
    case "site_add_page":
    case "site_rename_page":
      if (site.pages.some((p) => p.slug === a.page) !== (o.entry === "site_rename_page"))
        throw Error("页面已变化或路径已存在");
      Object.assign(command, { op: "page", page: a.page, title: a.title });
      next.id = a.page;
      break;
    case "site_remove_page":
      Object.assign(command, { op: "drop-page", page: a.page });
      delete next.id;
      break;
    case "site_set_navigation":
      Object.assign(command, { op: "navigation", nav: a.nav });
      break;
    case "site_set_theme":
      if (!Object.keys(a).length) throw Error("请选择要调整的外观");
      Object.assign(command, { op: "theme", theme: a });
      break;
    case "site_preview":
      command.op = "preview";
      next = { ...p, kind: "preview" };
      break;
    case "site_publish":
      command.op = "publish";
      break;
    case "site_rollback":
      Object.assign(command, { op: "rollback", version: a.version });
      delete next.id;
      break;
    default:
      throw Error("未知编辑操作");
  }
  const edited = await editSite(command, t.now, publicHome, "resident");
  const r = edited.result as Record<string, any>;
  let result = r;
  if (command.op === "sources") {
    const allowed = sourceTypes(a.type, site.components[a.type]?.source);
    next.entries = Object.values(r)
      .flat()
      .filter((e) => allowed.includes(e.bind.split(":")[0]))
      .slice(0, 40)
      .map((e) => ({ id: e.bind, label: e.title ?? e.day ?? e.bind }));
    result = { sources: next.entries };
  } else if (command.op === "inspect") {
    next.entries = [
      { id: "initial", label: "初始版本" },
      ...r.versions.map((v: any) => ({ id: v.id, label: v.id })),
    ];
  }
  if (command.op === "publish" || command.op === "rollback") next.live = r.published ?? r.restored;
  next.base = edited.base;
  next.live ??= edited.live;
  t.writes.push(...edited.writes);
  showPage(t.state, device, app, next, p.kind === next.kind && p.id === next.id ? "replace" : "push");
  return { text: JSON.stringify({ result, base: next.base, live: next.live }), query: !edited.writes.length };
}
