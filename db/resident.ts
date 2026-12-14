import type { Statement } from "./connection";
import { numbers } from "../config/numbers";
import type { Overrides } from "../config/options";
import { dayOf, firstState, residentId, type State } from "../content/initial";
import { batch, one, stmt, transaction } from "./connection";

const read = () => one<{ state: string; revision: number }>("SELECT state,revision FROM resident WHERE id=?", residentId);

export async function house(now = Date.now()) {
  let row = await read();
  if (!row) {
    await stmt("INSERT INTO resident(id,state,revision) VALUES (?,?,0) ON CONFLICT DO NOTHING",residentId,JSON.stringify(firstState(now))).run();
    row = await read();
  }
  let state: State = JSON.parse(row!.state);
  if (state.cabinIdVersion !== 2) {
    const {migrateCabinData} = await import("../lib/cabin-migration");
    await migrateCabinData();
    row = await read();
    state = JSON.parse(row!.state);
  }
  return {state,revision:row!.revision};
}

// A public response must see one committed combination of preferences, room,
// activity details and works. Initialization is the only path that needs a write.
export async function houseSnapshot<T>(project: (snapshot: Awaited<ReturnType<typeof house>>) => Promise<T>) {
  const result = await transaction(async () => {
    const row = await read();
    if (!row) return;
    const state: State = JSON.parse(row.state);
    if (state.cabinIdVersion !== 2) return;
    return { value: await project({ state, revision: row.revision }) };
  }, true);
  if (result) return result.value;
  await house();
  return transaction(async () => project(await house()), true);
}
export async function currentOverrides(): Promise<Overrides | undefined> {
  const row = await one<{config: string | null}>("SELECT (state::jsonb#>'{config}') AS config FROM resident WHERE id=?", residentId);
  return row?.config ? JSON.parse(row.config) : undefined;
}

export async function tickLock(now: number) {
  await house(now);
  const token = crypto.randomUUID();
  const result = await stmt(
    "UPDATE resident SET lease=?,lease_until=? WHERE id=? AND lease_until<=?",
    token,
    now + numbers.defaults.tickLeaseMs,
    residentId,
    now,
  ).run();
  return result.changes ? token : null;
}
export async function unlock(token: string) {
  await stmt(
    "UPDATE resident SET lease=NULL,lease_until=0 WHERE id=? AND lease=?",
    residentId,
    token,
  ).run();
}
// Keep daily usage for diagnostics; it never controls whether an activity can run.
export async function recordModelCall(now: number) {
  const d = dayOf(now);
  await stmt(
    "UPDATE resident SET calls=CASE WHEN budget_day=? THEN calls+1 ELSE 1 END,budget_day=? WHERE id=?",
    d,
    d,
    residentId,
  ).run();
}
export async function discardModelCall(now: number) {
  await stmt("UPDATE resident SET calls=GREATEST(calls-1,0) WHERE id=? AND budget_day=?", residentId, dayOf(now)).run();
}
// All mutations in a turn, including memories and public posts, are fenced by the lease.
export async function commit(
  token: string,
  state: State,
  changes: Statement[],
  keepLease = false,
) {
  await transaction(async () => {
    const saved = await stmt(
      "UPDATE resident SET revision=revision+1,state=?" +
        (keepLease ? "" : ",lease=NULL,lease_until=0") + " WHERE id=? AND lease=?",
      JSON.stringify(state),
      residentId,
      token,
    ).run();
    if (!saved.changes) throw Error("本轮执行权已失效");
    await batch(changes);
  });
}
