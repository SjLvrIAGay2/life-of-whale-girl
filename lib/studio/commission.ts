import type { Statement } from "../../db/connection";
import { studioErrors } from "../../config/texts/errors.ts";
import { siteComponent } from "../../config/prompts/tasks";
import { z } from "zod";
import { one } from "../../db/connection";
import { house } from "../../db/resident";
import { programGuide, programRows, programFrame, type Site } from "../../content/site";
import { dayOf, type PublicHome } from "../../content/initial";
import { composePiece } from "../component-maker";
import { think } from "../model";
import { componentSchema, validateSite, studioSchema } from "./schema";
import { save } from "./editions";

export async function commissionComponent(
  q: z.infer<typeof studioSchema>, site: Site, now: number,
  home: (site?: Site) => Promise<PublicHome>, writes: Statement[],
) {
  if (!q.idea) throw Error(studioErrors.idea);
  if (q.name && !site.components[q.name]) throw Error(studioErrors.missingComponent);
  const local = composePiece(q.idea);
  if (local && q.name) local.name = q.name;
  const spec =
    local ??
    (await think(
      siteComponent,
      {
        idea: q.idea,
        name: q.name,
        existing: q.name ? site.components[q.name] : undefined,
        catalog: programGuide,
      },
      now,
      "activity",
      undefined,
      "site_component",
    ));
  if (typeof spec.error === "string") throw Error(spec.error.slice(0, 180));
  const component = componentSchema.parse(spec);
  if (q.name && component.name !== q.name) throw Error(studioErrors.wrongName);
  if (!q.name && Object.hasOwn(site.components, component.name))
    throw Error(studioErrors.duplicateComponent);
  component.bind = q.bind ?? (q.name ? site.components[q.name].bind : undefined);
  if (!component.bind && component.source === "moves" && /昨天|昨日/.test(q.idea)) {
    const today = Date.parse(dayOf(now) + "T00:00:00+08:00");
    const match = await one<{ id: string }>(
      `SELECT id FROM activities WHERE visibility='detail' AND made>=? AND made<?
      AND (detail::jsonb#>>'{detail,game,kind}')='gomoku' ORDER BY made DESC,ordinal DESC LIMIT 1`,
      today - 86400000,
      today,
    );
    if (!match || ((await house()).state.sharing ?? "detail") !== "detail")
      throw Error(studioErrors.noMoves);
    component.bind = "activity:" + match.id;
  }
  site = validateSite({ ...site, components: { ...site.components, [component.name]: component } });
  const rows = programRows(component, await home(site), component.bind);
  if (component.bind && !rows.length) throw Error(studioErrors.sourceMissing);
  for (const cursor of [0, rows.length - 1, rows.length]) {
    const preview = programFrame(rows, cursor, component.source === "moves");
    if (rows.length && !preview.fields.index) throw Error(studioErrors.invalidPreview);
  }
  writes.push(save("draft", JSON.stringify(site)));
  return {
    testedRows: rows.length,
    registered: component.name,
    purpose: component.purpose,
    example: { id: "piece-" + crypto.randomUUID().slice(0, 12), type: component.name, ...(q.bind ? { bind: q.bind } : {}) },
  };
}
