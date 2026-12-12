import { numbers } from "../config/numbers.ts";
import type { State } from "../content/initial";
import type { ChatLine } from "../db/messages";

export function shanghaiDate(ms:number) {
  return new Date(ms+numbers.defaults.shanghaiOffsetMs).toISOString().slice(0,16);
}

export type SleepInterval = {made:number;until:number;wakeCause?:string|null};

type TimedLine = Pick<ChatLine,"made"|"platform_at">;

function times(line: TimedLine, readAt: number) {
  return {
    sentAt: line.platform_at ? shanghaiDate(line.platform_at.getTime()) : undefined,
    receivedAt: shanghaiDate(line.made),
    readAt: shanghaiDate(readAt),
    delayMinutes: Math.floor(Math.max(0,readAt-line.made)/60000),
  };
}
export function incomingTime(line: TimedLine, read: number) {
  const { sentAt, receivedAt, readAt } = times(line,read);
  return ((sentAt ? sentAt + " 发出，" : "") + receivedAt + " 收到，" + readAt + " 读到").replaceAll("T"," ");
}
export function messageTiming(
  line:TimedLine & Pick<ChatLine,"handled_at">, state:Pick<State,"mode"|"wokeAt">,
  now:number, receiptMode:string|undefined, sleeps:SleepInterval[],
) {
  const readAt=line.handled_at??now;
  const sleep=sleeps.find(interval=>interval.made<=line.made && line.made<interval.until);
  // A gateway receipt can race the clock committing an already due wake.
  const afterWake=state.mode==="awake" && state.wokeAt!==undefined && state.wokeAt<=line.made && line.made<=now;
  const receivedMode=sleep?"asleep":afterWake?"awake":receiptMode??"unknown";
  const timing=times(line,readAt);
  let afterSleep:string|undefined;
  if (line.handled_at==null && receivedMode==="asleep" && (sleep ? sleep.until<=readAt : state.mode==="awake")) {
    const wake=sleep?.wakeCause==="natural_wake"?"自然醒来":sleep?.wakeCause==="alarm_wake"?"听到闹钟醒来":"醒来";
    const waking=sleep?`你在 ${shanghaiDate(sleep.until)} ${wake}。`:"你后来醒了。";
    afterSleep=`${timing.receivedAt} 留言到达时你在睡觉。${waking}你在 ${timing.readAt} 才读到这条留言。`;
  }
  return {...timing,receivedMode,afterSleep};
}
