import { blockCatalog, libraryCommit, programGuide, siteUsage, type Site } from "../../content/site";
import { draftSite } from "./editions";

export function componentCatalog(site: Site) {
  return {
    blocks: blockCatalog,
    components: Object.fromEntries(Object.values(site.components).map((p) => [p.name, {
      purpose: p.purpose,
      data: p.source,
      parameters: "title?, bind?, desktop?, mobile?",
      example: { id: "my-" + p.name.slice(0, 32), type: p.name, ...(p.bind ? { bind: p.bind } : {}) },
    }])),
    usage: siteUsage,
    layout:
      "每项 desktop/mobile 的 span 是 1..12 列，order 指显示顺序。section.children 可嵌套。nav 引用 pages 内 slug。",
  };
}
export async function studioCatalog(draft?: Site) {
  const site = draft ?? await draftSite();
  const catalog = componentCatalog(site);
  return { ...catalog, yuki: libraryCommit, components: site.components, program: programGuide, examples: Object.values(catalog.components) };
}
