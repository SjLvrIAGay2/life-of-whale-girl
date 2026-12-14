import { texts } from "../../config/texts";
import { levelKeys, readingFailure } from "../../config/texts/reading";
import { env } from "cloudflare:workers";
import { all, one, stmt } from "../../db/connection";
import { readWithDesk } from "../media-bridge";
import type { ReadRequest } from "../media/reading";
import { sharedLink } from "../media/shared-link";
import { record } from "../activities";
import { hhmm, serial, type Acting, type Receipt } from "./awake";
import { numbers } from "../../config/numbers";
import { fragments } from "./context";

type Book = {
  id: string;
  scope: string;
  title: string;
  source: string;
  question: string;
  level: string;
  position: number;
  continuation: string | null;
};
type Page = { body: string; duration: number };
export function network(t: Acting) {
  return { overrides: t.state.config, biliCookie: env.BILI_COOKIE, heyCookie: env.HEYBOX_COOKIE };
}
export function readingLevel(t: Acting, level: string) {
  return texts.read(t.state.config)[levelKeys[level]] ?? level;
}
export function bookPosition(position: number) {
  return position ? "第 " + position + " 段末" : "尚未开始";
}
export async function bookmarks(t: Acting, page: number, site?:ReadRequest["source"]): Promise<Receipt> {
  const rows = await all<Book & {version:number; evidence:string}>(
    `SELECT b.*,s.version FROM life_bookmarks b JOIN sources s ON s.id='book:'||b.id AND s.status='active'
     WHERE b.scope IN ('public',?) AND refs_current(b.evidence) AND (?::text IS NULL OR b.site=?) ORDER BY b.ordinal DESC LIMIT 6 OFFSET ?`,
    t.life.scope,site??null,site??null,
    (page - 1) * 6,
  );
  const entries = rows.map(b => ({
    text: b.id + "《" + b.title + "》" + bookPosition(b.position) + "。" +
      (b.question ? "书签上写着：" + b.question : ""),
    refs: { ...JSON.parse(b.evidence), ["book:" + b.id]: b.version },
  }));
  return {
    candidates:rows.map((b,i)=>({kind:"book",id:b.id,label:b.title,type:site,refs:entries[i].refs})),
    ...fragments(entries, "这一页没有书签。"),
    query: true,
  };
}
export async function findReading(
  t: Acting,
  source: ReadRequest["source"],
  query: string | undefined,
  page: number,
): Promise<Receipt> {
  const r = await readWithDesk({ source, action: query ? "search" : "browse", query, page }, network(t));
  if (r.status !== "ok") {
    if (r.status === "no_results") return { text: "这一页没有匹配的标题，可以换关键词或来源。", query: true };
    throw Error(readingFailure(r.status));
  }
  return {
    text: "看到的标题（还没读正文）。可以选本页条目继续查看。\n" +
      r.items.slice(0, 8).map((s) => s.id + "《" + s.title.slice(0, 100) + "》").join("\n"),
    query: true,
  };
}
async function fetchPassages(t: Acting, request: ReadRequest) {
  const r = await (t.mediaRead?t.mediaRead(request):readWithDesk(request,network(t)));
  const story = r.items[0];
  if (r.status === "end_of_article" || r.status === "end_of_subtitles") return { ended: true } as const;
  if (r.status === "no_subtitles") return { unavailable: "这条视频没有可读字幕。" } as const;
  if (r.status !== "ok") throw Error(readingFailure(r.status));
  if (!story?.body || !["article", "subtitles"].includes(r.level))
    return { unavailable: "这次只取到 " + readingLevel(t, r.level) + "，没有可续读的正文。" } as const;
  const n = numbers.read(t.state.config);
  const passage = new RegExp(`[\\s\\S]{1,${n.passageChars}}`, "gu");
  const parts = story.body
    .split(/\n+/u)
    .flatMap((line) => line.trim().match(passage) ?? [])
    .filter(Boolean);
  if (!parts.length) return { unavailable: "没有读到正文。" } as const;
  const next =
    r.nextOffset !== undefined && r.nextOffset > (request.offset ?? 0) && !r.atEnd
      ? { ...request, offset: r.nextOffset }
      : null;
  const duration = (body: string) => Math.max(n.minimumReadingSeconds, Math.ceil(Array.from(body).length / n.readingCharsPerSecond)) * 1000;
  return { story, next, level: r.level, pages: parts.map((body) => ({ body, duration: duration(body) })) } as const;
}
function storePassages(id: string, first: number, pages: Page[]) {
  return pages.map((p, i) => stmt("INSERT INTO life_passages VALUES(?,?,?,?)", id, first + i, p.body, p.duration));
}
export async function saveReading(t: Acting, request: ReadRequest, question: string, readNow?:{after?:string}, evidence:Record<string,number>={}): Promise<Receipt> {
  if (request.id) {
    const book = await one<{ id: string; title: string; position: number; version: number; evidence: string }>(`
      SELECT b.id,b.title,b.position,s.version,b.evidence FROM life_bookmarks b
      JOIN sources s ON s.id='book:'||b.id AND s.status='active'
      WHERE b.scope=? AND b.site=? AND b.material_id=? AND b.video_part=? AND refs_current(b.evidence)
        AND (?::text='' OR b.question=?)
      ORDER BY b.position DESC,b.ordinal DESC LIMIT 1`, t.life.scope, request.source, request.id, request.page ?? 1, question, question);
    if (book) {
      if (readNow) return startReading(t, book.id, readNow.after);
      const refs = { ...JSON.parse(book.evidence), ["book:" + book.id]: book.version };
      return { text: "已有《" + book.title + "》的书签 " + book.id + "，" + bookPosition(book.position) + "。",
        candidates: [{ kind: "book", id: book.id, label: book.title, type: request.source, refs }], refs, query: true };
    }
  }
  const fetched = await fetchPassages(t, request);
  if (fetched.ended) return { text: "资料已到末尾，没有新的段落可以加入书签。", query: true };
  if (fetched.unavailable !== undefined) return { text: fetched.unavailable, status: "skipped", query: true };
  const book = await serial(t, "B");
  const url=new URL(fetched.story.url);
  if(request.source==="bili" && (request.page??1)>1) url.searchParams.set("p",String(request.page));
  t.writes.push(
    stmt(
      "INSERT INTO life_bookmarks(id,scope,title,source,question,position,continuation,level,site,material_id,video_part,evidence) VALUES(?,?,?,?,?,0,?,?,?,?,?,?)",
      book,
      t.life.scope,
      fetched.story.title.slice(0, 140),
      url.href,
      question,
      fetched.next ? JSON.stringify(fetched.next) : null,
      fetched.level,request.source,request.id,request.page??1,JSON.stringify(evidence),
    ),
    ...storePassages(book, 1, fetched.pages),
  );
  if (readNow) return beginPassage(t,{id:book,title:fetched.story.title,scope:t.life.scope,source:url.href,level:fetched.level},1,fetched.pages[0],readNow.after);
  return { candidates:[{kind:"book",id:book,label:fetched.story.title,type:request.source}],text: "《" + fetched.story.title + "》放在 " + book + "，还在开头。", ref: book };
}
export async function startReading(t: Acting, id: string, after?: string): Promise<Receipt> {
  const book = await one<Book>(
    `SELECT b.* FROM life_bookmarks b JOIN sources s ON s.id='book:'||b.id AND s.status='active'
      WHERE b.id=? AND b.scope IN ('public',?) AND refs_current(b.evidence)`,
    id,
    t.life.scope,
  );
  if (!book) throw Error("当前视图找不到这枚书签，请重新查看书签列表");
  const part = book.position + 1;
  let page = await one<Page>("SELECT body,duration FROM life_passages WHERE book=? AND part=?", id, part);
  const continuation: ReadRequest | null = !page && book.continuation ? JSON.parse(book.continuation) : null;
  if (continuation) {
    const fetched = await fetchPassages(t, continuation);
    if (fetched.unavailable !== undefined) return { text: fetched.unavailable, status: "skipped", query: true };
    t.writes.push(stmt("UPDATE life_bookmarks SET continuation=? WHERE id=?", fetched.next ? JSON.stringify(fetched.next) : null, id));
    if (!fetched.ended) {
      t.writes.push(...storePassages(id, part, fetched.pages));
      page = fetched.pages[0];
    }
  }
  if (!page)
    return { text: "《" + book.title + "》已读到末尾，书签位置为" + bookPosition(book.position) + "。", query: true };
  return beginPassage(t,book,part,page,after);
}
async function beginPassage(t:Acting,book:Pick<Book,"id"|"title"|"source"|"scope"|"level">,part:number,page:Page,after?:string):Promise<Receipt> {
  const id=book.id;
  t.now = Math.max(t.now,t.clock());
  const until = t.now + page.duration;
  t.life.pause = {
    kind: "reading",
    start: t.now,
    until,
    scope: book.scope,
    book: id,
    part,
    after,
    afterScope: t.life.scope,
  };
  t.state.nextAt = until;
  // A bookmark lookup or a QQ notification does not create a second public reading activity.
  const visibility = book.scope === "public" ? (t.state.sharing ?? "detail") : "hidden";
  const activity =
    t.state.currentActivity &&
    (await one<{ detail: string }>("SELECT detail FROM activities WHERE id=? AND visibility=?", t.state.currentActivity,visibility));
  if (activity && JSON.parse(activity.detail).readingTarget === id)
    t.writes.push(stmt("UPDATE activities SET until=? WHERE id=?", until, t.state.currentActivity));
  else
    record(
      t,
      {
        kind: "reading",
        source: sharedLink(book.source)?.source ?? (book.level === "article" ? "heybox" : "bili"),
        action: book.level === "subtitles" ? "subtitles" : "open",
        level: "title",
        items: [{ id, title: book.title, url: book.source, body: "" }],
      },
      visibility,
      undefined,
      id,
    );
  return { text: "从 " + id + " 开始读第 " + part + " 段，预计 " + hhmm(until) + " 读到段尾。", ref: id };
}
export async function finishReading(t: Acting) {
  const p = t.life.pause!;
  const row = await one<{ body: string; title: string; source: string; level: string; version:number; evidence:string }>(
    `SELECT p.body,b.title,b.source,b.level,b.evidence,s.version FROM life_passages p JOIN life_bookmarks b ON b.id=p.book
    JOIN sources s ON s.id='book:'||b.id AND s.status='active' WHERE p.book=? AND p.part=? AND refs_current(b.evidence) AND b.position=? AND b.scope=?`,
    p.book,
    p.part,
    p.part! - 1,
    p.scope,
  );
  if (!row) return {text:"阅读中断，书签或来源已变化。",status:"failed" as const};
  t.writes.push(stmt("UPDATE life_bookmarks SET position=? WHERE id=?", p.part, p.book));
  if (t.state.currentActivity)
    t.writes.push(
      stmt(
        `UPDATE activities SET detail=jsonb_set(jsonb_set(jsonb_set(jsonb_set(detail,
    '{detail,level}',to_jsonb(?::text)),'{detail,items,0,body}',to_jsonb(?::text)),
    '{detail,offset}',to_jsonb(?::integer)),'{detail,coverage}',to_jsonb(?::text))
    WHERE id=? AND detail->>'readingTarget'=? AND visibility=?`,
        row.level,
        row.body,
        p.part,
        "第 " + p.part + " 段末",
        t.state.currentActivity,
        p.book,
        p.scope === "public" ? (t.state.sharing ?? "detail") : "hidden",
      ),
    );
  return {
    text:
      "阅读回执 · " +
      hhmm(p.until) +
      " 读完《" +
      row.title +
      "》第 " +
      p.part +
      " 段。" +
      p.book +
      " 停在段末。\n原文：" +
      row.body,
    reading: { book: p.book!, part: p.part! },
    perception:true,perceivedText:row.title+"\n"+row.body,refs:{...JSON.parse(row.evidence),["book:"+p.book]:row.version},
    memory: { kind: "observation", source: row.source,evidence:["book:"+p.book] },
  };
}
