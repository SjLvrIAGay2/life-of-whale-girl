import { numbers } from "../../config/numbers.ts";
import { links } from "../../config/links.ts";
import { createHash } from "node:crypto";
import type { ReadRequest, Story, Network } from "./reading.ts";
import { plain, read } from "./network.ts";

const wbiOrder = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61,
  26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36,
  20, 34, 44, 52,
];
let keyCache: { until: number; key: string } | undefined;
export async function bili(
  path: string,
  args: Record<string, string>,
  net: Network,
  sign = false,
) {
  const base = links.defaults.biliApi;
  const headers: Record<string, string> = {
    Referer: links.defaults.biliSite + "/",
  };
  if (net.biliCookie) headers.Cookie = net.biliCookie;
  if (sign) {
    if (!keyCache || keyCache.until < Date.now()) {
      const v = JSON.parse(
        await read(new URL("/x/web-interface/nav", base), net, headers),
      ).data?.wbi_img;
      if (!v) throw Error("signature_unavailable");
      const keys = [v.img_url, v.sub_url]
        .map((x) => String(x).split("/").pop()!.split(".")[0])
        .join("");
      keyCache = {
        key: wbiOrder
          .map((i) => keys[i])
          .join("")
          .slice(0, 32),
        until: Date.now() + numbers.defaults.wbiCacheMs,
      };
    }
    args = { ...args, wts: String(Math.floor(Date.now() / 1000)) };
    const canonical = Object.keys(args)
      .sort()
      .map(
        (k) =>
          encodeURIComponent(k) +
          "=" +
          encodeURIComponent(args[k].replace(/[!'()*]/g, "")),
      )
      .join("&");
    args.w_rid = createHash("md5")
      .update(canonical + keyCache.key)
      .digest("hex");
  }
  const url = new URL(path, base);
  url.search = new URLSearchParams(args).toString();
  const v = JSON.parse(await read(url, net, headers));
  if (v.code !== 0)
    throw Error(
      v.code === 12002
        ? "comments_closed"
        : v.code === -101
          ? "needs_login"
          : [-412, -352].includes(v.code)
            ? "rate_limited"
            : "bili_" + v.code,
    );
  return v.data ?? v.result;
}
export const biliURL = (bv: string) => links.defaults.biliSite + "/video/" + bv;
export const biliItem = (x: any): Story => ({
  id: x.bvid,
  title: plain(x.title, 120),
  url: biliURL(x.bvid),
  body: plain(x.desc ?? x.description, 450),
});
export const episodeURL = (id: string) => links.defaults.biliSite + "/bangumi/play/" + id;
export const episodeId = /^ep[1-9]\d{0,15}$/;
export const videoId = /^BV[0-9A-Za-z]{10}$/;
export async function biliEpisode(id: string, net: Network) {
  const season = await bili("/pgc/view/web/season", { ep_id: id.slice(2) }, net);
  const episodes = [...(season?.episodes ?? []), ...(season?.section ?? []).flatMap((s: any) => s.episodes ?? [])];
  const episode = episodes.find(e => "ep" + e.id === id);
  if (!episode) throw Error("episode_not_found");
  return { season, episode };
}

export async function biliVideoPart(q: ReadRequest, net: Network) {
  let bvid = q.id ?? "";
  const page = q.page ?? 1;
  const episode = episodeId.test(bvid) ? (await biliEpisode(bvid, net)).episode : undefined;
  if (episode) bvid = episode.bvid ?? "";
  if (!videoId.test(bvid)) throw Error("invalid_video");
  const video = await bili("/x/web-interface/wbi/view", { bvid }, net, true);
  const part = video.pages?.[page - 1];
  if (q.action !== "comments" && page > 1 && !part?.cid) throw Error("part_not_found");
  const cid = (q.action === "subtitles" && page === 1 ? episode?.cid : undefined) ?? part?.cid ?? video.cid;
  return { bvid, cid: String(cid), aid: video.aid, item: biliItem(video), parts:(video.pages??[]).slice(0,numbers.defaults.mediaPageMax).map((p:any,i:number)=>({page:i+1,title:plain(p.part,120)})) };
}
