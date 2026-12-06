import type { Statement } from "../db/connection";
import { routes } from "../config/routes.ts";
import { studioErrors } from "../config/texts/errors.ts";
import { createHash } from "node:crypto";
import { all, one, stmt } from "../db/connection";
import { house } from "../db/resident";
import { defaultSite, siteBindings, programRows, programFrame, type Block, type Site } from "../content/site";
import type { PublicHome } from "../content/initial";
import { validateSite, studioSchema } from "./studio/schema";
import { reference, save, publishedSite, draftSite } from "./studio/editions";
import { componentCatalog, studioCatalog } from "./studio/catalog";
import { commissionComponent } from "./studio/commission";

function location(blocks: Block[], id: string): { list: Block[]; index: number } | undefined {
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (block.id === id) return { list: blocks, index: i };
    const nested = block.children && location(block.children, id);
    if (nested) return nested;
  }
}
async function checkPublicBindings(site: Site) {
  const pins = siteBindings(site);
  const missing = await one(
    `SELECT 1 WHERE
    EXISTS(SELECT unnest(?::text[]) EXCEPT SELECT id FROM visible_drawings WHERE scope='public')
    OR EXISTS(SELECT unnest(?::text[]) EXCEPT SELECT day FROM daily_posts)
    OR EXISTS(SELECT unnest(?::text[]) EXCEPT SELECT id FROM activities WHERE visibility<>'hidden'
      AND coalesce((SELECT state->>'sharing' FROM resident WHERE id='whale'),'detail')<>'hidden')`,
    pins.art,
    pins.posts.filter((day) => day !== "latest"),
    pins.activities,
  );
  if (missing) throw Error("页面绑定的公开素材已不可见，请重新查看草稿和可用素材");
}
export async function editSite(raw: unknown, now: number, home: (site?: Site) => Promise<PublicHome>, audience: "resident" | "operator" = "operator") {
  const q = studioSchema.parse(raw),
    writes: Statement[] = [];
  let site = await draftSite();
  const fingerprint = createHash("sha256").update(JSON.stringify(site)).digest("hex");
  if (q.base && q.base !== fingerprint) throw Error(studioErrors.staleDraft);
  const live = (await reference("live"))?.value ?? "initial";
  if (q.live!==undefined && live!==q.live) throw Error("上线版本已变化，请重新查看草稿");
  let result: unknown;
  switch (q.op) {
    case "catalog":
      result = audience === "resident" ? componentCatalog(site) : await studioCatalog(site);
      break;
    case "sources": {
      const start = q.date ? Date.parse(q.date + "T00:00:00+08:00") : 0,
        end = q.date ? start + 86400000 : Number.MAX_SAFE_INTEGER;
      const { state } = await house();
      const activities =
        state.sharing === "hidden"
          ? []
          : await all<{ id: string; made: number; kind: string }>(
              "SELECT id,made,(detail::jsonb#>>'{detail,kind}') AS kind FROM activities WHERE visibility<>'hidden' AND made>=? AND made<? ORDER BY made DESC,ordinal DESC LIMIT 60",
              start,
              end,
            );
      result = {
        activities: activities.map((a) => ({ ...a, bind: "activity:" + a.id })),
        art: await all(
          "SELECT 'art:'||id AS bind,title,made FROM visible_drawings WHERE scope='public' AND made>=? AND made<? ORDER BY made DESC LIMIT 40",
          start,
          end,
        ),
        posts: await all(
          "SELECT 'post:'||day AS bind,day FROM daily_posts WHERE made>=? AND made<? ORDER BY day DESC LIMIT 40",
          start,
          end,
        ),
      };
      break;
    }
    case "inspect":
      result = {
        base: fingerprint,
        ...(q.page
          ? { page: site.pages.find((p) => p.slug === q.page), theme: site.theme, nav: site.nav }
          : { site }),
        live,
        versions: await all(
          "SELECT id,parent,made FROM site_editions ORDER BY made DESC,ordinal DESC LIMIT 30",
        ),
      };
      break;
    case "save":
      site = validateSite(q.document);
      writes.push(save("draft", JSON.stringify(site)));
      result = { saved: true };
      break;
    case "page":
    case "drop-page":
    case "navigation":
    case "theme": {
      if (q.op === "theme") {
        if (!q.theme) throw Error(studioErrors.theme);
        Object.assign(site.theme, q.theme);
      } else if (q.op === "navigation") {
        if (!q.nav) throw Error(studioErrors.nav);
        site.nav = q.nav;
      } else {
        if (!q.page) throw Error(studioErrors.path);
        const page = site.pages.find((p) => p.slug === q.page);
        if (q.op === "drop-page") {
          if (!page || page.slug === "home") throw Error(studioErrors.lockedPage);
          site.pages = site.pages.filter((p) => p !== page);
          site.nav = site.nav.filter((n) => n !== page.slug);
        } else {
          if (!q.title) throw Error(studioErrors.pageTitle);
          if (page) page.title = q.title;
          else site.pages.push({ slug: q.page, title: q.title, blocks: [] });
        }
      }
      site = validateSite(site);
      writes.push(save("draft", JSON.stringify(site)));
      result = { saved: q.op };
      break;
    }
    case "layout": {
      const page=site.pages.find(p=>p.slug===q.page);
      const found=page && q.id && location(page.blocks,q.id);
      if (!found) throw Error(studioErrors.missingBlock);
      const target=found.list[found.index];
      if (q.mobile) target.mobile={...target.mobile,...q.mobile};
      if (q.desktop) target.desktop={...target.desktop,...q.desktop};
      site=validateSite(site);
      writes.push(save("draft",JSON.stringify(site)));
      result={page:q.page,id:q.id,mobile:target.mobile,desktop:target.desktop};
      break;
    }
    case "place":
    case "move":
    case "remove": {
      const page = site.pages.find((p) => p.slug === (q.page ?? "home"));
      if (!page) throw Error(studioErrors.missingPage);
      let block = q.block;
      if (q.op !== "place") {
        const from = q.from ? site.pages.find((p) => p.slug === q.from) : page;
        const old = from && q.id && location(from.blocks, q.id);
        if (!old) throw Error(studioErrors.missingBlock);
        [block] = old.list.splice(old.index, 1);
      }
      if (!block) throw Error(studioErrors.blockRequired);
      if (q.op !== "remove") {
        const found = q.parent && location(page.blocks, q.parent);
        const parent = found ? found.list[found.index] : undefined;
        if (q.parent && parent?.type !== "section") throw Error(studioErrors.parentCycle);
        const list = parent ? (parent.children ??= []) : page.blocks;
        if (q.desktop) block.desktop = q.desktop;
        if (q.mobile) block.mobile = q.mobile;
        const old = list.findIndex((b) => b.id === block.id);
        if (old !== -1 && audience==="resident") throw Error("目标页面已有同编号区块");
        if (old !== -1) list.splice(old, 1);
        const before = q.before ? list.findIndex((b) => b.id === q.before) : old !== -1 ? old : list.length;
        if (before < 0) throw Error(studioErrors.targetMissing);
        list.splice(before, 0, block);
      }
      site = validateSite(site);
      writes.push(save("draft", JSON.stringify(site)));
      result = { operation: q.op, id: block.id, page: page.slug };
      break;
    }
    case "commission": {
      result = await commissionComponent(q, site, now, home, writes);
      break;
    }
    case "preview": {
      site = validateSite(site);
      const data = await home(site);
      result = {
        site,
        url: routes.preview + (q.name ? "?component=" + q.name : ""),
        layouts: ["desktop", "mobile"],
        components: Object.values(site.components).map((p) => {
          const rows = programRows(p, data, q.bind);
          const frame = programFrame(rows, p.start === "first" ? 0 : rows.length - 1, p.source === "moves");
          return { name: p.name, rows: rows.length, fields: frame.fields, board: frame.board };
        }),
      };
      break;
    }
    case "publish": {
      site = validateSite(site);
      if(audience==="resident")await checkPublicBindings(site);
      if (JSON.stringify(site) === JSON.stringify(validateSite(await publishedSite()))) {
        result = { published: live, changed: false };
        break;
      }
      const id = crypto.randomUUID();
      writes.push(
        stmt("INSERT INTO site_editions VALUES(?,?,?,?)", id, live, now, JSON.stringify(site)),
        save("live", id),
      );
      result = { published: id, parent: live };
      break;
    }
    case "rollback": {
      const current = await one<{ parent: string }>("SELECT parent FROM site_editions WHERE id=?", live);
      const id = q.version ?? current?.parent;
      if (!id) throw Error(studioErrors.noPublication);
      const row = await one<{ document: string }>("SELECT document FROM site_editions WHERE id=?", id);
      if (!row && id !== "initial") throw Error(studioErrors.versionMissing);
      site = row ? validateSite(JSON.parse(row.document)) : structuredClone(defaultSite);
      if(audience==="resident")await checkPublicBindings(site);
      writes.push(save("live", id), save("draft", JSON.stringify(site)));
      result = { restored: id };
      break;
    }
  }
  return { writes, result, base:createHash("sha256").update(JSON.stringify(site)).digest("hex"),live };
}

export { studioCommands, studioSchema, checkProgram } from "./studio/schema";
export { studioCatalog } from "./studio/catalog";
export { publishedSite } from "./studio/editions";
