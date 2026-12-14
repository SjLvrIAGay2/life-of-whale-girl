import { routes } from "../../config/routes.ts";
import { useSiteCopy } from "../site-copy";
import { numbers } from "../../config/numbers";
import { texts } from "../../config/texts";
import { formatText } from "../../config/options";
import type { CSSProperties } from "react";
import type { PublicHome } from "../../content/initial";
import {
  activityTime,
  groupRestActivities,
  readingLevel,
  sourceNames,
  type PublicActivity,
} from "../../content/activity";
import { findActivity, type Block, type Site } from "../../content/site";
import { ActivityDetail, Board, Interactive } from "../activity";
import { Grid, GridItem, Icon, Image, Link, Paragraph, Stack, Text, Title, Typography } from "../yuki";
import { Room } from "./room-scene";
import { ArchiveEmpty, ArchiveSearch, WorkRecord } from "./archive";
import { date, moment } from "./time";

const entry = (a: PublicActivity) => routes.activity + encodeURIComponent(a.id);
const sentence = (label: string) => /[。！？…!?]$/.test(label) ? label : label + "。";

function logTitle(a: PublicActivity, copy: typeof texts.defaults) {
  const d = a.detail;
  if (d?.kind === "reading") return d.items[0]?.title || a.label;
  if (d?.kind === "draw" && d.title) return d.title;
  if (d?.kind === "game")
    return d.game.kind === "gomoku"
      ? formatText(copy.gomokuTitle, {count:d.game.steps})
      : formatText(copy.sokobanTitle, {level:d.game.level});
  return a.label;
}
function Status({
  home,
  now,
  title,
  text,
}: {
  home: PublicHome;
  now: number;
  title?: string;
  text?: string;
}) {
  const copy=useSiteCopy();
  const a = home.activities?.find((a) => a.id === home.currentActivity);
  const when = a ? activityTime(a, home.currentActivity, home.syncedAt, now, home.config) : null;
  return (
    <Stack className="intro" gap="4">
      <Text className="eyeline">{a ? date(a.made) + copy.logSuffix : copy.windowLog}</Text>
      <Title level={1} className="mast-title">
        {title ?? home.name}
      </Title>
      {text && <Paragraph className="intro-line">{text}</Paragraph>}
      {a ? (
        <Link href={entry(a)} className="status-link" underline="none">
          <Icon name="clock" size={17} />
          <Text>
            {when === "现在"
              ? copy.statusNow
              : when === "上次同步时"
                ? copy.statusAtSync
                : when === "刚刚"
                  ? copy.statusRecent
                  : copy.statusPrevious}
            {sentence(a.label)}
          </Text>
          <Icon name="arrow-right" size={16} />
        </Link>
      ) : (
        <Text tone="secondary" size="sm">
          {home.syncedAt && now-home.syncedAt>numbers.read(home.config).syncStaleMs ? copy.syncPrefix : ""}{sentence(home.activity)}
        </Text>
      )}
    </Stack>
  );
}
export function PageBlocks({
  blocks,
  home,
  site,
  now,
  search,
  full = false,
}: {
  blocks: Block[];
  home: PublicHome;
  site: Site;
  now: number;
  search?: string;
  full?: boolean;
}) {
  const copy=useSiteCopy(), n=numbers.read(home.config);
  const list = home.activities ?? [];
  function content(b: Block) {
    const heading = b.title && (
      <Title level={2} className="section-title">
        {b.title}
      </Title>
    );
    const custom = site.components[b.type];
    if (custom)
      return (
        <Stack gap="4">
          {heading}
          <Interactive program={custom} home={home} bind={b.bind} />
        </Stack>
      );
    switch (b.type) {
      case "room":
        return <Room home={home} now={now} />;
      case "status":
        return <Status home={home} now={now} title={b.title} text={b.text} />;
      case "section":
        return (
          <Stack gap="4">
            {heading}
            <PageBlocks blocks={b.children ?? []} home={home} site={site} now={now} search={search} full={full} />
          </Stack>
        );
      case "art":
      case "note": {
        if (b.type === "note" && b.bind?.startsWith("post:")) {
          const post =
            b.bind === "post:latest"
              ? home.posts[0]
              : (home.boundPosts ?? home.posts).find((p) => b.bind === "post:" + p.day);
          return post ? (
            <Stack className="note writing" gap="3">
              {heading}
              <Paragraph>
                {post.body.slice(0, n.notePreviewChars)}
                {post.body.length > n.notePreviewChars ? "…" : ""}
              </Paragraph>
              <Link href={routes.journal + post.day}>{post.day} · {copy.readPost}</Link>
            </Stack>
          ) : null;
        }
        const selected = b.bind
          ? (home.boundArt ?? home.art).find((a) => b.bind === "art:" + a.id)
          : b.type === "art"
            ? home.art[0]
            : undefined;
        const img = selected ? routes.picture + selected.id : b.bind ? undefined : b.image;
        return (
          <Stack gap="3" className={b.type === "art" ? "pinned-print" : "note"}>
            {heading}
            {img && (
              <Image
                src={img}
                alt={selected?.title ?? b.title ?? copy.residentAlt}
                width="100%"
                fit="contain"
                preview
              />
            )}
            {b.text && <Paragraph>{b.text}</Paragraph>}
            {b.type === "art" && (
              <Text className="caption">
                {selected?.title ?? (img ? copy.portraitCaption : copy.noPublicArt)}
              </Text>
            )}
          </Stack>
        );
      }
      case "activities": {
        return (
          <Stack gap="3">
            {heading}
            {list.length ? (
              groupRestActivities(list).slice(0, full ? n.archivePageSize : n.homeActivityCount).map((a) => (
                <Link className="log-entry" underline="none" key={a.id} href={entry(a)}>
                  <Text className="log-date">{moment(a.made)}</Text>
                  <Stack gap="1">
                    <Text className="log-title">{logTitle(a,copy)}</Text>
                    {a.detail && (a.restCount || a.label !== logTitle(a,copy)) && (
                      <Text size="sm" tone="secondary">
                        {a.restCount ? formatText(copy.restDuration, {minutes:Math.max(0,Math.floor((Math.min(now,a.until)-a.made)/60000))}) : a.label}
                        {a.detail.kind === "game" && a.detail.game.kind === "sokoban" &&
                          " · " + formatText(copy.stepsTaken, { count: a.detail.game.steps })}
                        {a.detail.kind === "game" && (a.detail.replay?.moves.length || a.detail.game.moves.length) > 0 && " · 可回放"}
                      </Text>
                    )}
                  </Stack>
                  <Icon name="arrow-right" size={16} />
                </Link>
              ))
            ) : (
              <Paragraph tone="secondary">{copy.emptyLog}</Paragraph>
            )}
          </Stack>
        );
      }
      case "bookmarks": {
        const reads = list.filter(
          (a) => a.detail?.kind === "reading" && a.detail.items.length > 0 &&
            (!a.detail.status || a.detail.status === "ok") && (!b.bind || b.bind === "activity:" + a.id),
        );
        if (!reads.length) return null;
        return (
          <Stack gap="3" className="bookmarks">
            {heading}
            {reads.slice(0, n.homeBookmarkCount).map((a) => {
              if (a.detail?.kind !== "reading") return null;
              return (
                <Link key={a.id} href={entry(a)}>
                  <Icon name="bookmark" size={15} />
                  {a.detail.items[0]?.title}{" "}
                  <Text size="xs" tone="secondary">
                    {sourceNames[a.detail.source]} · {readingLevel(a.detail.level,copy) ?? copy.bookmarkInfo}
                  </Text>
                </Link>
              );
            })}
          </Stack>
        );
      }
      case "detail": {
        const a = findActivity(home, b.bind);
        return a ? (
          <Stack gap="4">
            {heading}
            <ActivityDetail item={a} />
          </Stack>
        ) : null;
      }
      case "game": {
        const a = findActivity(home, b.bind, "game");
        if (!a || a.detail?.kind !== "game") return null;
        return (
          <Stack gap="3">
            {heading}
            <Board
              board={a.detail.game.board}
              chess={a.detail.game.kind === "gomoku"}
              last={a.detail.game.moves.at(-1)?.cell}
            />
            <Link href={entry(a)}>
              {logTitle(a,copy)} <Icon name="arrow-right" size={16} />
            </Link>
          </Stack>
        );
      }
      case "gallery":
        return (
          <Stack gap="5">
            {heading}
            <ArchiveSearch home={home} page="gallery" search={search} />
            {home.art.length ? (
              <Grid columns={12} gap="5">
                {home.art.map((a) => (
                  <GridItem key={a.id} span={6} responsive={{ md: 4 }}>
                    <WorkRecord art={a} />
                  </GridItem>
                ))}
              </Grid>
            ) : (
              <ArchiveEmpty search={search} fallback={copy.emptyGallery} />
            )}
          </Stack>
        );
      case "works":
        return home.objects?.works.length ? (
          <Stack gap="4">
            {heading}
            {home.objects.works.map((w) => (
              <Stack key={w.id} gap="1">
                <Text strong>{w.title}</Text>
                {w.steps[0]?.url?.startsWith(routes.activity) ?
                  <Link href={w.steps[0].url}>{w.steps[0].body}</Link> :
                  <Paragraph>{w.steps[0]?.body ?? w.next}</Paragraph>}
                <WorkRecord work={w} />
              </Stack>
            ))}
          </Stack>
        ) : null;
      case "journal":
        return (
          <Stack gap="4">
            {heading}
            <ArchiveSearch home={home} page="journal" search={search} />
            {home.posts.length ? (
              home.posts.map((p) => (
                <Typography as="article" key={p.day} className="journal-line">
                  <Link href={routes.journal + p.day}>{p.day}</Link>
                  <Paragraph>{p.body}</Paragraph>
                  {p.sources.map((s, i) => (
                    <Link key={i} external href={s.url}>
                      {s.name}
                    </Link>
                  ))}
                </Typography>
              ))
            ) : (
              <ArchiveEmpty search={search} fallback={copy.emptyJournal} />
            )}
          </Stack>
        );
    }
  }
  return (
    <Grid columns={12} className="page-grid" align="start">
      {blocks.map((b) => {
        const body = content(b);
        if (!body) return null;
        return (
          <GridItem
            key={b.id}
            span={b.mobile?.span ?? 12}
            responsive={{ md: b.desktop?.span ?? 12 }}
            data-block={b.id}
            className="page-block"
            style={
              {
                "--desk-order": b.desktop?.order ?? 0,
                "--phone-order": b.mobile?.order ?? 0,
              } as CSSProperties
            }
          >
            {body}
          </GridItem>
        );
      })}
    </Grid>
  );
}
