import { lifeErrors } from "../../config/texts/errors.ts";
import { texts } from "../../config/texts";
import { journal } from "../../config/prompts/tasks";
import { numbers } from "../../config/numbers";
import { dayOf, hourOf, residentId, type State } from "../../content/initial";
import { all, one, stmt } from "../../db/connection";
import type { Memory } from "../../db/memories";
import type { Setting } from "../../db/settings";
import { think } from "../model";
import { publicActivities } from "../activities";
import { clip, type Turn } from "./turn";
import { remembered } from "./memory-recall";

export async function publish(t: Turn, defs: Setting[]) {
  const date = dayOf(t.now);
  if (await one("SELECT day FROM daily_posts WHERE day=?", date)) return "already_written";
  const cutoff = Date.parse(date + "T00:00:00+08:00");
  let events = await all<Memory>(
    "SELECT * FROM memories WHERE scope='public' AND hidden=0 AND NOT EXISTS(SELECT 1 FROM activities WHERE activities.id=memories.id) AND made>=? AND made<=? ORDER BY made DESC LIMIT 22",
    cutoff,
    t.now,
  );
  events = [...events, ...t.newMem.filter((m) => m.scope === "public")].slice(
    0,
    25,
  );
  const experiences=await publicActivities(t.state);
  for(const a of experiences.filter(a=>a.made>=cutoff && a.made<=t.now).slice(0,numbers.read(t.state.config).journalEvidenceCount)) {
    events.push({id:a.id,scope:"public",made:a.made,kind:"activity",body:a.label+
      (a.detail?.kind==="reading"?" · "+(a.detail.items[0]?.title??""):"")+(a.remark?" "+a.remark:""),
      source:a.detail?.kind==="reading"?a.detail.items[0]?.url??"":"",evidence:"[]",due:null,resolved:0});
  }
  if (!events.length) throw Error(lifeErrors.noPublicEvents);
  const result = await think(
    journal,
    {
      identity: "鲸鱼娘",
      date,
      writing: defs.find((s) => s.name === "writing")?.value,
      events: remembered(events).map(e => ({ ...e, text: clip(e.text, 600) })),
    },
    t.now,
    "journal",
  );
  const ids = events.filter(
    (m) => Array.isArray(result.ids) && result.ids.includes(m.id),
  );
  const body = clip(result.body, numbers.read(t.state.config).journalBodyChars);
  if (!body || !ids.length) throw Error(lifeErrors.journalEvidence);
  const sources = ids
    .filter((e) => /^https:\/\//.test(e.source))
    .map((e) => ({
      name: (e.body.split("\n")[1] || texts.read(t.state.config).originalSource).slice(0, 70),
      url: e.source,
    }));
  t.writes.push(
    stmt(
      "INSERT OR IGNORE INTO daily_posts(day,resident,made,body,evidence,sources) VALUES(?,?,?,?,?,?)",
      date,
      residentId,
      t.now,
      body,
      JSON.stringify(ids.map((e) => e.id)),
      JSON.stringify(sources),
    ),
  );
  return "published";
}
export function writingHabit(state:State,now:number) {
  const habit=state.journalHabit??{everyDays:numbers.read(state.config).fallbackJournalDays,nextDay:dayOf(now)};
  return {...habit,invited:habit.everyDays>0 && dayOf(now)>=habit.nextDay && hourOf(now)>=numbers.read(state.config).journalHour};
}
