import { numbers } from "../../config/numbers.ts";
import type { ReadRequest } from "./reading.ts";

export function sharedLink(text: string): ReadRequest | undefined {
  const match = text.match(/https:\/\/[^\s<>「」“”，。！？]+/);
  if (!match) return;
  try {
    const url = new URL(match[0]);
    if (url.username || url.password || url.port) return;
    if (url.hostname==="b23.tv" && /^\/[a-zA-Z0-9]+\/?$/.test(url.pathname)) return {source:"bili",action:"open",id:url.origin+url.pathname};
    if (["www.bilibili.com", "m.bilibili.com"].includes(url.hostname)) {
      const id = url.pathname.match(/(?:BV[\da-zA-Z]{10}|ep[1-9]\d{0,15})(?:\/|$)/)?.[0]?.replace(/\/$/,"");
      const page = Number(url.searchParams.get("p"));
      if (id) return {source:"bili",action:"open",id,...(Number.isInteger(page) && page>0 && page<=numbers.defaults.mediaPageMax ? {page}: {})};
    }
    if (
      [
        "api.xiaoheihe.cn",
        "www.xiaoheihe.cn",
        "www.xiaoheihe.com",
        "api.xiaoheihe.com",
      ].includes(url.hostname)
    ) {
      const id =
        url.searchParams.get("link_id") ??
        url.pathname.match(/\/link\/([a-f\d]+)\/?$/i)?.[1];
      if (id && /^[a-f\d]{1,32}$/i.test(id))
        return { source: "heybox", action: "open", id };
    }
  } catch {
    /* Non-media links remain ordinary conversation text. */
  }
}
