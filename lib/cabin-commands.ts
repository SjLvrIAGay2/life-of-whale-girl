import { z } from "zod";
import {
  behaviorSchema,
  capabilities,
  data,
  definition,
  destination,
  itemId,
  key,
  propertyPatch,
  regionList,
  visibility,
} from "./cabin-model";

const opKey = { requestId: z.string().trim().min(1).max(128).default(() => crypto.randomUUID()) };
const target = { id: itemId };
const action = { ...target, action: key };
export const catalog = z
  .object({
    op: z.literal("catalog"),
    query: z.string().max(100).default(""),
    type: key.optional(),
    parent: itemId.optional(),
    offset: z.number().int().nonnegative().default(0),
  })
  .strict();
export const operations = z.discriminatedUnion("op", [
  catalog,
  z.object({ op: z.literal("inspect"), ...target, action: key.optional() }).strict(),
  z.object({ op: z.literal("type"), type: key }).strict(),
  z
    .object({
      op: z.literal("help"),
      command: z.string().optional(),
      capability: z.enum(capabilities).optional(),
    })
    .strict(),
  z.object({ op: z.literal("define"), ...opKey, type: key, definition }).strict(),
  z
    .object({ op: z.literal("defaults"), ...opKey, type: key, patch: z.record(z.string(), z.unknown()) })
    .strict(),
  z.object({ op: z.literal("create"), ...opKey, type: key, to: destination.optional() }).strict(),
  z
    .object({
      op: z.literal("update"),
      ...opKey,
      ...target,
      props: propertyPatch.optional(),
      state: data.optional(),
      regions: regionList.optional(),
      refs: z.array(itemId).max(100).optional(),
      visibility: visibility.optional(),
    })
    .strict(),
  z.object({ op: z.literal("find"), ...target, to: destination }).strict(),
  z.object({ op: z.literal("move"), ...opKey, ...target, to: destination }).strict(),
  z.object({ op: z.literal("stow"), ...opKey, ...target }).strict(),
  z.object({ op: z.literal("remove"), ...opKey, ...target }).strict(),
  z
    .object({
      op: z.literal("consume"),
      ...opKey,
      parent: itemId,
      region: key,
      type: key,
      count: z.number().int().min(1).max(256),
    })
    .strict(),
  z.object({ op: z.literal("call"), ...opKey, ...action, args: z.unknown().optional() }).strict(),
  z
    .object({
      op: z.literal("preview"),
      ...opKey,
      ...action,
      behavior: behaviorSchema,
      args: z.unknown().optional(),
    })
    .strict(),
  z.object({ op: z.literal("activate"), ...opKey, ...action, preview: itemId }).strict(),
  z.object({ op: z.literal("rollback"), ...opKey, ...action }).strict(),
]);
export type Command = z.infer<typeof operations>;
export const commands = operations.options.map((o) => o.shape.op.value);
export const labels: Record<Command["op"], string> = {
  help: "查看了操作参数",
  catalog: "查看了对象目录",
  type: "查看了类型定义",
  inspect: "查看了物品",
  define: "登记了新类型",
  defaults: "更新了新实例的默认值",
  create: "生成了物品",
  update: "修改了物品",
  find: "找到了可放的位置",
  move: "移动了物品",
  stow: "收起了整件物品和内容",
  remove: "移除了物品",
  consume: "吃掉了物品",
  call: "调用了对象动作",
  preview: "试跑成功",
  activate: "启用了试跑过的动作",
  rollback: "恢复了上一个动作版本",
};
export type Input = z.input<typeof operations>;
