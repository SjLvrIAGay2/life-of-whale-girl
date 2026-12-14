import { texts } from "../config/texts";
import { numbers } from "../config/numbers";
import { publicOverrides } from "../config/registry";
import type { Art, PublicHome, PublicPost } from "../content/initial";
import { activitySourceId, archiveFilters, matchesArt, matchesPost, postSources, publicPost } from "../content/archive";
import { all, one } from "../db/connection";
import { house, houseSnapshot } from "../db/resident";
import { publicPostWork, visibleWorkSteps } from "./works";

type StoredPost = Omit<PublicPost,"sources"> & {sources:string};
async function readablePosts(rows: StoredPost[], sharing: string = "detail") {
  const posts = rows.map(row => ({ ...row, sources: postSources(JSON.parse(row.sources)) }));
  const ids = [...new Set(posts.flatMap(p=>p.sources.map(s=>activitySourceId(s.url))).filter(id=>id!==null))];
  const visible = new Set<string>();
  if (ids.length && sharing !== "hidden") {
    const matches = await all<{id:string}>(`SELECT id FROM activities WHERE id=ANY(?::text[]) AND visibility<>'hidden'
      UNION SELECT jsonb_object_keys(detail#>'{detail,previousSteps}') FROM activities
      WHERE ?='detail' AND visibility='detail' AND detail#>>'{detail,kind}'='game'
        AND jsonb_typeof(detail#>'{detail,previousSteps}')='object'
        AND jsonb_exists_any(detail#>'{detail,previousSteps}',?::text[])`,ids,sharing,ids);
    for(const row of matches) visible.add(row.id);
  }
  return posts.map(p=>publicPost(p,visible));
}

export function publicHome(previewSite?:import("../content/site").Site) {
  return houseSnapshot(snapshot => projectHome(snapshot,previewSite));
}
export async function projectHome({state,revision}: Awaited<ReturnType<typeof house>>, previewSite?:import("../content/site").Site): Promise<PublicHome> {
  const {publishedSite}=await import("./studio/editions");
  const {publicActivities}=await import("./activities");
  const {siteBindings}=await import("../content/site");
  const {publicRoom}=await import("./works");
  const n = numbers.read(state.config), copy=texts.read(state.config);
  const [posts, art,objects,site] = await Promise.all([
    all<StoredPost>(
      "SELECT day,made,body,sources FROM daily_posts ORDER BY day DESC LIMIT ?", n.homePostCount,
    ),
    all<Art>(
      "SELECT id,title,made FROM visible_drawings WHERE scope='public' ORDER BY made DESC,id COLLATE \"C\" DESC LIMIT ?", n.homeArtCount,
    ),
    publicRoom(),previewSite??publishedSite(),
  ]);
  const {loadCabin}=await import("./cabin-store");
  const cabin=await loadCabin(state);
  const visible=cabin.publicItems();
  const pins=siteBindings(site);
  const [activities,boundArt,boundPosts]=await Promise.all([
    publicActivities(state,pins.activities),
    pins.art.length?all<Art>("SELECT id,title,made FROM visible_drawings WHERE scope='public' AND id IN (SELECT value FROM jsonb_array_elements_text(?::jsonb))",JSON.stringify(pins.art)):[],
    pins.posts.length?all<StoredPost>("SELECT day,body,made,sources FROM daily_posts WHERE day IN (SELECT value FROM jsonb_array_elements_text(?::jsonb))",JSON.stringify(pins.posts)):[],
  ]);
  const readable=await readablePosts([...posts,...boundPosts],state.sharing);
  const current=activities.find(a=>a.id===state.currentActivity && a.until>Date.now());
  const inBed=!!state.inBed && state.bedVisibility!=="hidden" && state.sharing!=="hidden";
  const asleep=state.mode==="asleep" && (current?.kind==="sleep" || inBed);
  return {
    config: publicOverrides(state.config), name: state.name,site,activities,boundArt,boundPosts:readable.slice(posts.length),currentActivity:current?.id,
    mode: asleep?"asleep":"awake",
    inBed,
    activity: current?.label??(asleep?copy.sleeping:inBed?copy.inBed:copy.atHome),
    room: cabin.scene(visible),cabin:visible,
    revision,
    posts: readable.slice(0,posts.length),
    art,objects,
  };
}
export async function archive(day: string) {
  return houseSnapshot(async ({state})=>{
    const row=await one<StoredPost>("SELECT day,body,made,sources FROM daily_posts WHERE day=?", day);
    return row ? (await readablePosts([row],state.sharing))[0] : null;
  });
}
export function publicPage(params:URLSearchParams, forFeed=false) {
  return houseSnapshot(snapshot => projectPage(snapshot,params,forFeed));
}
// The mirror and database use the same Unicode case conversion and the same
// visible source names. Keep the common unfiltered path to a single query.
async function archiveRows<T>(
  size: number, offset: number, query: string,
  load: (before: T | undefined, limit: number, offset: number) => Promise<T[]>,
  matches: (row: T, query: string) => boolean,
) {
  if (!query) return load(undefined, size + 1, offset);
  const found: T[] = [];
  const limit = Math.max(96, size + 1);
  let before: T | undefined;
  for (;;) {
    const rows = await load(before, limit, 0);
    for (const row of rows) {
      if (!matches(row, query)) continue;
      if (offset) offset--;
      else found.push(row);
      if (found.length > size) return found;
    }
    if (rows.length < limit) return found;
    before = rows.at(-1);
  }
}

