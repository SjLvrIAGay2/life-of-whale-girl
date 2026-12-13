import { sitePageLimit } from "../../config/site.ts";
import { gameRules } from "../../config/tool-guides/games";
import { z } from "zod";
import { catalog } from "./react-tools";

const id = z.string().trim().min(1).max(240),
  short = z.string().trim().min(1).max(240);
const draft = z.string().trim().min(1).max(1600),
  page = catalog.contacts.schema.shape.page;
const part = { id },
  list = { page },
  optId = id.optional();
const duration = {
  minutes: catalog.wait.schema.shape.minutes,
  until: catalog.wait.schema.shape.until,
  interruptPeer: optId,
};
const event = { ...duration, event: catalog.wait.schema.shape.event.unwrap(), ref: id };
const send = { text: catalog.send_qq.schema.shape.text.optional(), art: optId, fulfills: optId };
const note = { text: short, when: short, due: z.string().optional() };
const writing = { id, draft, next: short.optional() },
  drawing = { idea: short, style: short.optional(), baseArt: optId };
const point = {
  x: z.number().finite().nonnegative().optional(),
  y: z.number().finite().nonnegative().optional(),
};
const layout = {
  parent: optId,
  region: optId,
  ...point,
  rotation: z.union([z.literal(0), z.literal(90), z.literal(180), z.literal(270)]).optional(),
};
const title = z.string().trim().min(1).max(60),
  slug = z.string().regex(/^[a-z][a-z0-9-]{0,47}$/);
const block = { page: id, id },
  destination = { parent: optId, before: optId };
