import { routes } from "../../config/routes.ts";
import { numbers } from "../../config/numbers";
import { useEffect, useState } from "react";
import type { PublicHome } from "../../content/initial";
import { fetchPublicPage } from "../../lib/fetch-public-page";

export function useLiveHome(initial: PublicHome, page: string, search: string, live: boolean, renderedAt?: number) {
  const [home, setHome] = useState(initial),
    [now, setNow] = useState(() => renderedAt ?? Date.now());
  const refreshMs = numbers.read(home.config).refreshMs;
  useEffect(() => {
    setNow(Date.now());
    const ctl = new AbortController();
    let revision=initial.revision;
    async function refresh() {
      setNow(Date.now());
      if (document.hidden || page === "preview") return;
      try {
        const data = await fetchPublicPage(new URLSearchParams(search),ctl.signal);
        if (!ctl.signal.aborted && data.revision>=revision) {
          revision=data.revision;
          setHome(old=>old.revision===data.revision && (old.syncedAt??0)>(data.syncedAt??0)?old:data);
        }
      } catch {
        /* Keep the last public copy, age it on the clock. */
      }
    }
    let timer: ReturnType<typeof setTimeout>;
    function scheduleRefresh() {
      timer = setTimeout(() => {
        void refresh();
        scheduleRefresh();
      }, refreshMs - Date.now() % refreshMs);
    }
    scheduleRefresh();
    const stream=live && page!=="preview" && typeof EventSource!=="undefined" ? new EventSource(routes.revisions) : null;
    if(stream) stream.onmessage=message=>{if(Number(message.data)>revision) void refresh();};
    window.addEventListener("online",refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      ctl.abort();
      stream?.close();
      window.removeEventListener("online",refresh);
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [page, search, live, initial.revision, refreshMs]);
  return { home, now };
}
