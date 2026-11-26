import { numbers } from "../config/numbers.ts";
import { dayOf } from "../content/initial";

export function shanghaiDate(ms:number) {
  return new Date(ms+numbers.defaults.shanghaiOffsetMs).toISOString().slice(0,16);
}

export function numberCN(s:string) {
  if (/^\d+$/.test(s)) return Number(s);
  const digit=(x:string)=>"零一二三四五六七八九".indexOf(x.replace("两","二"));
  if (s.includes("十")) { const [a,b]=s.split("十"); return (a?digit(a):1)*10+(b?digit(b):0); }
  return digit(s);
}
export function eventRelativeTime(phrase: string) {
  const n="[零一二两三四五六七八九十\\d]+";
  const event="(?:临睡|睡前|睡觉[之以]?前|入睡[之以]?前|醒来|睡醒|起床|下班|放学|饭[前后]|吃完饭|回家后|忙完|有空时)";
  const clock=n+"(?:[:：]\\d{1,2}|[点时](?!点)(?:半|"+n+"分?)?)";
  return new RegExp(event).test(phrase) &&
    !new RegExp(clock+"(?:钟|左右)?[，、 ]*"+event+"|"+event+"[，、 ]*(?:今晚|晚上|早上|下午)?"+clock).test(phrase);
}
export function planTiming(idea:string, when:string|undefined, base:number, proposed?:string) {
  const precise = when && /[零一二两三四五六七八九十\d]+(?:[:：点时]|分(?:钟)?后|个?半?小时后)/.test(when);
  const quote = when && (!eventRelativeTime(idea) || eventRelativeTime(when) || precise) ? when : idea;
  return {quote,due:promiseDue(quote,base,proposed)};
}
// A mention of "today" in an intention does not give bedtime a clock time.
export function promiseDue(phrase: string, base: number, proposed?: unknown): number | null {
  if(!phrase.trim() || eventRelativeTime(phrase)) return null;
  const n="[零一二两三四五六七八九十\\d]+";
  const relative = phrase.match(new RegExp("("+n+"|半)(个半|个)?\\s*(分钟|小时|天)(半)?(?:以|之)?后"));
  const amount = relative ? (relative[1] === "半" ? 0.5 : numberCN(relative[1])) +
    (relative[2] === "个半" || relative[4] ? 0.5 : 0) : 0;
  const dayWithHour = relative?.[3] === "天" && /早|晚|下午|中午|[:：点时]/.test(phrase);
  if (relative && !dayWithHour)
    return base + amount * ({分钟:60000, 小时:3600000, 天:86400000}[relative[3]] ?? 0);
  const midnight=Date.parse(dayOf(base)+"T00:00:00+08:00");
  const date=new Date(midnight+numbers.defaults.shanghaiOffsetMs);
  const weekday=(date.getUTCDay()+6)%7;
  const week=phrase.match(/(下下|下|本|这)?(?:周|星期|礼拜)([一二三四五六日天])/);
  const iso=phrase.match(/(\d{4})[-年](\d{1,2})[-月](\d{1,2})(?:日|号)?/);
  let day: number | undefined = dayWithHour ? midnight + amount * 86400000 : undefined;
  if (iso) {
    const target=Date.UTC(+iso[1],+iso[2]-1,+iso[3]);
    const check=new Date(target);
    if(check.getUTCFullYear()!==+iso[1] || check.getUTCMonth()!==+iso[2]-1 || check.getUTCDate()!==+iso[3]) return null;
    day=target-numbers.defaults.shanghaiOffsetMs;
  } else if (week) {
    const dow="一二三四五六日".indexOf(week[2].replace("天","日"));
    const offset = week[1]==="下下"?14:week[1]==="下"?7:!week[1]&&dow<weekday?7:0;
    day=midnight+(offset+dow-weekday)*86400000;
  } else if (/大后天|后天|明天|明早|明晚|明日|今天|今晚|今早/.test(phrase)) {
    day=midnight+(/大后天/.test(phrase)?3:/后天/.test(phrase)?2:/明[天早晚日]/.test(phrase)?1:0)*86400000;
  }
  const time=phrase.match(new RegExp("("+n+")(?:[:：时]|点(?!点|儿))(?:(半)|("+n+")(?:分)?)?"));
  const monthDay=phrase.match(/(?<![\d年])(\d{1,2})月(\d{1,2})(?:日|号)/);
  if(day===undefined && monthDay) {
    const month=+monthDay[1]-1,d=+monthDay[2];
    const year=date.getUTCFullYear()+(month<date.getUTCMonth() || (month===date.getUTCMonth() && d<date.getUTCDate())?1:0);
    const target=new Date(Date.UTC(year,month,d));
    if(target.getUTCMonth()!==month || target.getUTCDate()!==d) return null;
    day=target.getTime()-numbers.defaults.shanghaiOffsetMs;
  }
  if(day===undefined && /周末/.test(phrase)) day=midnight+(/下周末/.test(phrase)?12-weekday:Math.max(0,5-weekday))*86400000;
  if(day===undefined && /月|节|假期|工作日/.test(phrase) && typeof proposed==="string" &&
      /^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(proposed)) {
    const value=Date.parse(proposed+":00+08:00");
    if(Number.isFinite(value) && shanghaiDate(value)===proposed && value>=base-86400000) return value;
  }
  if (day!==undefined || time) {
    let hour=time?numberCN(time[1]):/晚|夜/.test(phrase)?20:/下午/.test(phrase)?15:/中午/.test(phrase)?12:9;
    if(time && hour<12 && /下午|晚上|晚间|傍晚|明晚|今晚/.test(phrase)) hour+=12;
    if(time && hour>=1 && hour<=2 && /中午|正午/.test(phrase)) hour+=12;
    if(time && hour>2 && hour<11 && /中午|正午/.test(phrase)) return null;
    if(time && hour===12 && /凌晨|午夜/.test(phrase)) hour=0;
    const minute=time?.[2]?30:time?.[3]?numberCN(time[3]):0;
    if(hour>23||minute>59||hour<0||minute<0) return null;
    if(day===undefined && /月|节|假期|工作日/.test(phrase)) return null;
    const result=(day??midnight)+hour*3600000+minute*60000;
    return day===undefined && result<base ? result+86400000 : result;
  }
  return null;
}
