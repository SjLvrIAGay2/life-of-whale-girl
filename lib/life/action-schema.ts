import { numbers } from "../../config/numbers";
import { configCommand } from "../configuration";
import { z } from "zod";
import { readActions, readingSources, historyCursor } from "../media/reading";
import { gameKinds } from "../games";
import { studioSchema } from "../studio/schema";
import { readingGoals } from "../personal-plans";
import { moveSchema } from "../cabin-furniture";

export const mediaSchema = z.object({
  source: z.enum(readingSources),
  action: z.enum(readActions),
  query: z.string().max(numbers.defaults.mediaQueryChars).optional(),
  id: z.string().max(numbers.defaults.mediaIdChars).optional(),
  root: z.string().max(numbers.defaults.mediaRootChars).optional(),
  page: z.number().int().min(1).max(numbers.defaults.mediaPageMax).optional(),
  offset:z.number().int().min(0).max(numbers.defaults.mediaOffsetMax).optional(),
  cursor: historyCursor.optional(),
});
export const actionSchema = z.object({
  action: z.enum([
    "config", "help",
    "rest",
    "read","change_titles",
    "draw",
    "room","object",
    "sleep","alarm","get_up",
    "rename",
    "plan",
    "resolve",
    "chat",
    "revise",
    "use_tool",
    "rollback",
    "use_mcp",
    "request_mcp",
    "work",
    "share_dream","play","share","reflect","journal","site","archive",
  ]),
  play:z.object({game:z.enum(gameKinds),op:z.enum(["start","look","move","pause","resume","restart","next"]),
    id:z.string().max(80).optional(),move:z.string().max(12).optional(),note:z.string().max(180).optional()}).optional(),
  config:configCommand.optional(),
  site:studioSchema.optional(),
  object:z.unknown().optional(),
  visibility:z.enum(["hidden","summary","detail"]).optional(),
  journal:z.enum(["write","skip","habit"]).optional(),
  everyDays:z.number().int().min(0).max(365).optional(),
  minutes: z.preprocess(v=>typeof v==="number" || (typeof v==="string" && v.trim()!=="") ?
    (Number.isFinite(Number(v)) ? Math.min(720,Math.max(1,Math.round(Number(v)))) : undefined) : undefined,z.number().optional()),
  readingGoal:z.enum(readingGoals).optional(),
  target:z.object({source:z.enum(readingSources),id:z.string().max(numbers.defaults.mediaIdChars).optional(),page:mediaSchema.shape.page}).optional(),
  archive:z.object({kind:z.enum(["activity","dream"]),query:z.string().max(120).optional(),date:z.iso.date().optional(),
    offset:z.number().int().nonnegative().default(0)}).optional(),
  describe:z.boolean().optional(),
  when: z.string().max(120).optional(),
  dueLocal: z.string().max(16).optional(),
  thought: z.string().max(300).optional(),
  attention: z.string().max(160).optional(),
  question:z.object({text:z.string().trim().min(1).max(160),source:mediaSchema.shape.source.optional(),
    id:mediaSchema.shape.id,page:mediaSchema.shape.page}).nullable().optional(),
  focusWork:z.string().max(100).nullable().optional(),
  posture: z.enum(["in_bed","up"]).optional(),
  alarm: z.object({op:z.enum(["set","off","snooze"]),id:z.string().max(60).optional(),
    time:z.string().max(32).optional(),minutes:z.number().positive().optional()}).optional(),
  idea: z.string().max(350).optional(),
  reference: z.string().max(45).optional(),
  contact: z.union([z.number().int().positive(),z.string().max(60)]).optional(),
  name: z.string().max(100).optional(),
  move: moveSchema.optional(),
  media: mediaSchema.optional(),
  value: z.unknown().optional(),
  evidenceId: z.string().max(80).optional(),
  work: z.unknown().optional(),
  planId: z.string().max(100).optional(),
  planReason: z.string().max(180).optional(),
  planStatus: z.enum(["continue","finish","interrupt"]).optional(),
  mood: z.object({label:z.string().max(30),cause:z.string().max(120),strength:z.number().min(0).max(1),hours:z.number().min(0.1).max(24)}).optional(),
});

export type Action = z.infer<typeof actionSchema>;
