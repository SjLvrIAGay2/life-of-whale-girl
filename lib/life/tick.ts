import { moveIn } from "../../config/resident-profile";
import { texts } from "../../config/texts";
import { numbers } from "../../config/numbers";
import { z } from "zod";
import { dayOf, residentId, type State } from "../../content/initial";
import { commit, house, tickLock, unlock } from "../../db/resident";
import { one, stmt } from "../../db/connection";
import { actionProblem, failureReason } from "../diagnostics";
import { recoverWorkEvidence, WorkInputError } from "../works";
import { initializeCabin } from "../cabin-store";
import { endActivity } from "../activities";
import { activityTrace, workInputTrace } from "../telemetry";
import { isClockUpgrade, upgradeSleep } from "../sleep";
import { finishAction, recoverLastAction } from "../action-result";
import { duePersonalPlans } from "../personal-plans";
import { upgradeExperience } from "../experience-migration";
import { ReflectionInputError } from "../reflection";
import { hour, clip, siteScope, privateScope, type Turn, remember } from "./turn";
import { actionSchema } from "./action-schema";
import { versions } from "./settings";
import { observeBedroom } from "./bedroom";
import { handleInboxTurn } from "./inbox-turn";
import { chooseAction } from "./choose-action";
import { execute } from "./execute";
import { writingHabit } from "./journal";

export async function tick(
  reason: "clock" | "inbox",
  peer?: string,
  now = Date.now(),
) {
  const lock = await tickLock(now);
  if (!lock) return { status: "busy" };
  // Image edits can outlast the initial three-minute lease.
  const started = Date.now();
  const renewal = setInterval(() => {
    void stmt(
      "UPDATE resident SET lease_until=? WHERE id=? AND lease=?",
      now + (Date.now() - started) + 180000, residentId, lock,
    ).run().catch(() => {});
  }, 60000);
  try {
    let { state } = await house(now);
    if (state.budgetRetryAt!==undefined) {
      delete state.budgetRetryAt;
      if (state.mode==="awake") state.nextAt=Math.min(state.nextAt,now);
      await commit(lock,state,[],true);
    }
    if (state.experienceVersion!==1) {
      const repairs=await upgradeExperience(state);
      await commit(lock,state,repairs,true);
    }
    if (state.lastAction === undefined || (state.lastAction === null && state.lastResult !== undefined)) {
      const recovery = await recoverLastAction(state);
      await commit(lock, state, recovery, true);
    }
    if(recoverWorkEvidence(state,now)) await commit(lock,state,[],true);
    const t: Turn = { state, now, writes: [], newMem: [] };
    const defs = await versions();
    const originalNext = state.nextAt;
    if (!(await one("SELECT id FROM memories WHERE id='move-in'"))) {
      remember(t, siteScope, "event", moveIn, {
        id: "move-in",
      });
    }
    if (isClockUpgrade(state)) {
      const current=state.currentActivity ? await one<{visibility:NonNullable<State["sharing"]>;made:number}>(
        "SELECT visibility,made FROM activities WHERE id=? AND made<=? AND json_extract(detail,'$.detail.kind')='sleep'",state.currentActivity,now) : null;
      if (await upgradeSleep(state,now,current?.visibility || state.sharing || "detail",current?.made) && state.currentActivity)
        t.writes.push(stmt("UPDATE activities SET until=? WHERE id=? AND json_extract(detail,'$.detail.kind')='sleep'",state.wakeAt,state.currentActivity));
      await commit(lock,state,t.writes.splice(0),true);
    }
    if(state.cabinVersion!==1) {
      await commit(lock,state,await initializeCabin(state),true);
    }
    if (observeBedroom(t)) {
      // A model failure, an incoming message or a restart cannot undo the bell or the completed sleep interval.
      await commit(lock,state,t.writes.splice(0),true);
    }
    const inbox = await handleInboxTurn(t, defs, lock, reason, peer);
    if (inbox) return inbox;
    const duePlans=reason==="clock" ? await duePersonalPlans(now) : [];
    if (reason === "clock" && (state.nextAt <= now || duePlans.length)) {
      const { result, previous, contacts, titles } = await chooseAction(t, defs, duePlans);
      t.writes.push(stmt("INSERT OR REPLACE INTO channel_state VALUES('activity-input/last-action',?)",
        JSON.stringify({at:now,previous})));
      for(const plan of duePlans) t.writes.push(stmt("UPDATE memories SET details=json_set(coalesce(details,'{}'),'$.presentedDue',?) WHERE id=? AND due=?",plan.due,plan.id,plan.due));
      const mark = t.writes.length,
        count = t.newMem.length,
        before = structuredClone(state);
      try {
        if(writingHabit(state,now).invited) state.journalHabit={everyDays:state.journalHabit?.everyDays??numbers.read(state.config).fallbackJournalDays,
          nextDay:dayOf(now+(state.journalHabit?.everyDays||numbers.read(state.config).fallbackJournalDays)*24*hour)};
        await execute(t, defs, actionSchema.parse(result?.action==="sleep"?{...result,minutes:undefined}:result), contacts, titles);
      } catch (error) {
        t.writes.length = mark;
        t.newMem.length = count;
        state = t.state = before;
        endActivity(t);
        const action=actionSchema.shape.action.safeParse(result?.action).data ?? "unknown";
        const field=error instanceof ReflectionInputError || error instanceof WorkInputError ? error.field : ["reflect","work"].includes(action) && error instanceof z.ZodError
          ? error.issues[0].path.join(".") : undefined;
        const prior=before.lastResult as {field?:string;attempts?:number}|undefined;
        const attempts=field && before.lastAction?.action===action && before.lastAction.status==="failed" && prior?.field===field
          ? (prior.attempts??1)+1 : 1;
        state.nextAt = now + (field ? [1,5,15][Math.min(attempts-1,2)] : 15) * 60000;
        const detail=actionProblem(error);
        finishAction(state,action,now,{status:"failed",summary:"这次动作未完成。"+detail,ref:error instanceof WorkInputError?error.ref:undefined,
          result:{error:detail,...(field ? {field,attempts,
            received:action==="work" ? {work:workInputTrace(result?.work)} : {evidenceId:clip(result?.evidenceId,80),idea:clip(result?.idea,350)}} : {})}});
        state.activity = texts.read(state.config).atHome;
        remember(
          t,
          privateScope,
          "access",
          "动作 " + (actionSchema.shape.action.safeParse(result?.action).data || "未识别") +
            " 未完成，原因 " + failureReason(error) + "。",
          {details:JSON.stringify({action,problem:detail,...(field?{field,attempts}: {})})},
        );
      }
      t.writes.push(...activityTrace(now,result,state));
    }
    if (
      t.writes.length ||
      (reason === "clock" && state.nextAt !== originalNext)
    )
      await commit(lock, state, t.writes);
    return { status: "ok", next: state.nextAt, activity: state.activity };
  } finally {
    clearInterval(renewal);
    await unlock(lock);
  }
}
