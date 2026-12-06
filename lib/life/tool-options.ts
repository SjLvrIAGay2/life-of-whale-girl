import { createHash } from "node:crypto";
import { z } from "zod";
import { entries, type EntryName } from "./mounted-tools";
import { catalog, type ToolName } from "./react-tools";
import type { Choice } from "./awake";
import type { SourceRefs } from "./context";

export type Picks = Record<string, Record<string, string>>;
export type Args = Record<string, unknown>;
export type Option = {
  entry: EntryName;
  fixed: Args;
  free: string[];
  label: string;
  data: Args;
  stamp: string;
  refs: SourceRefs;
  defaults?: string[];
  model?: string;
  modelFixed?: Args;
};
export type Mount = {
  options: Option[];
  tools: ReturnType<typeof definitions>;
  shadow?: { policy: string; count: number; bytes: number };
  text: string;
  refs: SourceRefs;
};
export type Add = (
  entry: EntryName,
  fixed?: Args,
  free?: string[],
  label?: string,
  data?: Args,
  stamp?: string,
  refs?: SourceRefs,
  defaults?: string[],
) => void;
const key = (v: unknown) => JSON.stringify(v);
export function opaque(seed: string, kind: string, id: string) {
  return (
    "c" +
    createHash("sha256")
      .update(key([seed, kind, id]))
      .digest("hex")
      .slice(0, 12)
  );
}
const jsonSchemas = new Map<string, Record<string, any>>();
function schemaFor(name: string) {
  const cached = jsonSchemas.get(name);
  if (cached) return cached;
  const tool = entries[name as EntryName] ?? catalog[name as ToolName];
  const schema = z.toJSONSchema(tool.schema) as Record<string, any>;
  jsonSchemas.set(name, schema);
  return schema;
}
export function definitions(options: Option[]) {
  const groups = new Map<string, Option[]>();
  for (const o of options) {
    const name = o.model ?? o.entry;
    const group = groups.get(name) ?? [];
    group.push(o);
    groups.set(name, group);
  }
  return [...groups]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, group]) => {
      const schema = schemaFor(name),
        properties: Record<string, any> = {};
      const keys = new Set(group.flatMap((o) => [...Object.keys(o.modelFixed ?? o.fixed), ...o.free]));
      for (const k of keys) {
        const original = schema.properties[k] ?? {};
        properties[k] = group.some((o) => o.free.includes(k))
          ? original
          : {
              type: original.type ?? "string",
              enum: [
                ...new Set(
                  group.flatMap((o) =>
                    Object.hasOwn(o.modelFixed ?? o.fixed, k) ? [(o.modelFixed ?? o.fixed)[k]] : [],
                  ),
                ),
              ],
            };
      }
      for (const k of keys) {
        const values = group.flatMap((o) => Object.keys((o.data.picks as Picks | undefined)?.[k] ?? {}));
        if (values.length) properties[k] = { type: "string", enum: [...new Set(values)] };
      }
      const required = [...keys].filter((k) =>
        group.every(
          (o) =>
            (Object.hasOwn(o.modelFixed ?? o.fixed, k) && !o.defaults?.includes(k)) ||
            (o.free.includes(k) && schema.required?.includes(k)),
        ),
      );
      return {
        type: "function" as const,
        function: {
          name,
          description: (entries[name as EntryName] ?? catalog[name as ToolName]).description,
          parameters: { type: "object", properties, required, additionalProperties: false },
        },
      };
    });
}
export function resolveChoice(options: Option[], choice: Choice) {
  const matching = options.filter((o) => {
    if ((o.model ?? o.entry) !== choice.name) return false;
    const fixed = o.modelFixed ?? o.fixed;
    if (o.free.some((k) => schemaFor(o.entry).required?.includes(k) && choice.args[k] === undefined))
      return false;
    return (
      Object.keys(choice.args).every((k) => Object.hasOwn(fixed, k) || o.free.includes(k)) &&
      Object.entries(fixed).every(
        ([k, v]) =>
          key(choice.args[k]) === key(v) || (choice.args[k] === undefined && o.defaults?.includes(k)),
      )
    );
  });
  if (matching.length !== 1) throw Error("请选择这一轮展示的一组参数和对象");
  const option = matching[0];
  const args = entries[option.entry].schema.parse({
    ...Object.fromEntries(Object.entries(choice.args).filter(([k]) => option.free.includes(k))),
    ...option.fixed,
  }) as Args;
  for (const [field, values] of Object.entries((option.data.picks as Picks | undefined) ?? {})) {
    if (args[field] === undefined) continue;
    const selected = values[String(args[field])];
    if (selected === undefined) throw Error("选项不在本次请求内");
    args[field] = selected;
  }
  return { option, args };
}
