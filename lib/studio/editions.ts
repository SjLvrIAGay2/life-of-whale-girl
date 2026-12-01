import { one, stmt } from "../../db/connection";
import { defaultSite, type Site } from "../../content/site";

export const reference = (id: string) =>
  one<{ value: string }>("SELECT value FROM channel_state WHERE id=?", "studio/" + id);
export const save = (id: string, value: string) =>
  stmt("INSERT INTO channel_state(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value", "studio/" + id, value);
export async function publishedSite() {
  const row = await one<{ document: string }>(
    "SELECT document FROM site_editions WHERE id=(SELECT value FROM channel_state WHERE id='studio/live')",
  );
  return row ? (JSON.parse(row.document) as Site) : structuredClone(defaultSite);
}
export async function draftSite() {
  const row = await reference("draft");
  return row ? (JSON.parse(row.value) as Site) : await publishedSite();
}