const game = catalog.game.schema.shape.game;
export const areas = [
  "reading",
  "bili",
  "heybox",
  "site",
  "studio",
  "memory",
  "phone",
  "computer",
  "time",
  "games",
  "furniture",
  "sharing",
] as const;
export const bodyActions = [
  "pick_up",
  "put_down",
  "sit_on",
  "stand_up",
  "open_container",
  "close_container",
] as const;
function tool<T extends z.ZodRawShape>(description: string, shape: T) {
  return { description, schema: z.strictObject(shape) };
}
export const entries = {
  look: tool("选择现场菜单中完整的一行。走动、观察和开屏用 step，翻页用 section，原信分享用 link。指定空地时另填厘米坐标。", {
    target: optId,
    place: id.optional(),
    forAction: optId,
    region: optId,
    ...point,
    area: id.optional(),
    section: optId,
    device: optId,
    app: optId,
    link: optId,
  }),
  focus: catalog.focus,
  wait: tool("等若干分钟或等到上海当地时刻。", duration),
  rest: tool("到床上或原地休息，可选时长或结束时刻。", duration),
  try_sleep: catalog.try_sleep,
  wait_for_event: tool("等选定事件发生，可指定截止时间。", event),
  rest_for_event: tool("休息到选定事件发生，可指定截止时间。", event),
  set_alarm: tool("设置伸手可及的这只闹钟。", { target: id, time: short }),
  pick_up: tool("将这件物品拿在手中。", { target: id }),
  put_down: tool("把手中的物品放到选定落点。", { target: id, to: id }),
  sit_on: tool("坐到选定的空座位上。", { target: id }),
  stand_up: tool("从现在的座位或床面起身。", {}),
  open_container: tool("打开眼前容器的开口。", { target: id, region: id }),
  close_container: tool("合上眼前容器的开口。", { target: id, region: id }),
  bili_browse_feed: tool("看鲸鱼娘账号的 B 站首页推荐。", list),
  bili_search_videos: tool("在 B 站按关键词搜索视频。", { query: short, page }),
  bili_open_video: tool("打开所选 B 站视频或分 P 的资料。", {
    id,
    part: z.number().int().positive().optional(),
  }),
  bili_list_bookmarks: tool("查看可续读的 B 站字幕书签。", list),
  bili_save_subtitles: tool("保存当前分 P 的字幕书签。", { question: short.optional() }),
  bili_read_subtitles: tool("读一段字幕，段尾交付原文并推进书签。", { id: optId, after: short.optional() }),
  bili_view_storyboard: tool("查看当前分 P 的下一份分镜图。", {}),
  bili_read_comments: tool("读当前视频的评论页。", {}),
  bili_read_replies: tool("读所选根评论下的回复。", { root: id }),
  bili_list_history: tool("查看自己账号的观看历史。", {}),
  bili_list_watch_later: tool("查看自己账号的稍后再看清单。", {}),
  bili_back: tool("返回本机 B 站的上一页。", {}),
  heybox_browse_feed: tool("翻小黑盒的推荐帖子。", list),
  heybox_search_feed: tool("在推荐流内按关键词查找帖子。", { query: short, page }),
  heybox_open_post: tool("打开选中的小黑盒帖子。", part),
  heybox_list_bookmarks: tool("查看可续读的小黑盒文章书签。", list),
  heybox_save_article: tool("保存当前帖子的正文书签。", { question: short.optional() }),
  heybox_read_article: tool("从书签或当前帖读一段正文。", { id: optId, after: short.optional() }),
  heybox_read_comments: tool("读当前帖子的讨论页。", {}),
  heybox_back: tool("返回本机小黑盒的上一页。", {}),
  contacts: catalog.contacts,
  inbox: catalog.inbox,
  open_letter: catalog.open_letter,
  chat_history: catalog.chat_history,
  message_friend: tool("主动给当前好友发文字或成稿。", send),
  reply_to_letter: tool("回复已打开的这封信，可附成稿。", { ...send, replyTo: id }),
  check_delivery: tool("核对所选 QQ 投递。", part),
  check_art_job: tool("在书桌核对所选画稿任务。", part),
  recall: catalog.recall,
  read_memory: catalog.read_memory,
  promises: catalog.promises,
  note_personal_promise: tool("给自己记下挂念。", note),
  record_chat_promise: tool("引用本关系已确认发出的原话，记下约定。", { ...note, outgoing: id }),
  resolve_promise: catalog.resolve_promise,
  works: tool("看书桌上的作品、成稿和画稿任务。", list),
  start_writing: tool("新建一篇文字稿。", { title: short, draft: draft.optional(), next: short.optional() }),
  continue_writing: tool("推进选中的文字稿。", writing),
  finish_writing: tool("以这次正文完成选中的稿件。", { id, draft }),
  shelve_work: tool("暂放选中的作品。", { id, next: short.optional() }),
  resume_work: tool("恢复选中的作品。", part),
  start_drawing: tool("为新画作提交构想。", drawing),
  continue_drawing: tool("接着选中的旧画作修改。", { ...drawing, work: id }),
  start_game: tool("新开一局游戏。", { game }),
  look_game: tool("看选中存档的盘面。", part),
  play_gomoku: tool("在这盘五子棋的空位落子。", { id, move: id }),
  move_sokoban: tool(gameRules.sokoban, { id, move: id }),
  pause_game: tool("暂存这一局。", part),
  resume_game: tool("接着玩这一局。", part),
  add_furniture: tool("在小屋添置一件家具。", { kind: id, ...layout }),
  move_furniture: tool("将选中的家具搬到新落点。", { id, ...layout }),
  stow_furniture: tool("将这件家具连同子件收起。", part),
  share: catalog.share,
  post: catalog.post,
  site_inspect_draft: tool("查看本站草稿、页面和版本。", { page: optId }),
  site_list_components: tool("查看可添加的居民组件。", {}),
  site_list_sources: tool("查看选中组件可用的公开素材。", { type: id, date: z.iso.date().optional() }),
  site_add_block: tool("向所选页面添加区块。", {
    page: id,
    type: id,
    ...destination,
    title: title.optional(),
    text: z.string().max(2000).optional(),
    bind: optId,
  }),
  site_move_block: tool("将区块移到目标页或分区内的同级位置。", { ...block, to: id, ...destination }),
  site_set_block_layout: tool("调整一个区块在所选设备上的列宽或顺序。", {
    ...block,
    device: z.enum(["mobile", "desktop"]),
    span: z.number().int().min(1).max(12).optional(),
    order: z.number().int().min(0).max(99).optional(),
  }),
  site_remove_block: tool("移除页面上的区块和其子项。", block),
  site_add_page: tool("新建一个页面。", { page: slug, title }),
  site_rename_page: tool("修改已有页面的标题。", { page: id, title }),
  site_remove_page: tool("移除选中的子页面。", { page: id }),
  site_set_navigation: tool("按照给出的页面顺序设置导航。", { nav: z.array(id).max(sitePageLimit) }),
  site_set_theme: tool("调整网站明暗、主色或纸色。", {
    mode: z.enum(["light", "dark"]).optional(),
    primary: z
      .string()
      .regex(/^#[a-f\d]{6}$/i)
      .optional(),
    paper: z
      .string()
      .regex(/^#[a-f\d]{6}$/i)
      .optional(),
  }),
  site_preview: tool("预览当前草稿的手机与桌面布局。", {}),
  site_publish: tool("发布刚刚预览的草稿。", {}),
  site_rollback: tool("恢复所选的上线版本并同步草稿。", { version: id }),
  site_back: tool("回到编辑台上一页。", {}),
};
export type EntryName = keyof typeof entries;
export const always = ["look", "focus", "wait", "rest", "try_sleep"] as const;
