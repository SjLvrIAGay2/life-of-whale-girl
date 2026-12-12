import { env } from "cloudflare:workers";
import type { Statement } from "../../db/connection";
import { createHash } from "node:crypto";
import { initialSelf, residentId, type State } from "../../content/initial";
import { texts } from "../../config/texts";
import { numbers } from "../../config/numbers";
import { one, stmt, transaction, query } from "../../db/connection";
import { commit, house, tickLock, unlock } from "../../db/resident";
import { currentSetting } from "../../db/settings";
import { actionProblem, failureReason } from "../diagnostics";
import { endActivity } from "../activities";
import { nextBell, wakeBody } from "../sleep";
import {
  accrue,
  canSee,
  drowsiness,
  history,
  hhmm,
  local,
  log,
  minute,
  peerOf,
  fatigueBand,
  type Acting,
  type Awake,
  type Evidence,
  type Note,
  type Pause,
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
import { loadCabin } from "../cabin-store";
import { Physical, initializePosition } from "./physical";
import { mountScene } from "./scene-tools";
import { runScene } from "./scene-actions";
import { readOnDevice } from "./media-tools";
import type { ReadRequest, Observation } from "../media/reading";
import { resolveChoice } from "./tool-options";
import { stack, pageVersion, restorePages } from "./app-pages";
import { finishReading } from "./books";
import { beginAttempt, combineRefs, fence, frame } from "./context";
import { awakeOpening } from "../../config/prompts/tasks";
import { ask, prepareRequest, ToolCallError, windowPolicy } from "./react-model";
import { cancelSleepReview, perceptionHint } from "./associations";
import { timeMemory } from "../telemetry";
import { lastProgress, seal } from "./sleep-archive";
import { openingPromise } from "./memory-recall";

async function open(state: State, at: number, cause: string, writes: Statement[], wakeMemory?: Evidence) {
  const life: Awake = {
    id: crypto.randomUUID(),
    scope: "self",
    policy: env.WHALE_AWAKE_TOOLS === "legacy" ? "legacy" : "scene",
    turns: 0,
    ratio: 0,
    queries: [],
    unchanged: 0,
  };
  state.life = life;

  state.nextAt = at;
  state.lastAction = null;
  delete state.lastActionScope;
  const persona = (await currentSetting("persona"))?.value || initialSelf;
  writes.push(
    stmt("INSERT INTO life_sessions(id,opened,persona) VALUES(?,?,?)", life.id, at, persona),
    frame(life.id, "prompt", "body", at, 0, 0, { system: persona + "\n" + awakeOpening }),
    log(life.id, at, "sense", "body", {
      text:
        local(at) +
        " · " +
        cause +
        "。你在" +
        (state.inBed ? "床上" : state.place === "desk" ? "书桌前" : "小屋里") +
        "，这是这次清醒的开始。",
      memory: wakeMemory,
    }),
  );
  const settings = numbers.read(state.config);
  const [progress, reminder] = await Promise.all([
    lastProgress(at, settings.progressHistoryDays),
    openingPromise(at, settings),
  ]);
  if (progress) writes.push(log(life.id, at, "sense", "self", progress));
  if (reminder) {
    const peer = peerOf(reminder.audience);
    const refs = { ["memory:" + reminder.id]: reminder.content_version };
    writes.push(
      log(life.id, at, "sense", "self", {
        openingPromise: reminder.id,
        candidates: peer
          ? [{ kind: "peer", id: peer, label: peer, refs }]
          : [{ kind: "promise", id: reminder.id, label: reminder.body.slice(0, 60), refs }],
        refs,
        text:
          (peer ? "和" + peer + "还有约定" : "记得自己想做的一件事，" + reminder.body.slice(0, 120)) +
          (reminder.due == null ? "。" : "。回看时间是 " + local(reminder.due) + "。"),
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
        "INSERT INTO life_events(id,kind,ref,scope,at) SELECT ?,'alarm',?,'body',? WHERE NOT EXISTS (SELECT 1 FROM life_events WHERE kind='alarm' AND ref=? AND at=?) ON CONFLICT DO NOTHING",
        "alarm/" + id + "/" + due,
        id,
        due,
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
function pauseDeadline(p: Pause, state: State) {
  return (p.kind === "wait" || p.kind === "rest") && p.until === Number.MAX_SAFE_INTEGER
    ? p.start + numbers.read(state.config).eventReviewMinutes * minute : p.until;
}
export async function projectAwakeRequest(t: Acting, at: number, seed = "estimate") {
  return transaction(async () => {
    const { state } = await house(at);
    if (state.life?.id !== t.life.id || state.life.turns !== t.life.turns) throw Error("清醒现场已经变化");
    t = { ...t, state, life: state.life };
    await restorePages(t.state);
    const cabin = await loadCabin(t.state);
    initializePosition(cabin, state);
    const physical = new Physical(cabin, state);
    const events = t.life.pause ? [] : await pendingSenses(t.state, at, physical);
    const rows = await history(t.life.id);
    const mount = await mountScene(t, physical, rows, events, seed, seed !== "estimate");
    const persona = await one<{ persona: string }>("SELECT persona FROM life_sessions WHERE id=?", t.life.id);
    const request = prepareRequest(t.state, persona!.persona, rows, events, at, mount);
    return { events, mount, ...request };
  }, true);
}

async function advancePause(t: Acting) {
  const p = t.life.pause!;
  const signal = await matchPause(p, t.now, t.state);
  const bell = p.kind !== "reading" && nextBell(t.state) <= t.now ? nextBell(t.state) : Infinity;
  const matched = Math.min(bell, signal?.at ?? Infinity);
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
  if (p.kind === "settle" && matched > p.until && drowsiness(t.state, p.until) >= numbers.read(t.state.config).sleepAttemptPressure) {
    t.now = p.until;
    await seal(t, "sleep");
    return "asleep";
  }
  let note: Note;
  if (p.kind === "reading") {
    const physical = new Physical(await loadCabin(t.state), t.state),
      s = p.screen;
    const dev = s && physical.devices().find((i) => i.id === s.device);
    const app = s && dev && physical.apps(dev).find((i) => i.id === s.app);
    const valid =
      !s ||
      (dev &&
        app &&
        t.life.scope === s.scope &&
        t.life.device === s.device &&
        t.state.deviceScreens?.[s.device]?.app === s.app &&
        physical.stamp(dev, app) + String(t.state.deviceScreens?.[s.device]?.version) === s.stamp &&
        pageVersion(stack(t.state, s.device, s.app).at(-1)) === s.page);
    note = valid ? await finishReading(t) : { text: "这段阅读因设备或页面变化中断，书签保留在上一段末。" };
    if (p.after && note.perception)
      t.writes.push(
        log(t.life.id, t.now, "sense", p.afterScope!, { text: "到了段尾，想起刚才留的事：" + p.after }),
      );
  } else if (p.kind === "settle") {
    delete t.state.wakePeer;
    note = { text: "身体回执 · " + texts.read(t.state.config).stillAwake };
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
        (matched <= p.until
          ? (bell <= (signal?.at ?? Infinity) ? "闹钟响了。" : signal?.interrupted ? "约好可以打断等待的好友来信了。" : "等的事件已发生。")
          : p.target ? "到了复查时间，等待的事件还没发生。" : ""),
    };
  }
  if (p.kind === "rest" && t.state.currentActivity) {
    t.writes.push(stmt("UPDATE activities SET until=? WHERE id=?", t.now, t.state.currentActivity));
    delete t.state.currentActivity;
  }
  if (p.kind === "settle" || (p.kind === "reading" && note.perception)) note.memory ??= { kind: "event" };
  t.writes.push(log(t.life.id, t.now, "sense", p.scope, note));
  if (note.perception && t.life.scope === p.scope) await perceptionHint(t, note, p.scope);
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
        clock() + numbers.defaults.tickLeaseMs,
        residentId,
        lock,
      )
        .run()
        .catch(error => console.error(JSON.stringify({operation:"tick_renew",detail:failureReason(error)}))),
    numbers.defaults.tickLeaseMs / 3,
  );
  try {
    let { state } = await house(start);
    initializePosition(await loadCabin(state), state);
    const writes: Statement[] = [];
    await schedulePromises(start).run();
    const save = async () => {
      const committed = commit(lock, state, writes.splice(0), true);
      await (state.mode === "asleep" ? timeMemory("seal", committed) : committed);
    };
    if (state.mode === "asleep") {
      const mail = await wakeLetter(state.wakePeer, state.sleepAt, start, state);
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
      writes.push(
        stmt(
          "UPDATE memory_tasks SET status='ready',token=NULL,lease_until=NULL WHERE sleep_id=? AND kind='associate' AND status='leased'",
          state.sleepId ?? null,
        ),
      );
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
      const pause = t.life.pause;
      const deadline = pauseDeadline(pause, state);
      if (deadline !== pause.until) {
        pause.until = deadline;
        state.nextAt = Math.min(state.nextAt, pause.until);
        await save();
      }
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
    const seed = crypto.randomUUID();
    const input = await projectAwakeRequest(t, start, seed);
    t.life.ratio = input.ratio;
    if (input.ratio >= 1) {
      await seal(t, "overwork", { input: input.input, budget: windowPolicy().budget });
      await save();
      return stepResult(state, "asleep");
    }
    const turn = t.life.turns + 1;
    const requestRefs = combineRefs(input.messageRefs);
    const attempt = await beginAttempt(
      t.life.id,
      t.life.scope,
      start,
      turn,
      input.body,
      input.messageRefs,
      input.messageFragments,
      { ...windowPolicy(), estimatedInput: input.input, tools: input.toolMetrics },
      input.mount.options,
    );
    let choice;
    try {
      choice = await ask(input.body, async (response) => {
        await transaction(async () => {
          const active = await one("SELECT 1 FROM life_sessions WHERE id=? AND ended IS NULL", t.life.id);
          if (!active) return;
          const valid = await one<{ ok: boolean }>(
            "SELECT refs_current(?::jsonb) ok",
            JSON.stringify(requestRefs),
          );
          await frame(
            t.life.id,
            "response",
            t.life.scope,
            clock(),
            turn,
            attempt,
            valid?.ok ? response : { redacted: true },
            valid?.ok ? requestRefs : {},
          ).run();
        });
      });
    } catch (error) {
      await transaction(async () => {
        const update = await stmt(
          `UPDATE resident SET state=jsonb_set(state,'{nextAt}',to_jsonb(?::bigint)),revision=revision+1
          WHERE id=? AND lease=? AND state#>>'{life,id}'=? AND (state#>>'{life,turns}')::integer=?`,
          clock() + 30000,
          residentId,
          lock,
          t.life.id,
          turn - 1,
        ).run();
        if (update.changes) {
          await frame(t.life.id, "error", t.life.scope, clock(), turn, attempt, {
            error: actionProblem(error),
          }).run();
          if (error instanceof ToolCallError) await log(t.life.id, clock(), "sense", t.life.scope, {
            text: error.message, turn, attempt,
          }).run();
        }
      });
      throw error;
    }
    const previousScope = t.life.scope,
      session = t.life.id;
    const inboxEvents = input.mount.options.filter(
      (o) => o.entry === "open_letter" && typeof o.data.event === "string",
    );
    let selection: ReturnType<typeof resolveChoice> | undefined;
    const selectedChoice = () => selection ??= resolveChoice(input.mount.options, choice);
    let perceptionProblem: unknown;
    if (input.events.length || inboxEvents.length) {
      try {
        await transaction(async () => {
          const owner = await one<{ state: string; lease: string }>(
            "SELECT state,lease FROM resident WHERE id=? FOR UPDATE",
            residentId,
          );
          const world: State = JSON.parse(owner!.state);
          const latest = await one<{ n: number }>(
            "SELECT max(attempt_no) n FROM life_context_frames WHERE session_id=? AND turn_no=? AND kind='request'",
            session,
            turn,
          );
          if (
            owner?.lease !== lock ||
            world.life?.id !== session ||
            world.life.scope !== previousScope ||
            world.life.turns + 1 !== turn ||
            latest?.n !== attempt
          )
            throw Error("该次请求已过期");
          await fence(requestRefs).run();
          selectedChoice();
          const cabin = await loadCabin(world);
          initializePosition(cabin, world);
          await restorePages(world);
          const physical = new Physical(cabin, world);
          const visible = await pendingSenses(world, start, physical);
          if (input.events.some((e) => !visible.some((s) => s.id === e.id && s.sound === e.sound)))
            throw Error("原先的通知已不可感知");
          if (inboxEvents.length) {
            const probe: Acting = {
              state: world,
              life: world.life,
              now: start,
              clock,
              writes: [],
              newMem: [],
            };
            const fresh = await mountScene(probe, physical, await history(session), input.events, seed);
            for (const o of inboxEvents) {
              if (
                fresh.options.some(
                  (i) => i.entry === "open_letter" && i.data.event === o.data.event && i.stamp === o.stamp,
                )
              )
                await acknowledgeEvents([{ id: String(o.data.event) }], session, start)[0].run();
            }
          }
          for (const e of input.events) {
            await acknowledgeEvents([e], session, start)[0].run();
            await log(session, start, "sense", e.scope, { ...e.note, turn, attempt }).run();
          }
        });
      } catch (error) {
        perceptionProblem = error;
      }
    }
    const reads = new Map<string, Observation>();
    let readProblem: unknown;
    try {
      if (perceptionProblem) throw perceptionProblem;
      const { option, args } = selectedChoice();
      if (option.entry.startsWith("bili_") || option.entry.startsWith("heybox_")) {
        // Fetch outside the write transaction so a desk bridge, a withdrawal, or an operator
        // can make progress. Replay these exact observations after rechecking the frozen option.
        await fence(requestRefs).run();
        const world = structuredClone((await house()).state);
        if (world.life?.id !== session || world.life.scope !== previousScope) throw Error("现场已变化");
        const probe: Acting = {
          state: world,
          life: world.life!,
          clock,
          now: clock(),
          writes: [],
          newMem: [],
        };
        const c = await loadCabin(world);
        initializePosition(c, world);
        await restorePages(probe.state);
        const physical = new Physical(c, world);
        const fresh = await mountScene(probe, physical, await history(session), input.events, seed);
        if (JSON.stringify(resolveChoice(fresh.options, choice).option) !== JSON.stringify(option))
          throw Error("所选对象已变化");
        probe.mediaRead = async (q) => {
          const value = await readOnDevice(probe, q);
          reads.set(JSON.stringify(q), value);
          return value;
        };
        await runScene(probe, physical, option, args);
      }
    } catch (error) {
      readProblem = error;
    }
    const savedRead = async (q: ReadRequest) => {
      const observed = reads.get(JSON.stringify(q));
      if (!observed) throw Error("资料或书签在读取期间已变化");
      return observed;
    };
    const acted = await transaction(async () => {
      const saved = await one<{ data: string }>(
        "SELECT data FROM life_log WHERE session=? AND kind='turn' AND (data->>'turn')::integer=?",
        session,
        turn,
      );
      if (saved) {
        const original = JSON.parse(saved.data);
        const current = (await house()).state;
        const text = canSee(current.life?.scope ?? "self", original.resultScope)
          ? original.text
          : "这轮动作已提交。";
        return { replay: text as string };
      }
      const owner = await one<{ state: string; lease: string }>(
        "SELECT state,lease FROM resident WHERE id=? FOR UPDATE",
        residentId,
      );
      const fresh: State = JSON.parse(owner!.state);
      const active = await one<{ n: number }>(
        "SELECT max(attempt_no) n FROM life_context_frames WHERE session_id=? AND turn_no=? AND kind='request'",
        session,
        turn,
      );
      if (
        owner?.lease !== lock ||
        fresh.life?.id !== session ||
        fresh.life.turns + 1 !== turn ||
        active?.n !== attempt
      )
        return false;
      state = t.state = fresh;
      t.life = fresh.life;
      t.life.ratio = input.ratio;
      t.now = Math.max(start, clock());
      accrue(state, t.now);
      let result: Receipt,
        business = { name: choice.name, args: choice.args };
      let failed = false,
        sourcesValid = false,
        perceived = false;
      try {
        await query("SAVEPOINT perceive");
        if (t.life.scope !== previousScope) throw Error("受众已变化");
        await fence(requestRefs).run();
        sourcesValid = true;
        const selected = selectedChoice();
        const cabin = await loadCabin(state);
        const candidate = structuredClone(state);
        const action: Acting = {
          mediaRead: savedRead,
          state: candidate,
          life: candidate.life!,
          now: t.now,
          clock,
          writes: [],
          newMem: [],
        };
        initializePosition(cabin, candidate);
        await restorePages(action.state);
        const physical = new Physical(cabin, candidate);
        if (perceptionProblem) throw perceptionProblem;
        const freshMount = await mountScene(action, physical, await history(session), input.events, seed);
        const current = resolveChoice(freshMount.options, choice);
        if (JSON.stringify(selected.option) !== JSON.stringify(current.option))
          throw Error("所选对象、位置或页面已变化");
        await log(session, start, "sense", previousScope, { text: input.current }).run();
        perceived = true;
        await query("SAVEPOINT action");
        try {
          if (readProblem) throw readProblem;
          const outcome = await runScene(action, physical, current.option, current.args);
          result = outcome.result;
          business = outcome.business;
          await fence(result.refs ?? {}).run();
          for (const w of action.writes) await w.run();
          state = t.state = candidate;
          t.life = action.life;
        } catch (error) {
          await query("ROLLBACK TO SAVEPOINT action");
          throw error;
        }
      } catch (error) {
        if (!perceived) await query("ROLLBACK TO SAVEPOINT perceive");
        failed = true;
        result = {
          text:
            "工具未执行：" +
            (t.life.scope !== previousScope
              ? "受众已变化"
              : sourcesValid
                ? actionProblem(error)
                : "所见来源已变化"),
          status: "failed",
          query: true,
        };
      }
      t.now = Math.max(t.now, clock());
      const scope = result.scope ?? t.life.scope;
      const callRefs = sourcesValid ? requestRefs : {},
        refs = result.refs ?? (scope === previousScope ? callRefs : {});
      const data = {
        ...business,
        args: sourcesValid ? business.args : {},
        ...result,
        modelName: choice.name,
        modelArgs: sourcesValid ? choice.args : {},
        resultScope: scope,
        call: choice.call ?? "call_" + crypto.randomUUID().replaceAll("-", ""),
      };
      writes.push(
        log(session, t.now, "turn", previousScope, {
          ...data,
          refs,
          callRefs,
          turn,
          attempt,
        }),
      );
      if (business.name === "send_qq" && result.status === "queued")
        writes.push(
          stmt(
            `INSERT INTO outgoing_sources SELECT ?,key,value::int FROM jsonb_each_text(?::jsonb)
        ON CONFLICT DO NOTHING`,
            result.ref,
            JSON.stringify(callRefs),
          ),
        );
      const perception = result.perception
        ? result
        : !failed && input.events.filter((e) => e.note.perception && e.scope === scope).at(-1)?.note;
      if (perception) await perceptionHint(t, perception, previousScope);
      if (!failed && !(result.query && business.name === "look")) {
        state.lastAction = {
          action: business.name,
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
          .update(JSON.stringify([scope, business.name, business.args, result.text]))
          .digest("hex");
        t.life.unchanged = t.life.queries.includes(sig) ? t.life.unchanged + 1 : 0;
        t.life.queries = [...t.life.queries.slice(-11), sig];
        if (t.life.unchanged >= 2) {
          const water = await one<{ seq: number }>(
            "SELECT coalesce(max(ordinal),0) AS seq FROM life_events WHERE noticed IS NOT NULL",
          );
          const minutes = numbers.read(state.config).interactiveMinutes;
          t.life.pause = {
            kind: "idle",
            scope: t.life.scope,
            start: t.now,
            until: t.now + minutes * minute,
            eventAfter: water!.seq,
          };
          state.nextAt = t.life.pause.until;
          writes.push(
            log(t.life.id, t.now, "sense", "body", {
              text: "反复查看没有新进展，小屋将在状态变化或 " + minutes + " 分钟后提醒你。",
            }),
          );
        }
      }
      if (!t.life.pause) state.nextAt = t.now + 1000;
      await save();
      return true;
    });
    if (typeof acted === "object")
      return { ...stepResult((await house()).state, "acted"), receipt: acted.replay };
    if (!acted) return stepResult((await house()).state, "superseded");
    // The action and its original operation number are durable before inspecting the *next* request.
    return await transaction(async () => {
      const owner = await one<{ state: string; lease: string }>(
        "SELECT state,lease FROM resident WHERE id=? FOR UPDATE",
        residentId,
      );
      state = JSON.parse(owner!.state);
      if (owner?.lease !== lock || state.life?.id !== session || state.life.turns !== turn)
        return stepResult(state, "acted");
      t.state = state;
      t.life = state.life;
      const next = await projectAwakeRequest(t, t.now);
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
    });
  } finally {
    clearInterval(renewal);
    await unlock(lock);
  }
}

export async function nextLifeTime(at = Date.now()) {
  const { state } = await house(at);
  return Math.min(
    state.nextAt,
    state.life?.pause ? pauseDeadline(state.life.pause, state) : Infinity,
    nextBell(state),
    state.mode === "awake" ? ((await nextPromise(at)) ?? Infinity) : Infinity,
  );
}
