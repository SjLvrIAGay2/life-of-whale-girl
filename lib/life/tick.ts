import type { Statement } from "../../db/connection";
import { createHash } from "node:crypto";
import { initialSelf, residentId, type State } from "../../content/initial";
import { all, one, stmt } from "../../db/connection";
import { commit, house, tickLock, unlock } from "../../db/resident";
import { currentSetting } from "../../db/settings";
import { actionProblem } from "../diagnostics";
import { endActivity } from "../activities";
import { initializeCabin } from "../cabin-store";
import { nextBell, wakeBody } from "../sleep";
import {
  accrue,
  drowsiness,
  history,
  hhmm,
  local,
  log,
  minute,
  fatigueBand,
  type Acting,
  type Awake,
  type Evidence,
  type Note,
  type Receipt,
} from "./awake";
import {
  acknowledgeEvents,
  matchPause,
  nextPromise,
  pendingSenses,
  schedulePromises,
  wakeLetter,
} from "./life-events";
import { act } from "./life-actions";
import { finishReading } from "./books";
import { beginAttempt, combineRefs, fence, frame } from "./context";
import { ask, opening, prepareRequest, windowPolicy } from "./react-model";
import { cancelSleepReview, perceptionHint } from "./associations";
import { timeMemory } from "../telemetry";
import { seal } from "./sleep-archive";

async function open(
  state: State,
  at: number,
  cause: string,
  writes: Statement[],
  wakeMemory?: Evidence,
) {
  const life: Awake = {
    id: crypto.randomUUID(),
    scope: "self",
    turns: 0,
    ratio: 0,
    queries: [],
    unchanged: 0,
  };
  state.life = life;
  state.place ??= "bed";
  state.inBed = state.place === "bed";
  state.nextAt = at;
  state.lastAction = null;
  delete state.lastActionScope;
  const persona = (await currentSetting("persona"))?.value || initialSelf;
  writes.push(
    stmt("INSERT INTO life_sessions(id,opened,persona) VALUES(?,?,?)", life.id, at, persona),
    frame(life.id,"prompt","body",at,0,0,{system:persona+"\n"+opening}),
    log(life.id, at, "sense", "body", {
      text:
        local(at) +
        " · " +
        cause +
        "。你在" +
        (state.inBed ? "床边，枕旁放着平板" : "书桌前") +
        "，这是这次清醒的开始。",
      memory: wakeMemory,
    }),
  );
  const cares = await all<{ content_version:number; id: string; scope: string; body: string; due: number | null }>(
    `SELECT id,scope,body,due,content_version FROM available_memories WHERE kind='promise'
    AND hidden=0 AND resolved=0 AND (due IS NULL OR due<=?) ORDER BY due IS NULL,abs(due-?),made DESC LIMIT 3`,
    at + 86400000,
    at,
  );
  for (const c of cares) {
    const who = c.scope.startsWith("chat:") ? c.scope.slice(5) : "自己";
    writes.push(
      log(life.id, at, "sense", "self", {
        refs: who==="自己" ? {["memory:"+c.id]:c.content_version} : {},
        text:
          "想起和" +
          who +
          "还有约定 " +
          c.id +
          "，" +
          (who === "自己" ? c.body.slice(0, 120) : "可以找这位好友回忆原话") +
          "。",
      }),
    );
  }
}
function ring(state: State, at: number, writes: Statement[]) {
  const bells = Object.entries(state.alarms ?? {})
    .filter(([, due]) => due <= at)
    .sort((a, b) => a[1] - b[1]);
  for (const [id, due] of bells) {
    delete state.alarms![id];
    writes.push(
      stmt(
        "INSERT INTO life_events(id,kind,ref,scope,at) VALUES(?,'alarm',?,'body',?) ON CONFLICT DO NOTHING",
        "alarm/" + id + "/" + due,
        id,
        due,
      ),
    );
  }
  if (bells.length) state.lastBell = { id: bells[0][0], at: bells[0][1], heard: true };
}
function stepResult(state: State, status: string) {
  return { status, next: Math.min(state.nextAt, nextBell(state)), session: state.life?.id ?? null };
}
async function projected(t: Acting, at: number) {
  const events = t.life.pause ? [] : await pendingSenses(t.state, at);
  const persona = await one<{ persona: string }>("SELECT persona FROM life_sessions WHERE id=?", t.life.id);
  const request = prepareRequest(t.state, persona!.persona, await history(t.life.id), events, at);
  return { events, ...request };
}
async function advancePause(t: Acting) {
  const p = t.life.pause!;
  const signal = await matchPause(p, t.now, t.state.place);
  const bell = p.kind !== "reading" && nextBell(t.state) <= t.now ? nextBell(t.state) : Infinity;
  const matched = Math.min(bell, signal ?? Infinity);
  const end = Math.min(matched, p.until);
  if (p.dozeAt !== undefined && p.dozeAt <= end && p.dozeAt <= t.now) {
    t.now = p.dozeAt;
    accrue(t.state, t.now);
    await seal(t, "dozed");
    return "asleep";
  }
  if (end > t.now) {
    t.state.nextAt = Math.min(end, p.dozeAt ?? Infinity);
    return "paused";
  }
  const checkedAt = p.kind === "reading" || p.kind === "settle" ? Math.min(t.now, p.until) : t.now;
  accrue(t.state, checkedAt);
  if (p.kind === "settle" && matched > p.until && drowsiness(t.state, p.until) >= 0.55) {
    t.now = p.until;
    await seal(t, "sleep");
    return "asleep";
  }
  let note: Note;
  if (p.kind === "reading") {
    note = await finishReading(t);
    if (p.after)
      t.writes.push(
        log(t.life.id, t.now, "sense", p.afterScope!, { text: "到了段尾，想起刚才留的事：" + p.after }),
      );
  } else if (p.kind === "settle") {
    delete t.state.wakePeer;
    note = { text: "身体回执 · 翻了个身，还是醒着。" };
  } else {
    const elapsed = Math.floor((t.now - p.start) / 1000);
    note = {
      text:
        (p.kind === "rest" ? "休息回执" : "等待回执") +
        " · 从 " +
        hhmm(p.start) +
        " 到 " +
        hhmm(t.now) +
        "，一直醒着，实际经过 " +
        Math.floor(elapsed / 60) +
        " 分 " +
        (elapsed % 60) +
        " 秒。" +
        (matched < p.until ? "约定的事件已发生。" : ""),
    };
  }
  if (p.kind === "rest" && t.state.currentActivity) {
    t.writes.push(stmt("UPDATE activities SET until=? WHERE id=?", t.now, t.state.currentActivity));
    delete t.state.currentActivity;
  }
  note.memory ??= { kind: "event" };
  t.writes.push(log(t.life.id, t.now, "sense", p.scope, note));
  if (note.perception && t.life.scope===p.scope) await perceptionHint(t,note,p.scope);
  // A finished passage cannot keep costing attention while the process is offline.
  if (t.now > checkedAt) {
    p.kind = "wait";
    accrue(t.state, t.now);
  }
  delete t.life.pause;
  t.state.nextAt = t.now;
  t.life.queries = [];
  t.life.unchanged = 0;
  return "ready";
}

