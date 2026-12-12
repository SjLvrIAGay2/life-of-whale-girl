import { sitePageLimit } from "../../config/site.ts";
import { studioErrors } from "../../config/texts/errors.ts";
import { z } from "zod";
import { blockCatalog, programGuide, type Block, type Part, type Program, type Site } from "../../content/site";

const key = z
  .string()
  .regex(/^[a-z][a-z0-9-]{0,47}$/)
  .refine((x) => !["constructor", "prototype"].includes(x));
const binding = z.string().regex(/^(activity|art|post):[\w-]{1,90}$/);
const layout = z
  .object({
    span: z.number().int().min(1).max(12).optional(),
    order: z.number().int().min(0).max(99).optional(),
  })
  .strict();
const block: z.ZodType<Block> = z.lazy(() =>
  z
    .object({
      id: key,
      type: key,
      title: z.string().max(120).optional(),
      text: z.string().max(2000).optional(),
      bind: binding.optional(),
      image: z
        .string()
        .regex(
          /^\/(room\/(room|room-night|resident|asleep|in-bed|bed|desk|computer|plant|lamp|shelf|chair|alarm)|whale-avatar)\.webp$/,
        )
        .optional(),
      desktop: layout.optional(),
      mobile: layout.optional(),
      children: z.array(block).max(30).optional(),
    })
    .strict(),
);
const part: z.ZodType<Part> = z.lazy(() =>
  z
    .object({
      ui: z.enum(["Stack", "Row", "Title", "Text", "Image", "Board", "Button", "Progress"]),
      text: z.string().min(1).max(200).optional(),
      field: z.string().max(30).optional(),
      when: z.string().max(30).optional(),
      step: z.union([z.literal(1), z.literal(-1)]).optional(),
      children: z.array(part).max(16).optional(),
    })
    .strict(),
);
export const componentSchema = z
  .object({
    name: key,
    purpose: z.string().min(1).max(180),
    bind: binding.optional(),
    source: z.enum(["moves", "readings", "art", "posts"]),
    start: z.enum(["first", "last"]),
    view: part,
  })
  .strict();
const theme = z
  .object({
    mode: z.enum(["light", "dark"]),
    primary: z.string().regex(/^#[a-f0-9]{6}$/i),
    paper: z.string().regex(/^#[a-f0-9]{6}$/i),
  })
  .strict();
const schema = z
  .object({
    theme,
    nav: z.array(key).max(sitePageLimit),
    pages: z
      .array(
        z.object({ slug: key, title: z.string().min(1).max(60), blocks: z.array(block).max(40) }).strict(),
      )
      .min(1)
      .max(sitePageLimit),
    components: z.record(key, componentSchema),
  })
  .strict();
function bounded(raw: unknown) {
  const data = JSON.stringify(raw);
  if (!data || new TextEncoder().encode(data).byteLength > 65000) throw Error(studioErrors.documentSize);
  const visit = (v: unknown, d: number) => {
    if (d > 22) throw Error(studioErrors.depth);
    if (v && typeof v === "object") Object.values(v).forEach((x) => visit(x, d + 1));
  };
  visit(raw, 0);
}
export function checkProgram(p: Program) {
  const fields = programGuide.bindings[p.source];
  if (
    p.bind &&
    !p.bind.startsWith((p.source === "art" ? "art" : p.source === "posts" ? "post" : "activity") + ":")
  )
    throw Error(studioErrors.binding);
  let n = 0;
  function check(node: Part) {
    if (++n > 80) throw Error(studioErrors.nodeCount);
    if ([node.field, node.when].some((k) => k !== undefined && !fields.includes(k)))
      throw Error("绑定了来源没有的字段 " + (node.field ?? node.when));
    if (node.ui === "Stack" || node.ui === "Row") {
      if (!node.children?.length) throw Error(studioErrors.children);
    } else if (node.children) throw Error(node.ui + " 不接受 children");
    if (node.ui === "Board" && p.source !== "moves") throw Error(studioErrors.boardSource);
    if (node.ui === "Button" && (!node.step || !node.text)) throw Error(studioErrors.buttonStep);
    if (node.ui === "Image" && node.field !== "image") throw Error(studioErrors.imageField);
    if (["Title", "Text"].includes(node.ui) && !node.text && !node.field)
      throw Error(studioErrors.textField);
    node.children?.forEach(check);
  }
  check(p.view);
}
export function validateSite(raw: unknown): Site {
  bounded(raw);
  const site = schema.parse(raw);
  const slugs = new Set(site.pages.map((p) => p.slug));
  if (
    !slugs.has("home") ||
    slugs.size !== site.pages.length ||
    site.nav.some((k) => !slugs.has(k)) ||
    new Set(site.nav).size !== site.nav.length
  )
    throw Error(studioErrors.invalidNav);
  if (
    site.pages.some((p) =>
      ["api", "internal", "picture", "activity", "manage", "preview"].includes(p.slug),
    )
  )
    throw Error(studioErrors.reservedPage);
  for (const [name, p] of Object.entries(site.components)) {
    if (name !== p.name || Object.hasOwn(blockCatalog, name)) throw Error(studioErrors.componentConflict);
    checkProgram(p);
  }
  for (const page of site.pages) {
    const ids = new Set<string>();
    function visit(b: Block, depth: number) {
      if (ids.has(b.id) || depth > 6 || ids.size >= 100) throw Error(studioErrors.blockLimit);
      ids.add(b.id);
      if (!Object.hasOwn(blockCatalog, b.type) && !Object.hasOwn(site.components, b.type))
        throw Error("目录中没有组件 " + b.type);
      if (b.children && b.type !== "section") throw Error(studioErrors.sectionOnly);
      if (b.bind) {
        const program = site.components[b.type];
        const source = program?.source;
        const target = program
          ? source === "art"
            ? "art"
            : source === "posts"
              ? "post"
              : "activity"
          : ["art", "note"].includes(b.type)
            ? "art"
            : ["game", "detail", "bookmarks"].includes(b.type)
              ? "activity"
              : undefined;
        if (
          !(b.type === "note" && b.bind.startsWith("post:")) &&
          (!target || !b.bind.startsWith(target + ":"))
        )
          throw Error("该分区不能绑定此来源 " + b.id);
      }
      b.children?.forEach((x) => visit(x, depth + 1));
    }
    page.blocks.forEach((b) => visit(b, 0));
  }
  return site;
}

export const studioCommands = [
  "catalog",
  "sources",
  "inspect",
  "save",
  "place",
  "move",
  "layout",
  "remove",
  "page",
  "drop-page",
  "navigation",
  "theme",
  "commission",
  "preview",
  "publish",
  "rollback",
] as const;
export const studioSchema = z
  .object({
    op: z.enum(studioCommands),
    document: z.unknown().optional(),
    live:z.string().max(80).optional(),
    idea: z.string().min(1).max(1200).optional(),
    base: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    date: z.iso.date().optional(),
    id: key.optional(),
    from: key.optional(),
    before: key.optional(),
    title: z.string().min(1).max(60).optional(),
    theme: theme.partial().optional(),
    nav: z.array(key).max(sitePageLimit).optional(),
    desktop: layout.optional(),
    mobile: layout.optional(),
    page: key.optional(),
    parent: key.optional(),
    block: block.optional(),
    name: key.optional(),
    version: z.string().max(80).optional(),
    bind: binding.optional(),
  })
  .strict();
