import type { Item } from "../cabin-model";
import type { ReadRequest } from "../media/reading";
import type { SourceRefs } from "./context";
import type { State } from "../../content/initial";

export type Entry = {
  id: string;
  label: string;
  part?: number;
  type?: string;
  parent?: string;
  scope?: string;
};
export type Page = {
  kind: string;
  id?: string;
  part?: number;
  title?: string;
  book?: string;
  material?: boolean;
  page?: number;
  nextPage?: number;
  nextOffset?: number;
  cursor?: ReadRequest["cursor"];
  query?: string;
  root?: string;
  entries?: Entry[];
  links?: ReadRequest[];
  selected?: string;
  base?: string;
  live?: string;
  refs?: SourceRefs;
};
export function pageVersion(page: Page | undefined) {
  // PostgreSQL jsonb is free to reorder keys between a call and passage delivery.
  return JSON.stringify(page, (_key, value) => {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return Object.fromEntries(
        Object.keys(value)
          .sort()
          .map((key) => [key, value[key]]),
      );
    }
    return value;
  });
}
export type AppPages = Record<string, Page[]>;
export function pageKey(device: string, app: string, scope: string) {
  return JSON.stringify([device, app, scope]);
}
export function stack(state: State, device: string, app: string) {
  return state.appPages?.[pageKey(device, app, state.life!.scope)] ?? [{ kind: "home" }];
}
export function showPage(
  state: State,
  device: string,
  app: string,
  page: Page,
  mode: "push" | "replace" | "reset" = "push",
) {
  const key = pageKey(device, app, state.life!.scope),
    pages = (state.appPages ??= {});
  const old = stack(state, device, app);
  const screen = state.deviceScreens?.[device];
  if (screen) screen.version++;
  pages[key] =
    mode === "reset" ? [page] : [...old.slice(0, mode === "replace" ? -1 : undefined), page].slice(-10);
  // Bound the navigation history, including installations that have since been uninstalled.
  const keys = Object.keys(pages);
  if (keys.length > 32) delete pages[keys.find((k) => k !== key)!];
}
export function back(state: State, device: string, app: string) {
  const key = pageKey(device, app, state.life!.scope);
  if ((state.appPages?.[key]?.length ?? 0) < 2) throw Error("已经在首页");
  state.appPages![key].pop();
  const screen = state.deviceScreens?.[device];
  if (screen) screen.version++;
  return state.appPages![key].at(-1)!;
}
export function setScreen(state: State, device: string, app: string) {
  const screens = (state.deviceScreens ??= {});
  const previous = screens[device];
  const screen =
    previous?.app === app
      ? previous
      : (screens[device] = { app, version: (previous?.version ?? 0) + 1, shortcuts: previous?.shortcuts });
  if (app !== "home" && app !== "locked" && state.life) {
    const shortcuts = (screen.shortcuts ??= {}),
      seen = (shortcuts[state.life.scope] ??= []);
    if (!seen.includes(app)) seen.push(app);
  }
  return screen;
}
export function openScreen(state: State, device: Item, app?: Item, installed?: Item[]) {
  state.life!.device = device.id;
  const screen = setScreen(state, device.id, app?.id ?? "home");
  if (installed) (screen.shortcuts ??= {})[state.life!.scope] = installed.map((item) => item.id);
}

// A withdrawn letter invalidates every page opened from that letter, including a background tab.
export async function restorePages(state: State) {
  if (!state.appPages) return;
  const { all } = await import("../../db/connection");
  const records = Object.values(state.appPages).flat();
  const ids = [...new Set(records.flatMap((p) => Object.keys(p.refs ?? {})))];
  if (!ids.length) return;
  const live = new Map(
    (
      await all<{ id: string; version: number }>(
        "SELECT id,version FROM sources WHERE status='active' AND id=ANY(?::text[])",
        ids,
      )
    ).map((r) => [r.id, r.version]),
  );
  for (const [key, pages] of Object.entries(state.appPages)) {
    const stale = pages.findIndex((p) => Object.entries(p.refs ?? {}).some(([id, v]) => live.get(id) !== v));
    if (stale >= 0) state.appPages[key] = pages.slice(0, stale);
    if (!state.appPages[key].length) delete state.appPages[key];
  }
}
