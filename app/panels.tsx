"use client";
import { routes } from "../config/routes.ts";
import { operatorCopy } from "../config/texts/operator";
import { formatText } from "../config/options";
import { useEffect, useRef, useState } from "react";
import type { ServiceStatus } from "./api/v1/life/admin";
import { moment } from "./home/time";
import type { PublicHome } from "../content/initial";
import type { Site } from "../content/site";
import { Interactive } from "./activity";
import { Button, Flex, Input, Select, Stack, Text, Textarea, Title } from "./yuki";
type StudioProps = {
  preview: boolean;
  render: (doc: Site, data: PublicHome, slug: string) => React.ReactNode;
};
type Area = "session" | "layout" | "component" | "channel";

function Services({ status }: { status: ServiceStatus | null }) {
  if (!status) return <Text tone="secondary">暂时读不到运行状态，可以稍后刷新。</Text>;
  function stamp(record: ServiceStatus["mirror"]) {
    if (!record) return "暂无记录";
    return (record.failed ? "上次失败 · " : "") + moment(record.time);
  }
  return (
    <dl className="service-status">
      <dt>公开同步</dt><dd>{stamp(status.mirror)}{status.mirror?.revision != null && " · 版本 " + status.mirror.revision}</dd>
      <dt>存档备份</dt><dd>{stamp(status.backup)}{status.backup?.position != null && " · 已保存至序号 " + status.backup.position}</dd>
      <dt>最近调度</dt><dd>{stamp(status.clock)}</dd>
      <dt>QQ 渠道</dt>
      <dd>{status.qq === null ? "配置读取失败" : status.qq ? "已配置" : "未配置"} · 已配对 {status.friends} 位
        {status.qq && (status.ready ? " · 上次心跳 " + moment(status.ready) : " · 尚未收到心跳")}
        {status.unconfirmed > 0 && " · " + status.unconfirmed + " 条投递待核实"}
      </dd>
    </dl>
  );
}

export function StudioPanel(props: StudioProps) {
  const [session, setSession] = useState(0);
  return <StudioDesk key={session} {...props} lock={() => setSession(id => id + 1)} />;
}

