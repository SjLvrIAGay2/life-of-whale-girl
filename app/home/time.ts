import { texts } from "../../config/texts";

export const date = (t: number) =>
  new Date(t).toLocaleDateString("zh-CN", { timeZone: texts.defaults.timezone, month: "long", day: "numeric" });
export const moment = (t: number) =>
  new Date(t).toLocaleString("zh-CN", {
    timeZone: texts.defaults.timezone,
    hour12: false,
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
