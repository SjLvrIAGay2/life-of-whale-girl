import { numbers } from "../../config/numbers";
import {
  chatContacts,
  identityFor,
  inboxWhere,
  nextInbox,
  nextFriendPromise,
  readBurst,
} from "../conversation";
import { commit } from "../../db/resident";
import { one, stmt } from "../../db/connection";
import type { Memory } from "../../db/memories";
import type { Setting } from "../../db/settings";
import { failureReason } from "../diagnostics";
import { reviewFriendBatch, reviewLegacyPromise } from "../friend-memory";
import { nextAnniversary } from "../shared-memory";
import { trace } from "../telemetry";
import { chatOutcome, finishAction } from "../action-result";
import { scopeFor, type Turn } from "./turn";
import { respond } from "./chat-response";

export async function handleInboxTurn(
  t: Turn, defs: Setting[], lock: string, reason: "clock" | "inbox", peer?: string,
) {
  const { state, now } = t;
  const sleepOnly=state.mode==="asleep";
  const maxBurst=numbers.read(state.config).chatBurstMs;
  const pending=await nextInbox(peer,sleepOnly,state.config);
  if (sleepOnly && !pending) {
    const waiting=await nextInbox(peer,false,state.config);
    if(waiting) {
      const first=await one<{id:string}>("SELECT id FROM messages WHERE peer=? AND side='in' AND handled_at IS NULL AND withheld=0 ORDER BY made,rowid LIMIT 1",waiting.peer);
      if(first && !await one("SELECT 1 FROM reply_turns WHERE id=?","sleep-"+first.id))
        t.writes.push(trace(scopeFor(await identityFor(waiting.peer)),now,"asleep",{inputs:[first.id],wakeAt:state.wakeAt},"sleep-"+first.id));
    }
    if (reason==="clock" && !t.writes.length) {
      let review=await reviewLegacyPromise(now);
      if(!review.length) review=await reviewFriendBatch(now);
      if(review.length) t.writes.push(...review);
    }
    if (t.writes.length) await commit(lock, state, t.writes);
    return { status: "asleep", wakeAt: state.wakeAt };
  }
  if (pending && pending.due <= now) {
    const { batch: burst, allPending } = await readBurst(pending.peer, sleepOnly?0:state.wokeAt, sleepOnly,state.config);
    if(!burst.length) return {status:"collecting"};
    let outcome;
    try {outcome=await respond(t, pending.peer, burst, defs);}
    catch(error) {
      await trace(scopeFor(await identityFor(pending.peer)),now,"failed",{reason:failureReason(error),incoming:burst.length,inputs:burst.map(line=>line.id)}).run();
      throw error;
    }
    if(outcome.status==="collecting") return outcome;
    // A correction may arrive during model inference or drawing. Leave the
    // original inputs unread and reconsider together once the sender pauses.
    if (allPending && now < burst[0].made + maxBurst) {
      const arrived = await stmt(
        "UPDATE messages SET batch_id=? WHERE peer=? AND "+inboxWhere(sleepOnly)+" AND made<=? AND id NOT IN (SELECT value FROM json_each(?))",
        burst[0].id, pending.peer, burst[0].made + maxBurst, JSON.stringify(burst.map(line => line.id)),
      ).run();
      if (arrived.meta.changes) {
        await trace(scopeFor(await identityFor(pending.peer)),now,"correction_arrived",{incoming:burst.length}).run();
        return { status: "collecting" };
      }
    }
    finishAction(state,"chat",t.now,chatOutcome(outcome.status,outcome.id,true),scopeFor(await identityFor(pending.peer)));
    await commit(lock, state, t.writes);
    return outcome;
  }
  if (pending) {
    if (t.writes.length) await commit(lock, state, t.writes);
    return { status: "collecting", next: pending.due };
  }
  const reminder = reason === "clock" ? await nextFriendPromise(now) : null;
  if (reminder && reminder.due <= now) {
    const [candidate] = await chatContacts(now, reminder.scope.slice(5));
    const outcome = candidate && await respond(t, candidate.peer, [], defs,
      "这项约定已到时间，请按约定实际履行。需要等待对方时可以保持安静。" + reminder.id + " " + reminder.body, true);
    const reviewed = outcome && outcome.status !== "deferred";
    if(!candidate) t.writes.push(trace(reminder.scope,now,"contact_deferred",{reason:"contact_preferences_or_pending",memory:reminder.id}));
    const occasion=await one<Memory>("SELECT * FROM memories WHERE id=? AND kind='occasion' AND hidden=0",reminder.id);
    if(occasion && outcome?.id) {
      const date=JSON.parse(occasion.details!);
      const next=nextAnniversary(date.month,date.day,now+86400000);
      if(candidate.peer.startsWith("qq-")) t.writes.push(stmt("INSERT OR REPLACE INTO channel_state VALUES(?,?)","occasion-receipt/"+outcome.id,JSON.stringify({id:occasion.id,next})));
      else t.writes.push(stmt("UPDATE memories SET due=? WHERE id=? AND scope=?",next,occasion.id,occasion.scope));
    }
    if(outcome?.id && await one("SELECT 1 FROM memories WHERE id=? AND kind='followup'",reminder.id)) {
      if(candidate.peer.startsWith("qq-")) t.writes.push(stmt("INSERT OR REPLACE INTO channel_state VALUES(?,?)","followup-receipt/"+outcome.id,reminder.id));
      else t.writes.push(stmt("UPDATE memories SET category='awaiting' WHERE id=? AND scope=?",reminder.id,reminder.scope));
    }
    const retryIn = reviewed ? 30 * 60000 : 5*60000;
    t.writes.push(stmt(`INSERT OR REPLACE INTO channel_state SELECT ?,? WHERE EXISTS
      (SELECT 1 FROM memories WHERE id=? AND due IS NOT NULL AND due<=? AND resolved=0 AND closed_by IS NULL)`,
      "promise-check/" + reminder.id, String(now + retryIn), reminder.id, now));
    if (outcome && outcome.status!=="collecting") finishAction(state,"chat",now,chatOutcome(outcome.status,outcome.id),reminder.scope);
    await commit(lock, state, t.writes);
    return { status: reviewed ? "promise_reviewed" : "promise_deferred" };
  }
}
