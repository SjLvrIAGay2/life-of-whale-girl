import { one } from "../../db/connection";
import { nextLifeTime, tick } from "../../lib/life/tick";
import { deliverQQ, nextQQDelivery } from "../../lib/qq/delivery";
import { reportFailure } from "./health.mjs";

export function createResidentClock({ mirror, backupResident, isClosed, timers = globalThis }) {
  let delivery,
    lastRevision,
    timer,
    timerAt = Infinity,
    running,
    stopping = false,
    requested = false;
  function deliverInBackground() {
    if (stopping) return delivery;
    if (!delivery)
      delivery = deliverQQ()
        .then((events) => {
          if (events) after(0);
        })
        .catch((error) => reportFailure("qq_delivery", error))
        .finally(async () => {
          if (stopping) return;
          const next = await nextQQDelivery();
          if (next?.due != null) after(next.due - Date.now());
        })
        .catch((error) => reportFailure("qq_schedule", error))
        .finally(() => { delivery = undefined; });
    return delivery;
  }
  async function recordStep(status) {
    const {revision}=await one(
      `INSERT INTO channel_state VALUES('clock-health',?) ON CONFLICT(id) DO UPDATE SET value=excluded.value
       RETURNING (SELECT revision FROM resident WHERE id='whale') AS revision`,
      JSON.stringify({ time: Date.now(), status, host: "mac" }),
    );
    // Waking, finishing a passage and recording a failed model call can all commit
    // state before the clock reports a completed action.
    if (!stopping && status!=="busy" && revision!==lastRevision) {
      lastRevision=revision;
      void backupResident().catch((error) => reportFailure("backup", error));
      void mirror();
    }
  }
  async function step() {
    // The outbox has its own clock. A delayed QQ acknowledgement never holds the actor lease.
    void deliverInBackground();
    let outcome;
    try {
      outcome = await tick();
    } catch(error) {
      await recordStep("error").catch(e=>reportFailure("clock_health",e));
      throw error;
    }
    void deliverInBackground();
    await recordStep(outcome.status);
    return outcome;
  }
  function after(ms = 0) {
    if (stopping || isClosed()) return;
    const due = Date.now() + Math.min(2147483000, Math.max(20, ms));
    if (timerAt <= due) return;
    timers.clearTimeout(timer);
    timerAt = due;
    timer = timers.setTimeout(
      () => {
        timerAt = Infinity;
        return loop();
      },
      Math.max(0, due - Date.now()),
    );
  }
  function loop() {
    if (stopping || isClosed()) return;
    if (running) {
      requested = true;
      return running;
    }
    return running = runOnce();
  }
  async function runOnce() {
    let delay = 30000;
    try {
      const result = await step();
      const due = await nextLifeTime();
      delay = (result.status === "busy" ? result.next : Math.min(result.next, due)) - Date.now();
    } catch (error) {
      reportFailure("clock", error);
    } finally {
      running = undefined;
      after(requested ? 0 : delay);
      requested = false;
    }
  }
  function cancelTimer() {
    timers.clearTimeout(timer);
    timerAt = Infinity;
  }
  async function drain() {
    stopping = true;
    cancelTimer();
    await Promise.all([running,delivery]);
  }
  return { step, after, deliverInBackground, cancelTimer, drain };
}
