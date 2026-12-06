import type { Overrides } from "../../config/options.ts";
import { z } from "zod";

export const historyCursor = z.object({
  max: z.number().int().nonnegative(),
  view_at: z.number().int().positive(),
  business: z.string().regex(/^[a-z][a-z_-]{0,24}$/),
});
export const readingSources = ["bili", "heybox"] as const;
export const readActions = ["browse","search","open","comments","subtitles","frames","history","watch_later"] as const;
export type ReadRequest = {
  source: typeof readingSources[number];
  action: typeof readActions[number];
  query?: string;
  id?: string;
  root?: string;
  page?: number;
  offset?:number;
  cursor?: z.infer<typeof historyCursor>;
};

export function isBiliAccountRead(q: ReadRequest) {
  return q.source === "bili" && (q.action === "history" || q.action === "watch_later");
}

export type Story = {
  id: string; title: string; url: string; body: string; image?: string;
  playback?: {
    page?: number; part?: string; viewedAt?: number; addedAt?: number;
    seconds?: number; duration?: number; finished?: boolean;
  };
};
export type Observation = {
  level: string;
  status: string;
  items: Story[];
  comments?: { id: string; parent: string; text: string }[];
  frames?: string[];
  parts?: {page:number;title:string}[];
  nextCursor?: ReadRequest["cursor"];
  nextPage?: number;
  filteredCount?: number;
  coverage?: string;
  resolved?: {id:string;page?:number};
  nextOffset?: number;
  atEnd?: boolean;
};
export type Network = {
  overrides?: Overrides;
  biliCookie?: string;
  requireBiliAccount?: boolean;
  heyCookie?: string;
  request?: typeof fetch;
};
