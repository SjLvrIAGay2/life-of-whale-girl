import { numbers } from "../../config/numbers.ts";
import { links } from "../../config/links.ts";
import { createHash } from "node:crypto";
import type { ReadRequest, Story, Observation, Network } from "./reading.ts";
import { plain, read } from "./network.ts";
import { bili, biliVideoPart } from "./bilibili-video.ts";

type SubtitleTrack = { lan?: string; subtitle_url?: string };
type SubtitleCue = { from: number | string; content: string };
type SubtitleSession =
  | { status: "ok"; item: Story; cues: unknown[] }
  | { status: "no_subtitles" | "needs_login"; item: Story };

function isSubtitleCue(cue: any): cue is SubtitleCue {
  const from = cue?.from;
  return typeof cue?.content === "string" && cue.content.trim() !== "" &&
    (typeof from === "number" || typeof from === "string" && from.trim() !== "") && Number.isFinite(Number(from));
}

async function subtitleBody(track: SubtitleTrack, net: Network): Promise<unknown[]> {
  const source = track?.subtitle_url;
  if (typeof source !== "string" || !source.trim() || !URL.canParse(source, links.defaults.biliSite))
    throw Error("invalid_subtitle_source");
  const url = new URL(source, links.defaults.biliSite);
  if (url.protocol !== "https:" || url.username || url.password ||
      !/(^|\.)(bilibili\.com|hdslb\.com|biliapi\.net)$/.test(url.hostname))
    throw Error("invalid_subtitle_source");
  const raw = await read(url, net);
  let body: unknown;
  try { body = JSON.parse(raw)?.body; } catch { throw Error("invalid_subtitles"); }
  if (!Array.isArray(body)) throw Error("invalid_subtitles");
  if (body.length && !body.some(isSubtitleCue)) throw Error("invalid_subtitles");
  return body;
}

async function loadSubtitleSession(q: ReadRequest, net: Network): Promise<SubtitleSession> {
  const { bvid, cid, item } = await biliVideoPart(q, net);
  const player = await bili("/x/player/v2", { bvid, cid }, net);
  const tracks: SubtitleTrack[] = player.subtitle?.subtitles ?? [];
  if (!Array.isArray(tracks)) throw Error("invalid_subtitles");
  if (player.need_login_subtitle && !tracks.some(track => typeof track?.subtitle_url === "string" && track.subtitle_url.trim()))
    return { status: "needs_login", item };

  const chinese = (track: SubtitleTrack) => /^(?:ai-)?zh/.test(track?.lan ?? "");
  const candidates = [...tracks.filter(chinese), ...tracks.filter(track => !chinese(track))];
  let firstError: unknown;
  for (const track of candidates) {
    try {
      const cues = await subtitleBody(track, net);
      if (cues.length) return { status: "ok", item, cues };
    } catch (error) {
      if (error instanceof Error && error.message === "rate_limited") throw error;
      firstError ??= error;
    }
  }
  if (firstError) throw firstError;
  return { status: "no_subtitles", item };
}

type SubtitleCacheEntry = { until: number; session: Promise<SubtitleSession> };
const subtitleCaches = new WeakMap<typeof fetch, Map<string, SubtitleCacheEntry>>();

async function subtitleSession(q: ReadRequest, net: Network) {
  const request = net.request ?? fetch;
  let cache = subtitleCaches.get(request);
  if (!cache) {
    cache = new Map();
    subtitleCaches.set(request, cache);
  }
  const account = createHash("sha256").update(net.biliCookie ?? "").digest("hex");
  const key = JSON.stringify([account, q.id, q.page ?? 1]);
  const now = Date.now(), until = now + numbers.defaults.subtitleCacheMs;
  const previous = cache.get(key);
  cache.delete(key);
  if (previous && previous.until > now) {
    previous.until = until;
    cache.set(key, previous);
    return previous.session;
  }
  const entry = { until, session: loadSubtitleSession(q, net) };
  cache.set(key, entry);
  if (cache.size > numbers.defaults.subtitleCacheParts) cache.delete(cache.keys().next().value!);

  let readable = false;
  try {
    const session = await entry.session;
    readable = session.status === "ok";
    return session;
  } finally {
    // An empty list or failed download belongs to this attempt. A later visit can try again.
    if (!readable && cache.get(key) === entry) cache.delete(key);
  }
}

export async function readSubtitles(q: ReadRequest, net: Network): Promise<Observation> {
  const session = await subtitleSession(q, net);
  const { item, status } = session;
  if (status !== "ok") return { status, level: "metadata", items: [item] };
  const { cues } = session;
  const start = Math.max(0, Math.min(numbers.defaults.mediaOffsetMax, Math.floor(q.offset ?? 0)));
  const { subtitleChars, subtitleLines } = numbers.read(net.overrides);
  const lines: string[] = [];
  let length = 0;
  // Bookmarks use indices in Bilibili's body, even when a cue in that file is blank.
  let nextOffset = start;
  for (; nextOffset < cues.length; nextOffset++) {
    const cue = cues[nextOffset];
    if (!isSubtitleCue(cue)) continue;
    if (lines.length >= subtitleLines) break;
    const line = Math.floor(Number(cue.from)) + "s " + plain(cue.content, 120);
    const added = line.length + (lines.length ? 1 : 0);
    if (length + added > subtitleChars) break;
    length += added;
    lines.push(line);
  }
  if (!lines.length) return { status: "end_of_subtitles", level: "metadata", items: [item] };
  return { status, level: "subtitles", items: [{ ...item, body: lines.join("\n") }], nextOffset, atEnd: nextOffset >= cues.length };
}
