import type { SourceRefs, Fragment } from "./context";
import { env } from "cloudflare:workers";
import { numbers } from "../../config/numbers";
import { hourOf, type State } from "../../content/initial";
import { all, one, stmt } from "../../db/connection";
import { shanghaiDate } from "../promise-timing";
import type { Turn } from "./turn";

export const minute = 60000;
export type Signal = { kind: "mail" | "drawing" | "delivery" | "alarm" | "promise"; ref: string };
export type Pause = {
  kind: "wait" | "rest" | "settle" | "reading" | "idle";
  start: number;
  until: number;
  scope: string;
  target?: Signal;
  interruptPeer?: string;
  dozeAt?: number;
  book?: string;
  part?: number;
  after?: string;
  afterScope?: string;
  eventAfter?: number;
  screen?: {device:string;app:string;scope:string;stamp:string;page:string};
  alarmDue?: number;
  targetDue?: number;
};
export type Awake = {
  id: string;
  scope: string;
  policy?: "scene" | "legacy";
  area?: string;
  section?: string;
  target?: string;
  device?: string;
  toolPage?: number;
  optionPage?: {entry:string;page:number};
  ratio: number;
  turns: number;
  pause?: Pause;
  queries: string[];
  unchanged: number;
};
export type Evidence = {
  kind: string;
  source?: string;
  id?: string;
  evidence?: string[];
  category?: string;
  learn?: boolean;
};
export type Candidate = {kind:string;id:string;label:string;scope?:string;refs?:SourceRefs;page?:number;event?:string;work?:string;state?:string;type?:string;device?:string;app?:string};
export type Note = {
  text: string;
  candidates?: Candidate[];
  memory?: Evidence;
  reading?: { book: string; part: number };
  openingProgress?: number;
  openingPromise?: string;
  atHome?: boolean;
  refs?: SourceRefs;
  fragments?: Fragment[];
  callRefs?: SourceRefs;
  turn?: number;
  attempt?: number;
  perception?: boolean;
  perceivedText?: string;
  hintTarget?: string;
};
export type Choice = { call?:string; name: string; args: Record<string, unknown> };
export type Receipt = Note & {
  scope?: string;
  ref?: string;
  query?: boolean;
  status?: NonNullable<State["lastAction"]>["status"];
};
export type ActionLog = Choice & Receipt & { modelName?:string;modelArgs?:Choice["args"]; call: string; resultScope: string };
export type LogRow = { seq: number; at: number; kind: "sense" | "turn" | "end"; scope: string; data: string };
export type MediaRead=(q:import("../media/reading").ReadRequest)=>Promise<import("../media/reading").Observation>;
export type Acting = Turn & { mediaRead?:MediaRead; life: Awake; clock: () => number };
export const local = (at: number) => shanghaiDate(at).replace("T", " ");
export const hhmm = (at: number) => local(at).slice(-5);
export const peerOf = (scope: string) => (scope.startsWith("chat:") ? scope.slice(5) : undefined);
export const publicMailId = (ref: string) => ref.replace(/^qq:/, "");
export const canSee = (view: string, scope: string) =>
  scope === "body" || scope === "public" || view === scope;
export function log(
  session: string,
  at: number,
  kind: LogRow["kind"],
  scope: string,
  data: Note | ActionLog,
) {
  return stmt(
    "INSERT INTO life_log(session,at,kind,scope,data) VALUES(?,?,?,?,?)",
    session,
    at,
    kind,
    scope,
    JSON.stringify(data),
  );
}
export function history(session: string) {
  return all<LogRow>("SELECT seq,at,kind,scope,data FROM life_log WHERE session=? ORDER BY seq", session);
}
export async function serial(t: Acting, prefix: string) {
  const last = await one<{ value: number }>("SELECT value FROM life_serial WHERE prefix=?", prefix);
  const next = (last?.value ?? 0) + 1;
  t.writes.push(
    stmt(
      "INSERT INTO life_serial VALUES(?,?) ON CONFLICT(prefix) DO UPDATE SET value=excluded.value",
      prefix,
      next,
    ),
  );
  return prefix + next;
}
function thresholds() {
  const soft = Number(env.WHALE_FATIGUE_SOFT ?? 0.75);
  const high = Number(env.WHALE_FATIGUE_HIGH ?? 0.9);
  if (!(soft > 0 && soft < high && high < 1)) throw Error("困意阈值须依次位于零和一之间");
  return { soft, high };
}
export function fatigueBand(ratio: number) {
  const { soft, high } = thresholds();
  return ratio >= high ? 2 : ratio >= soft ? 1 : 0;
}
export function accrue(state: State, at: number) {
  const n = numbers.read(state.config);
  const body = state.body ?? { at: state.wokeAt ?? at, pressure: n.initialSleepPressure };
  const elapsed = Math.max(0, at - body.at);
  const life = state.life;
  const active = !life?.pause || life.pause.kind === "reading";
  const ratio = life?.ratio ?? 0;
  const extra = active ? fatigueBand(ratio) : 0;
  state.body = {
    at: Math.max(at, body.at),
    pressure: Math.min(
      n.maxWakingPressure,
      body.pressure + (elapsed / 3600000) * n.wakingPressurePerHour * (1 + extra),
    ),
  };
}
export function drowsiness(state: State, at: number) {
  const hour = hourOf(at);
  return (
    (state.body?.pressure ?? numbers.read(state.config).initialSleepPressure) + (hour < 7 || hour >= 23 ? 0.08 : 0)
  );
}
export function feeling(state: State, ratio: number) {
  const p = drowsiness(state, state.body?.at ?? state.wokeAt ?? Date.now());
  const band = fatigueBand(ratio);
  return (
    (p >= 1.1 ? "眼皮很沉" : p >= 0.7 ? "还有些困" : "身体还算精神") +
    (band === 2 ? "，已经有点读不进去了" : band === 1 ? "，继续专注有些费力" : "")
  );
}
