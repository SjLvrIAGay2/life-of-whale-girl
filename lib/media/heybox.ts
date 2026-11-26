import { services } from "../../config/operator/services.ts";
import { numbers } from "../../config/numbers.ts";
import { links } from "../../config/links.ts";
import { hkey } from "../heybox-sign.mjs";
import type { ReadRequest, Story, Observation, Network } from "./reading.ts";
import { plain, read } from "./network.ts";

let heyboxDeviceId: string | undefined;

async function hey(path: string, args: Record<string, string>, net: Network) {
  const url = new URL(path, links.defaults.heyboxApi);
  const time = Math.floor(Date.now() / 1000),
    nonce = crypto.randomUUID().replace(/-/g, "").toUpperCase();
  url.search = new URLSearchParams({
    ...services.heybox,
    device_id: heyboxDeviceId ??= crypto.randomUUID().replace(/-/g, ""),
    ...args,
    hkey: hkey(path, time, nonce),
    _time: String(time),
    nonce,
  }).toString();
  const headers: Record<string, string> = {
    Referer: links.defaults.heyboxSite + "/",
    Origin: links.defaults.heyboxSite,
  };
  if (net.heyCookie) headers.Cookie = net.heyCookie;
  const v = JSON.parse(await read(url, net, headers));
  if (v.status !== "ok")
    throw Error(
      v.status === "show_captcha"
        ? "captcha"
        : plain(v.status, 40) || "unavailable",
    );
  return v.result;
}
const heyShare = (id: string) =>
  links.defaults.heyboxApi + "/v3/bbs/app/api/web/share?link_id=" +
  encodeURIComponent(id);
export async function readHey(q: ReadRequest, net: Network): Promise<Observation> {
  const n=numbers.read(net.overrides);
  if (q.action === "browse" || q.action === "search") {
    const start=q.page??1, query=q.query?.trim().toLowerCase();
    const last=Math.min(numbers.defaults.mediaPageMax,start+(q.action==="search" && query ? n.heySearchPages-1 : 0));
    let checked=0;
    for(let page=start;page<=last;page++) {
      const data=await hey("/bbs/app/feeds",{offset:String((page-1)*n.heyFeedCount),limit:String(n.heyFeedCount),pull:"0",dw:"604"},net);
      const links=Array.isArray(data.links)?data.links:[];
      const items:Story[]=[];
      for(const link of links) {
        let id;
        try { id=new URL(link.share_url).searchParams.get("link_id"); } catch { continue; }
        if(!id || !/^[\da-f]{1,32}$/i.test(id)) continue;
        checked++;
        const title=plain(link.title,120),body=plain(link.description);
        if(!query || (title+" "+body).toLowerCase().includes(query)) items.push({id,title,body,url:heyShare(id)});
      }
      const atEnd=links.length<n.heyFeedCount || data.has_more===false || page===numbers.defaults.mediaPageMax;
      if(items.length || atEnd || page===last) return {level:"feed",status:items.length?"ok":"no_results",items,atEnd,
        nextPage:atEnd?undefined:page+1,coverage:"推荐流第 "+(page===start?start:start+"–"+page)+" 页，检查了 "+checked+" 条帖子"};
    }
    throw Error("invalid_page");
  }
  if (!/^[\da-f]{1,32}$/i.test(q.id ?? "")) throw Error("invalid_post");
  const d = await hey(
    "/bbs/app/link/tree",
    {
      link_id: q.id!,
      page: String(q.page ?? 1),
      is_first: (q.page ?? 1) === 1 ? "1" : "0",
      index: "1",
      owner_only: "0",
      offset: String(((q.page ?? 1)-1)*n.heyThreadCount),
      limit: String(n.heyThreadCount),
      sort_filter: "hot",
    },
    net,
  );
  const link = d.link;
  if (!link) throw Error("unavailable");
  let body = "";
  try {
    const blocks = JSON.parse(link.text);
    if (Array.isArray(blocks))
      body =
        plain(blocks.map((b: any) => b.text ?? "").join(" "), Number.MAX_SAFE_INTEGER);
  } catch {
    body = plain(link.text, Number.MAX_SAFE_INTEGER) || body;
  }
  const item = {
    id: q.id!,
    title: plain(link.title, 120),
    body: body ? body.slice(q.offset ?? 0,(q.offset ?? 0)+n.heyArticleChars) : plain(link.description, 1000),
    url: heyShare(q.id!),
  };
  const comments = (d.comments ?? [])
    .flatMap((g: any) =>
      (g.comment ?? [])
        .filter((c: any) => c.user?.username)
        .map((c: any) => ({
          id: String(c.commentid),
          parent: String(c.rootid ?? 0),
          text: plain(c.text, 280),
        })),
    )
    .slice(0, n.heyCommentCount);
  return {
    level: q.action === "comments" && comments.length ? "discussion" : q.action === "open" && body ? "article" : "metadata",
    status: q.action==="comments" && !comments.length ? "no_visible_comments" : body && q.action==="open" && (q.offset??0)>=body.length ? "end_of_article" : "ok",
    items: [item],
    ...(q.action === "comments" ? {comments,atEnd:(d.comments?.length??0)<n.heyThreadCount,nextPage:(d.comments?.length??0)>=n.heyThreadCount && (q.page??1)<numbers.defaults.mediaPageMax?(q.page??1)+1:undefined} :
      body ? {nextOffset:(q.offset??0)+item.body.length,atEnd:(q.offset??0)+item.body.length>=body.length} : {}),
  };
}
