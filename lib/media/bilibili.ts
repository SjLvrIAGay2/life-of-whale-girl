import { texts } from "../../config/texts.ts";
import { numbers } from "../../config/numbers.ts";
import { links } from "../../config/links.ts";
import {
  isBiliAccountRead,
  historyCursor,
  type ReadRequest,
  type Story,
  type Observation,
  type Network,
} from "./reading.ts";
import { plain } from "./network.ts";
import {
  bili,
  biliURL,
  biliItem,
  episodeURL,
  episodeId,
  videoId,
  biliEpisode,
  biliVideoPart,
} from "./bilibili-video.ts";
import { readSubtitles } from "./bilibili-subtitles.ts";
import { sharedLink } from "./shared-link.ts";

function normalizeName(name: string) {
  return name.normalize("NFKC").replace(/[\p{Cf}\s]/gu,"").replace(/鯨/g,"鲸").replace(/魚/g,"鱼");
}
export function usableName(raw: unknown, replies?: unknown, threshold=numbers.defaults.biliRepliesThreshold,
                           filteredChars=texts.defaults.biliFilteredNameChars) {
  if (typeof raw !== "string") return false;
  const n = normalizeName(raw);
  if (!n) return false;
  if (!Array.from(normalizeName(filteredChars)).some(c => n.includes(c))) return true;
  const count = typeof replies === "string" && /^\d+$/.test(replies) ? Number(replies) : replies;
  return typeof count === "number" && Number.isSafeInteger(count) && count > threshold;
}
function replyPage(data: any, n=numbers.defaults, filteredChars=texts.defaults.biliFilteredNameChars) {
  const filtered = new Set<string>();
  const seen = new Set<string>();
  const out: NonNullable<Observation["comments"]> = [];
  function visit(row: any) {
    if (!row || typeof row !== "object") return;
    const id = String(row.rpid_str ?? row.rpid ?? "");
    if (!id) return;
    // rcount is the count shown in Bilibili's “共…条回复”. Older rows may provide only count.
    if (!usableName(row.member?.uname, row.rcount ?? row.count,n.biliRepliesThreshold,filteredChars)) filtered.add(id);
    else if (!seen.has(id)) {
      const body = plain(row.content?.message, 350).replace(
        /^回复\s*@[^:：]{1,64}[:：]\s*/,
        "",
      );
      if (body) {
        seen.add(id);
        out.push({
          id,
          parent: String(row.parent_str ?? row.parent ?? 0),
          text: body,
        });
      }
    }
    if (Array.isArray(row.replies)) row.replies.forEach(visit);
  }
  [
    data?.root,
    data?.upper?.top,
    ...(data?.top_replies ?? []),
    ...(data?.replies ?? []),
  ].forEach(visit);
  return {comments:out.slice(0,n.biliCommentCount), filteredCount:[...filtered].filter(id=>!seen.has(id)).length};
}
export function cleanReplies(data: any) {
  return replyPage(data).comments;
}

function accountVideo(row: any, history: boolean): Story[] {
  const entry = history ? row?.history : row;
  if (!entry) return [];
  const episode = Number.isSafeInteger(entry.epid) && entry.epid > 0 ? "ep" + entry.epid : undefined;
  const id = videoId.test(entry.bvid) ? entry.bvid : episode;
  if (!id) return [];
  const viewedPart = history ? entry : row.pages?.find((p: any) => p.cid === row.cid);
  const page = viewedPart?.page;
  const link = new URL(id === episode ? episodeURL(id) : biliURL(id));
  if (id !== episode && Number.isInteger(page) && page > 1) link.searchParams.set("p", String(page));
  const playback: NonNullable<Story["playback"]> = {};
  if (Number.isInteger(page) && page > 0) playback.page = page;
  if (viewedPart?.part) playback.part = plain(viewedPart.part, 180);
  if (history && Number.isSafeInteger(row.view_at)) playback.viewedAt = row.view_at;
  if (!history && Number.isSafeInteger(row.add_at)) playback.addedAt = row.add_at;
  if (Number.isSafeInteger(row.progress) && row.progress >= 0) playback.seconds = row.progress;
  if (Number.isSafeInteger(row.duration) && row.duration >= 0) playback.duration = row.duration;
  if (row.progress === -1 || row.is_finish === 1) playback.finished = true;
  return [{ id, title: plain(row.title, 160), url: link.href, body: "", playback }];
}
async function readBiliList(q: ReadRequest, net: Network): Promise<Observation> {
  if (!net.biliCookie?.trim()) throw Error("needs_login");
  const history = q.action === "history", size = numbers.read(net.overrides).biliListCount;
  const page = Math.max(1, Math.min(numbers.defaults.mediaPageMax, Math.trunc(q.page ?? 1)));
  const params: Record<string, string> = { ps: String(size) };
  if (history) {
    params.type = "archive";
    if (q.cursor) {
      const cursor = historyCursor.safeParse(q.cursor);
      if (!cursor.success) throw Error("invalid_cursor");
      for (const [k, v] of Object.entries(cursor.data)) params[k] = String(v);
    } else if (page > 1) throw Error("history_cursor_required");
  } else params.pn = String(page);
  const d = await bili(history ? "/x/web-interface/history/cursor" : "/x/v2/history/toview/web", params, net);
  if (!d || (d.list !== null && !Array.isArray(d.list))) throw Error("invalid_account_list");
  const rows = d.list ?? [];
  const result: Observation = { level: q.action, status: "ok", items: rows.slice(0, size).flatMap((r: unknown) => accountVideo(r, history)) };
  if (history && rows.length >= size) {
    const next = historyCursor.safeParse(d.cursor);
    if (next.success && (next.data.max !== q.cursor?.max || next.data.view_at !== q.cursor?.view_at || next.data.business !== q.cursor?.business))
      result.nextCursor = next.data;
  }
  if (!history && page * size < d.count && rows.length && page < numbers.defaults.mediaPageMax) result.nextPage = page + 1;
  return result;
}


