import type { Art, PublicHome, PublicPost } from "./initial";
import { activityById } from "./activity.ts";
import type { WorkStep } from "../lib/works";
import { routes } from "../config/routes.ts";

// Vinext page parameters and browser pathnames both carry encoded segments.
// Split before decoding, so an encoded slash stays inside an activity ID.
export function pageLocation(path: string | string[]) {
  const parts = (typeof path === "string" ? path.split("/").filter(Boolean) : path).map(decodeURIComponent);
  const [page = "home", id] = parts;
  return { page, id, depth: parts.length };
}

export function pageExists(
  { page, id, depth }: ReturnType<typeof pageLocation>,
  home: Pick<PublicHome, "site" | "posts" | "activities"> & { activityArchive?: PublicHome["activities"] },
) {
  if (!depth) return true;
  if (depth === 1) {
    if (page === "home") return false;
    if (page === "manage" || page === "preview") return true;
    return home.site?.pages.some(p => p.slug === page) ?? ["days", "journal", "gallery"].includes(page);
  }
  if (depth !== 2) return false;
  if (page === "journal") return home.posts.some(post => post.day === id);
  return page === "activity" && !!activityById(home.activityArchive ?? home.activities ?? [], id);
}

// Page paths own the resource being opened. Filters from a list must never select
// another entry or move an individual journal post off the requested page.
export function pageSearch(page: string, id: string | undefined, search: URLSearchParams) {
  const query = new URLSearchParams();
  if (page === "activity" && id) query.set("activity", id);
  if (page === "journal" || page === "gallery" || page === "days") {
    query.set("archive", page === "days" ? "activities" : page);
    if (page === "journal" && id) query.set("day", id);
    else {
      for (const key of page === "days" ? ["offset"] : ["offset", "q", "month", "day", "series"]) {
        const value = search.get(key);
        if (value) query.set(key, value);
      }
    }
  }
  return query;
}

function positiveInteger(raw: string | null, fallback: number) {
  const n = Number(raw);
  return raw && /^\d+$/.test(raw) && Number.isSafeInteger(n) && n > 0 ? n : fallback;
}

export function archiveFilters(params: URLSearchParams) {
  return {
    type: params.get("archive"),
    offset: positiveInteger(params.get("offset"), 0),
    day: params.get("day") ?? "",
    month: params.get("month") ?? "",
    query: (params.get("q") ?? "").trim().slice(0, 90).toLowerCase(),
    series: params.get("series") ?? "",
    target: params.get("activity"),
  };
}

export function historyBefore(params: URLSearchParams) {
  return positiveInteger(params.get("before"), Number.MAX_SAFE_INTEGER);
}

export const historyPageSize = 32;
export type HistoryStep = Omit<WorkStep, "evidence"> & { position: number };
export type HistoryPage = { steps: HistoryStep[]; more: boolean };
export type ArtHistory = HistoryPage & { id: string; title: string; days: string[] };

// Evidence keys and publication ordinals belong to the archive, not the reader.
export function historyPage(rows: HistoryStep[]): HistoryPage {
  return {
    steps: rows.slice(0, historyPageSize).map(({ position, id, made, body, art, url, level }) =>
      ({ position, id, made, body, art, url, level })),
    more: rows.length > historyPageSize,
  };
}
export const publicArt = ({ id, made, title }: Art): Art => ({ id, made, title });
export function matchesArt(art: Art, query: string) {
  return !query || art.title.toLowerCase().includes(query);
}
export function activitySourceId(url: string) {
  if (!url.startsWith(routes.activity)) return null;
  try { return decodeURIComponent(url.slice(routes.activity.length).split(/[?#]/)[0]); }
  catch { return ""; }
}

export function postSources(sources: unknown): PublicPost["sources"] {
  if (!Array.isArray(sources)) return [];
  return sources.flatMap(source =>
    typeof source?.name === "string" && typeof source.url === "string" && source.name && source.url
      ? [{ name: source.name, url: source.url }] : []);
}
export function publicPost({ day, made, body, sources }: PublicPost, visible: Set<string>): PublicPost {
  return { day, made, body, sources: postSources(sources).filter(({ url }) => {
    const id = activitySourceId(url);
    return id === null || visible.has(id);
  }) };
}
export function matchesPost(post: PublicPost, query: string) {
  return !query || post.body.toLowerCase().includes(query) ||
    post.sources.some(source => source.name.toLowerCase().includes(query));
}
