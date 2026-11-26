import { texts } from "../../config/texts";
import type { State } from "../../content/initial";
import { hour } from "./turn";

export function setMood(s:State,value:{label:string;cause:string;strength:number;hours:number},now:number) {
  s.mood=value.label;
  s.feeling={label:value.label,cause:value.cause,strength:value.strength,since:now,until:now+value.hours*hour};
}
export function currentMood(s:State,now:number) {
  if(!s.feeling) return {label:s.mood || texts.read(s.config).neutralMood,strength:0.25};
  const f=s.feeling,remaining=Math.max(0,Math.min(1,(f.until-now)/(f.until-f.since)));
  return remaining?{label:f.label,cause:f.cause,strength:Math.round(f.strength*remaining*100)/100}:{label:texts.read(s.config).neutralMood,strength:0};
}