function StudioDesk({ preview, render, lock }: StudioProps & { lock: () => void }) {
  const [base, setBase] = useState<string>();
  const [live, setLive] = useState<string>();
  const [status, setStatus] = useState<ServiceStatus | null>(null);
  const [savedDoc, setSavedDoc] = useState("");
  const [token, setToken] = useState(""),
    [doc, setDoc] = useState(""),
    [idea, setIdea] = useState(""),
    [alias, setAlias] = useState("");
  const [catalog, setCatalog] = useState(""),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false);
  const [appId, setAppId] = useState(""),
    [secret, setSecret] = useState(""),
    [qqForm, setQqForm] = useState(false);
  const [component, setComponent] = useState("");
  const [snapshot, setSnapshot] = useState<PublicHome>(),
    [slug, setSlug] = useState("home"),
    [pair, setPair] = useState("");
  const dirty = doc !== savedDoc;
  const [area, setArea] = useState<Area>("session");
  const feedback = useRef<HTMLDivElement>(null);
  const previewPanel = useRef<HTMLElement>(null);
  const editor = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);
  useEffect(() => {
    if (message) feedback.current?.scrollIntoView({ block: "nearest" });
  }, [message]);
  useEffect(() => {
    if (snapshot && previewPanel.current) {
      previewPanel.current.focus({ preventScroll: true });
      previewPanel.current.scrollIntoView({ block: "start" });
    }
  }, [snapshot]);
  function notice(target: Area) {
    return area === target && message &&
      <div ref={feedback} className="desk-notice" role="status">{message}</div>;
  }
  async function call(op: string, body?: unknown) {
    const response = await fetch(routes.life + op, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(110000),
    });
    const data = await response.json<any>().catch(() => null);
    if (!response.ok || !data) throw Error(data?.error ?? operatorCopy.requestFailed);
    return data;
  }
  async function run(target: Area, fn: () => Promise<void>) {
    if (busy) return;
    setArea(target);
    setBusy(true);
    setMessage("");
    try {
      await fn();
    } catch (e) {
      setMessage(e instanceof SyntaxError ? "版面草稿的 JSON 格式有误，请检查后再保存。" :
        e instanceof TypeError || (e instanceof Error && e.name === "TimeoutError") ? "连接中断，请先刷新确认操作结果。" :
        e instanceof Error ? e.message : operatorCopy.operationFailed);
    } finally {
      setBusy(false);
    }
  }
  async function refreshStatus() {
    setStatus(await call("admin?view=status").catch(() => null));
  }
  async function inspect() {
    const data = await call("studio");
    setBase(data.base);
    setLive(data.live);
    const text = JSON.stringify(data.site, null, 2);
    setDoc(text);
    setSavedDoc(text);
    setSnapshot(undefined);
    setCatalog(JSON.stringify(data.catalog, null, 2));
    return data;
  }
  async function showPreview(version = { base, live }) {
    const data = await call("studio", { op: "preview", base: version.base, live: version.live });
    const site: Site = data.home.site;
    setSlug(old => site.pages.some(p=>p.slug===old) ? old : "home");
    const requested = new URLSearchParams(location.search).get("component");
    setComponent(requested && Object.hasOwn(site.components,requested) ? requested : "");
    setSnapshot(data.home);
  }
  function openDesk() {
    if (!token || busy) return;
    return run("session", async () => {
      if (dirty && !window.confirm("重新读取会丢弃未保存的修改，继续吗？")) return;
      const data = await inspect();
      if (preview) await showPreview(data);
      else await refreshStatus();
    });
  }
  return (
    <Stack gap="5">
      <Title level={1}>{preview ? operatorCopy.preview : operatorCopy.desk}</Title>
      <Flex align="end" gap="3" wrap>
        {!base && <Input disabled={busy} type="password" label={operatorCopy.ownerToken} value={token} onChange={setToken}
          onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) void openDesk(); }} />}
        <Button disabled={busy || !token} onClick={openDesk}>
          {base ? "重新读取草稿" : operatorCopy.openDesk}
        </Button>
        {base && <Button variant="outline" disabled={busy} onClick={() => {
          if (!dirty || window.confirm("退出会丢弃未保存的修改，继续吗？")) lock();
        }}>退出工作桌</Button>}
      </Flex>
      {notice("session")}
      {doc && !preview && (
        <Stack gap="4">
          <Flex justify="between" align="center" wrap gap="2">
            <Title level={2}>运行状态</Title>
            <Button variant="outline" disabled={busy} onClick={() => run("session", refreshStatus)}>刷新状态</Button>
          </Flex>
          <Services status={status} />
          <div ref={editor} className="desk-editor">
            <Textarea disabled={busy} label={operatorCopy.layout} rows={13} value={doc}
              onChange={value => { setDoc(value); setMessage(""); setSnapshot(undefined); }} />
          </div>
          {dirty && <Text role="status">有未保存的修改。保存后可以预览、发布或制作组件。</Text>}
          <Flex gap="2" wrap>
            <Button
              disabled={busy || !dirty}
              onClick={() =>
                run("layout", async () => {
                  await call("studio", { op: "save", base, live, document: JSON.parse(doc) });
                  await inspect();
                  setMessage(operatorCopy.draftSaved);
                })
              }
            >
              {operatorCopy.saveDraft}
            </Button>
            <Button variant="outline" disabled={busy || dirty} onClick={() => run("layout", showPreview)}>
              {operatorCopy.previewSaved}
            </Button>
            <Button
              disabled={busy || dirty}
              onClick={() =>
                run("layout", async () => {
                  const published = await call("studio", { op: "publish", base, live });
                  setLive(published.published);
                  setMessage(published.changed === false ? "线上页面已是这一版。" : operatorCopy.published);
                })
              }
            >
              {operatorCopy.publish}
            </Button>
            <Button
              variant="outline"
              disabled={busy || dirty || live === "initial"}
              onClick={() =>
                run("layout", async () => {
                  if (!window.confirm("线上页面和已保存的草稿都会恢复到上一版，继续吗？")) return;
                  await call("studio", { op: "rollback", base, live });
                  await inspect();
                  setMessage(operatorCopy.restored);
                })
              }
            >
              {operatorCopy.undo}
            </Button>
          </Flex>
          {notice("layout")}
          <Title level={2}>{operatorCopy.commission}</Title>
          <Textarea label={operatorCopy.idea} value={idea} onChange={setIdea} />
          <Input label={operatorCopy.alias} value={alias} onChange={setAlias} />
          <Button
            disabled={!idea.trim() || busy || dirty}
            onClick={() =>
              run("component", async () => {
                const made = await call("studio", {
                  op: "commission",
                  base, live,
                  idea,
                  ...(alias ? { name: alias } : {}),
                });
                await inspect();
                setMessage(formatText(operatorCopy.registered,{name:made.registered,example:JSON.stringify(made.example)}));
              })
            }
          >
            {operatorCopy.verify}
          </Button>
          {notice("component")}
          <Textarea label={operatorCopy.catalog} rows={5} readOnly value={catalog} />
          <Title level={2}>{operatorCopy.qqFriends}</Title>
          <Flex gap="3">
            <Button variant="outline" disabled={busy} onClick={() => { setSecret(""); setQqForm(!qqForm); }}>
              {operatorCopy.configureBot}
            </Button>
          </Flex>
          {qqForm && (
            <Stack gap="2">
              <Input label={operatorCopy.appId} value={appId} onChange={setAppId} />
              <Input label={operatorCopy.appSecret} type="password" value={secret} onChange={setSecret} />
              <Button
                disabled={busy || !appId || !secret}
                onClick={() =>
                  run("channel", async () => {
                    await call("qq-config", { appId, secret });
                    setSecret("");
                    setQqForm(false);
                    await refreshStatus();
                    setMessage(operatorCopy.qqSaved);
                  })
                }
              >
                {operatorCopy.saveQQ}
              </Button>
            </Stack>
          )}
          <Flex align="center" gap="3" wrap>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                run("channel", async () => {
                  const v = await call("qq-pair", {});
                  setPair(formatText(operatorCopy.sendPair,{code:v.code,minutes:v.expiresIn/60}));
                })
              }
            >
              {operatorCopy.pairCode}
            </Button>
            {pair && <Text>{pair}</Text>}
            <Text>{operatorCopy.pairHelp}</Text>
          </Flex>
          {notice("channel")}
        </Stack>
      )}
      {snapshot?.site && (
        <section className="desk-preview" ref={previewPanel} tabIndex={-1} aria-label={operatorCopy.preview}>
        <Stack gap="3">
          {!preview && <Flex justify="between" align="center" wrap gap="2">
            <Title level={2}>{operatorCopy.preview}</Title>
            <Button variant="outline" onClick={() => {
              editor.current?.querySelector("textarea")?.focus({preventScroll:true});
              editor.current?.scrollIntoView({block:"start"});
            }}>返回编辑</Button>
          </Flex>}
          <Select
            label={operatorCopy.previewPage}
            value={slug}
            onChange={(s) => s && setSlug(s)}
            options={snapshot.site.pages.map((p) => ({ value: p.slug, label: p.title }))}
          />
          <Select
            label={operatorCopy.previewComponent}
            value={component}
            onChange={(v) => setComponent(v ?? "")}
            options={[
              { value: "", label: operatorCopy.wholePage },
              ...Object.values(snapshot.site.components).map((p) => ({ value: p.name, label: p.name })),
            ]}
          />
          {component && snapshot.site.components[component] ? (
            <Interactive key={component} program={snapshot.site.components[component]} home={snapshot} />
          ) : (
            render(snapshot.site, snapshot, slug)
          )}
        </Stack>
        </section>
      )}
    </Stack>
  );
}