export async function readBili(q: ReadRequest, net: Network): Promise<Observation> {
  if (typeof q.id==="string" && /^https:\/\/b23\.tv\/[a-zA-Z0-9]+\/?$/.test(q.id)) {
    const redirect=await (net.request??fetch)(q.id,{redirect:"manual",signal:AbortSignal.timeout(6000)});
    await redirect.body?.cancel();
    const location=redirect.headers.get("location");
    const resolved=location && sharedLink(new URL(location,q.id).href);
    if (redirect.status<300 || redirect.status>=400 || !resolved || resolved.source!=="bili" || !/^(BV|ep)/.test(resolved.id??"")) throw Error("invalid_video_link");
    q={...q,id:resolved.id,page:q.page??resolved.page};
    const observation=await readBili(q,net);
    return {...observation,resolved:{id:resolved.id!,page:q.page}};
  }
  if (isBiliAccountRead(q)) return readBiliList(q, net);
  if (q.action === "subtitles") return readSubtitles(q, net);
  const n=numbers.read(net.overrides);
  const page = String(q.page ?? 1);
  if (q.action === "search" || q.action === "browse") {
    const search = q.action === "search";
    if(!search && net.requireBiliAccount){
      if(!net.biliCookie?.trim() || !(await bili("/x/web-interface/nav",{},net)).isLogin)throw Error("needs_login");
    }
    const data = search
      ? await bili(
          "/x/web-interface/wbi/search/type",
          {
            keyword: (q.query || texts.read(net.overrides).searchTopic).slice(0, 60),
            search_type: "video",
            page,
          },
          net,
          true,
        )
      : await bili(
          "/x/web-interface/index/top/feed/rcmd",
          { ps: String(n.biliListCount), fresh_idx: page, version: "1" },
          net,
        );
    const items:Story[]=(data.result ?? data.item ?? []).filter((x:any)=>videoId.test(x.bvid)).slice(0,n.biliListCount).map(biliItem);
    return {level:"title",status:items.length?"ok":"no_results",items,nextPage:items.length && Number(page)<numbers.defaults.mediaPageMax?Number(page)+1:undefined};
  }
  if (q.action === "open" && q.id && episodeId.test(q.id)) {
    const { season, episode } = await biliEpisode(q.id, net);
    return { level: "metadata", status: "ok", items: [{
      id: q.id, url: episodeURL(q.id), title: plain(episode.share_copy || episode.long_title || season.title, 160), body: plain(season.evaluate),
    }] };
  }
  const { bvid, cid, aid, item, parts } = await biliVideoPart(q, net);
  if (q.action === "comments") {
    const param: Record<string, string> = {
      oid: String(aid),
      type: "1",
      pn: page,
      ps: "16",
      sort: "2",
    };
    if (q.root) {
      if (!/^\d{1,20}$/.test(q.root)) throw Error("invalid_root");
      param.root = q.root;
    }
    const data = await bili(
      q.root ? "/x/v2/reply/reply" : "/x/v2/reply",
      param,
      net,
    );
    const {comments,filteredCount} = replyPage(data,n,texts.read(net.overrides).biliFilteredNameChars);
    const total = data.page?.count, size = data.page?.size || 16;
    const atEnd = Number.isInteger(total) ? Number(page)*size >= total : !data.replies?.length;
    return {
      level: "filtered_comments", filteredCount, atEnd,
      nextPage: !atEnd && Number(page)<numbers.defaults.mediaPageMax ? Number(page)+1 : undefined,
      status: comments.length
        ? "ok"
        : data.replies == null
          ? "unavailable"
          : "no_visible_comments",
      items: [item],
      comments,
    };
  }
  if (q.action === "frames") {
    const d = await bili("/x/player/videoshot", { bvid, cid, index: "1" }, net);
    const frames = (d.image ?? [])
        .map((v: string) => new URL(v, links.defaults.biliSite))
        .filter(
          (u: URL) =>
            u.protocol === "https:" && /(^|\.)hdslb\.com$/.test(u.hostname),
        )
        .map(String),
      start = Math.max(0,Math.min(numbers.defaults.mediaOffsetMax,Math.floor(q.offset??0)));
    if (!frames[start]) return {level:"metadata",status:frames.length?"end_of_frames":"no_frames",items:[item]};
    return {level:"storyboard_available",status:"ok",items:[item],frames:frames.slice(start,start+2),atEnd:start+2>=frames.length,nextOffset:start+Math.min(2,frames.length-start)};
  }
  return { level: "metadata", status: "ok", items: [item],parts };
}