export async function tick(clock: () => number = Date.now) {
  const start = clock();
  const lock = await tickLock(start);
  if (!lock) return { status: "busy", next: start + 1500, session: null };
  const renewal = setInterval(
    () =>
      void stmt(
        "UPDATE resident SET lease_until=? WHERE id=? AND lease=?",
        clock() + 180000,
        residentId,
        lock,
      )
        .run()
        .catch(() => {}),
    60000,
  );
  try {
    let { state } = await house(start);
    const writes: Statement[] = [];
    if (state.cabinVersion !== 1) writes.push(...(await initializeCabin(state)));
    await schedulePromises(start).run();
    const save = async () => {
      const committed=commit(lock,state,writes.splice(0),true);
      await (state.mode==="asleep"?timeMemory("seal",committed):committed);
    };
    if (state.mode === "asleep") {
      const mail = await wakeLetter(state.wakePeer, state.sleepAt, start);
      const due = Math.min(state.wakeAt, nextBell(state), mail ?? Infinity);
      if (due > start) return stepResult(state, "sleeping");
      const category = due === nextBell(state) ? "alarm_wake" : due === mail ? "friend_wake" : "natural_wake";
      const wake =
        category === "alarm_wake"
          ? "闹钟响起，你被叫醒了"
          : category === "friend_wake"
            ? "约好叫醒你的手机铃声响起"
            : "你自然醒来";
      ring(state, due, writes);
      cancelSleepReview(state.sleepId);
      writes.push(stmt("UPDATE memory_tasks SET status='ready',token=NULL,lease_until=NULL WHERE sleep_id=? AND kind='associate' AND status='leased'",state.sleepId??null));
      wakeBody(state, due);
      delete state.wakePeer;
      endActivity({ state, now: due, writes });
      await open(state, due, wake, writes, {
        kind: "event",
        category,
        learn: category === "natural_wake" && state.sleepSession?.learn,
      });
    } else if (!state.life) await open(state, state.wokeAt ?? start, "你醒来了", writes);
    const t: Acting = { state, life: state.life!, now: start, clock, writes, newMem: [] };
    if (t.life.pause) {
      const status = await advancePause(t);
      if (status !== "ready") {
        // An undisturbed pause is read-only. Neither a heartbeat nor a transport retry is a turn.
        if (status === "paused") ring(state, start, writes);
        if (status === "asleep" || writes.length > 0) await save();
        return stepResult(state, status);
      }
    }
    ring(state, start, writes);
    if (state.nextAt > start) {
      if (writes.length > 0) await save();
      return stepResult(state, "scheduled");
    }
    accrue(state, start);
    await save();
    const input = await projected(t, start);
    t.life.ratio = input.ratio;
    if (input.ratio >= 1) {
      await seal(t, "overwork", { input: input.input, budget: windowPolicy().budget });
      await save();
      return stepResult(state, "asleep");
    }
    const turn = t.life.turns+1;
    const requestRefs = combineRefs(input.messageRefs);
    const attempt = await beginAttempt(t.life.id,t.life.scope,start,turn,input.body,input.messageRefs,input.messageFragments,
      {...windowPolicy(),estimatedInput:input.input});
    let choice;
    try {
      choice = await ask(input.body, async response => {
        await frame(t.life.id,"response",t.life.scope,clock(),turn,attempt,response,requestRefs).run();
      });
      writes.push(fence(requestRefs));
    } catch (error) {
      writes.push(frame(t.life.id,"error",t.life.scope,clock(),turn,attempt,{error:actionProblem(error)}));
      state.nextAt = clock() + 30000;
      await save();
      throw error;
    }
    // Only observations actually delivered to the model become perceived facts.
    for (const e of input.events) writes.push(log(t.life.id, start, "sense", e.scope, e.note));
    writes.push(
      ...acknowledgeEvents(input.events, t.life.id, start),
      log(t.life.id, start, "sense", t.life.scope, { text: input.current }),
    );
    await save();
    t.now = Math.max(start, clock());
    accrue(state, t.now);
    const previousScope = t.life.scope;
    const candidate = structuredClone(state);
    const action: Acting = { state: candidate, life: candidate.life!, now: t.now, clock, writes: [], newMem: [] };
    let result: Receipt;
    let failed = false;
    try {
      result = await act(action, choice);
      state = t.state = candidate;
      t.life = action.life;
      writes.push(...action.writes);
    } catch (error) {
      failed = true;
      result = { text: "工具未执行：" + actionProblem(error), status: "failed", query: true };
    }
    t.now = Math.max(t.now, clock());
    const scope = result.scope ?? previousScope;
    const data = {
      ...choice,
      ...result,
      resultScope: scope,
      call: "call_" + crypto.randomUUID().replaceAll("-", ""),
    };
    const callRefs = requestRefs;
    const refs = result.refs ?? (scope===previousScope ? callRefs : {});
    writes.unshift(fence(callRefs), fence(refs));
    writes.push(log(t.life.id,t.now,"turn",previousScope,{...data,refs,callRefs,turn,attempt}));
    if (choice.name==="send_qq" && result.status==="queued") {
      writes.push(stmt(`INSERT INTO outgoing_sources SELECT ?,key,value::int FROM jsonb_each_text(?::jsonb)
        ON CONFLICT DO NOTHING`,result.ref,JSON.stringify(callRefs)));
    }
    const perception=result.perception?result:input.events.filter(e=>e.note.perception && e.scope===scope).at(-1)?.note;
    if (perception) await perceptionHint(t,perception,previousScope);
    if (!failed) {
      state.lastAction = {
        action: choice.name,
        made: t.now,
        status: result.status ?? (t.life.pause ? "started" : "done"),
        summary: result.text.slice(0, 240),
        ref: result.ref,
      };
      state.lastActionScope = scope;
    }
    t.life.turns++;
    if (input.events.length || !result.query) {
      t.life.queries = [];
      t.life.unchanged = 0;
    }
    if (result.query && !t.life.pause) {
      const sig = createHash("sha256")
        .update(JSON.stringify([scope, choice.name, result.text]))
        .digest("hex");
      t.life.unchanged = t.life.queries.includes(sig) ? t.life.unchanged + 1 : 0;
      t.life.queries = [...t.life.queries.slice(-11), sig];
      if (t.life.unchanged >= 2) {
        const water = await one<{ seq: number }>(
          "SELECT coalesce(max(ordinal),0) AS seq FROM life_events WHERE noticed IS NOT NULL",
        );
        t.life.pause = {
          kind: "idle",
          scope: t.life.scope,
          start: t.now,
          until: t.now + 5 * minute,
          eventAfter: water!.seq,
        };
        state.nextAt = t.life.pause.until;
        writes.push(
          log(t.life.id, t.now, "sense", "body", {
            text: "反复查看没有新进展，小屋将在状态变化或五分钟后提醒你。",
          }),
        );
      }
    }
    if (!t.life.pause) state.nextAt = t.now + 1000;
    await save();
    // The action and its original operation number are durable before inspecting the *next* request.
    const next = await projected(t, t.now);
    if (next.ratio >= 1) {
      t.life.ratio = next.ratio;
      await seal(t, "overwork", { input: next.input, budget: windowPolicy().budget });
      await save();
      return stepResult(state, "asleep");
    }
    if (fatigueBand(next.ratio) !== fatigueBand(t.life.ratio)) {
      t.life.ratio = next.ratio;
      await save();
    }
    return stepResult(state, "acted");
  } finally {
    clearInterval(renewal);
    await unlock(lock);
  }
}

export async function nextLifeTime(at = Date.now()) {
  const { state } = await house(at);
  return Math.min(
    state.nextAt,
    nextBell(state),
    state.mode === "awake" ? ((await nextPromise(at)) ?? Infinity) : Infinity,
  );
}
