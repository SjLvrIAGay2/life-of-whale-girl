"use client";
import { routes } from "../config/routes.ts";
import { SiteCopy } from "./site-copy";
import { numbers } from "../config/numbers";
import { texts } from "../config/texts";
import { links } from "../config/links";
import type { PublicHome } from "../content/initial";
import { activityTime } from "../content/activity";
import { archiveFilters } from "../content/archive";
import { defaultSite, type Site } from "../content/site";
import { ActivityDetail } from "./activity";
import { StudioPanel } from "./panels";
import {
  ConfigProvider,
  Container,
  Flex,
  Image,
  Link,
  Paragraph,
  Stack,
  Text,
  Title,
  Typography,
} from "./yuki";
import { moment } from "./home/time";
import { PageBlocks } from "./home/page-blocks";
import { useLiveHome } from "./home/use-live-home";

const href = (slug: string) => (slug === "home" ? "/" : "/" + slug);
// A cached image can finish before hydration attaches Yuki's load handler.
const componentDefaults = { Image: { styles: { img: { opacity: 1 } } } };

export function Home({
  initial,
  page,
  day,
  search,
  renderedAt,
  live = false,
}: {
  initial: PublicHome;
  page: string;
  day?: string;
  search: string;
  renderedAt?: number;
  live?: boolean;
}) {
  const { home, now } = useLiveHome(initial, page, search, live, renderedAt);
  const n=numbers.read(home.config), destinations=links.read(home.config), copy=texts.read(home.config);
  const site = home.site ?? defaultSite,
    item = page === "activity" ? home.activities?.find((a) => a.id === day) : undefined;
  const current = site.pages.find((p) => p.slug === page);
  const params = new URLSearchParams(search);
  const { offset } = archiveFilters(params);
  const turnPage = (n: number) => {
    const q = new URLSearchParams(params);
    q.delete("archive");
    if (n) q.set("offset", String(n));
    else q.delete("offset");
    return href(page) + (q.size ? "?" + q : "");
  };
  const theme = site.theme;
  return (
    <SiteCopy.Provider value={copy}>
    <ConfigProvider
      locale="zh-CN"
      components={componentDefaults}
      theme={{
        mode: theme.mode,
        primaryColor: theme.primary,
        tokens: {
          "color-bg-canvas": theme.paper,
          "font-family-sans": `"${copy.defaultFont}","Microsoft YaHei UI","PingFang SC",sans-serif`,
          ...(theme.mode === "light"
            ? { "color-text": "#263832", "color-text-secondary": "#53665e", "color-border": "#d3d7cb" }
            : {}),
        },
      }}
    >
      <Typography className="house" style={{ background: theme.paper }}>
        <Container maxWidth={n.siteWidthPx} gutter="5">
          <Flex role="banner" className="mast" justify="between" align="center" wrap gap="3">
            <Link className="brand" underline="none" href={destinations.home}>
              <Image src={destinations.avatar} alt="" width={n.brandImageSizePx} height={n.brandImageSizePx} preview={false} />
              <Text strong>{home.name}</Text>
            </Link>
            <Flex role="navigation" aria-label={copy.navigation} className="nav" gap="4" wrap>
              {site.nav.map((id) => (
                <Link
                  key={id}
                  href={href(id)}
                  underline="none"
                  aria-current={page === id ? "page" : undefined}
                >
                  {site.pages.find((p) => p.slug === id)?.title}
                </Link>
              ))}
            </Flex>
          </Flex>
          <Typography as="main" className={"main " + (page === "home" ? "front" : "inside")}>
            {page === "manage" || page === "preview" ? (
              <StudioPanel
                preview={page === "preview"}
                render={(draft, draftHome, slug) => (
                  <HomePreview site={draft} home={draftHome} slug={slug} now={now} />
                )}
              />
            ) : page === "activity" ? (
              <Stack gap="5" className="detail-page">
                <Link href={destinations.home}>{copy.returnHome}</Link>
                {item ? (
                  <>
                    <Text className="eyeline">
                      {moment(item.made)} · {activityTime(item, home.currentActivity, home.syncedAt, now, home.config)}
                    </Text>
                    <Title level={1}>{item.label}</Title>
                    <ActivityDetail item={item} labelled />
                  </>
                ) : (
                  <Title level={2}>{copy.missingActivity}</Title>
                )}
              </Stack>
            ) : page === "journal" && day ? (
              <Stack gap="5" className="detail-page">
                <Link href={destinations.home}>{copy.returnHome}</Link>
                {home.posts[0]?.day === day ? <>
                <Title level={1}>{home.posts[0].day}</Title>
                <Paragraph className="excerpt">{home.posts[0].body}</Paragraph>
                {home.posts[0].sources.map((s, i) => (
                  <Link key={i} external href={s.url}>
                    {s.name}
                  </Link>
                ))}
                </> : <Title level={2}>{copy.missingPage}</Title>}
              </Stack>
            ) : current ? (
              <>
                <PageBlocks blocks={current.blocks} home={home} site={site} now={now} search={search} full={page !== "home"} />
                {["journal", "gallery", "days"].includes(page) && !day && (
                  <Flex gap="4" className="pager">
                    {offset > 0 && <Link href={turnPage(Math.max(offset - n.archivePageSize, 0))}>{copy.prevPage}</Link>}
                    {home.more && <Link href={turnPage(offset + n.archivePageSize)}>{copy.nextPage}</Link>}
                  </Flex>
                )}
              </>
            ) : (
              <Text>{copy.missingPage}</Text>
            )}
          </Typography>
          <Flex role="contentinfo" className="foot" align="center" justify="between" wrap gap="3">
            <Text>{home.name}</Text>
            <Flex gap="4">
              <Link href={destinations.feed}>{copy.feedLabel}</Link>
              <Link href={routes.manage}>{copy.manageLabel}</Link>
            </Flex>
          </Flex>
        </Container>
      </Typography>
    </ConfigProvider>
    </SiteCopy.Provider>
  );
}
function HomePreview({ site, home, slug, now }: { site: Site; home: PublicHome; slug: string; now: number }) {
  const copy=texts.read(home.config);
  const page = site.pages.find((p) => p.slug === slug) ?? site.pages[0];
  return (
    <SiteCopy.Provider value={copy}>
    <ConfigProvider
      global={false}
      theme={{
        mode: site.theme.mode,
        primaryColor: site.theme.primary,
        tokens: { "color-bg-canvas": site.theme.paper },
      }}
    >
      <Typography className="preview-surface" style={{ background: site.theme.paper }}>
        <PageBlocks blocks={page.blocks} home={home} site={site} now={now} />
      </Typography>
    </ConfigProvider>
    </SiteCopy.Provider>
  );
}
