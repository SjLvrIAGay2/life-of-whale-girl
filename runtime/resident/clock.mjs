import { stmt } from "../../db/connection";
import { nextLifeTime, tick } from "../../lib/life/tick";
import { deliverQQ, nextQQDelivery } from "../../lib/qq/delivery";
import { reportFailure } from "./health.mjs";

export function createResidentClock({ mirror, backupResident, isClosed, timers = globalThis }) {
  let delivery,
    timer,
    timerAt = Infinity,
    running = false,
    requested = false;
  function deliverInBackground() {
    if (!delivery)
      delivery = deliverQQ()
        .then((events) => {
          if (events) after(0);
        })
        .catch((error) => reportFailure("qq_delivery", error))
        .finally(async () => {
          delivery = undefined;
          const next = await nextQQDelivery();
          if (next?.due != null) after(next.due - Date.now());
        })
        .catch((error) => reportFailure("qq_schedule", error));
    return delivery;
  }
  async function step() {
    // The outbox has its own clock. A delayed QQ acknowledgement never holds the actor lease.
    void deliverInBackground();
    const outcome = await tick();
    void deliverInBackground();
    await stmt(
      "INSERT INTO channel_state VALUES('clock-health',?) ON CONFLICT(id) DO UPDATE SET value=excluded.value",
      JSON.stringify({ time: Date.now(), status: outcome.status, host: "mac" }),
    ).run();
    if (["acted", "asleep"].includes(outcome.status)) {
      void backupResident().catch((error) => reportFailure("backup", error));
      void mirror();
    }
    return outcome;
  }
  function after(ms = 0) {
    if (isClosed()) return;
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
  async function loop() {
    if (running) {
      requested = true;
      return;
    }
    running = true;
    let delay = 30000;
    try {
      const result = await step();
      const due = await nextLifeTime();
      delay = (result.status === "busy" ? result.next : Math.min(result.next, due)) - Date.now();
    } catch (error) {
      reportFailure("clock", error);
    } finally {
      running = false;
      after(requested ? 0 : delay);
      requested = false;
    }
  }
  return {
    step,
    after,
    deliverInBackground,
    cancelTimer: () => {
      timers.clearTimeout(timer);
      timerAt = Infinity;
    },
  };
}
