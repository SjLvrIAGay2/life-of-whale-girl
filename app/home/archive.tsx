"use client";

import { useEffect, useId, useRef, useState } from "react";
import { routes } from "../../config/routes";
import { archiveFilters, type ArtHistory, type HistoryPage } from "../../content/archive";
import { dayOf, type Art, type PublicHome } from "../../content/initial";
import { Link, Stack, Text } from "../yuki";
import { date, time } from "./time";

export function ArchiveEmpty({ search, fallback }: { search?: string; fallback: string }) {
  const { query, month, day, series, offset } = archiveFilters(new URLSearchParams(search));
  const text = offset ? "这一页已经没有记录了，请返回上一页。" :
    query || month || day || series ? "没有符合筛选条件的记录。" : fallback;
  return <Text tone="secondary">{text}</Text>;
}

export function ArchiveSearch({ home, search, page }: {
  home: PublicHome; search?: string; page: "journal" | "gallery";
}) {
  const { type, query, month, day, series } = archiveFilters(new URLSearchParams(search));
  const gallery = page === "gallery";
  if (page !== type) return null;
  const active = !!(query || month || day || series);
  if (!active && !(gallery ? home.art : home.posts).length) return null;
  const label = gallery ? "搜索画题" : "搜索动态或来源";
  return (
    <form className="archive-search" action={"/" + page} method="get" role="search" aria-label={label}>
      <input type="search" name="q" aria-label={label} placeholder={label} maxLength={90}
        defaultValue={new URLSearchParams(search).get("q") ?? ""} />
      <input type="month" name="month" aria-label="月份" defaultValue={month} />
      {!!home.series?.length && (
        <select name="series" aria-label="按作品筛选" defaultValue={series}>
          <option value="">全部作品</option>
          {home.series.map(w => <option key={w.id} value={w.id}>{w.title}</option>)}
        </select>
      )}
      <button type="submit">筛选</button>
      {active && <Link href={"/" + page}>清除筛选</Link>}
    </form>
  );
}

type Target = { kind: "art" | "work"; id: string; title: string };
type History = HistoryPage & Partial<Pick<ArtHistory, "id" | "title" | "days">>;
const levelNames: Record<string, string> = {
  drawing: "成图", draft: "初稿", reference: "参考", reading: "阅读", intention: "动笔前",
};

function HistoryDialog({ target, close }: { target: Target; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();
  const [record, setRecord] = useState<History | null>();
  const [error, setError] = useState(false);
  const [request, setRequest] = useState<{ id: string; before?: number }>({ id: target.id });
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams();
    params.set(target.kind === "art" && !request.before ? "art" : "id", request.id);
    if (request.before) params.set("before", String(request.before));
    setLoading(true);
    setError(false);
    async function load() {
      const result = await fetch(routes.workHistory + "?" + params, {
        cache: "no-store", signal: AbortSignal.any([controller.signal,AbortSignal.timeout(15000)]),
      });
      if (!result.ok) throw Error();
      const page = await result.json<History | null>();
      if (controller.signal.aborted) return;
      setRecord(previous => {
        if (!request.before || !previous || !page) return page;
        return { ...previous, more: page.more, steps: [...previous.steps, ...page.steps] };
      });
    }
    load()
      .catch(() => { if (!controller.signal.aborted) setError(true); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [request, target.kind]);
  const hasArt = target.kind === "art";
  const src = routes.picture + encodeURIComponent(target.id);
  const last = record?.steps.at(-1);
  return (
    <dialog ref={dialog} className="history-dialog" aria-labelledby={heading} onCancel={close}
      onClick={event => { if (event.target === event.currentTarget) close(); }}>
      <header>
        <h2 id={heading}>{target.title}</h2>
        <button type="button" className="text-action" onClick={close}>关闭</button>
      </header>
      <div className={"history-layout" + (hasArt ? " with-art" : "")}>
        {hasArt && (
          <a href={src} className="history-image" target="_blank" rel="noreferrer">
            <img src={src} alt={target.title} />
            <span>在新窗口查看原图 ↗</span>
          </a>
        )}
        <section aria-label="作品记录" aria-busy={loading}>
          <h3>{record?.title && record.title !== target.title ? "《" + record.title + "》的记录" : "作品记录"}</h3>
          {!!record?.days?.length && (
            <div className="history-links">相关动态
              {record.days.map(day => <Link key={day} href={routes.journal + day}>{day}</Link>)}
            </div>
          )}
          <ol>
            {record?.steps.map(step => (
              <li key={step.id}>
                <time dateTime={new Date(step.made).toISOString()}>{dayOf(step.made)} · {time(step.made)}</time>
                {step.level && <span>{levelNames[step.level] ?? "进展"}</span>}
                <p>{step.body}</p>
                {step.art && step.art !== target.id && (
                  <a href={routes.picture + encodeURIComponent(step.art)} target="_blank" rel="noreferrer">
                    <img loading="lazy" src={routes.picture + encodeURIComponent(step.art)} alt={step.body || "画稿"} />
                  </a>
                )}
                {step.url?.startsWith(routes.activity) && <Link href={step.url}>查看手记</Link>}
                {step.url?.startsWith("https://") && <Link href={step.url} external>查看出处</Link>}
              </li>
            ))}
          </ol>
          <div role="status">
            {loading ? "正在翻阅记录…" : error ? (
              <>暂时读不到记录。<button type="button" className="text-action" onClick={() => setRequest({ ...request })}>重试</button></>
            ) : !last ? "还没有公开的作品记录。" : record?.more && (
              <button type="button" className="text-action" onClick={() =>
                setRequest({ id: record.id ?? target.id, before: last.position })}>更早的记录</button>
            )}
          </div>
        </section>
      </div>
    </dialog>
  );
}

export function WorkRecord({ art, work }: { art: Art; work?: never } | { art?: never; work: Pick<Target, "id" | "title"> }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  function close() {
    setOpen(false);
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  }
  return (
    <>
      <button ref={trigger} type="button" className={art ? "album-print" : "text-action"} aria-haspopup="dialog"
        aria-label={"查看《" + (art ?? work).title + "》的作品记录"} onClick={() => setOpen(true)}>
        {art ? (
          <Stack gap="2">
            <img src={routes.picture + encodeURIComponent(art.id)} alt={art.title} loading="lazy" />
            <Text strong>{art.title}</Text>
            <Text className="caption">{date(art.made)} · 作品记录 ↗</Text>
          </Stack>
        ) : "查看作品记录"}
      </button>
      {open && <HistoryDialog target={art ? { ...art, kind: "art" } : { ...work, kind: "work" }} close={close} />}
    </>
  );
}
