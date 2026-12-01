import { z } from "zod";
import { moveSchema } from "../cabin-furniture";
import { peerOf } from "./awake";

const id = z.string().trim().min(1).max(180);
const selectedId = (hint: string) => z.string({ error: hint }).trim().min(1, hint).max(180).describe(hint);
const short = z.string().trim().min(1).max(240);
const page = z.number().int().min(1).max(10000).optional();
const timer = {
  minutes: z.number().positive().max(1440).optional(),
  until: z
    .string()
    .regex(/^\d{4}-\d\d-\d\d[T ]\d\d:\d\d$/)
    .optional(),
  event: z.enum(["delivery", "drawing", "mail", "alarm", "promise"]).optional(),
  ref: id.optional(),
  interruptPeer: id.optional(),
};
function tool<T extends z.ZodRawShape>(description: string, shape: T) {
  return { description, schema: z.strictObject(shape) };
}
export const catalog = {
  look: tool("看眼前的小屋、位置和身体，或走到床边、书桌前。在公开视图也会看到可引用的日常及编号。", { place: z.enum(["bed", "desk"]).optional() }),
  bookmarks: tool("翻看书签、实际停下的段落和阅读缘由。", { page }),
  read_next: tool("从指定书签读到下一段末，小屋计时，到段尾递入正文。after 可留下读完再做什么。", {
    id: selectedId("请从 bookmarks 选择要续读的书签编号。"),
    after: short.optional(),
  }),
  find_reading: tool("翻 B 站或小黑盒的标题，拿资料编号。", {
    source: z.enum(["bili", "heybox"]),
    query: short.optional(),
    page,
  }),
  save_reading: tool("按 find_reading 给出的来源和资料编号存书签。默认取 B 站字幕或小黑盒正文，可附想追问的问题。", {
    source: z.enum(["bili", "heybox"], { error: "请填写 find_reading 的来源 bili 或 heybox。" }),
    id: selectedId("请从 find_reading 选择资料编号。"),
    material: z.enum(["open", "subtitles"]).optional(),
    question: short.optional(),
  }),
  contacts: tool("查看可联系的 QQ 好友。", { page }),
  inbox: tool("看手机上的通知，只显示发信人和编号。", { page }),
  open_letter: tool("打开指定编号的通知，转到该好友的受众视图，看这封信的原话。", { id, page }),
  focus: tool("切换可见的记录和可用工具。自己的视图用 self，小屋的公开活动用 public。联系好友时，从自己的视图选择对方的 qq- 编号。", {
    audience: id,
  }),
  chat_history: tool("翻当前好友已打开的信和经平台确认的回信。", { page }),
  read_memory: tool("按记忆编号逐页翻阅有出处的原文。", { id, page }),
  recall: tool("按线索回想当前受众能看到的经历，返回日期和证据出处。", { cue: short, page }),
  promises: tool("查看这段关系或自己的约定，以及回看条件。", { page }),
  remember_promise: tool("记下自己的挂念，或引用已实际发出的 QQ 原话登记约定。到时提醒。", {
    text: short,
    when: short,
    due: z.string().optional(),
    outgoing: id.optional(),
  }),
  resolve_promise: tool("把当前范围的一项约定标记为已处理。", { id }),
  works: tool("到书桌前看当前受众可用的成稿编号、作品进展和后台任务。", { page }),
  edit_work: tool("新建、推进、完成或暂放当前受众的写作作品。", {
    op: z.enum(["start", "advance", "finish", "shelve", "resume"]),
    id: id.optional(),
    title: short.optional(),
    draft: z.string().max(1600).optional(),
    next: short.optional(),
  }),
  draw: tool("提交一份画稿，在后台生成。续画时从 works 选作品编号填入 work，小屋会接着上一稿画。", {
    idea: short,
    style: short.optional(),
    work: id.optional(),
    baseArt: id.optional(),
  }),
  check_receipt: tool("按原编号核对 QQ 投递或画稿任务的当前进度。", { id }),
  send_qq: tool(
    "发给眼前这位好友，可附此处可分享的成稿。回复时填来信编号。履行已有约定可填 fulfills，平台确认后结清。入列后查原编号。",
    {
      text: z.string().trim().max(1000),
      art: id.optional(),
      replyTo: id.optional(),
      fulfills: id.optional(),
    },
  ),
  game: tool("在小屋玩一盘五子棋或推箱子，一次只走一步。", {
    game: z.enum(["gomoku", "sokoban"]),
    op: z.enum(["start", "look", "move", "pause", "resume"]),
    id: id.optional(),
    move: z.string().max(12).optional(),
  }),
  arrange: tool("摆放或移动屋里的一件家具。", moveSchema.shape),
  share: tool("调整小屋日常的公开展示程度。", { visibility: z.enum(["hidden", "summary", "detail"]) }),
  post: tool("在公开视图写当天的动态。text 填正文，source 填 look 列出的一条公开日常的编号。每天可发布一篇。", {
    text: z.string({ error: "请在 text 填写要发布的正文。" }).trim().min(1, "请填写动态正文。").max(1000),
    source: selectedId("请从 look 的公开日常选择一条活动编号。"),
  }),
  wait: tool(
    "等到某个上海时间、若干分钟后或指定事件。事件给 event 和 ref，允许某位好友提前打断可给 interruptPeer。",
    timer,
  ),
  rest: tool("躺着休息。普通来信留到到点；可选提前提醒条件。", timer),
  set_alarm: tool("设置小屋闹钟，填写上海当地的 HH:mm 或 YYYY-MM-DDTHH:mm。", { time: short }),
  try_sleep: tool("尝试入睡，等身体确认。需要允许某位好友来信叫醒时填 wakePeer。", {
    wakePeer: id.optional(),
  }),
};
export type ToolName = keyof typeof catalog;
export function available(name: ToolName, scope: string) {
  if (name === "send_qq" || name === "chat_history") return !!peerOf(scope);
  if (name === "post" || name === "share" || name === "arrange" || name === "game") return scope === "public";
  if (name === "contacts") return scope === "self";
  if (name === "open_letter" || name === "inbox") return scope !== "public";
  if (name === "remember_promise" || name === "resolve_promise") return scope !== "public";
  return true;
}
const definitions = Object.entries(catalog).map(([name, t]) => {
  const { $schema: _, ...parameters } = z.toJSONSchema(t.schema);
  return { type: "function" as const, function: { name, description: t.description, parameters } };
});
export function toolsFor(scope: string) {
  return definitions.filter((t) => available(t.function.name as ToolName, scope));
}