async function projectPage(snapshot: Awaited<ReturnType<typeof house>>, params:URLSearchParams, forFeed:boolean) {
  const home=await projectHome(snapshot);
  const {type,offset,day,month,query,series,target}=archiveFilters(params);
  const n=numbers.read(home.config);
  const size=forFeed ? n.rssCount : n.archivePageSize;
  if(type==="activities" || target) {
    const {activityPage,publicActivity}=await import("./activities");
    const {state}=snapshot;
    if(type==="activities") {
      const rows=await activityPage(state,offset,size+1);
      home.activities=rows.slice(0,size);home.more=rows.length>size;
    }
    if(target && !home.activities?.some(a=>a.id===target)) {
      const item=await publicActivity(state,target);
      if(item) home.activities=[...(home.activities??[]),item];
    }
  }
  if(type!=="journal" && type!=="gallery") return home;
  home.series=await publicSeries();
  if(type==="gallery") {
    const date = "to_char(to_timestamp(made/1000.0) AT TIME ZONE 'Asia/Shanghai','YYYY-MM-DD')";
    const art = await archiveRows<Art>(size, offset, query, (before, limit, skip) =>
      all<Art>(`SELECT id,title,made FROM visible_drawings d WHERE scope='public'
        AND (?='' OR starts_with(${date},?)) AND (?='' OR ${date}=?)
        AND (?::bigint IS NULL OR (made,id COLLATE "C") < (?::bigint,?))
        AND (?='' OR EXISTS(SELECT 1 FROM ${visibleWorkSteps} s JOIN works w ON w.id=s.work
          WHERE w.id=? AND w.scope='public' AND s.art=d.id))
        ORDER BY made DESC,id COLLATE "C" DESC LIMIT ? OFFSET ?`,
        month, month, day, day, before?.made, before?.made, before?.id, series, series, limit, skip),
      matchesArt);
    home.more = art.length > size;
    home.art = art.slice(0, size);
  } else {
    const posts = await archiveRows<PublicPost>(size, offset, query, async (before, limit, skip) => {
      const rows = await all<StoredPost>(`SELECT day,made,body,sources FROM daily_posts p
        WHERE starts_with(day,?) AND (?='' OR day=?) AND (?='' OR day<?)
        AND (?='' OR ${publicPostWork}) ORDER BY day DESC LIMIT ? OFFSET ?`,
        month, day, day, before?.day ?? "", before?.day ?? "", series, series, limit, skip);
      return readablePosts(rows, snapshot.state.sharing);
    }, matchesPost);
    home.posts = posts.slice(0, size);
    home.more = posts.length > size;
  }
  return home;
}
export function publicSeries() {
  return all<{id:string;title:string}>("SELECT id,title FROM works WHERE scope='public' AND state<>'hidden' ORDER BY updated DESC,id");
}
