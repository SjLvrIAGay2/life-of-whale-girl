import { storyboard } from "../../config/prompts/tasks";
import { readingFailure } from "../../config/texts/reading";
import { env } from "cloudflare:workers";
import { all } from "../../db/connection";
import { readWithDesk } from "../media-bridge";
import { readMedia } from "../media";
import type { ReadRequest } from "../media/reading";
import { think } from "../model";
import { recordObjectReading } from "../activities";
import { back, setScreen, showPage, stack, type Page } from "./app-pages";
import { bookmarks, bookPosition, readingLevel, network, saveReading, startReading } from "./books";
import type { Acting, Receipt } from "./awake";
import type { EntryName } from "./mounted-tools";
import type { Add, Option } from "./tool-options";
import { opaque } from "./tool-options";

type Site = ReadRequest["source"];
type BookRow = {
  id: string;
  title: string;
  position: number;
  question: string;
  material_id: string;
  video_part: number;
  more: boolean;
  version: number;
  evidence: string;
};
export async function readOnDevice(t: Acting, request: ReadRequest) {
  const personalized = request.source === "bili" && request.action === "browse";
  const result = personalized
    ? await readMedia(request, { ...network(t), requireBiliAccount: true })
    : await readWithDesk(request, network(t));
  if (request.action === "frames" && result.frames?.length) {
    try {
      const seen = await think(
        storyboard,
        {},
        t.now,
        "activity",
        result.frames,
        "storyboard",
      );
      if (typeof seen.description === "string" && seen.description.trim() && result.items.length) {
        result.level = "storyboard_viewed";
        result.items[0].body = seen.description.trim().slice(0, 1200);
      }
    } catch {
      /* The frame index remains a valid result when the visual model is unavailable. */
    }
  }
  return result;
}
async function booksFor(t: Acting, site: Site, id: string | null, part: number, page: number) {
  return all<BookRow>(
    `SELECT b.*,s.version,(continuation IS NOT NULL OR EXISTS(SELECT 1 FROM life_passages p WHERE p.book=b.id AND p.part>b.position)) AS more
    FROM life_bookmarks b JOIN sources s ON s.id='book:'||b.id AND s.status='active'
    WHERE b.scope IN ('public',?) AND b.site=? AND refs_current(b.evidence) AND (?::text IS NULL OR (material_id=? AND video_part=?))
    ORDER BY b.ordinal DESC LIMIT 6 OFFSET ?`,
    t.life.scope,
    site,
    id,
    id,
    part,
    (page - 1) * 6,
  );
}
export async function mediaOptions(t: Acting, add: Add, site: Site, p: Page, seed: string) {
  const bili = site === "bili",
    open = bili ? "bili_open_video" : "heybox_open_post",
    read = bili ? "bili_read_subtitles" : "heybox_read_article";
  const browse = bili ? "bili_browse_feed" : "heybox_browse_feed",
    search = bili ? "bili_search_videos" : "heybox_search_feed";
  if (["home", "feed", "search"].includes(p.kind)) {
    add(browse, {}, [], "看推荐");
    if (p.kind === "feed" && p.nextPage) add(browse, { page: p.nextPage }, [], "下一页推荐");
    add(search, {}, ["query"], "输入新的关键词");
    if (p.kind === "search" && p.nextPage)
      add(search, { page: p.nextPage }, ["query"], "继续查找 " + p.query, { query: p.query });
  }
  if (["feed", "search", "watch_later", "history"].includes(p.kind))
    for (const e of p.entries ?? [])
      add(open, { id: opaque(seed, "media", e.id + "/" + (e.part ?? 1)) }, [], e.label, {
        id: e.id,
        part: e.part ?? 1,
      });
  if (p.kind === "account" || p.kind === "history" || p.kind === "watch_later") {
    if (bili && t.life.scope === "self" && env.BILI_COOKIE) {
      if (p.kind !== "history" || p.cursor)
        add("bili_list_history", {}, [], "查看观看历史", {
          cursor: p.kind === "history" ? p.cursor : undefined,
        });
      if (p.kind !== "watch_later" || p.nextPage)
        add("bili_list_watch_later", {}, [], "查看稍后再看", {
          page: p.kind === "watch_later" ? p.nextPage : 1,
        });
    }
  }
  if (p.kind === "bookmarks")
    add(bili ? "bili_list_bookmarks" : "heybox_list_bookmarks", {}, ["page"], "翻阅本地书签");
  if (p.kind === "detail" || (p.kind === "bookmarks" && p.entries)) {
    const books = await booksFor(
      t,
      site,
      p.kind === "detail" ? p.id! : null,
      p.part ?? 1,
      p.kind === "detail" ? 1 : (p.page ?? 1),
    );
    for (const b of books.filter(
      (b) => b.more && (p.kind === "detail" || p.entries?.some((e) => e.id === b.id)),
    ))
      add(
        read,
        { id: opaque(seed, "book", b.id) },
        ["after"],
        b.title + " " + bookPosition(b.position) + " " + b.question,
        { book: b.id, id: b.material_id, part: b.video_part, title: b.title },
        String(b.position),
        { ...JSON.parse(b.evidence), ["book:" + b.id]: b.version },
      );
    if (p.kind === "detail") {
      if (bili || p.material) {
        add(bili ? "bili_save_subtitles" : "heybox_save_article", {}, ["question"], "给当前资料存一枚书签");
        if (!books.length) add(read, {}, ["after"], "现在开始读这一份资料");
      }
      add(bili ? "bili_read_comments" : "heybox_read_comments", {}, [], "查看第一页评论", { page: 1 });
      if (bili && p.nextOffset !== -1)
        add("bili_view_storyboard", {}, [], "查看分镜", { offset: p.nextOffset ?? 0 });
      for (const e of p.entries ?? [])
        if (e.part && e.part !== p.part)
          add("bili_open_video", { id: opaque(seed, "part", e.id), part: e.part }, [], e.label, {
            id: e.id,
            part: e.part,
          });
    }
  }
  if (p.kind === "comments") {
    if (p.nextPage)
      add(bili ? "bili_read_comments" : "heybox_read_comments", {}, [], "下一页评论", { page: p.nextPage });
    if (bili)
      for (const e of p.entries ?? [])
        add("bili_read_replies", { root: opaque(seed, "root", e.id) }, [], e.label, { root: e.id, page: 1 });
  }
  if (bili && p.kind === "replies" && p.nextPage)
    add("bili_read_replies", { root: opaque(seed, "root", p.root!) }, [], "下一页楼内回复", {
      root: p.root,
      page: p.nextPage,
    });
}
export async function mediaAction(
  t: Acting,
  o: Option,
  args: Record<string, any>,
  device: string,
  app: string,
  site: Site,
): Promise<Receipt> {
  const history = stack(t.state, device, app),
    p = history.at(-1)!,
    name = o.entry,
    d = o.data as Record<string, any>;
  const show = (page: Page, replace = false) =>
    showPage(
      t.state,
      device,
      app,
      { ...page, refs: { ...(d.fromQQ ? {} : p.refs), ...o.refs } },
      replace ? "replace" : "push",
    );
  if (name.endsWith("_back")) {
    const prior = back(t.state, device, app);
    return { text: "回到 " + (prior.title ?? prior.query ?? prior.kind) + "。" };
  }
  if (name.endsWith("_list_bookmarks")) {
    const page = args.page ?? 1,
      receipt = await bookmarks(t, page, site);
    show(
      { kind: "bookmarks", page, entries: receipt.candidates?.map((c) => ({ id: c.id, label: c.label })) },
      p.kind === "bookmarks",
    );
    return receipt;
  }
  const material: ReadRequest = {
    source: site,
    action: site === "bili" ? "subtitles" : "open",
    id: d.id ?? p.id,
    page: d.part ?? p.part ?? 1,
  };
  if (
    name.endsWith("_read_subtitles") ||
    name.endsWith("_read_article") ||
    name.endsWith("_save_article") ||
    name.endsWith("_save_subtitles")
  ) {
    const reading = name.includes("_read_");
    const result = d.book
      ? await startReading(t, d.book, args.after)
      : await saveReading(t, material, args.question ?? "", reading ? { after: args.after } : undefined, {
          ...p.refs,
          ...o.refs,
        });
    if (result.ref && p.kind !== "detail")
      show({ kind: "detail", id: material.id, part: material.page, title: d.title, material: true });
    return result;
  }
  const actions: Partial<Record<EntryName, ReadRequest["action"]>> = {
    bili_browse_feed: "browse",
    heybox_browse_feed: "browse",
    bili_search_videos: "search",
    heybox_search_feed: "search",
    bili_open_video: "open",
    heybox_open_post: "open",
    bili_list_history: "history",
    bili_list_watch_later: "watch_later",
    bili_read_comments: "comments",
    heybox_read_comments: "comments",
    bili_read_replies: "comments",
    bili_view_storyboard: "frames",
  };
  const action = actions[name]!;
  if (d.query && d.query !== args.query) throw Error("翻页须沿用原查询");
  const request: ReadRequest = {
    source: site,
    action,
    id: d.id ?? p.id,
    query: args.query,
    page: action === "open" ? (d.part ?? 1) : action === "frames" ? p.part : (d.page ?? args.page ?? 1),
    root: d.root,
    offset: d.offset,
    cursor: d.cursor,
  };
  if (action === "browse" && site === "bili" && !env.BILI_COOKIE)
    return { text: "B 站账号" + readingFailure("needs_login") + "。", query: true };
  // Personalized recommendations must use the resident credential, including in public and friend views.
  const r = await (t.mediaRead ? t.mediaRead(request) : readOnDevice(t, request));
  const items = r.items.slice(0, 8);
  const summary = [
    r.status === "ok" ? readingLevel(t, r.level) : readingFailure(r.status),
    r.coverage,
    ...items.map(
      (i) =>
        i.title +
        (i.playback ? " " + JSON.stringify(i.playback) : "") +
        ((action === "open" && r.level !== "article") ||
        (site === "heybox" && ["browse", "search"].includes(action))
          ? " " + i.body.slice(0, 240)
          : ""),
    ),
    ...(r.comments ?? []).map((c) => c.id + "（上级 " + c.parent + "） " + c.text),
    r.filteredCount !== undefined ? "已过滤 " + r.filteredCount + " 条" : "",
  ].filter(Boolean);
  const result = () => ({
    text: summary.join("\n"),
    query: true,
    refs: { ...(d.fromQQ ? {} : p.refs), ...o.refs },
  });
  if (
    ["browse", "search", "history", "watch_later"].includes(action) &&
    ["ok", "no_results"].includes(r.status)
  ) {
    const kind = action === "browse" ? "feed" : action;
    show(
      {
        kind,
        query: request.query,
        page: request.page,
        nextPage: r.nextPage,
        cursor: r.nextCursor,
        entries: items.map((i) => ({ id: i.id, label: i.title, part: i.playback?.page })),
      },
      p.kind === kind,
    );
  } else if (action === "open" && r.status === "ok" && items.length) {
    t.life.device = device;
    setScreen(t.state, device, app);
    if (d.fromQQ) showPage(t.state, device, app, { kind: "home" }, "reset");
    show(
      {
        kind: "detail",
        id: r.resolved?.id ?? items[0].id,
        part: r.resolved?.page ?? request.page,
        title: items[0].title,
        material: r.level === "article",
        entries: r.parts?.map((part) => ({ id: items[0].id, part: part.page, label: part.title })),
      },
      !d.fromQQ && p.kind === "detail",
    );
    if (site === "heybox")
      summary.push(r.level === "article" ? "已取得正文，可分段阅读。" : "本帖只取得摘要。");
  } else if (action === "comments" && ["ok", "no_visible_comments", "comments_closed"].includes(r.status)) {
    const kind = d.root ? "replies" : "comments";
    show(
      {
        kind,
        id: p.id,
        part: p.part,
        title: p.title,
        root: d.root,
        page: request.page,
        nextPage: r.nextPage,
        entries: r.comments
          ?.filter((c) => c.parent === "0")
          .map((c) => ({ id: c.id, label: c.text.slice(0, 80) })),
      },
      p.kind === kind,
    );
  } else if (action === "frames") {
    if (r.frames?.length)
      summary.push(r.level === "storyboard_viewed" ? r.items[0].body : "已取得分镜索引，尚无画面解读。");
    show(
      { ...p, nextOffset: r.atEnd || !r.frames?.length ? -1 : (request.offset ?? 0) + r.frames.length },
      true,
    );
  }
  recordObjectReading(t, request, r);
  return {
    ...result(),
    ...(action === "open" && r.status === "ok" && items.length ? { ref: r.resolved?.id ?? items[0].id } : {}),
  };
}
