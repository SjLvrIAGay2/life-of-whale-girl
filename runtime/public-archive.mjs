import { numbers } from "../config/numbers.ts";
import { routes } from "../config/routes.ts";
import { texts } from "../config/texts.ts";
import { dayOf } from "../content/initial.ts";
import { activityById } from "../content/activity.ts";
import { activitySourceId, archiveFilters, historyBefore, historyPage, matchesArt, matchesPost, publicArt, publicPost } from "../content/archive.ts";

const indexes = new WeakMap();
function visibleActivities(rows) {
  if (!indexes.has(rows)) {
    const ids = new Set();
    for (const item of rows) {
      ids.add(item.id);
      if (item.detail?.kind === "game")
        for (const id of Object.keys(item.detail.previousSteps ?? {})) ids.add(id);
    }
    indexes.set(rows, ids);
  }
  return indexes.get(rows);
}

function postReferences(home, steps) {
  const refs = new Set();
  const art = new Set();
  for (const step of steps) {
    if (step.evidence) refs.add(step.evidence);
    if (step.url?.startsWith(routes.activity)) refs.add(activitySourceId(step.url));
    if (step.art && step.level !== "reference") art.add(step.art);
  }
  if (art.size) {
    for (const a of home.activityArchive ?? home.activities ?? []) {
      if (a.detail?.kind === "draw" && art.has(a.detail.art)) refs.add(a.id);
    }
  }
  return refs;
}

export function archiveHistory(home, params) {
  const history = home.history ?? [];
  if (params.has("art")) {
    const art = params.get("art");
    if (!home.art.some(a => a.id === art)) return null;
    // Prefer the original work to a later work that only used this item for reference.
    const first = history.filter(s => s.art === art)
      .sort((a, b) => Number(a.level === "reference") - Number(b.level === "reference") || a.position - b.position)[0];
    const work = home.series?.find(w => w.id === first?.work);
    if (!work) return null;
    const steps = history.filter(s => s.work === work.id).sort((a, b) => b.position - a.position);
    const refs = postReferences(home, steps);
    const days = home.posts.filter(p => p.evidence?.some(e => refs.has(e))).slice(0, 8).map(p => p.day);
    return { id: work.id, title: work.title, ...historyPage(steps), days };
  }
  const id = params.get("id"), before = historyBefore(params);
  const steps = home.series?.some(w => w.id === id)
    ? history.filter(s => s.work === id && s.position < before).sort((a, b) => b.position - a.position)
    : [];
  return historyPage(steps);
}

export function archivePage(home, params) {
  const n = numbers.read(home.config), size = n.archivePageSize;
  const { type, day, month, query, series, offset, target } = archiveFilters(params);
  const { history, series: allSeries, cursors, activityArchive, ...published } = home;
  const activities = activityArchive ?? home.activities ?? [];
  const visible = visibleActivities(activities);
  const readable = post => publicPost(post, visible);
  published.posts = home.posts.slice(0, n.homePostCount).map(readable);
  if (home.boundPosts) published.boundPosts = home.boundPosts.map(readable);
  published.art = home.art.slice(0, n.homeArtCount).map(publicArt);
  if (type === "activities") {
    published.activities = activities.slice(offset, offset + size);
    published.more = activities.length > offset + size;
  }
  if (target && !published.activities?.some(a => a.id === target)) {
    const item = activityById(activities, target);
    if (item) published.activities = [...(published.activities ?? []), item];
  }
  if (type !== "journal" && type !== "gallery") return published;
  published.series = (allSeries ?? home.objects?.works ?? []).map(({ id, title }) => ({ id, title }));
  const steps = series && published.series.some(w => w.id === series)
    ? (history ?? []).filter(s => s.work === series) : [];
  const artIds = new Set(steps.map(s => s.art).filter(Boolean));
  const refs = postReferences(home, steps);
  const rows = (type === "journal" ? home.posts : home.art).filter(item => {
    const d = item.day ?? dayOf(item.made);
    if ((day && day !== d) || (month && !d.startsWith(month))) return false;
    if (series && !(type === "gallery" ? artIds.has(item.id) : item.evidence?.some(id => refs.has(id)))) return false;
    return !query || (type === "journal" ? matchesPost(readable(item),query) : matchesArt(item,query));
  });
  if (type === "journal") published.posts = rows.slice(offset, offset + size).map(readable);
  else published.art = rows.slice(offset, offset + size).map(publicArt);
  published.more = rows.length > offset + size;
  return published;
}

export function rss(home,origin) {
  const xml=v=>String(v).replace(/[<>&"']/g,c=>({"<":"&lt;",">":"&gt;","&":"&amp;",'"':"&quot;","'":"&apos;"}[c]));
  return '<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>'+xml(home.name)+'</title><link>'+xml(origin)+'</link><description>'+xml(texts.read(home.config).feedDescription)+'</description>'+
    home.posts.slice(0,numbers.read(home.config).rssCount).map(p=>{const link=xml(origin+"/journal/"+p.day);return '<item><title>'+xml(p.day)+'</title><description>'+xml(p.body)+'</description><link>'+link+'</link><guid>'+link+'</guid><pubDate>'+new Date(p.made).toUTCString()+'</pubDate></item>';}).join("")+'</channel></rss>';
}
export function publicSummary(home) {
  if(!home.objects) return home;
  const objects={...home.objects,works:home.objects.works.map(w=>({...w,steps:historyPage(w.steps).steps}))};
  return {...home,objects};
}
