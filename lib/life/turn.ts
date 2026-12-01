import type { Statement } from "../../db/connection";
import type { State } from "../../content/initial";
import { memory, type Memory } from "../../db/memories";

export const hour = 3600000;
export const clip = (v: unknown, n = 600) =>
  typeof v === "string" ? v.trim().slice(0, n) : "";
export const siteScope = "public";
export const privateScope = "self";
export const scopeFor = (peer: string) => "chat:" + peer;

export type Turn = {
  state: State;
  now: number;
  writes: Statement[];
  newMem: Memory[];
};
export function remember(
  t: Turn,
  scope: string,
  kind: string,
  body: string,
  extra: Partial<Memory> = {},
) {
  const m = memory({ scope, kind, body: body.slice(0, 3800), ...extra }, t.now);
  t.writes.push(m.write);
  t.newMem.push(m.row);
  return m.row;
}
