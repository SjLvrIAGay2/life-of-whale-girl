import { texts } from "../config/texts";
import { numbers } from "../config/numbers";
import { publicOverrides } from "../config/registry";
import type { Art, PublicHome, PublicPost } from "../content/initial";
import { all, one } from "../db/connection";
import { house } from "../db/resident";

export async function publicHome(previewSite?:import("../content/site").Site): Promise<PublicHome> {
  const {publishedSite}=await import("./studio/editions");
  const {publicActivities}=await import("./activities");
  const {siteBindings}=await import("../content/site");
  const {publicRoom}=await import("./works");
  const {state, revision} = await house();
  const n = numbers.read(state.config), copy=texts.read(state.config);
  const [posts, art,objects,site] = await Promise.all([
    all<{ day: string; made: number; body: string; sources: string }>(
      "SELECT day,made,body,sources FROM daily_posts ORDER BY day DESC LIMIT ?", n.homePostCount,
    ),
    all<Art>(
      "SELECT id,title,made FROM visible_drawings WHERE scope='public' ORDER BY made DESC LIMIT ?", n.homeArtCount,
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
    pins.posts.length?all<{day:string;body:string;made:number;sources:string}>("SELECT day,body,made,sources FROM daily_posts WHERE day IN (SELECT value FROM jsonb_array_elements_text(?::jsonb))",JSON.stringify(pins.posts)):[],
  ]);
  const current=activities.find(a=>a.id===state.currentActivity && a.until>Date.now());
  const inBed=!!state.inBed && state.bedVisibility!=="hidden" && state.sharing!=="hidden";
  const asleep=state.mode==="asleep" && (current?.kind==="sleep" || inBed);
  return {
    config: publicOverrides(state.config), name: state.name,site,activities,boundArt,boundPosts:boundPosts.map(p=>({...p,sources:JSON.parse(p.sources)})),currentActivity:current?.id,
    mode: asleep?"asleep":"awake",
    inBed,
    activity: current?.label??(asleep?copy.sleeping:inBed?copy.inBed:copy.atHome),
    room: cabin.scene(visible),cabin:visible,
    revision,
    posts: posts.map((p) => ({
      ...p,
      sources: JSON.parse(p.sources) as PublicPost["sources"],
    })),
    art,objects,
  };
}
export async function archive(day: string) {
  const row = await one<{
    day: string;
    body: string;
    made: number;
    sources: string;
  }>("SELECT day,body,made,sources FROM daily_posts WHERE day=?", day);
  return row ? { ...row, sources: JSON.parse(row.sources) } : null;
}
export async function publicPage(params:URLSearchParams, forFeed=false) {
  const home=await publicHome(),type=params.get("archive");
  const n=numbers.read(home.config);
  const size=forFeed ? n.rssCount : n.archivePageSize;
  const target=params.get("activity");
  if(type==="activities" || target) {
    const {activityPage,publicActivity}=await import("./activities");
    const {state}=await house();
    if(type==="activities") {
      const rows=await activityPage(state,Math.max(0,parseInt(params.get("offset")||"0",10)||0),size+1);
      home.activities=rows.slice(0,size);home.more=rows.length>size;
    }
    if(target && !home.activities?.some(a=>a.id===target)) {
      const item=await publicActivity(state,target);
      if(item) home.activities=[...(home.activities??[]),item];
    }
    return home;
  }
  if(type!=="journal" && type!=="gallery") return home;
  const query=(params.get("q")??"").trim().slice(0,90), month=params.get("month")??"",series=params.get("series")??"",day=params.get("day")??"";
  const offset=Math.max(0,parseInt(params.get("offset")??"0",10)||0);
  const allSeries=await all<{id:string;title:string}>("SELECT id,title FROM works WHERE scope='public' AND state<>'hidden' ORDER BY updated DESC");
  home.series=allSeries;
  if(type==="gallery") {
    home.art=await all<Art>(`SELECT id,title,made FROM visible_drawings d WHERE scope='public' AND strpos(title,?)>0 AND to_char(to_timestamp(made/1000.0) AT TIME ZONE 'Asia/Shanghai','YYYY-MM') LIKE ?
      AND (?='' OR EXISTS(SELECT 1 FROM work_steps s JOIN works w ON w.id=s.work WHERE w.id=? AND w.scope='public' AND w.state<>'hidden' AND s.art=d.id)) ORDER BY made DESC,id DESC LIMIT ? OFFSET ?`,query,month+"%",series,series,size+1,offset);
    home.more=home.art.length>size;home.art=home.art.slice(0,size);
  } else {
    const { visibleWorkSteps } = await import("./works");
    const rows=await all<Omit<PublicPost,"sources"> & {sources:string}>(`SELECT day,made,body,sources FROM daily_posts p WHERE day LIKE ? AND (?='' OR day=?) AND (strpos(body,?)>0 OR strpos(sources::text,?)>0)
      AND (?='' OR EXISTS(SELECT 1 FROM ${visibleWorkSteps} s JOIN works w ON w.id=s.work JOIN jsonb_array_elements_text(p.evidence::jsonb) e ON e.value=s.evidence WHERE w.id=? AND w.scope='public' AND w.state<>'hidden'))
      ORDER BY day DESC LIMIT ? OFFSET ?`,month+"%",day,day,query,query,series,series,size+1,offset);
    home.posts=rows.slice(0,size).map(p=>({...p,sources:JSON.parse(p.sources)}));home.more=rows.length>size;
  }
  return home;
}
