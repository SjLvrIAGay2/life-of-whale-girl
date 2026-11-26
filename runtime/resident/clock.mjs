import { sqlite } from "../bindings.mjs";
import { stmt } from "../../db/connection";
import { house } from "../../db/resident";
import { nextPersonalPlan } from "../../lib/personal-plans";
import { tick } from "../../lib/life/tick";
import { nextBell } from "../../lib/sleep";
import { deliverQQ, nextQQDelivery } from "../../lib/qq/delivery";
import { nextFriendPromise, nextInbox } from "../../lib/conversation";
import { pendingFriendLetters } from "../../lib/friend-memory";
import { reportFailure } from "./health.mjs";

export function createResidentClock({ mirror, backupResident, isClosed }) {
  let deliveryPump;
  function deliverInBackground() {
    if(deliveryPump) return;
    deliveryPump=deliverQQ().catch(error=>reportFailure("qq_delivery",error)).finally(async()=>{
      deliveryPump=undefined;
      if(!isClosed() && (await nextQQDelivery())?.due!=null) after(1500);
    }).catch(error=>reportFailure("qq_schedule",error));
  }
  async function selfTurn() {
    let outcome;
    try { outcome = await tick("clock"); }
    finally { deliverInBackground(); }
    await stmt(
      "INSERT OR REPLACE INTO channel_state VALUES('clock-health',?)",
      JSON.stringify({ time: Date.now(), status: outcome.status, host: "mac" }),
    ).run();
    void backupResident().catch((error) => { reportFailure("backup", error); });
    void mirror();
    return outcome;
  }
  let timer,
    timerAt = Infinity,
    active = false,
    requested = false;
  function after(ms) {
    if (isClosed()) return;
    const due = Date.now() + Math.max(1200, ms);
    if (timerAt <= due) return;
    clearTimeout(timer);
    timerAt = due;
    timer = setTimeout(() => { timerAt = Infinity; void loop(); }, due - Date.now());
  }
  async function loop() {
    if (active) {
      requested = true;
      return;
    }
    active = true;
    let delay = 45000;
    try {
      const outcome = await selfTurn(),
        now = Date.now(),
        { state } = await house();
      const planDue=state.mode==="awake" ? await nextPersonalPlan() : Infinity;
      const next = state.mode === "asleep" ? state.wakeAt : Math.min(state.nextAt,planDue);
      const inbox = await nextInbox(undefined,state.mode==="asleep");
      const delivery = await nextQQDelivery();
      const sleepWork = state.mode==="asleep" && sqlite.prepare(`SELECT 1 WHERE EXISTS(SELECT 1 ${pendingFriendLetters})
        OR EXISTS(SELECT 1 FROM memories WHERE kind='promise' AND scope LIKE 'chat:%' AND topic IS NULL AND resolved=0)`).get();
      const promise = state.mode === "awake" && !inbox ? await nextFriendPromise() : null;
      // tick waits for the rest of an incoming turn before attempting other activity.
      const nextWork = Math.min(inbox?.due ?? Math.min(next || now + 45000, promise?.due ?? Infinity),
        state.mode==="asleep"?state.wakeAt:Infinity);
      delay = outcome.status === "busy" ? 5000 :
        Math.max(1200, Math.min(nextWork, nextBell(state), delivery?.due ?? Infinity, sleepWork ? now+3000 : Infinity) - now);
    } catch (error) {
      const detail = reportFailure("clock", error);
      await stmt(
        "INSERT OR REPLACE INTO channel_state VALUES('clock-health',?)",
        JSON.stringify({ time: Date.now(), status: "error", host: "mac", detail }),
      ).run().catch((dbError) => { reportFailure("clock_health", dbError); });
    } finally {
      active = false;
      if (requested) {
        requested = false;
        delay = 1500;
      }
      after(delay);
    }
  }
  return { after, deliverInBackground, cancelTimer: () => clearTimeout(timer) };
}
